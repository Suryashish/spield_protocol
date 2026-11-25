import {
  cctpMessageNonce,
  findCctpSource,
  getAttestation,
  getCctpConfig,
  mintAndForward,
  stellarNonceUsed,
  type CircleAttestation,
  type SourceTxStatus,
} from './cctp';
import { getSourceBurnStatus } from './cctpSolana';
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
  isUstryTarget,
} from './bridgeJourney';
import { minFaceFor, tokensFor } from './ustry';
import {
  BUSY_TEXT,
  defaultUstryDeps,
  isTerminalFailure,
  planUstryEntry,
  resolveSubmitted,
  reviewedOf,
  swapIssue,
  UNCLEAR,
  ustryActionIssue,
  ustryJourneyBusy,
  ustryLpAddFloor,
  USTRY_TRADE_MIN_BPS,
  USTRY_YT_SLIPPAGE_BPS,
  type UstryDeps,
  type UstrySwapQuote,
  type UstryTerms,
} from './ustryJourney';
import { USTRY_ACTION_SETTLE_MS, USTRY_SWAP_SETTLE_MS } from './withdrawJourney';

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
  /** Circle's attestation for the burn (long-polling). Must stop when `signal` aborts. */
  attest: (j: BridgeJourney, signal?: AbortSignal) => Promise<JourneyAttestation>;
  /**
   * What the source chain says about the burn `j.id` (see `SourceTxStatus`). `failed` (reverted)
   * and `dropped` (never mined) end the journey in `failed`; anything else keeps waiting for
   * Circle. Optional: without it the attestation is awaited as before. Must not throw.
   */
  sourceBurnStatus?: (j: BridgeJourney) => Promise<SourceTxStatus>;
  /** How often the source burn is re-checked while Circle has not attested (default 30 s). */
  sourceBurnPollMs?: number;
  /**
   * Has Circle's Stellar MessageTransmitter already used `nonce` (the message was received)?
   * Optional; must throw when it cannot read, never answer `false` on a failed read.
   */
  stellarNonceUsed?: (j: BridgeJourney, nonce: `0x${string}`) => Promise<boolean>;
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
  /** For `target: 'ustry*'`: the USTRY series / market / swap operations (default: the chain). */
  ustry?: UstryDeps;
};

const toBig = (v: unknown): bigint => {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
  throw new Error('Unexpected contract value.');
};

