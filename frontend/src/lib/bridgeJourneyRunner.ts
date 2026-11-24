import { getAttestation, getCctpConfig, mintAndForward, type CircleAttestation } from './cctp';
import { addr, i128, readContract, u32, writeContract } from './soroban';
import { signWithWallet } from './stellar';
import { quoteStrictSend, swapStrictSend } from './horizon';
import type { SeriesConfig } from './series';
import {
  balanceShowsDeposited,
  balanceShowsReceived,
  depositAmount,
  expectedReceive,
  isOpen,
  arrivedUnits,
  ytWrapAmount,
  priceWorse,
  WRAPS_FIRST,
  lpAddFloor,
  lpPlan,
  swapFloor,
  journeyStore,
  srTermsIssue,
  termsIssue,
  toStellarUnits,
  type BridgeJourney,
  type LpTerms,
  type SrTerms,
  type VaultTerms,
} from './bridgeJourney';

/**
 * Carries a deposit-from-another-chain journey forward from wherever it stands, and is the same
 * code path for a fresh journey and a resumed one. Every step re-reads the chain before acting, and
 * every Stellar step snapshots the USDC balance first, so a step that already happened is
 * recognised instead of repeated (see `bridgeJourney.ts`).
 *
 * The chain operations are injectable (`JourneyDeps`) so the resume rules can be exercised against
 * real contracts with the CCTP leg simulated.
 */

export type JourneyAttestation = CircleAttestation & {
  decodedMessage?: { decodedMessageBody?: { amount?: string | null; feeExecuted?: string | null } | null } | null;
};

export type JourneyDeps = {
  attest: (j: BridgeJourney) => Promise<JourneyAttestation>;
  mint: (j: BridgeJourney, att: JourneyAttestation) => Promise<string>;
  /** `contract`'s balance for the recipient. MUST throw when it cannot be read: never "zero". */
  balance: (j: BridgeJourney, contract: string) => Promise<bigint>;
  /** Best Stellar-exchange route converting `amount` of the received USDC into the vault's. */
  quoteSwap: (j: BridgeJourney, amount: bigint) => Promise<{ output: bigint; path: unknown[] } | null>;
  /** Convert exactly `amount`, failing unless at least `minOut` arrives. Returns the tx hash. */
  swap: (j: BridgeJourney, amount: bigint, minOut: bigint, path: unknown[]) => Promise<string>;
  vaultTerms: (j: BridgeJourney, amount: bigint) => Promise<VaultTerms | null>;
  deposit: (j: BridgeJourney, amount: bigint) => Promise<string>;
  /** For `target: 'sr'`: the pause switch, cap headroom and the share floor for `amount`. */
  srTerms: (j: BridgeJourney, amount: bigint) => Promise<SrTerms | null>;
  /** For `target: 'sr'`: wrap `amount` into SR for the recipient, at no fewer than `minShares`. */
  wrap: (j: BridgeJourney, amount: bigint, minShares: bigint) => Promise<string>;
  /** For `target: 'lp'`: the pool and SR as they stand, for pairing `usdc` with PT. */
  lpTerms: (j: BridgeJourney, usdc: bigint) => Promise<LpTerms | null>;
  /** For `target: 'lp'`: the recipient's LP shares. MUST throw when it cannot read. */
  lpShares: (j: BridgeJourney) => Promise<bigint>;
  /** For `target: 'lp'`: add `pt` + `sr`, minting no fewer than `minShares`. */
  addLiquidity: (j: BridgeJourney, pt: bigint, sr: bigint, minShares: bigint) => Promise<string>;
  /** For `target: 'mint'`: the yield engine's pause switch, or null when unreadable. */
  mintPaused: (j: BridgeJourney) => Promise<boolean | null>;
  /** For `target: 'mint'`: split `sr` into equal PT + YT for the recipient. */
  mintPy: (j: BridgeJourney, sr: bigint) => Promise<string>;
  /** For `target: 'buyPt' | 'buyYt'`: the market's pause switch, or null when unreadable. */
  marketPaused: (j: BridgeJourney) => Promise<boolean | null>;
  /** For `target: 'buyPt'`: the router's pause switch, or null when unreadable. */
  routerPaused: (j: BridgeJourney) => Promise<boolean | null>;
  /** For `target: 'buyPt'`: PT the router gives for `usdc` right now (0 = cannot fill). */
  buyPtQuote: (j: BridgeJourney, usdc: bigint) => Promise<bigint>;
  /** For `target: 'buyPt'`: buy PT with `usdc` in one transaction, at no less than `minPt`. */
  buyPt: (j: BridgeJourney, usdc: bigint, minPt: bigint) => Promise<string>;
  /** For `target: 'buyYt'`: the largest YT face `sr` buys on the market right now (0 = none). */
  ytFaceFor: (j: BridgeJourney, sr: bigint) => Promise<bigint>;
  /** For `target: 'buyYt'`: the SR the market charges for `face` YT right now (0 = cannot fill). */
  ytCost: (j: BridgeJourney, face: bigint) => Promise<bigint>;
  /** For `target: 'buyYt'`: buy exactly `face` YT, paying at most `maxSr` (the rest is refunded). */
  buyYt: (j: BridgeJourney, face: bigint, maxSr: bigint) => Promise<string>;
  nowSecs: () => number;
};

