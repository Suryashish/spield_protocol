import { Address, Networks, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { getActiveSeriesId, NETWORK, NETWORK_KEY } from './config';
import type { SeriesConfig, UstryContractSet } from './series';
import { addr, i128, readContract, writeContract } from './soroban';
import { ustryErrorResolver } from './ustry-errors';
const u32 = (n: number) => nativeToScVal(n, { type: 'u32' });

export const FACTOR_SCALE = 1_000_000_000_000_000_000n;
export type Observation = { price: bigint; timestamp: bigint };
export type UstryState = {
  high_water: bigint;
  factor: bigint;
  /** v1 only. v2 folds by timestamp and has no cursor. */
  cursor?: number;
  last_observation: Observation;
  finalized: boolean;
  receipts: bigint;
  face: bigint;
  backing: bigint;
  total_yt: bigint;
};
export type Holding = { receipt: bigint; pt: bigint; yt: bigint; factor: bigint; accrued: bigint };
export type UstrySnapshot = {
  state: UstryState;
  holding: Holding;
  custody: bigint;
  paused: boolean;
  latest: Observation;
  history: Observation[];
  navAvailable: boolean;
  settledOnChain: boolean;
  syncError: string | null;
  readAt: number;
  version: 1 | 2;
  /** Whether a split would be accepted right now (v2: the contract's own answer). */
  entryOpen: boolean;
  /** Whether the newest folded NAV is inside the series' freshness limit. */
  fresh: boolean;
  /** Whether `finalize` would succeed now. */
  finalizable: boolean;
  /** v2: the series' stored state already includes every NAV print the feed has published.
   *  When false, `state` (a simulated fold) is ahead of what a claim would pay on chain, so the
   *  claim flow submits a permissionless `sync` first. Always true for Series 1. */
  synced: boolean;
  /** v2: a `sync()` would change what a claim or YT transfer pays, because the folded factor
   *  differs from the stored one. False when only the last observation moved (nothing to gain
   *  from a second signature). Always false for Series 1. */
  syncChangesPayout: boolean;
  /** Whether exits (combine, claim, YT transfer) need a fresh NAV. True only for Series 1. */
  exitsNeedNav: boolean;
  /** v2 0.4.0+: the receipt cap, a ceiling on unsplit receipts. Older series and Series 1: one
   *  ceiling on receipts + backing for every entry (see `splitCap`). Token units. */
  cap: bigint;
  /** v2 0.4.0+: the split cap, a ceiling on backing (the USTRY behind PT and YT) that gates
   *  `split`, `deposit_split` and market YT buys. `null` means an older single-cap series, where
   *  `cap` bounds receipts + backing for every entry. Token units. */
  splitCap: bigint | null;
  /** Series 1 only: maturity can never settle, so PT/YT exits, claims and YT transfers will
   *  fail for good. Unsplit receipts are unaffected. Always false for v2. */
  cannotSettle: boolean;
};
/** Series 1's oracle accepts a sample only if it is at most this old when published. */
const V1_PUBLISH_WINDOW_SECS = 300;
export type V2Status = {
  state: UstryState;
  oracle_ok: boolean;
  fresh: boolean;
  entry_open: boolean;
  boundary_seen: boolean;
  finalizable: boolean;
  synced: boolean;
};
/** SEP-40 `Asset::Stellar(address)`, the key both RedStone and spield-ustry-nav use. */
const sep40Asset = (contract: string) =>
  xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Stellar'), new Address(contract).toScVal()]);
export function capUnits(c: UstryContractSet): bigint {
  if (c.version === 2) return BigInt(c.cap ?? '0');
  return BigInt(c.capUstry ?? 0) * 10_000_000n;
}
/** The two kinds of entry the series caps differently. `deposit` mints receipts; `split` mints
 *  PT and YT (`split`, `deposit_split`, and market YT buys, which mint through `deposit_split`). */
export type CapKind = 'deposit' | 'split';
/** How much USTRY more `kind` can take in right now, never below zero. Series with a split cap
 *  check receipts against `cap` and backing against `splitCap`. Older series have one cap over
 *  receipts + backing, which every entry shares. The contract rejects an amount above this with
 *  error #15 (`Cap`). */
export function capRoom(
  kind: CapKind,
  data: Pick<UstrySnapshot, 'state' | 'cap' | 'splitCap'>,
): bigint {
  const { receipts, backing } = data.state;
  const room =
    data.splitCap === null
      ? data.cap - receipts - backing
      : kind === 'deposit'
        ? data.cap - receipts
        : data.splitCap - backing;
  return room > 0n ? room : 0n;
}
/** A missing-function simulation error: the series was built before `split_cap` existed. */
const isMissingView = (e: unknown) =>
  /WasmVm, MissingValue|invoking unknown export|non-existent contract function/i.test(e instanceof Error ? e.message : String(e));
/** The series' split cap, or `null` for an older series without the view. Any other failure
 *  (RPC down, bad response) throws, so it is never mistaken for an older series. */
export async function readSplitCap(c: Pick<UstryContractSet, 'series'>): Promise<bigint | null> {
  try {
    return BigInt(await readContract<bigint>(c.series, 'split_cap'));
  } catch (e) {
    if (isMissingView(e)) return null;
    throw e;
  }
}
export function quantity(value: string): bigint {
  if (!/^\d+(\.\d{1,7})?$/.test(value))
    throw new Error('Enter a positive amount with at most 7 decimals.');
  const [whole, fraction = ''] = value.split('.');
  const n = BigInt(whole) * 10_000_000n + BigInt((fraction + '0000000').slice(0, 7));
  if (n <= 0n || n > (1n << 127n) - 1n) throw new Error('Amount outside supported range.');
  return n;
}
export function units(value: bigint, decimals = 7): string {
  const sign = value < 0n ? '-' : '';
  const n = value < 0n ? -value : value;
  const scale = 10n ** BigInt(decimals);
  const fraction = (n % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return sign + (n / scale).toString() + (fraction ? '.' + fraction : '');
}
export function ustryContracts(series: SeriesConfig): UstryContractSet {
  const passphrase = series.network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET;
  if (
    series.source !== 'ustry' ||
    !series.ustry ||
    series.network !== NETWORK_KEY ||
    NETWORK.passphrase !== passphrase ||
    // Series 1 predates the SEP-40 design and only ever existed on testnet.
    (series.ustry.version !== 2 && series.network !== 'testnet')
  )
    throw new Error(`This USTRY series is not available on ${NETWORK.name}.`);
  return series.ustry;
}
const EMPTY_HOLDING: Holding = { receipt: 0n, pt: 0n, yt: 0n, factor: 0n, accrued: 0n };
type ChainConfig = {
  asset: string;
  oracle: string;
  expiry: bigint;
  max_age: bigint;
  paused: boolean;
  tokens: string[];
  cap?: bigint;
};
function assertIdentity(cfg: ChainConfig, c: UstryContractSet, series: SeriesConfig) {
  if (
    cfg.asset !== c.asset ||
    cfg.oracle !== c.oracle ||
    Number(cfg.expiry) !== series.expiry ||
    Number(cfg.max_age) !== c.maxAge ||
    cfg.tokens.join() !== [c.receipt, c.pt, c.yt].join()
  )
    throw new Error('On-chain series identity differs from app configuration.');
}
/** v2: one `status()` simulation says what the next call would see — fold, freshness, entry,
 *  finalizability — so the app never re-derives contract rules it could get wrong. */
async function readUstryV2(
  series: SeriesConfig,
  c: UstryContractSet,
  address: string | null,
): Promise<UstrySnapshot> {
  const [cfg, status, stored, records, custody, holding, splitCap] = await Promise.all([
    readContract<ChainConfig>(c.series, 'config'),
    readContract<V2Status>(c.series, 'status'),
    readContract<UstryState>(c.series, 'state'),
    readContract<Observation[] | null>(c.oracle, 'prices', [sep40Asset(c.asset), u32(64)]).catch(
      () => null,
    ),
    readContract<bigint>(c.asset, 'balance', [addr(c.series)]),
    address
      ? readContract<Holding>(c.series, 'balance', [addr(address)])
      : Promise.resolve(EMPTY_HOLDING),
    readSplitCap(c),
  ]);
  assertIdentity(cfg, c, series);
  const history = [...(records ?? [])].sort((a, b) => Number(a.timestamp - b.timestamp));
  return {
    state: status.state,
    holding,
    custody,
    paused: cfg.paused,
    latest: history.at(-1) ?? status.state.last_observation,
    history: history.length ? history : [status.state.last_observation],
    navAvailable: status.oracle_ok,
    settledOnChain: status.state.finalized,
    syncError: status.oracle_ok || status.state.finalized ? null : 'NAV feed unavailable.',
    readAt: Date.now(),
    version: 2,
    entryOpen: status.entry_open,
    fresh: status.fresh,
    finalizable: status.finalizable,
    synced: status.synced || status.state.finalized,
    syncChangesPayout: !status.state.finalized && status.state.factor !== stored.factor,
    exitsNeedNav: false,
    cap: BigInt(cfg.cap ?? capUnits(c)),
    splitCap,
    // v2 finalizes after the grace period without the feed, so it can always settle.
    cannotSettle: false,
  };
}
/**
 * v2: the newest NAV observation for a series named by its contracts, read exactly as `readUstry`
 * reads `latest`: the series' own SEP-40 oracle (`prices`, newest by timestamp), falling back to
 * the series' last folded observation when the feed returns nothing. Null when neither reads.
 * Used where the UI's active series cannot be assumed (cross-chain journeys).
 */
export async function readUstryNav(
  c: Pick<UstryContractSet, 'series' | 'oracle' | 'asset'>,
): Promise<Observation | null> {
  const records = await readContract<Observation[] | null>(c.oracle, 'prices', [sep40Asset(c.asset), u32(64)]).catch(
    () => null,
  );
  const history = [...(records ?? [])].sort((a, b) => Number(a.timestamp - b.timestamp));
  if (history.length) return history.at(-1)!;
  try {
    return (await readContract<V2Status>(c.series, 'status')).state.last_observation;
  } catch {
    return null;
  }
}
export async function readUstry(
  series: SeriesConfig,
  address: string | null,
): Promise<UstrySnapshot> {
  const c = ustryContracts(series);
  if (c.version === 2) return readUstryV2(series, c, address);
  const [cfg, stored, history, custody, holding] = await Promise.all([
    readContract<{
      asset: string;
      oracle: string;
      expiry: bigint;
      max_age: bigint;
      paused: boolean;
      tokens: string[];
    }>(c.series, 'config'),
    readContract<UstryState>(c.series, 'state'),
    readContract<Observation[]>(c.oracle, 'observations').catch(() => null),
    readContract<bigint>(c.asset, 'balance', [addr(c.series)]),
    address
      ? readContract<Holding>(c.series, 'balance', [addr(address)])
      : Promise.resolve({ receipt: 0n, pt: 0n, yt: 0n, factor: 0n, accrued: 0n }),
  ]);
  assertIdentity(cfg, c, series);
  let state = stored;
  let syncError: string | null = null;
  try {
    if (!stored.finalized) state = await readContract<UstryState>(c.series, 'sync');
  } catch (error) {
    syncError = error instanceof Error ? error.message : 'NAV synchronization unavailable';
  }
  const navAvailable = !!history?.length;
  if (!navAvailable && !stored.finalized) syncError ??= 'NAV history unavailable.';
  const latest = history?.at(-1) ?? stored.last_observation;
  const now = Date.now() / 1000;
  const fresh = Number(latest.timestamp) <= now + 30 && now - Number(latest.timestamp) <= c.maxAge;
  // Series 1 settles only on its last sample at or before expiry, and only if that sample is at
  // most `maxAge` older than expiry. Its oracle accepts a sample only within a few minutes of
  // publishing, so once expiry is that far behind, no new sample can ever land before expiry.
  // Without a qualifying one already recorded, settlement (and every PT/YT exit) is impossible.
  const lastBeforeExpiry = history?.filter((p) => Number(p.timestamp) <= series.expiry).at(-1);
  const cannotSettle =
    !stored.finalized &&
    !!history?.length &&
    now >= series.expiry + V1_PUBLISH_WINDOW_SECS &&
    (!lastBeforeExpiry || series.expiry - Number(lastBeforeExpiry.timestamp) > c.maxAge);
  return {
    state,
    holding,
    custody,
    paused: cfg.paused,
    latest: history?.at(-1) ?? stored.last_observation,
    history: history ?? [stored.last_observation],
    navAvailable,
    settledOnChain: stored.finalized,
    syncError,
    readAt: Date.now(),
    version: 1,
    entryOpen:
      !syncError && fresh && !cfg.paused && now < series.expiry && latest.price >= state.high_water,
    fresh,
    finalizable: state.finalized && !stored.finalized,
    synced: true,
    syncChangesPayout: false,
    exitsNeedNav: true,
    cap: capUnits(c),
    splitCap: null,
    cannotSettle,
  };
}
export async function writeUstry(
  series: SeriesConfig,
  wallet: string,
  method: string,
  amount?: bigint,
  minimum = 0n,
) {
  const c = ustryContracts(series);
  if (getActiveSeriesId() !== series.id) throw new Error('Series changed. Review your selection.');
  const args = [addr(wallet)];
  if (amount !== undefined) args.push(i128(amount));
  if (['deposit_split', 'split', 'redeem'].includes(method)) args.push(i128(minimum));
  if (
    !['deposit', 'deposit_split', 'split', 'redeem', 'withdraw_receipts', 'claim_yield'].includes(
      method,
    )
  )
    throw new Error('Unsupported USTRY action.');
  // `claim_yield` pays from the series' *stored* state, which only moves when someone calls
  // `sync()` (or trades). Mainnet has no relay doing that, so fold the feed first, but only when
  // that changes the payout (proper-test-of-ustry.md MN-M1). A fold that only moves the last
  // observation would cost a second signature for nothing.
  if (method === 'claim_yield') await syncIfBehind(series, wallet);
  return writeContract(wallet, c.series, method, args, ustryErrorFormatter(c));
}

/**
 * v2 only: if the series' stored state lags the NAV feed, submit the permissionless `sync()`
 * (one extra wallet signature). Returns the sync transaction hash, or null when nothing was needed.
 *
 * - `'payout'` (default, before a claim or a YT transfer): only when the folded factor differs
 *   from the stored one, because that is what changes what a claim pays, and a YT transfer would
 *   otherwise hand the unfolded yield to the recipient. `synced` is also false when only the last
 *   observation moved; that needs no signature.
 * - `'finalize'`: when the series is behind and finalize will take the grace path (from an hour
 *   before `expiry + grace`). On that path `finalize()` never reads the feed, so any print nobody
 *   folded would be dropped for good, and that print is the YT holders' yield. Before it,
 *   `finalize()` folds the feed itself, so a sync would only cost the user a signature.
 */
export async function syncIfBehind(
  series: SeriesConfig,
  wallet: string,
  reason: 'payout' | 'finalize' = 'payout',
): Promise<string | null> {
  const c = ustryContracts(series);
  if (c.version !== 2) return null;
  const [status, stored] = await Promise.all([
    readContract<V2Status>(c.series, 'status'),
    readContract<UstryState>(c.series, 'state'),
  ]);
  if (status.synced || status.state.finalized || stored.finalized) return null;
  // A fold that leaves the factor unchanged (only the last observation moved) changes no payout,
  // before a claim or a transfer and before a grace-path finalize alike: no signature for it.
  if (status.state.factor === stored.factor) return null;
  if (reason === 'finalize' && !onGracePath(series.expiry, c.grace)) return null;
  const { hash } = await writeContract(wallet, c.series, 'sync', [], ustryErrorFormatter(c));
  return hash;
}

/**
 * Finalize a matured v2 series. On the grace path, folds the feed first when the series is behind
 * (one extra signature), so a finalize after the grace period never drops unfolded yield. Returns the
 * `finalize` transaction hash.
 */
export async function finalizeUstry(series: SeriesConfig, wallet: string): Promise<{ hash: string }> {
  const c = ustryContracts(series);
  if (getActiveSeriesId() !== series.id) throw new Error('Series changed. Review your selection.');
  await syncIfBehind(series, wallet, 'finalize');
  return writeContract(wallet, c.series, 'finalize', [], ustryErrorFormatter(c));
}

/** A moment in UTC, to the minute, for dates a user must act on. */
export const dateTimeUtc = (secs: number) =>
  new Date(secs * 1000).toLocaleString('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }) + ' UTC';
/** Why finalizing is not possible yet, with the date it becomes possible (`expiry + grace`). */
export function finalizeBlockedReason(graceEnd: number | null): string {
  return graceEnd !== null
    ? `Finalization is not possible yet. It needs a NAV price dated after expiry, or the grace period to end on ${dateTimeUtc(graceEnd)}.`
    : 'Finalization is not possible yet. It needs a NAV price dated after expiry.';
}
/** Sync before a grace-path finalize from this long before the boundary, so a transaction built
 *  just before `expiry + grace` and landing after it is still safe. */
const GRACE_SYNC_MARGIN_SECS = 3_600;
/** Whether `finalize()` now (or within the margin) takes the grace path, which reads no feed. */
export function onGracePath(expiry: number, grace: number | undefined, now = Math.floor(Date.now() / 1000)): boolean {
  // Unknown grace: assume the grace path, the safe side (one extra signature at worst).
  return grace === undefined || now >= expiry + grace - GRACE_SYNC_MARGIN_SECS;
}
/**
 * Wallet signatures finalizing now takes: one for `finalize`, plus one for the `sync` the series
 * needs first when folding would change the factor and finalize takes the grace path. A snapshot is a read, so this
 * is the count at read time.
 */
export const finalizeSignatures = (
  d: Pick<UstrySnapshot, 'syncChangesPayout'>,
  graceEnd: number | null,
  now = Math.floor(Date.now() / 1000),
) => (d.syncChangesPayout && (graceEnd === null || now >= graceEnd - GRACE_SYNC_MARGIN_SECS) ? 2 : 1);

/** USD face a split of `tokens` USTRY mints at `factor`, rounded down as the contract does. */
export function faceFor(tokens: bigint, factor: bigint): bigint {
  return factor > 0n ? (tokens * FACTOR_SCALE) / factor : 0n;
}
/** Direct USTRY deposit or split minimum face, in basis points of the face read now. The factor
 *  only falls (the high-water mark only rises), so the face a deposit or split mints can only grow
 *  after this read; the 0.05% covers rounding. */
export const MIN_FACE_BPS = 9995n;
/** The `min_face` bound for `deposit_split` and `split` of `tokens` USTRY at `factor`. */
export const minFaceFor = (tokens: bigint, factor: bigint): bigint =>
  (faceFor(tokens, factor) * MIN_FACE_BPS) / 10_000n;
/** USTRY a redemption of `face` pays at `factor`, rounded down as the contract does. */
export function tokensFor(face: bigint, factor: bigint): bigint {
  return (face * factor) / FACTOR_SCALE;
}
export function entitlement(h: Holding, state: UstryState): bigint {
  return (
    h.accrued + (h.factor > state.factor ? (h.yt * (h.factor - state.factor)) / FACTOR_SCALE : 0n)
  );
}

/** `Insolvent` in Series 1 (`rwa`) is #15, where v2 uses #12; each code means something else in
 *  the other contract (v1 #12 Drawdown, v2 #15 Cap). Series 1 keeps its short table. */
const V1_INSOLVENT = 'Error(Contract, #15)';
/**
 * The formatter for every USTRY write. v2 series get the full table, told apart by which contract
 * reverted (series, market, USTRY token or claim token; see `ustry-errors.ts`). Series 1 only
 * ever had one translated error.
 */
export function ustryErrorFormatter(c: UstryContractSet) {
  if (c.version === 2) return ustryErrorResolver(c);
  return (raw: string, method: string): string =>
    raw.includes(V1_INSOLVENT)
      ? `USTRY ${method.replaceAll('_', ' ')} is frozen: the series holds less USTRY than it owes (likely an issuer clawback). Payouts reopen once the shortfall is restored.`
      : `USTRY ${method.replaceAll('_', ' ')} was rejected. Refresh the series and check balances, NAV, minimum output and the USTRY trustline. ${raw.slice(0, 160)}`;
}