const sourceOf = (j: BridgeJourney) => {
  const config = getCctpConfig(j.environment);
  // Any known source, even one this build no longer offers for new transfers (Solana without an
  // RPC): finishing a transfer only needs Circle's domain.
  const source = findCctpSource(j.environment, j.sourceChainShort);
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
  attest: async (j, signal) => {
    const { config, source } = sourceOf(j);
    return (await getAttestation(config, source, j.id, signal)) as JourneyAttestation;
  },
  sourceBurnStatus: async (j) => {
    const source = findCctpSource(j.environment, j.sourceChainShort);
    return source ? getSourceBurnStatus(source, j.id, j.startedAt) : 'unknown';
  },
  stellarNonceUsed: (j, nonce) => stellarNonceUsed(getCctpConfig(j.environment), nonce),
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

const BURN_STATUS_POLL_MS = 30_000;

const burnFailedText = (j: BridgeJourney, status: 'failed' | 'dropped'): string =>
  status === 'failed'
    ? `The send on ${j.sourceChainName} did not go through (it reverted), so nothing left your wallet there and nothing will arrive on Stellar. You can start again.`
    : `The send on ${j.sourceChainName} was never confirmed (dropped, or replaced by another transaction), so nothing left your wallet with it. If your wallet shows it was sped up and completed under a new hash, finish that one from the Bridge page with "Resume a transfer by its burn transaction hash".`;

/**
 * Wait for Circle's attestation, unless the source chain says the burn did not happen. The burn is
 * checked first and then every `sourceBurnPollMs` while Circle has not attested; `failed` or
 * `dropped` stops the wait (and Circle's polling). `success` stops the checks; `pending` and
 * `unknown` keep waiting. Without `sourceBurnStatus`, this is just `attest`.
 */
async function attestUnlessBurnFailed(
  j: BridgeJourney,
  d: JourneyDeps,
): Promise<{ kind: 'attested'; attestation: JourneyAttestation } | { kind: 'failed'; status: 'failed' | 'dropped' }> {
  const status = d.sourceBurnStatus;
  if (!status) return { kind: 'attested', attestation: await d.attest(j) };
  const check = () => status(j).catch((): SourceTxStatus => 'unknown');
  const first = await check();
  if (first === 'failed' || first === 'dropped') return { kind: 'failed', status: first };
  if (first === 'success') return { kind: 'attested', attestation: await d.attest(j) };

  const controller = new AbortController();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const pause = (ms: number) => new Promise<void>((resolve) => {
    if (controller.signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      timers.delete(timer);
      resolve();
    }, ms);
    timers.add(timer);
    controller.signal.addEventListener('abort', () => {
      clearTimeout(timer);
      timers.delete(timer);
      resolve();
    }, { once: true });
  });
  const attested = d.attest(j, controller.signal)
    .then((attestation) => ({ kind: 'attested' as const, attestation }));
  // Settles on a failed / dropped burn; otherwise it stops checking and defers to Circle.
  const watcher = (async (): Promise<'failed' | 'dropped' | null> => {
    for (;;) {
      await pause(d.sourceBurnPollMs ?? BURN_STATUS_POLL_MS);
      if (controller.signal.aborted) return null;
      const s = await check();
      if (s === 'failed' || s === 'dropped') return s;
      if (s === 'success') return null;
    }
  })();
  type Outcome = { kind: 'attested'; attestation: JourneyAttestation } | { kind: 'failed'; status: 'failed' | 'dropped' };
  const failedBurn: Promise<Outcome> = watcher.then((s): Outcome | Promise<Outcome> =>
    (s ? { kind: 'failed', status: s } : attested));
  // Whichever side loses settles later; it must not surface as an unhandled rejection.
  attested.catch(() => undefined);
  failedBurn.catch(() => undefined);
  try {
    return await Promise.race([attested, failedBurn]);
  } finally {
    controller.abort();
  }
}

const messageNonceOf = (att: JourneyAttestation): `0x${string}` | null => {
  try {
    return cctpMessageNonce(att.message);
  } catch {
    return null;
  }
};

/** The nonce check, where available. A failed read counts as "not known used": the mint is still safe. */
const nonceUsed = async (d: JourneyDeps, j: BridgeJourney, nonce: `0x${string}`): Promise<boolean> =>
  d.stellarNonceUsed ? d.stellarNonceUsed(j, nonce).catch(() => false) : false;