const toBig = (v: unknown): bigint => {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
  throw new Error('Unexpected contract value.');
};

const sourceOf = (j: BridgeJourney) => {
  const config = getCctpConfig(j.environment);
  const source = config.sources.find((s) => s.short === j.sourceChainShort);
  if (!source) throw new Error(`Unknown source chain ${j.sourceChainShort}.`);
  return { config, source };
};

/** Reads the vault, its SR deposit cap and pause state for a deposit of `amount` (7-decimal). */
export const readVaultTerms = async (
  vault: string,
  sr: string,
  amount: bigint,
): Promise<VaultTerms | null> => {
  try {
    const [q, s, paused, headroom] = await Promise.all([
      readContract(vault, 'quote', [i128(amount)]) as Promise<unknown[]>,
      readContract(vault, 'stats', []) as Promise<Record<string, unknown>>,
      readContract(vault, 'is_paused', []).catch(() => false),
      readContract(sr, 'deposit_headroom', []).then(toBig).catch(() => null),
    ]);
    return {
      coupon: toBig(q[1]),
      rateBps: Number(q[2]),
      couponCapacity: toBig(s.coupon_capacity ?? 0),
      maturity: Number(s.maturity ?? 0),
      paused: paused === true,
      srHeadroom: headroom,
    };
  } catch {
    return null;
  }
};

/** SR's pause switch, deposit-cap room, and a share floor for wrapping `amount` (7-decimal). */
export const readSrTerms = async (sr: string, amount: bigint): Promise<SrTerms | null> => {
  try {
    const [paused, headroom, preview] = await Promise.all([
      readContract(sr, 'is_paused', []).catch(() => false),
      readContract(sr, 'deposit_headroom', []).then(toBig).catch(() => null),
      readContract(sr, 'preview_deposit', [i128(amount)]).then(toBig),
    ]);
    // The rate only rises, so execution mints at most the preview; 1% below it absorbs that drift.
    return { paused: paused === true, srHeadroom: headroom, previewShares: preview, minShares: (preview * 99n) / 100n };
  } catch {
    return null;
  }
};

/** The PT/SR pool's reserves, share supply, expiry and pause switch, plus SR's terms for `usdc`. */
export const readLpTerms = async (market: string, sr: string, usdc: bigint): Promise<LpTerms | null> => {
  try {
    const [reserves, total, expiry, paused, srTerms] = await Promise.all([
      readContract(market, 'reserves', []) as Promise<unknown[]>,
      readContract(market, 'total_shares', []).then(toBig),
      readContract(market, 'expiry', []).then(toBig),
      readContract(market, 'is_paused', []).catch(() => false),
      readSrTerms(sr, usdc),
    ]);
    if (!srTerms) return null;
    return {
      ptReserve: toBig(reserves[0]),
      srReserve: toBig(reserves[1]),
      totalShares: total,
      expiry: Number(expiry),
      paused: paused === true,
      sr: srTerms,
    };
  } catch {
    return null;
  }
};

/** LP shares `owner` holds in `market` (`lp_position` -> shares, PT claim, SR claim). */
export const readLpShares = async (market: string, owner: string): Promise<bigint> =>
  toBig(((await readContract(market, 'lp_position', [addr(owner)])) as unknown[])[0]);

/**
 * The largest YT face `srBudget` buys on `market`, by probing `quote_buy_yt` (SR cost of a face).
 * Cost is close to linear in face, so a doubling search then a bisection settles in ~40 reads.
 * Returns slightly UNDER budget: the buy refunds whatever the ceiling does not use.
 */
