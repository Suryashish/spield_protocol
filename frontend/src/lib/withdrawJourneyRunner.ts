import { getCctpConfig, type Eip1193Provider, type Hex } from './cctp';
import { addr, i128, readContract, u32, u64, writeContract } from './soroban';
import { quoteStrictSend, swapStrictSend } from './horizon';
import { cctpUsdcContract, depositAmount, swapFloor } from './bridgeJourney';
import {
  approveBurn,
  burnAllowance,
  burnOnStellar,
  burnableUnits,
  decodeBurnMessage,
  evmMintRecipient,
  evmNonceUsed,
  fetchStellarAttestation,
  fetchStellarSourceFeeBps,
  maxBurnPerMessage,
  receiveOnEvm,
  simulateEvmReceive,
  stellarBurnFee,
  stellarTxStatus,
  STELLAR_DOMAIN,
} from './stellarCctp';
import { isWithdrawOpen, withdrawStore, type WithdrawJourney } from './withdrawJourney';

/**
 * What the `exitingPt` stage sells and what it receives, per source:
 *  - lp / sellPt: PT for USDC (sold on the pool before maturity, redeemed at face after it);
 *  - redeemPy: PT (+ equal YT before maturity) redeemed at face for USDC;
 *  - sellYt: YT for SR on the market (the SR is unwrapped next, like an SR withdrawal).
 */
const exitIn = (j: WithdrawJourney) => (j.source === 'sellYt' ? j.yieldEngine! : j.pt!);
const exitOut = (j: WithdrawJourney) => (j.source === 'sellYt' ? j.sr! : j.vaultUsdc);
const exitWord = (j: WithdrawJourney) => (j.source === 'sellYt' ? 'YT' : 'PT');

/**
 * Carries a redeem-to-another-chain journey from wherever it stands. Fresh and resumed journeys
 * take the same path; every step re-reads the chain first (see `withdrawJourney.ts`).
 */

/** The user's EVM wallet, needed only for the last step (the destination mint). */
export type EvmHandle = {
  address: string;
  provider: Eip1193Provider;
  /** Switch the wallet onto the destination chain. */
  activate: () => Promise<void>;
};

export type WithdrawDeps = {
  /** The receipt as the vault reports it; null when it cannot be read (e.g. closed and pruned). */
  receipt: (j: WithdrawJourney) => Promise<{ open: boolean } | null>;
  redeem: (j: WithdrawJourney) => Promise<string>;
  /** For `source: 'sr'`: unwrap the shares, taking whatever the lending pool can pay now. */
  unwrap: (j: WithdrawJourney, shares: bigint) => Promise<string>;
  /** For `source: 'lp'`: the wallet's LP shares and what they claim. MUST throw when it cannot read. */
  lpPosition: (j: WithdrawJourney) => Promise<{ shares: bigint; ptClaim: bigint; srClaim: bigint }>;
  /** For `source: 'lp'`: remove `shares`, failing below the given PT and SR floors. */
  removeLiquidity: (j: WithdrawJourney, shares: bigint, minPt: bigint, minSr: bigint) => Promise<string>;
  /** USDC the router pays for `pt` right now: a pool sale before maturity, face after it. 0 = none. */
  ptQuote: (j: WithdrawJourney, pt: bigint, matured: boolean) => Promise<bigint>;
  /** Sell (before maturity) or redeem (after it) `pt` for USDC, failing below `minOut`. */
  ptExit: (j: WithdrawJourney, pt: bigint, minOut: bigint, matured: boolean) => Promise<string>;
  /** MUST throw when it cannot read: a failed read is never "zero". */
  balance: (j: WithdrawJourney, contract: string) => Promise<bigint>;
  quoteSwap: (j: WithdrawJourney, amount: bigint) => Promise<{ output: bigint; path: unknown[] } | null>;
  swap: (j: WithdrawJourney, amount: bigint, minOut: bigint, path: unknown[]) => Promise<string>;
  feeBps: (j: WithdrawJourney) => Promise<string>;
  maxBurn: (j: WithdrawJourney) => Promise<bigint | null>;
  allowance: (j: WithdrawJourney) => Promise<bigint>;
  approve: (j: WithdrawJourney, amount: bigint) => Promise<string>;
  burn: (j: WithdrawJourney, amount: bigint, maxFee: bigint, onSigned: (hash: string) => void) => Promise<string>;
  txStatus: (hash: string) => Promise<'SUCCESS' | 'FAILED' | 'NOT_FOUND'>;
  attest: (j: WithdrawJourney) => Promise<{ message: Hex; attestation: Hex } | null>;
  nonceUsed: (j: WithdrawJourney, nonce: Hex) => Promise<boolean>;
  simulateReceive: (j: WithdrawJourney, message: Hex, attestation: Hex, from: Hex) => Promise<string | null>;
  nativeBalance: (evm: EvmHandle) => Promise<bigint>;
  receive: (j: WithdrawJourney, message: Hex, attestation: Hex, evm: EvmHandle) => Promise<string>;
  nowMs: () => number;
  sleep: (ms: number) => Promise<void>;
};