/** What a receive that already happened delivered: the balance rise since the snapshot, else the expectation. */
const receivedSince = async (d: JourneyDeps, j: BridgeJourney, expected: bigint, ceiling: bigint): Promise<bigint> => {
  if (j.mintBalanceBefore == null) return expected;
  const now = await d.balance(j, receiveContract(j)).catch(() => null);
  if (now === null) return expected;
  const delta = now - BigInt(j.mintBalanceBefore);
  return delta > 0n ? (delta < ceiling ? delta : ceiling) : expected;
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
        const outcome = await attestUnlessBurnFailed(j, d);
        if (outcome.kind === 'failed') {
          j = save({ stage: 'failed', error: burnFailedText(j, outcome.status) });
          break;
        }
        attestation = outcome.attestation;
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
        if (isUstryTarget(j.target) && !j.mintStartedAt) {
          // The receive takes this journey's first balance snapshot: never while another USTRY
          // journey of the same wallet is moving funds, so their funds are never confused.
          const busy = ustryJourneyBusy(j.id, j.recipient, j.environment);
          if (busy) {
            j = save({ error: BUSY_TEXT(busy) });
            break;
          }
        }
        attestation ??= await d.attest(j);
        // Already received (this app on another device, a relayer, or a mint whose result was
        // lost): Circle's MessageTransmitter says so, and a second mint is never attempted.
        const nonce = messageNonceOf(attestation);
        if (nonce && (await nonceUsed(d, j, nonce))) {
          j = save({ stage: afterReceive(j), receivedUnits: (await receivedSince(d, j, expected, ceiling)).toString(), error: null });
          continue;
        }
        const before = await d.balance(j, receiveContract(j));
        j = save({ mintStartedAt: Date.now(), mintBalanceBefore: before.toString() });
        let hash: string;
        try {
          hash = await d.mint(j!, attestation);
        } catch (e) {
          // The mint may have landed even though the wallet / RPC reported an error.
          if (nonce && (await nonceUsed(d, j!, nonce))) {
            j = save({ stage: afterReceive(j!), receivedUnits: (await receivedSince(d, j!, expected, ceiling)).toString(), error: null });
            continue;
          }
          throw e;
        }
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

      if (isUstryTarget(j.target) && (j.stage === 'review' || j.stage === 'swapping' || j.stage === 'depositing')) {
        const step = await ustryDepositStep(j, d, opts, save);
        j = step.j;
        if (step.stop) break;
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

// ── USTRY targets ───────────────────────────────────────────────────────────────────────────────

type Step = { j: BridgeJourney | undefined; stop: boolean };
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const clampTo = (v: bigint, max: bigint) => (v < 0n ? 0n : v > max ? max : v);
const NO_SWAP_MARKERS = { swapStartedAt: null, swapSubmittedAt: null, swapUsdcBefore: null, swapUstryBefore: null, swapHash: null } as const;
const NO_ACTION_MARKERS = { actionStartedAt: null, actionBefore: null, actionSignedAt: null, actionUstryBefore: null, actionHash: null } as const;

/**
 * One step of a USTRY deposit journey (`review` → `swapping` → `depositing` → `complete`).
 *
 * - `review`, before the swap: the whole entry plan is checked with the USDC in hand
 *   (`planUstryEntry`); any issue stops here and the USDC stays in the wallet. After the swap
 *   (`ustryUnits` set) `review` only hands back to `depositing`, which re-checks with the USTRY.
 * - `swapping`: re-planned right before the signature, then one NAV-bounded DEX swap of only this
 *   journey's USDC. Resume: a USDC drop of the swapped amount since the snapshot means it happened
 *   (never swapped twice); a swap submitted under 3 minutes ago that has not shown yet pauses.
 * - `depositing`: the action, re-checked right before the signature with only this journey's
 *   USTRY. Any issue goes back to `review` with the USTRY in the wallet; maturity keeps it
 *   (`kept`). Resume: the delivered token (receipts / PT / YT / LP shares) rising means it
 *   happened; a transaction signed under 4 minutes ago that has not shown yet pauses.
 */
async function ustryDepositStep(
  j: BridgeJourney,
  d: JourneyDeps,
  opts: AdvanceOptions,
  save: (patch: Partial<BridgeJourney>) => BridgeJourney | undefined,
): Promise<Step> {
  const u = d.ustry ?? defaultUstryDeps;
  const stop = (patch: Partial<BridgeJourney>): Step => ({ j: save(patch), stop: true });
  const next = (patch: Partial<BridgeJourney>): Step => ({ j: save(patch), stop: false });
  const c = j.ustry;
  if (!c) return stop({ error: 'This journey has no USTRY series to act on.' });
  const target = j.target!;
  const accept = opts.acceptLowerRate === true;
  const nowMs = () => d.nowSecs() * 1000;
  const reviewed = reviewedOf(j);
  const arrived = arrivedUnits(j);
  const lpPlanned = BigInt(j.lpPtUnits ?? '0');
  // What of a balance can be this journey's: everything above the snapshot taken before its funds
  // arrived. The wallet's own USDC / USTRY (below the snapshot) is never spent, even if the
  // journey's own funds were moved away meanwhile.
  const above = (held: bigint, before: string | null | undefined) =>
    before != null && /^\d+$/.test(before) ? (held > BigInt(before) ? held - BigInt(before) : 0n) : held;
  const journeyUsdc = async () => above(await d.balance(j, j.usdc), j.mintBalanceBefore);

  if (j.stage === 'review') {
    // After the swap the decision is taken with the USTRY in hand, by the action step itself.
    if (j.ustryUnits != null) return next({ stage: 'depositing', termsIssue: null, termsDetail: null });
    const usdc = depositAmount(arrived, await journeyUsdc());
    if (usdc <= 0n) return stop({ termsIssue: 'gone', termsDetail: 'None of the bridged USDC is left in this wallet to swap.' });
    const plan = await planUstryEntry(u, j, target, usdc, {
      nowSecs: d.nowSecs(),
      reviewed,
      acceptPrice: accept,
      lpPtUnits: lpPlanned,
      ptHeld: target === 'ustryLp' ? await d.balance(j, c.pt) : undefined,
      acceptLessPt: accept,
    });
    if (plan.issue !== null) return stop({ termsIssue: plan.issue, termsDetail: plan.detail ?? null });
    return next({
      stage: 'swapping',
      termsIssue: null,
      termsDetail: null,
      depositUnits: plan.swapIn.toString(),
      ...(plan.lpPt !== undefined ? { lpPtUnits: plan.lpPt.toString() } : {}),
    });
  }

  if (j.stage === 'swapping') {
    const planned = BigInt(j.depositUnits ?? '0');
    // A swap started before (tab closed mid-signature) may already have gone through: its hash decides.
    if (j.swapStartedAt && j.swapUsdcBefore != null && j.swapUstryBefore != null) {
      const r = await resolveDepositSwap(j, d, u);
      if (r.kind === 'landed') return next(r.patch);
      if (r.kind === 'pending') return stop({ error: SWAP_PENDING });
      if (r.kind === 'unclear') return stop({ error: UNCLEAR(j.swapHash) });
    }
    const amount = depositAmount(planned, await journeyUsdc());
    if (amount <= 0n)
      return stop({ stage: 'review', termsIssue: 'gone', termsDetail: 'None of the bridged USDC is left in this wallet to swap.', ...NO_SWAP_MARKERS });
    // Re-check right before the first signature: nothing is swapped for an action that would not go through.
    const plan = await planUstryEntry(u, j, target, amount, {
      nowSecs: d.nowSecs(),
      reviewed,
      acceptPrice: accept,
      // A YT buy on a thin pool swaps less than arrived; its reviewed price covers all of it.
      priceBasis: target === 'ustryBuyYt' && planned > 0n ? (arrived * amount) / planned : amount,
      lpPtUnits: lpPlanned,
      ptHeld: target === 'ustryLp' ? await d.balance(j, c.pt) : undefined,
      acceptLessPt: accept,
    });
    if (plan.issue !== null)
      return stop({ stage: 'review', termsIssue: plan.issue, termsDetail: plan.detail ?? null, ...NO_SWAP_MARKERS });
    const usdcBefore = await d.balance(j, j.usdc);
    const ustryBefore = await d.balance(j, c.asset);
    // A fresh quote right before the signature: planning and the reads above take time, and a
    // quote is valid for 30 s. It must still deliver the plan's minimum.
    let quote: UstrySwapQuote;
    try {
      quote = await u.quoteSwap(j, 'buy', plan.swapIn, await u.nav(j).catch(() => null));
    } catch (e) {
      const s = swapIssue(e);
      return stop({ stage: 'review', termsIssue: s.issue, termsDetail: s.detail, ...NO_SWAP_MARKERS });
    }
    if (quote.output < plan.quote.minimum)
      return stop({ stage: 'review', termsIssue: 'route', termsDetail: 'The swap price moved since it was checked.', ...NO_SWAP_MARKERS });
    const marked = save({
      ...NO_SWAP_MARKERS,
      swapStartedAt: nowMs(),
      swapUsdcBefore: usdcBefore.toString(),
      swapUstryBefore: ustryBefore.toString(),
      swapInUnits: plan.swapIn.toString(),
      swapQuoteUnits: quote.output.toString(),
      swapMinUnits: quote.minimum.toString(),
      depositUnits: plan.swapIn.toString(),
      ...(plan.lpPt !== undefined ? { lpPtUnits: plan.lpPt.toString() } : {}),
    });
    if (!marked) return { j: marked, stop: true };
    let cur: BridgeJourney = marked;
    let submitted = false;
    let hash: string;
    try {
      hash = await u.swap(cur, quote, (h) => {
        submitted = true;
        // Saved BEFORE submission: a resume asks the network about exactly this transaction.
        cur = save({ swapSubmittedAt: nowMs(), swapHash: h }) ?? cur;
      });
    } catch (e) {
      // Only a failure after which it can never land clears the markers; anything else (a
      // network error after submission, a timeout) is resolved from the hash on resume.
      if (isTerminalFailure(e, submitted)) save({ ...NO_SWAP_MARKERS });
      throw e;
    }
    const outcome = await (u.txOutcome ?? defaultUstryDeps.txOutcome!)(cur, hash, 'swap').catch(() => null);
    const after = await d.balance(cur, c.asset).catch(() => ustryBefore);
    const delta = clampTo(after - ustryBefore, (quote.output * 10_100n) / 10_000n);
    const got = outcome?.status === 'SUCCESS' && outcome.received !== undefined ? outcome.received : delta > 0n ? delta : quote.minimum;
    return next({ stage: 'depositing', swapHash: hash, ustryUnits: got.toString() });
  }

  // ── depositing: the action, with this journey's USTRY ─────────────────────────────────────────
  const outToken = target === 'ustryWrap' ? c.receipt : target === 'ustryBuyYt' ? c.yt : target === 'ustryLp' ? null : c.pt;
  const readOut = () => (outToken ? d.balance(j, outToken) : u.lpPosition(j).then((p) => p.shares));
  const ustryUnits = BigInt(j.ustryUnits ?? '0');
  // An action started before may already have gone through: its hash decides.
  if (j.actionStartedAt && j.actionBefore != null) {
    const r = await resolveDepositAction(j, d, u);
    if (r.kind === 'landed') return next(r.patch);
    if (r.kind === 'pending') return stop({ error: ACTION_PENDING });
    if (r.kind === 'unclear') return stop({ error: UNCLEAR(j.actionHash) });
  }
  const back = (issue: BridgeJourney['termsIssue'], detail: string | null = null) =>
    stop({ stage: 'review', termsIssue: issue, termsDetail: detail, ...NO_ACTION_MARKERS });
  const ust = depositAmount(ustryUnits, above(await d.balance(j, c.asset), j.swapUstryBefore));
  if (ust <= 0n) return back('gone', 'None of the USTRY from this journey is left in this wallet.');
  if (d.nowSecs() >= c.expiry) {
    // Swapped, but the series matured before the action: the USTRY stays in the wallet.
    return stop({ stage: 'kept', error: null, termsIssue: null, ...NO_ACTION_MARKERS });
  }
  let terms: UstryTerms;
  try {
    terms = await u.terms(j);
  } catch (e) {
    return back('unavailable', errMsg(e));
  }
  // A plain wrap (series `deposit`) needs no NAV once the USTRY is in hand.
  const base = ustryActionIssue(target, terms, d.nowSecs());
  if (base === 'matured') return stop({ stage: 'kept', error: null, termsIssue: null, ...NO_ACTION_MARKERS });
  if (base) return back(base);
  // The USDC this USTRY came from, for the price guard (scaled if part of it left the wallet).
  const share = (usdc: bigint) => (ustryUnits > 0n ? (usdc * ust) / ustryUnits : usdc);
  const worse = (fresh: bigint, basis: bigint) =>
    !!reviewed && !accept && priceWorse(fresh, reviewed.out, reviewed.forUsdc, share(basis));

  let expectedOut: bigint;
  let act: (onSigned: (hash: string) => void) => Promise<string>;
  if (target === 'ustryWrap') {
    if (ust > terms.receiptRoom) return back('cap');
    expectedOut = ust;
    act = (onSigned) => u.deposit(j, ust, onSigned);
  } else if (target === 'ustryMint') {
    if (ust > terms.splitRoom) return back('cap');
    const minFace = minFaceFor(ust, terms.factor);
    if (minFace <= 0n) return back('unavailable', 'This amount is too small to mint.');
    expectedOut = minFace;
    act = (onSigned) => u.depositSplit(j, ust, minFace, onSigned);
  } else if (target === 'ustryBuyPt') {
    const pt = await u.buyPtOut(j, ust);
    if (pt <= 0n) return back('unavailable', 'The pool cannot fill a PT buy of this size right now.');
    if (worse(pt, BigInt(j.swapInUnits ?? j.depositUnits ?? '0'))) return back('price');
    const minPt = (pt * USTRY_TRADE_MIN_BPS) / 10_000n;
    expectedOut = minPt;
    act = (onSigned) => u.buyPt(j, ust, minPt, onSigned);
  } else if (target === 'ustryBuyYt') {
    const { face, cost } = await u.ytFace(j, (ust * 10_000n) / (10_000n + USTRY_YT_SLIPPAGE_BPS));
    if (face <= 0n || cost <= 0n) return back('unavailable', 'The pool cannot fill a YT buy right now.');
    if (tokensFor(face, terms.factor) > terms.splitRoom) return back('cap');
    if (worse(face, arrived)) return back('price');
    const ceiling = cost + (cost * USTRY_YT_SLIPPAGE_BPS) / 10_000n + 1n;
    const maxIn = ceiling < ust ? ceiling : ust;
    expectedOut = face;
    act = (onSigned) => u.buyYt(j, face, maxIn, onSigned);
  } else {
    // Liquidity: pair with the PT the wallet holds, never more than planned. The pool takes only
    // the proportional amount of each side; the rest stays in the wallet.
    const m = terms.market!;
    const ptHeld = await d.balance(j, c.pt);
    if (ptHeld <= 0n || (ptHeld < lpPlanned && !accept)) return back('pt');
    const pt = lpPlanned < ptHeld ? lpPlanned : ptHeld;
    if (pt <= 0n) return back('pt');
    const floor = ustryLpAddFloor(pt, ust, m);
    if (floor <= 0n) return back('unavailable', 'This amount is too small to add to the pool.');
    expectedOut = floor;
    act = (onSigned) => u.addLiquidity(j, pt, ust, floor, onSigned);
  }

  const outBefore = await readOut();
  const ustryBefore = await d.balance(j, c.asset);
  const marked = save({
    ...NO_ACTION_MARKERS,
    termsIssue: null,
    termsDetail: null,
    actionStartedAt: nowMs(),
    actionBefore: outBefore.toString(),
    actionUstryBefore: ustryBefore.toString(),
    actionInUnits: ust.toString(),
    actionExpectUnits: expectedOut.toString(),
  });
  if (!marked) return { j: marked, stop: true };
  let cur: BridgeJourney = marked;
  let signed = false;
  let hash: string;
  try {
    hash = await act((h) => {
      signed = true;
      // Saved BEFORE it is sent: a resume asks the network about exactly this transaction.
      cur = save({ actionSignedAt: nowMs(), actionHash: h }) ?? cur;
    });
  } catch (e) {
    // Only a failure after which it can never land clears the markers (rejected, failed
    // simulation, refused at submission, reverted). Anything else is resolved from the hash.
    if (isTerminalFailure(e, signed)) save({ ...NO_ACTION_MARKERS });
    throw e;
  }
  cur = save({ actionHash: hash }) ?? cur;
  const outcome = await (u.txOutcome ?? defaultUstryDeps.txOutcome!)(cur, hash, 'contract').catch(() => null);
  return next(await landedActionPatch(cur, d, u, outcome?.status === 'SUCCESS' ? outcome.value : undefined));
}

const SWAP_PENDING = 'The swap was sent and may still confirm. Your USDC is safe in your wallet; check again in a minute.';
const ACTION_PENDING = 'The transaction was sent and may still confirm. Your USTRY is safe in your wallet; check again in a minute.';

type Resolved = { kind: 'landed'; patch: Partial<BridgeJourney> } | { kind: 'notLanded' | 'pending' | 'unclear' };

/** Did this journey's DEX swap (started earlier) land? Decided from its hash (see `resolveSubmitted`). */
async function resolveDepositSwap(j: BridgeJourney, d: JourneyDeps, u: UstryDeps): Promise<Resolved> {
  const c = j.ustry!;
  const swapIn = BigInt(j.swapInUnits ?? j.depositUnits ?? '0');
  const r = await resolveSubmitted(u, j, {
    hash: j.swapHash,
    at: j.swapSubmittedAt,
    nowMs: d.nowSecs() * 1000,
    settleMs: USTRY_SWAP_SETTLE_MS,
    kind: 'swap',
    inputDropped: async () => BigInt(j.swapUsdcBefore ?? '0') - (await d.balance(j, j.usdc)) >= (swapIn * 99n) / 100n,
    outputRose: async () => (await d.balance(j, c.asset)) > BigInt(j.swapUstryBefore ?? '0'),
  });
  if (r.state !== 'landed') return { kind: r.state };
  let got = r.received;
  if (got === undefined) {
    // Landed, but the amount is not in the result we could read: the balance rise, capped at
    // what this swap could pay, so a concurrent payment is never counted as the journey's.
    const cap = (BigInt(j.swapQuoteUnits ?? '0') * 10_100n) / 10_000n;
    const delta = clampTo((await d.balance(j, c.asset)) - BigInt(j.swapUstryBefore ?? '0'), cap);
    got = delta > 0n ? delta : BigInt(j.swapMinUnits ?? '0');
  }
  return { kind: 'landed', patch: { stage: 'depositing', ustryUnits: got.toString(), termsIssue: null, termsDetail: null, error: null } };
}

const outTokenOf = (j: BridgeJourney) =>
  j.target === 'ustryWrap' ? j.ustry!.receipt : j.target === 'ustryBuyYt' ? j.ustry!.yt : j.target === 'ustryLp' ? null : j.ustry!.pt;
const readOutOf = (j: BridgeJourney, d: JourneyDeps, u: UstryDeps) => {
  const t = outTokenOf(j);
  return t ? d.balance(j, t) : u.lpPosition(j).then((p) => p.shares);
};

/**
 * The record of a landed action: what it delivered and how much of this journey's USTRY it took,
 * from the contract's return value where it has one, else bounded balance deltas.
 */
async function landedActionPatch(j: BridgeJourney, d: JourneyDeps, u: UstryDeps, value: unknown): Promise<Partial<BridgeJourney>> {
  const c = j.ustry!;
  const inU = BigInt(j.actionInUnits ?? j.ustryUnits ?? '0');
  const expect = BigInt(j.actionExpectUnits ?? '0');
  const v = typeof value === 'bigint' ? value : null;
  const outDelta = await readOutOf(j, d, u).then((n) => n - BigInt(j.actionBefore ?? '0')).catch(() => 0n);
  const spentDelta = j.actionUstryBefore != null
    ? await d.balance(j, c.asset).then((n) => BigInt(j.actionUstryBefore!) - n).catch(() => inU)
    : inU;
  let out: bigint;
  let spent = inU;
  if (j.target === 'ustryWrap') out = inU; // receipts one for one
  else if (j.target === 'ustryMint' || j.target === 'ustryBuyPt') out = v ?? (outDelta >= expect && outDelta > 0n ? outDelta : expect);
  else if (j.target === 'ustryBuyYt') {
    // Returns the USTRY paid; delivers at least the face asked for (slightly more if NAV rose).
    spent = v ?? clampTo(spentDelta, inU);
    out = outDelta >= expect && outDelta <= (expect * 101n) / 100n ? outDelta : expect;
  } else {
    out = v ?? (outDelta >= expect && outDelta > 0n ? outDelta : expect);
    spent = clampTo(spentDelta, inU);
  }
  spent = clampTo(spent, inU);
  return {
    stage: 'complete',
    depositHash: j.actionHash ?? null,
    outUnits: out.toString(),
    ustryLeftUnits: (inU - spent).toString(),
    termsIssue: null,
    termsDetail: null,
    error: null,
  };
}

/** Did this journey's action (started earlier) land? Decided from its hash. */
async function resolveDepositAction(j: BridgeJourney, d: JourneyDeps, u: UstryDeps): Promise<Resolved> {
  const c = j.ustry!;
  const r = await resolveSubmitted(u, j, {
    hash: j.actionHash,
    at: j.actionSignedAt,
    nowMs: d.nowSecs() * 1000,
    settleMs: USTRY_ACTION_SETTLE_MS,
    kind: 'contract',
    inputDropped: async () => j.actionUstryBefore != null && (await d.balance(j, c.asset)) < BigInt(j.actionUstryBefore),
    outputRose: async () => (await readOutOf(j, d, u)) > BigInt(j.actionBefore ?? '0'),
  });
  if (r.state !== 'landed') return { kind: r.state };
  return { kind: 'landed', patch: await landedActionPatch(j, d, u, r.value) };
}

/** A USTRY deposit with a sent transaction whose fate is not recorded yet. */
const ustryUnresolved = (j: BridgeJourney) =>
  (!!j.swapHash && j.ustryUnits == null) || (!!j.actionHash && j.stage !== 'complete');

/**
 * **Keep, after checking** (USTRY targets): resolve any transaction this journey sent first, so
 * the record says what the wallet really holds. A swap that landed is recorded (the journey is
 * then kept as USTRY); an action that landed completes the journey instead; one that is still
 * pending (or unclear) refuses, with the reason in `error`. Other journeys: `keepInWallet`.
 */
export const keepInWalletChecked = async (id: string, opts: { deps?: JourneyDeps } = {}): Promise<BridgeJourney | undefined> => {
  let j = journeyStore.get(id);
  if (!j || !isOpen(j)) return j;
  if (!isUstryTarget(j.target) || !ustryUnresolved(j)) return keepInWallet(id);
  if (running.has(id)) return j;
  const d = opts.deps ?? defaultDeps;
  const u = d.ustry ?? defaultUstryDeps;
  setRunning(id, true);
  try {
    if (j.swapHash && j.ustryUnits == null) {
      const r = await resolveDepositSwap(j, d, u);
      if (r.kind === 'pending') return journeyStore.update(id, { error: SWAP_PENDING });
      if (r.kind === 'unclear') return journeyStore.update(id, { error: UNCLEAR(j.swapHash) });
      j = journeyStore.update(id, r.kind === 'landed' ? { ustryUnits: r.patch.ustryUnits } : { ...NO_SWAP_MARKERS }) ?? j;
    }
    if (j.actionHash && j.stage !== 'complete') {
      const r = await resolveDepositAction(j, d, u);
      if (r.kind === 'landed') return journeyStore.update(id, r.patch);
      if (r.kind === 'pending') return journeyStore.update(id, { error: ACTION_PENDING });
      if (r.kind === 'unclear') return journeyStore.update(id, { error: UNCLEAR(j.actionHash) });
      journeyStore.update(id, { ...NO_ACTION_MARKERS });
    }
    return keepInWallet(id);
  } catch (e) {
    return journeyStore.update(id, { error: errMsg(e) });
  } finally {
    setRunning(id, false);
  }
};

// ── User decisions ──────────────────────────────────────────────────────────────────────────────

/** The receive failed but the USDC is already in the wallet (e.g. received on another device). */
export const markReceived = (id: string) => {
  const j = journeyStore.get(id);
  if (!j || j.stage !== 'receiving') return;
  journeyStore.update(id, { stage: afterReceive(j), receivedUnits: j.expectedUnits, error: null });
};

/**
 * Keep the bridged USDC in the wallet and close the journey. A USTRY journey with a transaction
 * sent but not yet resolved is not closed here (the record could misstate what the wallet holds):
 * use `keepInWalletChecked`, which resolves it first.
 */
export const keepInWallet = (id: string) => {
  const j = journeyStore.get(id);
  if (j && isUstryTarget(j.target) && ustryUnresolved(j)) return undefined;
  return journeyStore.update(id, { stage: 'kept', error: null, termsIssue: null });
};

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