export const solveYtFaceOnMarket = async (market: string, srBudget: bigint): Promise<bigint> => {
  if (srBudget <= 0n) return 0n;
  const cost = async (face: bigint) => {
    try {
      return toBig(await readContract(market, 'quote_buy_yt', [i128(face)]));
    } catch {
      return 0n;
    }
  };
  // A fill that is affordable: start at the budget itself (YT always costs less than face).
  let lo = 0n;
  let hi = srBudget;
  let c = await cost(hi);
  while (c > 0n && c <= srBudget && hi < srBudget * 100_000n) {
    lo = hi;
    hi *= 2n;
    c = await cost(hi);
  }
  if (lo === 0n) {
    // Even `srBudget` of face is unaffordable or unfillable: search downwards.
    let probe = srBudget;
    for (let i = 0; i < 40 && probe > 0n; i += 1) {
      probe /= 2n;
      const pc = await cost(probe);
      if (pc > 0n && pc <= srBudget) {
        lo = probe;
        hi = probe * 2n;
        break;
      }
    }
    if (lo === 0n) return 0n;
  }
  for (let i = 0; i < 40 && hi - lo > lo / 10_000n + 1n; i += 1) {
    const mid = (lo + hi) / 2n;
    const mc = await cost(mid);
    if (mc > 0n && mc <= srBudget) lo = mid;
    else hi = mid;
  }
  return lo;
};

export const defaultDeps: JourneyDeps = {
  attest: async (j) => {
    const { config, source } = sourceOf(j);
    return (await getAttestation(config, source, j.id)) as JourneyAttestation;
  },
  mint: async (j, att) => {
    const { config } = sourceOf(j);
    return mintAndForward({
      config,
      message: att.message,
      attestation: att.attestation,
      recipient: j.recipient,
      signTransaction: signWithWallet,
    });
  },
  balance: async (j, contract) => toBig(await readContract(contract, 'balance', [addr(j.recipient)])),
  quoteSwap: async (j, amount) => (j.convert ? quoteStrictSend(j.convert.from, j.convert.to, amount) : null),
  swap: async (j, amount, minOut, path) => {
    if (!j.convert) throw new Error('Nothing to convert.');
    return swapStrictSend(j.recipient, j.convert.from, j.convert.to, amount, minOut, path as Parameters<typeof swapStrictSend>[5]);
  },
  vaultTerms: (j, amount) => readVaultTerms(j.vault, j.sr, amount),
  deposit: async (j, amount) =>
    (await writeContract(j.recipient, j.vault, 'deposit', [addr(j.recipient), i128(amount)])).hash,
  srTerms: (j, amount) => readSrTerms(j.sr, amount),
  wrap: async (j, amount, minShares) =>
    (await writeContract(j.recipient, j.sr, 'deposit', [addr(j.recipient), addr(j.recipient), i128(amount), i128(minShares)])).hash,
  lpTerms: (j, usdc) => readLpTerms(j.market!, j.sr, usdc),
  lpShares: (j) => readLpShares(j.market!, j.recipient),
  addLiquidity: async (j, pt, sr, minShares) =>
    (await writeContract(j.recipient, j.market!, 'add_liquidity', [addr(j.recipient), i128(pt), i128(sr), i128(minShares)])).hash,
  mintPaused: (j) => readContract(j.yieldEngine!, 'is_paused', []).then((v) => v === true).catch(() => null),
  mintPy: async (j, sr) =>
    (await writeContract(j.recipient, j.yieldEngine!, 'mint_py', [addr(j.recipient), addr(j.recipient), i128(sr)])).hash,
  marketPaused: (j) => readContract(j.market!, 'is_paused', []).then((v) => v === true).catch(() => null),
  routerPaused: (j) => readContract(j.router!, 'is_paused', []).then((v) => v === true).catch(() => null),
  buyPtQuote: (j, usdc) => readContract(j.router!, 'quote_buy_pt_with_usdc', [i128(usdc)]).then(toBig).catch(() => 0n),
  buyPt: async (j, usdc, minPt) =>
    (await writeContract(j.recipient, j.router!, 'buy_pt_with_usdc', [addr(j.recipient), i128(usdc), i128(minPt), u32(0)])).hash,
  ytFaceFor: (j, sr) => solveYtFaceOnMarket(j.market!, sr),
  ytCost: (j, face) => readContract(j.market!, 'quote_buy_yt', [i128(face)]).then(toBig).catch(() => 0n),
  buyYt: async (j, face, maxSr) =>
    (await writeContract(j.recipient, j.market!, 'buy_yt_exact_out', [addr(j.recipient), i128(face), i128(maxSr), u32(0)])).hash,
  nowSecs: () => Math.floor(Date.now() / 1000),
};