const toBig = (v: unknown): bigint => {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
  throw new Error('Unexpected contract value.');
};
const usd7 = (u: bigint) => (Number(u) / 1e7).toFixed(4);
const nonNeg = (v: bigint) => (v > 0n ? v : 0n);

export const defaultWithdrawDeps: WithdrawDeps = {
  receipt: async (j) => {
    try {
      const r = (await readContract(j.vault, 'get_receipt', [u64(j.receiptId)])) as Record<string, unknown>;
      return { open: r.open === true };
    } catch {
      return null;
    }
  },
  redeem: async (j) => (await writeContract(j.recipient, j.vault, 'redeem', [u64(j.receiptId)])).hash,
  // `redeem_partial` never reverts on a cash crunch: it pays what it can and leaves the rest as SR.
  unwrap: async (j, shares) =>
    (await writeContract(j.recipient, j.sr!, 'redeem_partial', [addr(j.recipient), addr(j.recipient), i128(shares), i128(0n)])).hash,
  lpPosition: async (j) => {
    const t = (await readContract(j.market!, 'lp_position', [addr(j.recipient)])) as unknown[];
    return { shares: toBig(t[0]), ptClaim: toBig(t[1]), srClaim: toBig(t[2]) };
  },
  removeLiquidity: async (j, shares, minPt, minSr) =>
    (await writeContract(j.recipient, j.market!, 'remove_liquidity', [addr(j.recipient), i128(shares), i128(minPt), i128(minSr)])).hash,
  ptQuote: async (j, amount, matured) => {
    try {
      if (j.source === 'sellYt') return toBig(await readContract(j.market!, 'quote_sell_yt', [i128(amount)]));
      const redeem = matured || j.source === 'redeemPy';
      return toBig(await readContract(j.router!, redeem ? 'quote_redeem_py_for_usdc' : 'quote_sell_pt_for_usdc', [i128(amount)]));
    } catch {
      return 0n;
    }
  },
  ptExit: async (j, amount, minOut, matured) => {
    if (j.source === 'sellYt') {
      return (await writeContract(j.recipient, j.market!, 'sell_yt_exact_in', [addr(j.recipient), i128(amount), i128(minOut), u32(0)])).hash;
    }
    const redeem = matured || j.source === 'redeemPy';
    return (await writeContract(
      j.recipient,
      j.router!,
      redeem ? 'redeem_py_for_usdc' : 'sell_pt_for_usdc',
      redeem ? [addr(j.recipient), i128(amount), i128(minOut)] : [addr(j.recipient), i128(amount), i128(minOut), u32(0)],
    )).hash;
  },
  balance: async (j, contract) => toBig(await readContract(contract, 'balance', [addr(j.recipient)])),
  quoteSwap: async (j, amount) => (j.convert ? quoteStrictSend(j.convert.from, j.convert.to, amount) : null),
  swap: async (j, amount, minOut, path) => {
    if (!j.convert) throw new Error('Nothing to convert.');
    return swapStrictSend(j.recipient, j.convert.from, j.convert.to, amount, minOut, path as Parameters<typeof swapStrictSend>[5]);
  },
  feeBps: (j) => fetchStellarSourceFeeBps(getCctpConfig(j.environment), j.destDomain),
  maxBurn: (j) => maxBurnPerMessage(j.environment),
  allowance: (j) => burnAllowance(j.recipient, j.environment),
  approve: (j, amount) => approveBurn(j.recipient, amount, j.environment),
  burn: (j, amount, maxFee, onSigned) =>
    burnOnStellar({
      owner: j.recipient,
      amount,
      destDomain: j.destDomain,
      recipient: j.destAddress,
      maxFee,
      network: j.environment,
      onSigned,
    }),
  txStatus: stellarTxStatus,
  attest: (j) => fetchStellarAttestation(getCctpConfig(j.environment), j.burnHash!),
  nonceUsed: (j, nonce) => evmNonceUsed(j.destRpcUrl, j.environment, nonce),
  simulateReceive: (j, message, attestation, from) => simulateEvmReceive(j.destRpcUrl, j.environment, message, attestation, from),
  nativeBalance: async (evm) =>
    BigInt((await evm.provider.request({ method: 'eth_getBalance', params: [evm.address, 'latest'] })) as string),
  receive: (j, message, attestation, evm) => receiveOnEvm(evm.provider, evm.address, j.environment, message, attestation),
  nowMs: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

const running = new Set<string>();
const runListeners = new Set<() => void>();
const setRunning = (id: string, on: boolean) => {
  if (on) running.add(id);
  else running.delete(id);
  runListeners.forEach((l) => l());
};
export const isWithdrawRunning = (id: string) => running.has(id);
export const subscribeWithdrawRunning = (l: () => void) => {
  runListeners.add(l);
  return () => runListeners.delete(l);
};

/** How long a sent burn may stay unconfirmed before it is certainly expired (tx timeout is 180s). */
const BURN_EXPIRED_MS = 6 * 60 * 1000;

export type WithdrawOptions = {
  deps?: WithdrawDeps;
  /** The user's EVM wallet for the final mint. Without it the journey stops just before that step. */
  evm?: EvmHandle | null;
  /** Sell the PT side even though the pool now pays less than the user reviewed (they said so). */
  acceptPtPrice?: boolean;
  /** How long to wait for Circle's attestation in this run before pausing (it resumes later). */
  attestWaitMs?: number;
  onChange?: (j: WithdrawJourney) => void;
};

/**
 * Advance `id` until it completes or pauses (keeping its stage, with an `error` saying why).
 * Never throws; returns the latest record.
 */
export const advanceWithdrawal = async (
  id: string,
  opts: WithdrawOptions = {},
): Promise<WithdrawJourney | undefined> => {
  if (running.has(id)) return withdrawStore.get(id);
  const d = opts.deps ?? defaultWithdrawDeps;
  setRunning(id, true);
  const save = (patch: Partial<WithdrawJourney>) => {
    const next = withdrawStore.update(id, patch);
    if (next) opts.onChange?.(next);
    return next;
  };
  const pause = (error: string) => save({ error });
  let j = withdrawStore.get(id);
  try {
    if (j) j = save({ error: null });
    while (j && isWithdrawOpen(j)) {
      const burnUsdc = cctpUsdcContract(j.environment);

      // ── 0a. (liquidity) Remove the LP shares into PT + SR in the Stellar wallet ─────────────────
      if (j.stage === 'removing') {
        const afterRemove = (ptOut: bigint): WithdrawJourney['stage'] =>
          j!.ptExit === 'usdc' && ptOut > 0n ? 'exitingPt' : 'redeeming';
        // A removal started before (tab closed mid-signature) may already have gone through.
        if (j.removeStartedAt && j.removeLpBefore != null && j.removePtBefore != null && j.removeSrBefore != null) {
          const pos = await d.lpPosition(j);
          if (pos.shares < BigInt(j.removeLpBefore)) {
            const ptOut = nonNeg((await d.balance(j, j.pt!)) - BigInt(j.removePtBefore));
            const srOut = nonNeg((await d.balance(j, j.sr!)) - BigInt(j.removeSrBefore));
            j = save({ stage: afterRemove(ptOut), ptOutUnits: ptOut.toString(), srOutUnits: srOut.toString(), srShares: srOut.toString() });
            continue;
          }
        }
        const pos = await d.lpPosition(j);
        // Never more than the journey was started for, nor than the wallet still holds.
        const shares = depositAmount(BigInt(j.lpShares ?? '0'), pos.shares);
        if (shares <= 0n) {
          j = pause('This wallet no longer holds the liquidity to remove.');
          break;
        }
        // 1% under the pro-rata claim: the pool's own math, so this only stops a manipulated pool.
        const minPt = (pos.ptClaim * shares / pos.shares) * 99n / 100n;
        const minSr = (pos.srClaim * shares / pos.shares) * 99n / 100n;
        const [ptBefore, srBefore] = await Promise.all([d.balance(j, j.pt!), d.balance(j, j.sr!)]);
        j = save({
          removeStartedAt: d.nowMs(),
          removeLpBefore: pos.shares.toString(),
          removePtBefore: ptBefore.toString(),
          removeSrBefore: srBefore.toString(),
          lpShares: shares.toString(),
        });
        const hash = await d.removeLiquidity(j!, shares, minPt, minSr);
        const [ptAfter, srAfter] = await Promise.all([
          d.balance(j!, j!.pt!).catch(() => ptBefore + minPt),
          d.balance(j!, j!.sr!).catch(() => srBefore + minSr),
        ]);
        const ptOut = nonNeg(ptAfter - ptBefore);
        const srOut = nonNeg(srAfter - srBefore);
        j = save({ stage: afterRemove(ptOut), removeHash: hash, ptOutUnits: ptOut.toString(), srOutUnits: srOut.toString(), srShares: srOut.toString() });
        continue;
      }

      // ── 0b. (liquidity) Turn the PT into USDC: sold before maturity, redeemed at face after ─────
      if (j.stage === 'exitingPt') {
        const fromLp = j.source === 'lp';
        const word = exitWord(j);
        // After the exit: liquidity goes on to unwrap its SR side; a YT sale unwraps the SR it was
        // paid; a PT sale or a redemption already holds USDC and goes straight to sending.
        const afterExit = (got: bigint): Partial<WithdrawJourney> =>
          fromLp
            ? { stage: 'redeeming', ptUsdcUnits: got.toString() }
            : j!.source === 'sellYt'
              ? { stage: 'redeeming', srShares: got.toString(), ptUsdcUnits: '0' }
              : { stage: j!.convert ? 'converting' : 'approving', redeemedUnits: got.toString() };
        const ptOut = BigInt(j.ptOutUnits ?? '0');
        // An exit started before may already have gone through.
        if (j.ptExitStartedAt && j.ptExitPtBefore != null && j.ptExitUsdcBefore != null) {
          const inNow = await d.balance(j, exitIn(j));
          if (BigInt(j.ptExitPtBefore) - inNow >= (ptOut * 99n) / 100n && ptOut > 0n) {
            const got = nonNeg((await d.balance(j, exitOut(j))) - BigInt(j.ptExitUsdcBefore));
            j = save(afterExit(got));
            continue;
          }
        }
        const matured = d.nowMs() / 1000 >= (j.expiry ?? 0);
        let amount = depositAmount(ptOut, await d.balance(j, exitIn(j)));
        // Before maturity a redemption burns equal YT too, so it is capped by the YT held as well.
        if (j.source === 'redeemPy' && !matured) amount = depositAmount(amount, await d.balance(j, j.yieldEngine!));
        if (amount <= 0n) {
          if (fromLp) {
            j = save({ stage: 'redeeming', ptUsdcUnits: '0', error: 'The PT from this liquidity is no longer in your wallet; continuing with the SR side.' });
            continue;
          }
          j = pause(`This wallet no longer holds the ${j.source === 'redeemPy' && !matured ? 'PT and YT' : word} to ${j.source === 'redeemPy' ? 'redeem' : 'sell'}.`);
          break;
        }
        if (matured && j.source === 'sellYt') {
          j = pause('This series has matured, so YT can no longer be sold. Its earned yield stays claimable.');
          break;
        }
        const quoted = await d.ptQuote(j, amount, matured);
        if (quoted <= 0n) {
          j = pause(matured || j.source === 'redeemPy'
            ? `Your ${word} cannot be redeemed right now. It is safe in your Stellar wallet; try again shortly.`
            : fromLp
              ? 'The pool cannot buy your PT right now. It is safe in your Stellar wallet: try again shortly, or keep the PT and send only the SR side.'
              : `The market cannot buy your ${word} right now. It is safe in your Stellar wallet; try again shortly.`);
          break;
        }
        // The market can move between review and sale (and removing liquidity first thins the pool).
        // More than 2% less than reviewed stops for the user's decision. A redemption is at face.
        if (!matured && j.source !== 'redeemPy' && !opts.acceptPtPrice && j.ptQuoteUnits && j.ptQuoteFor && BigInt(j.ptQuoteFor) > 0n) {
          const reviewed = (BigInt(j.ptQuoteUnits) * amount) / BigInt(j.ptQuoteFor);
          if (quoted < (reviewed * 98n) / 100n) {
            const unit = j.source === 'sellYt' ? 'SR' : 'USDC';
            j = pause(fromLp
              ? `PT_PRICE:Selling your PT now pays ${usd7(quoted)} USDC, below the ${usd7(reviewed)} you reviewed. Sell at the new price, or keep the PT in your Stellar wallet and send only the SR side.`
              : `PT_PRICE:Selling your ${word} now pays ${usd7(quoted)} ${unit}, below the ${usd7(reviewed)} you reviewed. Sell at the new price, or cancel and keep your ${word}.`);
            break;
          }
        }
        // Circle limits one transfer; check before selling, not after (a sale cannot be undone).
        if (!fromLp && j.source !== 'sellYt') {
          const max = await d.maxBurn(j);
          if (max !== null && quoted > max) {
            j = pause(`Circle limits one transfer to ${usd7(max)} USDC. Send a smaller amount.`);
            break;
          }
        }
        const minOut = (quoted * 99n) / 100n;
        const [inBefore, outBefore] = await Promise.all([d.balance(j, exitIn(j)), d.balance(j, exitOut(j))]);
        j = save({
          ptExitStartedAt: d.nowMs(),
          ptExitPtBefore: inBefore.toString(),
          ptExitUsdcBefore: outBefore.toString(),
          ptOutUnits: amount.toString(),
        });
        let hash: string;
        try {
          hash = await d.ptExit(j!, amount, minOut, matured);
        } catch (e) {
          // A definite failure (rejected, failed simulation, reverted) sold nothing: clear the
          // "started" marker so the user can retry or cancel. A timeout may still land, so it keeps it.
          const msg = e instanceof Error ? e.message : '';
          if (!/^Timed out/.test(msg) && (await d.balance(j!, exitIn(j!)).catch(() => -1n)) >= inBefore) {
            j = save({ ptExitStartedAt: null, ptExitPtBefore: null, ptExitUsdcBefore: null });
          }
          throw e;
        }
        const got = nonNeg((await d.balance(j!, exitOut(j!)).catch(() => outBefore + quoted)) - outBefore);
        j = save({ ...afterExit(got > 0n ? got : quoted), ptExitHash: hash });
        continue;
      }

      // ── 1. Redeem the receipt into USDC in the Stellar wallet ──────────────────────────────────
      if (j.stage === 'redeeming') {
        const next = j.convert ? 'converting' : 'approving';
        // Liquidity and YT sales unwrap SR they just received: measured, not capped (no promised
        // amount). Liquidity's PT-side USDC (already in the wallet) travels with it.
        const fromLp = j.source === 'lp' || j.source === 'sellYt';
        const ptUsdc = fromLp ? BigInt(j.ptUsdcUnits ?? '0') : 0n;
        const paidOut = (delta: bigint) => {
          const cap = BigInt(j!.expectedPayout);
          return (fromLp ? delta : delta < cap ? delta : cap) + ptUsdc;
        };
        // A redeem started before (tab closed mid-signature) may already have paid out.
        if (j.redeemStartedAt && j.redeemBalanceBefore !== null) {
          const delta = (await d.balance(j, j.vaultUsdc)) - BigInt(j.redeemBalanceBefore);
          if (delta > 0n) {
            j = save({ stage: next, redeemedUnits: paidOut(delta).toString() });
            continue;
          }
        }
        const fromSr = j.source === 'sr' || fromLp;
        let shares = 0n;
        if (fromSr) {
          // Never more SR than the journey was started for, nor than the wallet still holds.
          shares = depositAmount(BigInt(j.srShares ?? '0'), await d.balance(j, j.sr!));
          if (shares <= 0n && fromLp && ptUsdc > 0n) {
            j = save({ stage: next, redeemedUnits: ptUsdc.toString() });
            continue;
          }
          if (shares <= 0n) {
            j = pause('This wallet no longer holds the SR to unwrap.');
            break;
          }
        } else {
          const r = await d.receipt(j);
          if (r && !r.open) {
            j = pause('This receipt has already been redeemed. Its USDC is in your Stellar wallet.');
            break;
          }
        }
        const before = await d.balance(j, j.vaultUsdc);
        const srBefore = fromLp ? await d.balance(j, j.sr!) : 0n;
        j = save({ redeemStartedAt: d.nowMs(), redeemBalanceBefore: before.toString() });
        const hash = fromSr ? await d.unwrap(j!, shares) : await d.redeem(j!);
        const delta = (await d.balance(j!, j!.vaultUsdc)) - before;
        if (delta <= 0n && fromLp && ptUsdc > 0n) {
          // The SR side could not be paid now, but the PT side's USDC can still go.
          j = save({ stage: next, redeemHash: hash, redeemedUnits: ptUsdc.toString(), error: 'The lending pool has no cash to unwrap the SR side right now, so it stays as SR in your wallet. Continuing with the PT side.' });
          continue;
        }
        if (delta <= 0n) {
          // The lending pool had no cash at all: nothing was paid, nothing moved.
          j = save({ redeemHash: hash, redeemStartedAt: null, redeemBalanceBefore: null });
          j = pause(`The lending pool has no cash to pay this ${fromSr ? 'unwrap' : 'receipt'} right now, so nothing was paid. Try again later.`);
          break;
        }
        // Partial: the receipt stays open, or (SR) some shares were left unwrapped.
        const cap = BigInt(j!.expectedPayout);
        const stillOpen = fromLp
          ? srBefore - (await d.balance(j!, j!.sr!).catch(() => srBefore - shares)) < shares
          : fromSr
            ? (await d.balance(j!, j!.sr!)) > 0n && delta < (cap * 99n) / 100n
            : (await d.receipt(j!))?.open === true;
        j = save({ stage: next, redeemHash: hash, redeemedUnits: paidOut(delta).toString() });
        if (stillOpen) {
          // A partial payout: bridge what arrived; the rest stays reserved on the receipt.
          j = save({ error: fromSr
            ? `Only ${usd7(delta)} USDC could be unwrapped now; the rest stays as SR in your wallet. Continuing with what was paid.`
            : `Only ${usd7(delta)} USDC could be paid out now; the rest stays reserved on your receipt. Continuing with what was paid.` });
        }
        continue;
      }

      // ── 2. (testnet) Swap the vault's USDC into Circle's USDC ──────────────────────────────────
      if (j.stage === 'converting') {
        const paid = BigInt(j.redeemedUnits ?? '0');
        if (j.convertStartedAt && j.convertBalanceBefore !== null) {
          const delta = (await d.balance(j, burnUsdc)) - BigInt(j.convertBalanceBefore);
          if (delta > 0n && delta >= swapFloor(paid)) {
            j = save({ stage: 'approving', convertedUnits: delta.toString() });
            continue;
          }
        }
        // Only what the redeem paid is converted, never other USDC in the wallet.
        const amount = depositAmount(paid, await d.balance(j, j.vaultUsdc));
        if (amount <= 0n) {
          j = pause('None of the redeemed USDC is left in this wallet to send.');
          break;
        }
        const route = await d.quoteSwap(j, amount);
        if (!route || route.output < swapFloor(amount)) {
          j = pause(`The Stellar exchange cannot convert at a fair price right now${route ? ` (it offers ${usd7(route.output)} for ${usd7(amount)} USDC)` : ''}. Your USDC is safe in your Stellar wallet; try again shortly.`);
          break;
        }
        const before = await d.balance(j, burnUsdc);
        j = save({ convertStartedAt: d.nowMs(), convertBalanceBefore: before.toString() });
        const hash = await d.swap(j!, amount, swapFloor(amount), route.path);
        const delta = (await d.balance(j!, burnUsdc).catch(() => before)) - before;
        j = save({ stage: 'approving', convertHash: hash, convertedUnits: (delta > 0n ? delta : route.output).toString() });
        continue;
      }

      // ── 3. Size the burn, then let Circle's contract take it ───────────────────────────────────
      if (j.stage === 'approving') {
        const available = BigInt((j.convert ? j.convertedUnits : j.redeemedUnits) ?? '0');
        const amount = burnableUnits(depositAmount(available, await d.balance(j, burnUsdc)));
        if (amount <= 0n) {
          j = pause('None of the redeemed USDC is left in this wallet to send.');
          break;
        }
        const max = await d.maxBurn(j);
        if (max !== null && amount > max) {
          j = pause(`Circle limits one transfer to ${usd7(max)} USDC. Redeem to Stellar instead, or send it in parts from your wallet.`);
          break;
        }
        const { maxFee } = stellarBurnFee(amount, await d.feeBps(j));
        j = save({ burnUnits: amount.toString(), maxFeeUnits: maxFee.toString() });
        if ((await d.allowance(j!)) < amount) {
          const hash = await d.approve(j!, amount);
          j = save({ approveHash: hash });
        }
        j = save({ stage: 'burning' });
        continue;
      }

      // ── 4. Burn on Stellar for the user's EVM address ──────────────────────────────────────────
      if (j.stage === 'burning') {
        const amount = BigInt(j.burnUnits!);
        if (j.burnHash) {
          const status = await d.txStatus(j.burnHash);
          if (status === 'SUCCESS') {
            j = save({ stage: 'attesting' });
            continue;
          }
          if (status === 'NOT_FOUND' && d.nowMs() - (j.burnSubmittedAt ?? 0) < BURN_EXPIRED_MS) {
            j = pause('The Stellar network has not confirmed the transfer yet. Check again in a minute.');
            break;
          }
          // FAILED, or expired without landing: it can never land now, so a fresh burn is safe.
          j = save({ burnHash: null, burnSubmittedAt: null });
        }
        if ((await d.balance(j!, burnUsdc)) < amount) {
          j = pause('Your Stellar wallet no longer holds the USDC to send.');
          break;
        }
        if ((await d.allowance(j!)) < amount) {
          j = save({ stage: 'approving' });
          continue;
        }
        j = save({ burnSubmittedAt: d.nowMs() });
        await d.burn(j!, amount, BigInt(j!.maxFeeUnits ?? '0'), (hash) => {
          // Saved BEFORE the transaction is sent: a burn can only be found by its hash.
          j = save({ burnHash: hash });
        });
        j = save({ stage: 'attesting' });
        continue;
      }

      // ── 5. Circle's attestation, checked against what was asked for ────────────────────────────
      if (j.stage === 'attesting') {
        const deadline = d.nowMs() + (opts.attestWaitMs ?? 10 * 60 * 1000);
        let att = await d.attest(j);
        while (!att && d.nowMs() < deadline) {
          await d.sleep(5_000);
          att = await d.attest(j);
        }
        if (!att) {
          j = pause('Circle has not confirmed the transfer yet. Your USDC is safe in transit; check again in a few minutes.');
          break;
        }
        const m = decodeBurnMessage(att.message);
        const wantRecipient = evmMintRecipient(j.destAddress).toLowerCase();
        const wantAmount = BigInt(j.burnUnits!) / 10n;
        if (
          m.sourceDomain !== STELLAR_DOMAIN ||
          m.destinationDomain !== j.destDomain ||
          m.mintRecipient.toLowerCase() !== wantRecipient ||
          m.amount !== wantAmount
        ) {
          j = pause('Circle attested a message that does not match this withdrawal. It will not be submitted. Contact support with the transfer hash.');
          break;
        }
        j = save({
          stage: 'receiving',
          message: att.message,
          attestation: att.attestation,
          nonce: m.nonce,
          mintedUnits: (m.amount - m.feeExecuted).toString(),
        });
        continue;
      }

      // ── 6. Mint on the destination chain (never twice) ─────────────────────────────────────────
      if (j.stage === 'receiving') {
        const nonce = j.nonce as Hex;
        if (await d.nonceUsed(j, nonce)) {
          j = save({ stage: 'complete' });
          continue;
        }
        const evm = opts.evm;
        if (!evm) {
          j = pause(`Connect your ${j.destChainName} wallet to receive the USDC.`);
          break;
        }
        await evm.activate();
        if ((await d.nativeBalance(evm)) === 0n) {
          j = pause(`Your ${j.destChainName} wallet needs a little ${j.destNativeSymbol} to pay the network fee for receiving.`);
          break;
        }
        const sim = await d.simulateReceive(j, j.message as Hex, j.attestation as Hex, evm.address as Hex);
        if (sim) {
          if (await d.nonceUsed(j, nonce)) {
            j = save({ stage: 'complete' });
            continue;
          }
          j = pause(`${j.destChainName} would reject the receive right now: ${sim}`);
          break;
        }
        const current = j;
        try {
          const hash = await d.receive(current, current.message as Hex, current.attestation as Hex, evm);
          j = save({ stage: 'complete', receiveHash: hash, error: null });
        } catch (e) {
          // It may have landed even though the wallet reported an error.
          if (await d.nonceUsed(current, nonce).catch(() => false)) j = save({ stage: 'complete', error: null });
          else throw e;
        }
        continue;
      }
      break;
    }
  } catch (e) {
    j = save({ error: e instanceof Error ? e.message : 'The withdrawal could not continue.' });
  } finally {
    setRunning(id, false);
  }
  return j;
};
