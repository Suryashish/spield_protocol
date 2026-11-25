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
  ReceivePendingError,
  simulateEvmReceive,
  stellarBurnFee,
  stellarTxStatus,
  STELLAR_DOMAIN,
} from './stellarCctp';
import {
  isUstrySource,
  isWithdrawOpen,
  keepUstryInWallet,
  withdrawStore,
  USTRY_ACTION_SETTLE_MS,
  USTRY_SWAP_SETTLE_MS,
  type WithdrawJourney,
} from './withdrawJourney';
import { tokensFor } from './ustry';
import {
  BUSY_TEXT,
  checkUstryExitSwap,
  defaultUstryDeps,
  isTerminalFailure,
  resolveSubmitted,
  UNCLEAR,
  ustryJourneyBusy,
  USTRY_REDEEM_MIN_BPS,
  USTRY_TRADE_MIN_BPS,
  type UstryDeps,
  type UstrySwapQuote,
  type UstryTerms,
} from './ustryJourney';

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
  /** For `source: 'ustry*'`: the USTRY series / market / swap operations (default: the chain). */
  ustry?: UstryDeps;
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

      // ── USTRY sources: exit into USTRY, then swap it into USDC (then the shared burn path) ─────
      if (isUstrySource(j.source) && (j.stage === 'removing' || j.stage === 'exitingPt' || j.stage === 'redeeming' || j.stage === 'swapping')) {
        const step = await ustryWithdrawStep(j, d, opts, save);
        j = step.j;
        if (step.stop) break;
        continue;
      }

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
        const held = await d.balance(j, burnUsdc);
        // USTRY sources: only the USDC above the balance before this journey's swap is its own.
        const spendable = isUstrySource(j.source) && j.swapOutBefore != null ? held - BigInt(j.swapOutBefore) : held;
        const amount = burnableUnits(depositAmount(available, spendable));
        // USTRY sources: these pauses can be closed (`closeUstryBeforeSend`), keeping what is left.
        const closable = isUstrySource(j.source) ? 'USTRY_CLOSE:' : '';
        if (amount <= 0n) {
          j = pause(`${closable}None of the redeemed USDC is left in this wallet to send.`);
          break;
        }
        const max = await d.maxBurn(j);
        if (max !== null && amount > max) {
          j = pause(`${closable}Circle limits one transfer to ${usd7(max)} USDC. Redeem to Stellar instead, or send it in parts from your wallet.`);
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
        const burnHeld = await d.balance(j!, burnUsdc);
        const burnable = isUstrySource(j!.source) && j!.swapOutBefore != null ? burnHeld - BigInt(j!.swapOutBefore) : burnHeld;
        if (burnable < amount) {
          j = pause(`${isUstrySource(j!.source) ? 'USTRY_CLOSE:' : ''}Your Stellar wallet no longer holds the USDC to send.`);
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
          else if (e instanceof ReceivePendingError) {
            // Sent and still confirming: keep its hash on the card and wait; it is never resent.
            j = save({ receiveHash: e.hash, error: e.message });
            break;
          } else throw e;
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

// ── USTRY sources ───────────────────────────────────────────────────────────────────────────────

type Step = { j: WithdrawJourney | undefined; stop: boolean };
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const clampTo = (v: bigint, max: bigint) => (v < 0n ? 0n : v > max ? max : v);
/** Allows a fill up to 1% better than expected; anything beyond is not swept into the journey. */
const capOf = (expected: bigint) => (expected * 10_100n) / 10_000n;
const NO_EXIT_MARKERS = { ptExitStartedAt: null, ptExitPtBefore: null, ptExitUsdcBefore: null, actionSignedAt: null, ptExitHash: null } as const;
const NO_REMOVE_MARKERS = { removeStartedAt: null, removeLpBefore: null, removePtBefore: null, removeSrBefore: null, actionSignedAt: null, removeHash: null } as const;
const NO_UNWRAP_MARKERS = { actionStartedAt: null, actionInBefore: null, actionUstryBefore: null, actionSignedAt: null, redeemHash: null } as const;
const NO_SWAP_MARKERS = { swapStartedAt: null, swapSubmittedAt: null, swapInBefore: null, swapOutBefore: null, swapHash: null } as const;
const SETTLING = 'The transaction was sent and may still confirm. It is safe in your Stellar wallet either way; check again in a minute.';
const SWAP_SETTLING = 'The swap was sent and may still confirm. Your USTRY is safe in your Stellar wallet; check again in a minute.';
const bigOf = (v: unknown): bigint | null => (typeof v === 'bigint' ? v : null);

type Resolved = { kind: 'landed'; patch: Partial<WithdrawJourney> } | { kind: 'notLanded' | 'pending' | 'unclear' };

/** Did this withdrawal's swap (started earlier) land? Decided from its hash. */
async function resolveWithdrawSwap(j: WithdrawJourney, d: WithdrawDeps, u: UstryDeps): Promise<Resolved> {
  const c = j.ustry!;
  const usdc = cctpUsdcContract(j.environment);
  const swapIn = BigInt(j.swapInUnits ?? '0');
  const r = await resolveSubmitted(u, j, {
    hash: j.swapHash,
    at: j.swapSubmittedAt,
    nowMs: d.nowMs(),
    settleMs: USTRY_SWAP_SETTLE_MS,
    kind: 'swap',
    inputDropped: async () => swapIn > 0n && BigInt(j.swapInBefore ?? '0') - (await d.balance(j, c.asset)) >= (swapIn * 99n) / 100n,
    outputRose: async () => (await d.balance(j, usdc)) > BigInt(j.swapOutBefore ?? '0'),
  });
  if (r.state !== 'landed') return { kind: r.state };
  let got = r.received;
  if (got === undefined) {
    // The amount is not in a result we could read: the USDC rise, capped at what this swap
    // could pay, so a concurrent payment is never counted (or burned) as the journey's.
    const delta = clampTo((await d.balance(j, usdc)) - BigInt(j.swapOutBefore ?? '0'), BigInt(j.swapQuoteUnits ?? '0'));
    got = delta > 0n ? delta : BigInt(j.swapMinUnits ?? '0');
  }
  return { kind: 'landed', patch: { stage: 'approving', redeemedUnits: got.toString(), error: null } };
}

/**
 * One step of a USTRY withdrawal: the exit (`removing` / `exitingPt` / `redeeming`) pays USTRY
 * into the wallet, `swapping` turns exactly that USTRY into Circle's USDC, then the shared path
 * (`approving` → `burning` → `attesting` → `receiving`) sends it.
 *
 * Before the first signature the whole way out is checked (`checkUstryExitSwap`: trustlines, a
 * fair NAV-bounded route for the USTRY it will pay, under the swap cap and Circle's limit), so a
 * journey that could not finish pauses with nothing moved; and it waits while another USTRY
 * journey of the same wallet is mid-step. Every transaction's hash is saved right before it is
 * sent, and a resume decides from that hash whether it landed (`resolveSubmitted`): never sent
 * twice, never mistaken by a payment arriving meanwhile.
 */
async function ustryWithdrawStep(
  j: WithdrawJourney,
  d: WithdrawDeps,
  opts: WithdrawOptions,
  save: (patch: Partial<WithdrawJourney>) => WithdrawJourney | undefined,
): Promise<Step> {
  const u = d.ustry ?? defaultUstryDeps;
  const pause = (error: string): Step => ({ j: save({ error }), stop: true });
  const next = (patch: Partial<WithdrawJourney>): Step => ({ j: save(patch), stop: false });
  const c = j.ustry;
  if (!c) return pause('This withdrawal has no USTRY series to act on.');
  if (c.version !== 2) return pause('Series 1 cannot be sent to another chain: its exits need a fresh NAV. Use the USTRY dashboard instead.');
  const usdc = cctpUsdcContract(j.environment);
  const outcomeOf = async (hash: string) => {
    const o = await (u.txOutcome ?? defaultUstryDeps.txOutcome!)(j, hash, 'contract').catch(() => null);
    return o?.status === 'SUCCESS' ? o.value : undefined;
  };
  /** A started exit: did it land? `pending` / `unclear` pause; `landed` hands back the value. */
  const resolveExit = (hash: string | null | undefined, inputDropped: () => Promise<boolean>, outputRose: () => Promise<boolean>) =>
    resolveSubmitted(u, j, { hash, at: j.actionSignedAt, nowMs: d.nowMs(), settleMs: USTRY_ACTION_SETTLE_MS, kind: 'contract', inputDropped, outputRose });
  /** Never take a first snapshot while another USTRY journey of this wallet is moving funds. */
  const busy = (): Step | null => {
    const b = ustryJourneyBusy(j.id, j.recipient, j.environment);
    return b ? pause(BUSY_TEXT(b)) : null;
  };
  const readTerms = async (): Promise<UstryTerms | string> => {
    try {
      return await u.terms(j);
    } catch (e) {
      return `The series could not be read (${errMsg(e)}). Nothing has moved; try again in a moment.`;
    }
  };
  /**
   * Runs a signed exit. Its hash is saved right before it is sent. Only a failure after which it
   * can never land clears the markers; anything else is resolved from the hash on resume.
   */
  const signedRun = async (
    run: (onSigned: (hash: string) => void) => Promise<string>,
    clear: Partial<WithdrawJourney>,
    hashKey: 'removeHash' | 'ptExitHash' | 'redeemHash',
  ): Promise<string> => {
    let signed = false;
    try {
      const hash = await run((h) => {
        signed = true;
        save({ actionSignedAt: d.nowMs(), [hashKey]: h } as Partial<WithdrawJourney>);
      });
      save({ [hashKey]: hash } as Partial<WithdrawJourney>);
      return hash;
    } catch (e) {
      if (isTerminalFailure(e, signed)) save(clear);
      throw e;
    }
  };

  // ── Liquidity: remove the LP shares into PT + USTRY ──────────────────────────────────────────
  if (j.stage === 'removing') {
    const afterRemove = (value: unknown, ptDelta: bigint, usDelta: bigint, ptClaim: bigint, usClaim: bigint): Partial<WithdrawJourney> => {
      // `remove_liquidity` returns (pt_out, asset_out); balance deltas (capped) only as a fallback.
      const tuple = Array.isArray(value) && typeof value[0] === 'bigint' && typeof value[1] === 'bigint' ? (value as bigint[]) : null;
      const ptOut = tuple ? tuple[0] : clampTo(ptDelta, capOf(ptClaim));
      const usOut = tuple ? tuple[1] : clampTo(usDelta, capOf(usClaim));
      return {
        stage: j.ptExit === 'usdc' && ptOut > 0n ? 'exitingPt' : 'swapping',
        ptOutUnits: ptOut.toString(),
        srOutUnits: usOut.toString(),
        ustryUnits: usOut.toString(),
        error: null,
      };
    };
    const started = !!(j.removeStartedAt && j.removeLpBefore != null && j.removePtBefore != null && j.removeSrBefore != null);
    if (started) {
      const r = await resolveExit(
        j.removeHash,
        async () => (await u.lpPosition(j)).shares < BigInt(j.removeLpBefore!),
        async () => (await d.balance(j, c.asset)) > BigInt(j.removeSrBefore!) || (await d.balance(j, c.pt)) > BigInt(j.removePtBefore!),
      );
      if (r.state === 'landed') {
        const ptDelta = (await d.balance(j, c.pt)) - BigInt(j.removePtBefore!);
        const usDelta = (await d.balance(j, c.asset)) - BigInt(j.removeSrBefore!);
        return next(afterRemove(r.value, ptDelta, usDelta, BigInt(j.ptOutUnits ?? '0'), BigInt(j.ustryExpectedUnits ?? '0')));
      }
      if (r.state === 'pending') return pause(SETTLING);
      if (r.state === 'unclear') return pause(UNCLEAR(j.removeHash));
    } else {
      const b = busy();
      if (b) return b;
    }
    const pos = await u.lpPosition(j);
    // Never more than the journey was started for, nor than the wallet still holds.
    const shares = depositAmount(BigInt(j.lpShares ?? '0'), pos.shares);
    if (shares <= 0n) return pause('This wallet no longer holds the liquidity to remove.');
    const terms = await readTerms();
    if (typeof terms === 'string') return pause(terms);
    const m = terms.market;
    if (!m) return pause('The pool could not be read. Nothing has moved; try again in a moment.');
    const ptClaim = (pos.pt * shares) / pos.shares;
    const usClaim = (pos.asset * shares) / pos.shares;
    const matured = d.nowMs() / 1000 >= c.expiry;
    // What this sends: the USTRY side, plus the PT side when it is sold (before maturity) or
    // redeemed (after it, once the series is final). Checked before anything moves.
    let ptUstry = 0n;
    if (j.ptExit === 'usdc' && ptClaim > 0n)
      ptUstry = !matured ? await u.sellOut(j, 'sell_pt', ptClaim) : terms.finalized ? tokensFor(ptClaim, terms.storedFactor) : 0n;
    const check = await checkUstryExitSwap(u, j, usClaim + ptUstry, await d.maxBurn(j));
    if (check.issue !== null) return pause(check.issue);
    // 1% under the pro-rata claim. After a clawback the pool pays pro-rata from what it holds,
    // so a claim-based floor would always revert: then no floor, as the dashboard does.
    const minPt = m.custodyOk ? (ptClaim * 99n) / 100n : 0n;
    const minUs = m.custodyOk ? (usClaim * 99n) / 100n : 0n;
    const [ptBefore, usBefore] = await Promise.all([d.balance(j, c.pt), d.balance(j, c.asset)]);
    save({
      ...NO_REMOVE_MARKERS,
      removeStartedAt: d.nowMs(),
      removeLpBefore: pos.shares.toString(),
      removePtBefore: ptBefore.toString(),
      removeSrBefore: usBefore.toString(),
      lpShares: shares.toString(),
      ptOutUnits: ptClaim.toString(),
      ustryExpectedUnits: usClaim.toString(),
    });
    const hash = await signedRun((onSigned) => u.removeLiquidity(j, shares, minPt, minUs, onSigned), NO_REMOVE_MARKERS, 'removeHash');
    const value = await outcomeOf(hash);
    const [ptAfter, usAfter] = await Promise.all([
      d.balance(j, c.pt).catch(() => ptBefore + minPt),
      d.balance(j, c.asset).catch(() => usBefore + minUs),
    ]);
    return next(afterRemove(value, ptAfter - ptBefore, usAfter - usBefore, ptClaim, usClaim));
  }

  // ── PT / YT exit: combine or redeem at the series, or sell on the market ──────────────────────
  if (j.stage === 'exitingPt') {
    const fromLp = j.source === 'ustryLpRemove';
    const isYt = j.source === 'ustrySellYt';
    const inToken = isYt ? c.yt : c.pt;
    const word = isYt ? 'YT' : 'PT';
    const ptOut = BigInt(j.ptOutUnits ?? '0');
    const usSide = fromLp ? BigInt(j.srOutUnits ?? '0') : 0n;
    const afterExit = (got: bigint): Partial<WithdrawJourney> => ({
      stage: 'swapping',
      ptUsdcUnits: got.toString(),
      ustryUnits: (usSide + got).toString(),
      error: null,
    });
    /** The exit's USTRY: the contract's return value (redeem / sell), else the capped rise. */
    const gotOf = (value: unknown, delta: bigint, expected: bigint, minimum: bigint) => {
      const v = bigOf(value);
      if (v !== null && v >= 0n) return v;
      const capped = clampTo(delta, capOf(expected));
      return capped > 0n ? capped : minimum;
    };
    const started = !!(j.ptExitStartedAt && j.ptExitPtBefore != null && j.ptExitUsdcBefore != null);
    if (started) {
      const r = await resolveExit(
        j.ptExitHash,
        async () => ptOut > 0n && BigInt(j.ptExitPtBefore!) - (await d.balance(j, inToken)) >= (ptOut * 99n) / 100n,
        async () => (await d.balance(j, c.asset)) > BigInt(j.ptExitUsdcBefore!),
      );
      if (r.state === 'landed') {
        const delta = (await d.balance(j, c.asset)) - BigInt(j.ptExitUsdcBefore!);
        return next(afterExit(gotOf(r.value, delta, BigInt(j.ustryExpectedUnits ?? '0'), (BigInt(j.ustryExpectedUnits ?? '0') * USTRY_TRADE_MIN_BPS) / 10_000n)));
      }
      if (r.state === 'pending') return pause(SETTLING);
      if (r.state === 'unclear') return pause(UNCLEAR(j.ptExitHash));
    } else if (!fromLp) {
      const b = busy();
      if (b) return b;
    }
    const matured = d.nowMs() / 1000 >= c.expiry;
    if (isYt && matured) return pause('This series has matured, so YT can no longer be sold. Its earned yield stays claimable on Stellar. Cancel to keep your YT.');
    const terms = await readTerms();
    if (typeof terms === 'string') return pause(terms);
    // A combine always redeems at the series; a PT sale after maturity redeems PT at face.
    const redeem = j.source === 'ustryCombine' || (!isYt && matured);
    const inHeld = await d.balance(j, inToken);
    // Liquidity: only the PT the removal paid (above the balance before it), never the wallet's own.
    let amount = depositAmount(ptOut, fromLp && j.removePtBefore != null ? inHeld - BigInt(j.removePtBefore) : inHeld);
    // Liquidity's PT side cannot leave right now: the user may keep the PT and send the USTRY side.
    const KEEP = ' Or keep the PT in your Stellar wallet and send only the USTRY side.';
    const block = (msg: string) => pause(fromLp ? `PT_KEEP:${msg}${KEEP}` : msg);
    if (redeem) {
      if (terms.frozen)
        return block('The series is frozen: it holds less USTRY than it owes (likely an issuer clawback), so it pays nothing until that is restored. Your PT is safe in your Stellar wallet.');
      if (!terms.finalized) {
        if (j.source === 'ustryCombine') {
          // Until the series is final, a redemption burns equal YT too.
          amount = depositAmount(amount, await d.balance(j, c.yt));
          if (amount <= 0n && matured)
            return pause('This series has matured but is not finalized yet, and redeeming PT alone needs it final. Finalize it from the USTRY dashboard, then continue. Nothing has moved.');
        } else {
          return block(fromLp
            ? 'This series has matured but is not finalized yet, so the PT cannot be redeemed alone. Finalize it from the USTRY dashboard and continue.'
            : 'This series has matured but is not finalized yet, so the PT cannot be redeemed alone. Finalize it from the USTRY dashboard, then continue, or cancel and keep your PT. Nothing has moved.');
        }
      }
    }
    if (amount <= 0n) {
      if (fromLp)
        return next({ stage: 'swapping', ptUsdcUnits: '0', ustryUnits: usSide.toString(), error: 'The PT from this liquidity is no longer in your wallet; continuing with the USTRY side.' });
      return pause(`This wallet no longer holds the ${j.source === 'ustryCombine' && !terms.finalized ? 'PT and YT' : word} to ${redeem ? 'redeem' : 'sell'}.`);
    }
    let expected: bigint;
    if (redeem) {
      // `redeem` pays exactly ⌊face × stored factor⌋ in USTRY.
      expected = tokensFor(amount, terms.storedFactor);
      if (expected <= 0n) return block('This amount is too small to redeem.');
    } else {
      const m = terms.market;
      if (!m) return block('The market could not be read. Try again in a moment.');
      if (m.paused) return block(`The market is paused right now. Your ${word} is safe in your Stellar wallet; try again later.`);
      if (!m.custodyOk) return block(`Trading is frozen: the pool holds less than its reserves (likely an issuer clawback). Your ${word} is safe in your Stellar wallet.`);
      // A YT sale recombines at the series, which pays nothing while its custody is short.
      if (isYt && terms.frozen)
        return pause('The series is frozen: it holds less USTRY than it owes (likely an issuer clawback), so YT cannot be sold until that is restored. Your YT is safe in your Stellar wallet.');
      expected = await u.sellOut(j, isYt ? 'sell_yt' : 'sell_pt', amount);
      if (expected <= 0n) return block(`The market cannot buy your ${word} right now. It is safe in your Stellar wallet; try again shortly.`);
      // The market can move between review and sale. More than 2% less than reviewed stops.
      if (!opts.acceptPtPrice && j.ptQuoteUnits && j.ptQuoteFor && BigInt(j.ptQuoteFor) > 0n) {
        const reviewed = (BigInt(j.ptQuoteUnits) * amount) / BigInt(j.ptQuoteFor);
        if (expected < (reviewed * 98n) / 100n) {
          const fmt = (x: bigint) => (Number(x) / 1e7).toFixed(4);
          return pause(fromLp
            ? `PT_PRICE:Selling your PT now pays ${fmt(expected)} USTRY, below the ${fmt(reviewed)} you reviewed. Sell at the new price, or keep the PT in your Stellar wallet and send only the USTRY side.`
            : `PT_PRICE:Selling your ${word} now pays ${fmt(expected)} USTRY, below the ${fmt(reviewed)} you reviewed. Sell at the new price, or cancel and keep your ${word}.`);
        }
      }
    }
    // Before the first signature, the whole way out must be open (liquidity checked it at removal).
    if (!fromLp) {
      const check = await checkUstryExitSwap(u, j, expected, await d.maxBurn(j));
      if (check.issue !== null) return pause(check.issue);
    }
    const minOut = (expected * (redeem ? USTRY_REDEEM_MIN_BPS : USTRY_TRADE_MIN_BPS)) / 10_000n;
    const [inBefore, usBefore] = await Promise.all([d.balance(j, inToken), d.balance(j, c.asset)]);
    save({
      ...NO_EXIT_MARKERS,
      ptExitStartedAt: d.nowMs(),
      ptExitPtBefore: inBefore.toString(),
      ptExitUsdcBefore: usBefore.toString(),
      ptOutUnits: amount.toString(),
      ustryExpectedUnits: expected.toString(),
    });
    const hash = await signedRun(
      (onSigned) => (redeem ? u.redeem(j, amount, minOut, onSigned) : u.sell(j, isYt ? 'sell_yt' : 'sell_pt', amount, minOut, onSigned)),
      NO_EXIT_MARKERS,
      'ptExitHash',
    );
    const value = await outcomeOf(hash);
    const delta = (await d.balance(j, c.asset).catch(() => usBefore)) - usBefore;
    return next(afterExit(gotOf(value, delta, expected, minOut)));
  }

  // ── sUSTRY: withdraw the receipts into USTRY, one for one ────────────────────────────────────
  if (j.stage === 'redeeming') {
    const planned = BigInt(j.srShares ?? '0');
    const started = !!(j.actionStartedAt && j.actionInBefore != null && j.actionUstryBefore != null);
    if (started) {
      const r = await resolveExit(
        j.redeemHash,
        async () => planned > 0n && BigInt(j.actionInBefore!) - (await d.balance(j, c.receipt)) >= (planned * 99n) / 100n,
        async () => (await d.balance(j, c.asset)) > BigInt(j.actionUstryBefore!),
      );
      // `withdraw_receipts` pays exactly the receipts withdrawn.
      if (r.state === 'landed') return next({ stage: 'swapping', ustryUnits: planned.toString(), error: null });
      if (r.state === 'pending') return pause(SETTLING);
      if (r.state === 'unclear') return pause(UNCLEAR(j.redeemHash));
    } else {
      const b = busy();
      if (b) return b;
    }
    const amount = depositAmount(planned, await d.balance(j, c.receipt));
    if (amount <= 0n) return pause('This wallet no longer holds the sUSTRY to unwrap.');
    const terms = await readTerms();
    if (typeof terms === 'string') return pause(terms);
    if (terms.frozen)
      return pause('The series is frozen: it holds less USTRY than it owes (likely an issuer clawback), so it pays nothing until that is restored. Your sUSTRY is safe in your Stellar wallet.');
    const check = await checkUstryExitSwap(u, j, amount, await d.maxBurn(j));
    if (check.issue !== null) return pause(check.issue);
    const [inBefore, usBefore] = await Promise.all([d.balance(j, c.receipt), d.balance(j, c.asset)]);
    save({
      ...NO_UNWRAP_MARKERS,
      actionStartedAt: d.nowMs(),
      actionInBefore: inBefore.toString(),
      actionUstryBefore: usBefore.toString(),
      srShares: amount.toString(),
      ustryExpectedUnits: amount.toString(),
    });
    await signedRun((onSigned) => u.withdrawReceipts(j, amount, onSigned), NO_UNWRAP_MARKERS, 'redeemHash');
    return next({ stage: 'swapping', ustryUnits: amount.toString(), error: null });
  }

  // ── swapping: this journey's USTRY into Circle's USDC ────────────────────────────────────────
  if (j.swapStartedAt && j.swapInBefore != null && j.swapOutBefore != null) {
    const r = await resolveWithdrawSwap(j, d, u);
    if (r.kind === 'landed') return next(r.patch);
    if (r.kind === 'pending') return pause(SWAP_SETTLING);
    if (r.kind === 'unclear') return pause(`USTRY_SWAP:${UNCLEAR(j.swapHash)}`);
  }
  const planned = BigInt(j.ustryUnits ?? '0');
  // The wallet's USTRY before this journey's first exit: what is below it was there before and
  // is never swapped, even if the journey's own USTRY was moved away meanwhile.
  const baseline = j.source === 'ustryLpRemove' ? j.removeSrBefore : j.source === 'ustryUnwrap' ? j.actionUstryBefore : j.ptExitUsdcBefore;
  const usHeld = await d.balance(j, c.asset);
  const amount = depositAmount(planned, baseline != null ? usHeld - BigInt(baseline) : usHeld);
  if (amount <= 0n) return pause('USTRY_SWAP:None of the USTRY from this withdrawal is left in your Stellar wallet to send.');
  try {
    const missing = await u.missingTrustlines(j);
    if (missing.length) return pause(`USTRY_SWAP:Add a ${missing.join(' and ')} trustline to your Stellar wallet first. Your USTRY is safe in your Stellar wallet.`);
  } catch (e) {
    return pause(`USTRY_SWAP:${errMsg(e)} Your USTRY is safe in your Stellar wallet.`);
  }
  // Snapshots first, then a fresh quote right before the signature (a quote is valid for 30 s).
  const [usBefore, usdcBefore] = await Promise.all([d.balance(j, c.asset), d.balance(j, usdc)]);
  let q: UstrySwapQuote;
  try {
    q = await u.quoteSwap(j, 'sell', amount, await u.nav(j).catch(() => null));
  } catch (e) {
    return pause(`USTRY_SWAP:The exchange cannot swap your USTRY into USDC right now: ${errMsg(e)} Your USTRY is safe in your Stellar wallet: try again shortly, or keep it.`);
  }
  const max = await d.maxBurn(j);
  if (max !== null && q.output > max)
    return pause(`USTRY_SWAP:Circle limits one transfer to ${usd7(max)} USDC, below what this USTRY swaps into. Keep the USTRY, or swap and send it in parts.`);
  save({
    ...NO_SWAP_MARKERS,
    swapStartedAt: d.nowMs(),
    swapInBefore: usBefore.toString(),
    swapOutBefore: usdcBefore.toString(),
    swapInUnits: amount.toString(),
    swapQuoteUnits: q.output.toString(),
    swapMinUnits: q.minimum.toString(),
  });
  let submitted = false;
  let hash: string;
  try {
    hash = await u.swap(j, q, (h) => {
      submitted = true;
      // Saved BEFORE submission: a resume asks the network about exactly this transaction.
      save({ swapSubmittedAt: d.nowMs(), swapHash: h });
    });
  } catch (e) {
    if (isTerminalFailure(e, submitted)) save({ ...NO_SWAP_MARKERS });
    throw e;
  }
  const outcome = await (u.txOutcome ?? defaultUstryDeps.txOutcome!)(j, hash, 'swap').catch(() => null);
  const delta = clampTo((await d.balance(j, usdc).catch(() => usdcBefore)) - usdcBefore, q.output);
  const got = outcome?.status === 'SUCCESS' && outcome.received !== undefined ? outcome.received : delta > 0n ? delta : q.minimum;
  return next({ stage: 'approving', swapHash: hash, redeemedUnits: got.toString() });
}

/**
 * **Keep the USTRY, after checking**: as `keepUstryInWallet`, but first resolves a swap this
 * withdrawal sent. One that landed is recorded and the journey goes on to send the USDC (nothing
 * is closed); one still pending, or unclear, refuses with the reason in `error`; one that failed
 * or expired is cleared, then the journey closes with `keptUstry`.
 */
export const keepUstryInWalletChecked = async (id: string, opts: { deps?: WithdrawDeps } = {}): Promise<WithdrawJourney | undefined> => {
  const j = withdrawStore.get(id);
  if (!j || !isUstrySource(j.source) || j.stage !== 'swapping') return j;
  if (!j.swapHash) {
    keepUstryInWallet(id);
    return withdrawStore.get(id);
  }
  if (running.has(id)) return j;
  const d = opts.deps ?? defaultWithdrawDeps;
  setRunning(id, true);
  try {
    const r = await resolveWithdrawSwap(j, d, d.ustry ?? defaultUstryDeps);
    if (r.kind === 'landed') return withdrawStore.update(id, r.patch);
    if (r.kind === 'pending') return withdrawStore.update(id, { error: SWAP_SETTLING });
    if (r.kind === 'unclear') return withdrawStore.update(id, { error: `USTRY_SWAP:${UNCLEAR(j.swapHash)}` });
    withdrawStore.update(id, { ...NO_SWAP_MARKERS });
    keepUstryInWallet(id);
    return withdrawStore.get(id);
  } catch (e) {
    return withdrawStore.update(id, { error: errMsg(e) });
  } finally {
    setRunning(id, false);
  }
};