const usd = (units: bigint) => (Number(units) / 1e7).toFixed(4);

/** The USDC the bridge delivers into (Circle's), and the one the vault takes. */
const receiveContract = (j: BridgeJourney) => j.receiveUsdc ?? j.usdc;
const afterReceive = (j: BridgeJourney): BridgeJourney['stage'] => (j.convert ? 'converting' : 'review');

/** A journey may only be advanced by one caller at a time (the panel and the banner share it). */
const running = new Set<string>();
const runListeners = new Set<() => void>();
const setRunning = (id: string, on: boolean) => {
  if (on) running.add(id);
  else running.delete(id);
  runListeners.forEach((l) => l());
};
export const isJourneyRunning = (id: string): boolean => running.has(id);
export const subscribeRunning = (l: () => void) => {
  runListeners.add(l);
  return () => runListeners.delete(l);
};

export type AdvanceOptions = {
  deps?: JourneyDeps;
  /**
   * Go ahead on the changed terms the user accepted: a lower fixed rate (vault), or pairing with
   * less PT than planned (liquidity).
   */
  acceptLowerRate?: boolean;
  /** Called after every stage change. */
  onChange?: (j: BridgeJourney) => void;
};

/**
 * Advance `id` until it completes, stops for a decision (`review` with a `termsIssue`), or fails
 * (the journey keeps its stage and gets an `error`). Never throws; returns the latest record.
 */
export const advanceJourney = async (
  id: string,
  opts: AdvanceOptions = {},
): Promise<BridgeJourney | undefined> => {
  if (running.has(id)) return journeyStore.get(id);
  const d = opts.deps ?? defaultDeps;
  setRunning(id, true);
  let attestation: JourneyAttestation | null = null;
  const save = (patch: Partial<BridgeJourney>) => {
    const next = journeyStore.update(id, patch);
    if (next) opts.onChange?.(next);
    return next;
  };
  let j = journeyStore.get(id);
  try {
    if (j) j = save({ error: null });
    while (j && isOpen(j)) {
      if (j.stage === 'attesting') {
        attestation = await d.attest(j);
        const expected = expectedReceive(
          BigInt(j.amountUnits),
          BigInt(j.maxFeeUnits),
          attestation.decodedMessage?.decodedMessageBody,
        );
        j = save({ stage: 'receiving', expectedUnits: expected.toString() });
        continue;
      }

      if (j.stage === 'receiving') {
        const expected = BigInt(
          j.expectedUnits ?? expectedReceive(BigInt(j.amountUnits), BigInt(j.maxFeeUnits)).toString(),
        );
        const ceiling = toStellarUnits(BigInt(j.amountUnits));
        // A receive that was started before (tab closed mid-signature) may already have landed.
        if (j.mintStartedAt && j.mintBalanceBefore !== null) {
          const now = await d.balance(j, receiveContract(j));
          const before = BigInt(j.mintBalanceBefore);
          if (balanceShowsReceived(before, now, expected)) {
            const delta = now - before;
            j = save({ stage: afterReceive(j), receivedUnits: (delta < ceiling ? delta : ceiling).toString() });
            continue;
          }
        }
        attestation ??= await d.attest(j);
        const before = await d.balance(j, receiveContract(j));
        j = save({ mintStartedAt: Date.now(), mintBalanceBefore: before.toString() });
        const hash = await d.mint(j!, attestation);
        const after = await d.balance(j!, receiveContract(j!)).catch(() => before);
        const delta = after - before;
        const received = delta > 0n ? (delta < ceiling ? delta : ceiling) : expected;
        j = save({ stage: afterReceive(j!), mintHash: hash, receivedUnits: received.toString() });
        continue;
      }

      if (j.stage === 'converting') {
        // Only what was bridged is converted, never other USDC already in the wallet.
        const received = BigInt(j.receivedUnits ?? j.expectedUnits ?? '0');
        // A swap that was started before may already have gone through.
        if (j.convertStartedAt && j.convertBalanceBefore != null) {
          const now = await d.balance(j, j.usdc);
          const delta = now - BigInt(j.convertBalanceBefore);
          if (delta > 0n && delta >= swapFloor(received)) {
            j = save({ stage: 'review', convertedUnits: delta.toString() });
            continue;
          }
        }
        const held = await d.balance(j, receiveContract(j));
        const amount = depositAmount(received, held);
        if (amount <= 0n) {
          j = save({ error: 'None of the bridged USDC is left in this wallet to convert.' });
          break;
        }
        const route = await d.quoteSwap(j, amount);
        const floor = swapFloor(amount);
        if (!route || route.output < floor) {
          j = save({
            error: `The Stellar exchange cannot convert at a fair price right now${route ? ` (it offers ${usd(route.output)} for ${usd(amount)} USDC)` : ''}. Your USDC is safe in your wallet; try again shortly.`,
          });
          break;
        }
        const before = await d.balance(j, j.usdc);
        j = save({ convertStartedAt: Date.now(), convertBalanceBefore: before.toString() });
        const hash = await d.swap(j!, amount, floor, route.path);
        const after = await d.balance(j!, j!.usdc).catch(() => before);
        const delta = after - before;
        j = save({ stage: 'review', convertHash: hash, convertedUnits: (delta > 0n ? delta : route.output).toString() });
        continue;
      }

      if (j.stage === 'review') {
        const received = BigInt((j.convert ? j.convertedUnits : j.receivedUnits) ?? j.expectedUnits ?? '0');
        const balance = await d.balance(j, j.usdc);
        const amount = depositAmount(received, balance);
        if (amount <= 0n) {
          j = save({ error: 'None of the bridged USDC is left in this wallet to deposit.' });
          break;
        }
        if (j.target === 'mint' || j.target === 'buyPt' || j.target === 'buyYt') {
          const issue = await actionIssue(d, j, amount, opts.acceptLowerRate === true);
          if (issue) {
            j = save({ termsIssue: issue });
            break;
          }
          let spend = amount;
          if (j.target === 'buyYt') {
            const terms = await d.srTerms(j, amount);
            const face = terms ? await d.ytFaceFor(j, terms.previewShares) : 0n;
            spend = ytWrapAmount(amount, terms?.previewShares ?? 0n, face > 0n ? await d.ytCost(j, face) : 0n);
          }
          j = save({ stage: 'depositing', termsIssue: null, depositUnits: spend.toString() });
          continue;
        }
        if (j.target === 'lp') {
          const ptHeld = await d.balance(j, j.pt!);
          const res = lpPlan(await d.lpTerms(j, amount), amount, BigInt(j.lpPtUnits ?? '0'), ptHeld, d.nowSecs(), opts.acceptLowerRate);
          if (res.issue !== null) {
            j = save({ termsIssue: res.issue });
            break;
          }
          j = save({ stage: 'depositing', termsIssue: null, depositUnits: res.plan.usdc.toString(), lpPtUnits: res.plan.pt.toString() });
          continue;
        }
        const issue = j.target === 'sr'
          ? srTermsIssue(await d.srTerms(j, amount), amount)
          : termsIssue(await d.vaultTerms(j, amount), amount, j.quotedRateBps, d.nowSecs());
        if (issue && !(issue === 'rate' && opts.acceptLowerRate)) {
          j = save({ termsIssue: issue });
          break;
        }
        j = save({ stage: 'depositing', termsIssue: null, depositUnits: amount.toString() });
        continue;
      }

      if (j.stage === 'depositing' && j.target === 'buyPt') {
        // -- Buy PT: one router transaction (wrap + swap inside), floor 1% under the live quote --
        if (j.actionStartedAt && j.actionBefore != null) {
          const now = await d.balance(j, j.pt!);
          if (now > BigInt(j.actionBefore)) {
            j = save({ stage: 'complete', outUnits: (now - BigInt(j.actionBefore)).toString() });
            continue;
          }
        }
        const usdc = depositAmount(BigInt(j.depositUnits ?? '0'), await d.balance(j, j.usdc));
        if (usdc <= 0n) {
          j = save({ error: 'None of the bridged USDC is left in this wallet to spend.' });
          break;
        }
        const issue = await actionIssue(d, j, usdc, opts.acceptLowerRate === true);
        if (issue) {
          j = save({ stage: 'review', termsIssue: issue, actionStartedAt: null, actionBefore: null });
          break;
        }
        const quoted = await d.buyPtQuote(j, usdc);
        const before = await d.balance(j, j.pt!);
        j = save({ actionStartedAt: Date.now(), actionBefore: before.toString(), depositUnits: usdc.toString() });
        const hash = await d.buyPt(j!, usdc, (quoted * 99n) / 100n);
        const after = await d.balance(j!, j!.pt!).catch(() => before);
        j = save({ stage: 'complete', depositHash: hash, outUnits: (after > before ? after - before : quoted).toString() });
        continue;
      }

      if (j.stage === 'depositing' && WRAPS_FIRST.includes(j.target ?? 'vault')) {
        // -- Step 1 of 2: wrap the USDC into SR (only what the next step needs) --
        if (j.srUnits == null) {
          const planned = BigInt(j.depositUnits ?? '0');
          // A wrap that was started before may already have gone through.
          if (j.depositStartedAt && j.depositBalanceBefore != null && j.wrapSrBefore != null) {
            const now = await d.balance(j, j.usdc);
            if (balanceShowsDeposited(BigInt(j.depositBalanceBefore), now, planned)) {
              const got = (await d.balance(j, j.sr)) - BigInt(j.wrapSrBefore);
              j = save({ srUnits: (got > 0n ? got : 0n).toString() });
              continue;
            }
          }
          if (d.nowSecs() >= j.maturity) {
            j = save({ stage: 'review', termsIssue: 'matured', depositStartedAt: null, depositBalanceBefore: null, wrapSrBefore: null });
            break;
          }
          if (j.target === 'mint' || j.target === 'buyYt') {
            // Re-check right before the first signature: nothing is wrapped for an action that
            // would not go through.
            const issue = await actionIssue(d, j, j.target === 'buyYt' ? arrivedUnits(j) : BigInt(j.depositUnits ?? '0'), opts.acceptLowerRate === true);
            if (issue) {
              j = save({ stage: 'review', termsIssue: issue, depositStartedAt: null, depositBalanceBefore: null, wrapSrBefore: null });
              break;
            }
          }
          const before = await d.balance(j, j.usdc);
          const amount = depositAmount(planned, before);
          if (amount <= 0n) {
            j = save({ error: 'None of the bridged USDC is left in this wallet to add.' });
            break;
          }
          const terms = await d.srTerms(j, amount);
          const issue = srTermsIssue(terms, amount);
          if (issue || !terms) {
            j = save({ stage: 'review', termsIssue: issue ?? 'unavailable', depositStartedAt: null, depositBalanceBefore: null, wrapSrBefore: null });
            break;
          }
          const srBefore = await d.balance(j, j.sr);
          j = save({
            depositStartedAt: Date.now(),
            depositBalanceBefore: before.toString(),
            depositUnits: amount.toString(),
            wrapSrBefore: srBefore.toString(),
          });
          const hash = await d.wrap(j!, amount, terms.minShares);
          const got = (await d.balance(j!, j!.sr).catch(() => srBefore)) - srBefore;
          j = save({ wrapHash: hash, srUnits: (got > 0n ? got : terms.previewShares).toString() });
          continue;
        }

        if (j.target === 'mint' || j.target === 'buyYt') {
          // -- Step 2 of 2: split the SR into PT + YT (mint), or buy YT with it --
          const outToken = j.target === 'mint' ? j.pt! : j.yieldEngine!;
          if (j.actionStartedAt && j.actionBefore != null) {
            const now = await d.balance(j, outToken);
            if (now > BigInt(j.actionBefore)) {
              j = save({ stage: 'complete', outUnits: (now - BigInt(j.actionBefore)).toString() });
              continue;
            }
          }
          if (d.nowSecs() >= j.maturity) {
            // Wrapped, but the series matured before the second step: the SR stays, still earning.
            j = save({ stage: 'kept', error: null });
            break;
          }
          const sr = depositAmount(BigInt(j.srUnits), await d.balance(j, j.sr));
          if (sr <= 0n) {
            j = save({ error: 'Your wallet no longer holds the SR from this journey.' });
            break;
          }
          let face = 0n;
          if (j.target === 'mint') {
            const paused = await d.mintPaused(j);
            if (paused !== false) {
              j = save({ error: paused ? 'Minting is paused right now. Your SR is safe in your wallet; try again later.' : 'The yield engine could not be read. Try again in a moment.' });
              break;
            }
          } else {
            face = await d.ytFaceFor(j, sr);
            if (face <= 0n) {
              j = save({ error: 'The market cannot fill a YT buy right now. Your SR is safe in your wallet; try again shortly.' });
              break;
            }
            if (!opts.acceptLowerRate && priceWorse(face, BigInt(j.quotedPayout), BigInt(j.quotedFor ?? '0'), arrivedUnits(j))) {
              j = save({ error: 'PRICE:YT now costs more than 2% above what you reviewed. Buy at the new price, or keep the SR in your wallet.' });
              break;
            }
          }
          const before = await d.balance(j, outToken);
          const srBefore = await d.balance(j, j.sr);
          j = save({ actionStartedAt: Date.now(), actionBefore: before.toString() });
          const hash = j!.target === 'mint' ? await d.mintPy(j!, sr) : await d.buyYt(j!, face, sr);
          const after = await d.balance(j!, outToken).catch(() => before);
          // The buy refunds what it did not spend; say how much of this journey's SR that was.
          const spent = srBefore - (await d.balance(j!, j!.sr).catch(() => srBefore - sr));
          const left = j!.target === 'buyYt' && spent < sr ? sr - (spent > 0n ? spent : 0n) : 0n;
          j = save({ stage: 'complete', depositHash: hash, outUnits: (after > before ? after - before : face).toString(), srLeftUnits: left.toString() });
          continue;
        }

        // -- Liquidity, step 2 of 2: add PT + SR to the pool --
        // An add that was started before may already have gone through.
        if (j.lpStartedAt && j.lpSharesBefore != null) {
          const now = await d.lpShares(j);
          if (now > BigInt(j.lpSharesBefore)) {
            j = save({ stage: 'complete', lpShares: (now - BigInt(j.lpSharesBefore)).toString() });
            continue;
          }
        }
        if (d.nowSecs() >= j.maturity) {
          // Wrapped, but the pool closed before the add: the SR stays in the wallet, still earning.
          j = save({ stage: 'kept', error: null });
          break;
        }
        const [ptHeld, srHeld] = await Promise.all([d.balance(j, j.pt!), d.balance(j, j.sr)]);
        const pt = depositAmount(BigInt(j.lpPtUnits ?? '0'), ptHeld);
        const sr = depositAmount(BigInt(j.srUnits), srHeld);
        if (pt <= 0n || sr <= 0n) {
          j = save({ error: pt <= 0n ? 'Your wallet no longer holds the PT to pair.' : 'Your wallet no longer holds the SR to pair.' });
          break;
        }
        const pool = await d.lpTerms(j, 1n);
        if (!pool || pool.totalShares <= 0n || pool.ptReserve <= 0n || pool.srReserve <= 0n) {
          j = save({ error: 'The pool could not be read. Try again in a moment.' });
          break;
        }
        if (pool.paused) {
          j = save({ error: 'The pool is paused right now. Your PT and SR are safe in your wallet; try again later.' });
          break;
        }
        const floor = lpAddFloor(pt, sr, pool);
        if (floor <= 0n) {
          j = save({ error: 'This amount is too small to add to the pool.' });
          break;
        }
        const sharesBefore = await d.lpShares(j);
        j = save({ lpStartedAt: Date.now(), lpSharesBefore: sharesBefore.toString() });
        const hash = await d.addLiquidity(j!, pt, sr, floor);
        const after = await d.lpShares(j!).catch(() => sharesBefore);
        j = save({ stage: 'complete', depositHash: hash, lpShares: (after > sharesBefore ? after - sharesBefore : floor).toString() });
        continue;
      }

      if (j.stage === 'depositing') {
        let amount = BigInt(j.depositUnits ?? j.receivedUnits ?? '0');
        // A deposit that was started before may already have gone through.
        if (j.depositStartedAt && j.depositBalanceBefore !== null) {
          const now = await d.balance(j, j.usdc);
          if (balanceShowsDeposited(BigInt(j.depositBalanceBefore), now, amount)) {
            j = save({ stage: 'complete' });
            continue;
          }
        }
        const before = await d.balance(j, j.usdc);
        amount = depositAmount(amount, before);
        if (amount <= 0n) {
          j = save({ error: 'None of the bridged USDC is left in this wallet to deposit.' });
          break;
        }
        j = save({
          depositStartedAt: Date.now(),
          depositBalanceBefore: before.toString(),
          depositUnits: amount.toString(),
        });
        let hash: string;
        if (j!.target === 'sr') {
          const terms = await d.srTerms(j!, amount);
          const issue = srTermsIssue(terms, amount);
          if (issue || !terms) {
            j = save({ stage: 'review', termsIssue: issue ?? 'unavailable', depositStartedAt: null, depositBalanceBefore: null });
            break;
          }
          hash = await d.wrap(j!, amount, terms.minShares);
        } else {
          hash = await d.deposit(j!, amount);
        }
        j = save({ stage: 'complete', depositHash: hash });
        continue;
      }
      break;
    }
  } catch (e) {
    j = save({ error: e instanceof Error ? e.message : 'The journey could not continue.' });
  } finally {
    setRunning(id, false);
  }
  return j;
};

/**
 * Can `amount` (USDC, 7-decimal) still go into a mint or market buy on the terms the user saw?
 * The series must not have matured; SR (mint, buyYt) or the router (buyPt) must be open; and a
 * market buy must not fill more than 2% worse than reviewed, unless the user accepted that.
 */
async function actionIssue(d: JourneyDeps, j: BridgeJourney, amount: bigint, acceptPrice: boolean) {
  if (d.nowSecs() >= j.maturity) return 'matured' as const;
  // Both buys trade on the market, and both wrap into SR first (the PT buy inside the router).
  if (j.target === 'buyPt' || j.target === 'buyYt') {
    const marketPaused = await d.marketPaused(j);
    if (marketPaused === null) return 'unavailable' as const;
    if (marketPaused) return 'paused' as const;
  }
  if (j.target === 'buyPt') {
    const paused = await d.routerPaused(j);
    if (paused === null) return 'unavailable' as const;
    if (paused) return 'paused' as const;
    const sr = srTermsIssue(await d.srTerms(j, amount), amount);
    if (sr) return sr;
    const q = await d.buyPtQuote(j, amount);
    if (q <= 0n) return 'unavailable' as const;
    if (!acceptPrice && priceWorse(q, BigInt(j.quotedPayout), BigInt(j.quotedFor ?? '0'), amount)) return 'price' as const;
    return null;
  }
  const terms = await d.srTerms(j, amount);
  const srIssue = srTermsIssue(terms, amount);
  if (srIssue || !terms) return srIssue ?? ('unavailable' as const);
  if (j.target === 'mint') {
    // The mint delivers PT, a classic asset: without its trustline `mint_py` would fail after the
    // wrap. A balance read fails exactly when the trustline is missing.
    if (!(await d.balance(j, j.pt!).then(() => true, () => false))) return 'pt' as const;
    const paused = await d.mintPaused(j);
    if (paused === null) return 'unavailable' as const;
    return paused ? ('paused' as const) : null;
  }
  // buyYt: buying YT mints PT + YT through the yield engine, so it must be open too.
  const ytPaused = await d.mintPaused(j);
  if (ytPaused === null) return 'unavailable' as const;
  if (ytPaused) return 'paused' as const;
  // What the SR this USDC wraps into buys now, against what was reviewed.
  const face = await d.ytFaceFor(j, terms.previewShares);
  if (face <= 0n) return 'unavailable' as const;
  if (!acceptPrice && priceWorse(face, BigInt(j.quotedPayout), BigInt(j.quotedFor ?? '0'), amount)) return 'price' as const;
  return null;
}

// ── User decisions ──────────────────────────────────────────────────────────────────────────────

/** The receive failed but the USDC is already in the wallet (e.g. received on another device). */
export const markReceived = (id: string) => {
  const j = journeyStore.get(id);
  if (!j || j.stage !== 'receiving') return;
  journeyStore.update(id, { stage: afterReceive(j), receivedUnits: j.expectedUnits, error: null });
};

/** Keep the bridged USDC in the wallet and close the journey. */
export const keepInWallet = (id: string) => journeyStore.update(id, { stage: 'kept', error: null, termsIssue: null });

/** Switch a stopped journey to another maturity; the next advance re-checks its terms. */
export const switchMaturity = (id: string, series: SeriesConfig, quotedRateBps: number, quotedPayout: bigint) => {
  if (!series.contracts?.vault) return;
  journeyStore.update(id, {
    seriesId: series.id,
    seriesName: series.name,
    vault: series.contracts.vault,
    sr: series.contracts.sr,
    usdc: series.contracts.usdc,
    maturity: series.expiry,
    quotedRateBps,
    quotedPayout: quotedPayout.toString(),
    termsIssue: null,
    error: null,
  });
};
