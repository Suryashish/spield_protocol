/**
 * Client for `spield-ustry-market` — the PT/USTRY AMM bound to a USTRY v2 series.
 *
 * Units: PT and YT are USD face (7 decimals); the pool's other leg and every payment are USTRY
 * token units (7 decimals). Prices are SCALAR_12. One USTRY is not one dollar — nothing here
 * converts between the two except through the series' own factor.
 *
 * Quotes (`quote_*`) price on the series' stored NAV. A trade folds any newer NAV sample first,
 * so minimum outputs are sized from a **simulation of the real entry point** where possible
 * (`simulateCall`), falling back to the quote — the same rule the Blend stack follows.
 */
import { getActiveSeriesId } from './config';
import type { SeriesConfig } from './series';
import { addr, i128, readContract, simulateCall, u32, writeContract } from './soroban';
import { ustryContracts } from './ustry';
import { ustryErrorMessage, ustryErrorResolver } from './ustry-errors';

export const SCALAR_12 = 1_000_000_000_000n;
/** Default slippage tolerance for trades, bps — the Blend trade panel's default. */
export const DEFAULT_SLIPPAGE_BPS = 100n;
/** The slippage settings the trade panel offers, as on the Blend panel. */
export const SLIPPAGE_CHOICES_BPS = [10n, 50n, 100n, 300n, 500n] as const;

/** What a trade is paid with (buy) or paid out in (sell). PT and YT are always the other side. */
export type TradeAsset = 'ustry' | 'usdc' | 'sustry';

export type UstryMarketSnapshot = {
  market: string;
  /** PT reserve (USD face) and USTRY reserve (token units). */
  ptReserve: bigint;
  assetReserve: bigint;
  /** USTRY reserve valued in USD face at the stored high-water NAV. */
  assetReserveUsd: bigint;
  /** The market admin: the only account that can open an empty pool. Null if it could not be read. */
  admin: string | null;
  /** PT price in high-water dollars per dollar of face, SCALAR_12. 0 = no price. */
  ptPrice: bigint;
  /** Implied high-water NAV growth, SCALAR_12 fraction. Not a USD return during a drawdown. */
  impliedApy: bigint;
  /** Whether a YT buy can mint right now (fresh, non-drawdown NAV; series and market open). */
  ytEntryOpen: boolean;
  /** False after a clawback from the pool: trading refused, LP exits paid pro-rata. */
  custodyOk: boolean;
  paused: boolean;
  totalShares: bigint;
  lp: { shares: bigint; pt: bigint; asset: bigint };
  walletAsset: bigint;
  /** Annualized fee root, SCALAR_12. */
  lnFeeRoot: bigint;
  /** Unix seconds; the market stops trading here. */
  expiry: number;
  readAt: number;
};

export function marketAddress(series: SeriesConfig): string | null {
  return series.source === 'ustry' ? (series.ustry?.market ?? null) : null;
}

/** A wallet's balance of a classic asset's SAC. A wallet with no trustline holds none of it, but the
 *  SAC rejects the read with `Error(Contract, #13)` (TrustlineMissingError) rather than returning 0. */
async function readAssetBalance(asset: string, wallet: string): Promise<bigint> {
  try {
    return await readContract<bigint>(asset, 'balance', [addr(wallet)]);
  } catch (e) {
    if (e instanceof Error && /Error\(Contract, #13\)/.test(e.message)) return 0n;
    throw e;
  }
}

export async function readUstryMarket(
  series: SeriesConfig,
  address: string | null,
): Promise<UstryMarketSnapshot | null> {
  const c = ustryContracts(series);
  const market = c.market;
  if (!market) return null;
  const [identity, reserves, assetReserveUsd, ptPrice, impliedApy, ytEntryOpen, custodyOk, paused, totalShares, lp, walletAsset, lnFeeRoot, expiry, admin] =
    await Promise.all([
      Promise.all([
        readContract<string>(market, 'series'),
        readContract<string>(market, 'pt_token'),
        readContract<string>(market, 'yt_token'),
        readContract<string>(market, 'asset_token'),
      ]),
      readContract<[bigint, bigint]>(market, 'reserves'),
      readContract<bigint>(market, 'asset_reserve_usd'),
      readContract<bigint>(market, 'pt_price'),
      readContract<bigint>(market, 'implied_apy'),
      readContract<boolean>(market, 'yt_entry_open'),
      readContract<boolean>(market, 'custody_ok'),
      readContract<boolean>(market, 'is_paused'),
      readContract<bigint>(market, 'total_shares'),
      address
        ? readContract<[bigint, bigint, bigint]>(market, 'lp_position', [addr(address)])
        : Promise.resolve<[bigint, bigint, bigint]>([0n, 0n, 0n]),
      address ? readAssetBalance(c.asset, address) : Promise.resolve(0n),
      readContract<bigint>(market, 'ln_fee_root'),
      readContract<bigint>(market, 'expiry'),
      readContract<string>(market, 'admin').catch(() => null),
    ]);
  // The market discovers its tokens from the series on chain; refuse to trade if the app's
  // configuration names a different series or token set.
  const [s, pt, yt, asset] = identity;
  if (s !== c.series || pt !== c.pt || yt !== c.yt || asset !== c.asset)
    throw new Error('On-chain market identity differs from app configuration.');
  return {
    market,
    admin,
    ptReserve: reserves[0],
    assetReserve: reserves[1],
    assetReserveUsd,
    ptPrice,
    impliedApy,
    ytEntryOpen,
    custodyOk,
    paused,
    totalShares,
    lp: { shares: lp[0], pt: lp[1], asset: lp[2] },
    walletAsset,
    lnFeeRoot,
    expiry: Number(expiry),
    readAt: Date.now(),
  };
}

/** USTRY → USD face at `factor`, rounded down exactly as the series' `split` does. */
export const ustryToFace = (amount: bigint, factor: bigint): bigint =>
  factor > 0n ? (amount * 1_000_000_000_000_000_000n) / factor : 0n;

/**
 * The swap fee a trade pays right now, percent of the price: `exp(ln_fee_root × years) − 1`. It
 * scales with time to maturity, which is why the chart shows it beside the days left.
 */
export function feePct(lnFeeRoot: bigint, expiry: number, nowSecs = Date.now() / 1000): number {
  const years = Math.max(0, expiry - nowSecs) / (365 * 24 * 3600);
  return (Math.exp((Number(lnFeeRoot) / Number(SCALAR_12)) * years) - 1) * 100;
}

/**
 * **Large-trade guidance**, the Blend panel's ECO-01 rule on the same curve: one big fill is priced
 * at the proportion it leaves behind, so splitting it gets a better average. Measured on the curve
 * both markets share (`srmarket::economics_test::eco01…`): ≈ 2.15 bps of gain per 1% of the pool
 * consumed, and five slices capture ~81% of it. `null` below a 0.1% gain — most trades say nothing.
 *
 * `notionalFace` is the PT face the curve trades. The reference is the smaller side of the pool,
 * both measured in dollars of face, so a lopsided pool warns earlier (the safe direction).
 */
export type SplitAdvice = { pctOfPool: number; estimatedGainBps: number; slices: number };
export function splitAdvice(
  notionalFace: bigint,
  s: Pick<UstryMarketSnapshot, 'ptReserve' | 'assetReserveUsd'> | null,
): SplitAdvice | null {
  if (!s || notionalFace <= 0n) return null;
  const reference = s.ptReserve < s.assetReserveUsd ? s.ptReserve : s.assetReserveUsd;
  if (reference <= 0n) return null;
  const pctHundredths = (notionalFace * 10_000n) / reference;
  const gainBps = (pctHundredths * 215n) / 10_000n;
  if (gainBps < 10n) return null;
  return { pctOfPool: Number(pctHundredths) / 100, estimatedGainBps: Number(gainBps), slices: 5 };
}

/**
 * The largest YT face whose quoted cost fits `budget` USTRY, to within 0.5%. The contract names
 * the face (it is exact-output), but people budget in tokens, so the panel inverts the quote — as
 * Blend's `solveYtFaceForUsdc` does.
 *
 * Cost is monotonic in face but convex (price impact), so a single rescale can fit the budget and
 * still leave much of it unused. The search keeps a bracket — the largest face known to fit and the
 * smallest known not to (over budget, or unquotable because the pool cannot fill it) — rescaling
 * until one side is known, then bisecting. At most 12 quotes. `{ face: 0n, cost: 0n }` when nothing
 * fills.
 */
export async function solveYtFace(
  budget: bigint,
  quoteCost: (face: bigint) => Promise<bigint>,
): Promise<{ face: bigint; cost: bigint }> {
  if (budget <= 0n) return { face: 0n, cost: 0n };
  const probe = 10_000_000n; // 1 dollar of face
  const probeCost = await quoteCost(probe);
  let lo = 0n;
  let loCost = 0n;
  let hi: bigint | null = null;
  if (probeCost > 0n && probeCost <= budget) {
    lo = probe;
    loCost = probeCost;
  } else {
    hi = probe;
  }
  let face = probeCost > 0n ? (budget * probe) / probeCost : probe / 2n;
  for (let i = 0; i < 12 && face > 0n; i++) {
    if (face === lo || (hi !== null && face >= hi)) break;
    const cost = await quoteCost(face);
    if (cost > 0n && cost <= budget) {
      lo = face;
      loCost = cost;
      if (cost * 1000n >= budget * 995n) break;
      face = hi !== null ? (lo + hi) / 2n : (face * budget) / cost;
    } else {
      hi = face;
      face =
        lo > 0n ? (lo + hi) / 2n : cost <= 0n ? face / 2n : (face * budget * 999n) / (cost * 1000n);
    }
    if (hi !== null && hi - lo <= 1n) break;
  }
  return lo > 0n ? { face: lo, cost: loCost } : { face: 0n, cost: 0n };
}

export type TradeKind = 'buy_pt' | 'sell_pt' | 'buy_yt' | 'sell_yt';

const QUOTE: Record<TradeKind, string> = {
  buy_pt: 'quote_buy_pt',
  sell_pt: 'quote_sell_pt',
  buy_yt: 'quote_buy_yt',
  sell_yt: 'quote_sell_yt',
};
const ENTRY: Record<TradeKind, string> = {
  buy_pt: 'swap_exact_asset_for_pt',
  sell_pt: 'swap_exact_pt_for_asset',
  buy_yt: 'buy_yt_exact_out',
  sell_yt: 'sell_yt_exact_in',
};

/**
 * What the trade yields (buy_pt: PT out; sell_pt / sell_yt: USTRY out) or costs (buy_yt: USTRY
 * in for exactly `amount` YT). `0n` = no quote.
 */
export async function quoteTrade(market: string, kind: TradeKind, amount: bigint): Promise<bigint> {
  if (amount <= 0n) return 0n;
  return readContract<bigint>(market, QUOTE[kind], [i128(amount)]);
}

/**
 * The YT face a buy of `amount` delivers: at least `amount`, slightly more if NAV rose since the
 * market last traded (the contract sizes from the factor it last observed and delivers every unit
 * it mints). `0n` = no quote.
 */
export async function quoteBuyYtFace(market: string, amount: bigint): Promise<bigint> {
  if (amount <= 0n) return 0n;
  return readContract<bigint>(market, 'quote_buy_yt_face', [i128(amount)]);
}

/**
 * Size the slippage bound from a simulation of the real, NAV-folding entry point, falling back to
 * the stored-NAV quote. For `buy_yt` the bound is a ceiling (`max_asset_in`), for the rest a floor.
 */
export async function slippageBound(
  market: string,
  kind: TradeKind,
  amount: bigint,
  wallet: string,
  slippageBps = DEFAULT_SLIPPAGE_BPS,
): Promise<{ expected: bigint; bound: bigint }> {
  const quoted = await quoteTrade(market, kind, amount);
  if (quoted <= 0n) throw new Error('No quote: the pool cannot fill this size right now.');
  if (kind === 'buy_yt') {
    // Exact output: simulate with a generous ceiling to learn the true cost, then bound it.
    // `buy_yt_exact_out` pulls the whole ceiling before refunding, so it can never exceed what
    // the wallet holds (the token would refuse with #10 before any market logic ran).
    const held = await walletUstry(market, wallet);
    const ceiling = clampToHeld(quoted + (quoted * 2_000n) / 10_000n + 1n, held);
    const simulated = await simulateCall(market, ENTRY.buy_yt, [addr(wallet), i128(amount), i128(ceiling), u32(0)], wallet);
    const expected = simulated && simulated > 0n ? simulated : quoted;
    if (expected > held) throw new Error(NOT_ENOUGH_USTRY);
    return { expected, bound: clampToHeld(expected + (expected * slippageBps) / 10_000n + 1n, held) };
  }
  const simulated = await simulateCall(market, ENTRY[kind], [addr(wallet), i128(amount), i128(0n), u32(0)], wallet);
  const expected = simulated && simulated > 0n ? simulated : quoted;
  return { expected, bound: expected - (expected * slippageBps) / 10_000n };
}

export async function writeTrade(
  series: SeriesConfig,
  wallet: string,
  kind: TradeKind,
  amount: bigint,
  bound: bigint,
) {
  const market = activeMarket(series);
  // `max_asset_in` is pulled in full before the refund, so it must fit the wallet. A smaller
  // ceiling is still safe: the contract refuses (#81) if the real cost is above it.
  let limit = bound;
  if (kind === 'buy_yt') {
    const held = await walletUstry(market, wallet);
    if (held <= 0n) throw new Error(NOT_ENOUGH_USTRY);
    limit = clampToHeld(bound, held);
  }
  return writeContract(
    wallet,
    market,
    ENTRY[kind],
    [addr(wallet), i128(amount), i128(limit), u32(0)],
    ustryErrorResolver(ustryContracts(series)),
  );
}

const NOT_ENOUGH_USTRY = 'Not enough USTRY in your wallet for this YT size. Try a smaller amount.';
const clampToHeld = (x: bigint, held: bigint) => (x > held ? held : x);
/** The wallet's balance of the market's USTRY leg, read from the market's own asset binding. */
async function walletUstry(market: string, wallet: string): Promise<bigint> {
  const asset = await readContract<string>(market, 'asset_token');
  return readAssetBalance(asset, wallet);
}

export async function writeAddLiquidity(
  series: SeriesConfig,
  wallet: string,
  ptIn: bigint,
  assetIn: bigint,
  minShares: bigint,
) {
  const market = activeMarket(series);
  return writeContract(
    wallet,
    market,
    'add_liquidity',
    [addr(wallet), i128(ptIn), i128(assetIn), i128(minShares)],
    ustryErrorResolver(ustryContracts(series)),
  );
}

export async function writeRemoveLiquidity(
  series: SeriesConfig,
  wallet: string,
  shares: bigint,
  minPt: bigint,
  minAsset: bigint,
) {
  const market = activeMarket(series);
  return writeContract(
    wallet,
    market,
    'remove_liquidity',
    [addr(wallet), i128(shares), i128(minPt), i128(minAsset)],
    ustryErrorResolver(ustryContracts(series)),
  );
}

function activeMarket(series: SeriesConfig): string {
  if (getActiveSeriesId() !== series.id) throw new Error('Series changed. Review your selection.');
  const market = ustryContracts(series).market;
  if (!market) throw new Error('No PT/YT market is deployed for this USTRY series.');
  return market;
}

/**
 * Shares to mint for a proportional add, and the matching USTRY for `ptIn` PT, rounded down as
 * the contract does. `null` for an empty pool (the first LP sets the ratio).
 */
export function proportionalAdd(
  s: Pick<UstryMarketSnapshot, 'ptReserve' | 'assetReserve' | 'totalShares'>,
  ptIn: bigint,
): { assetIn: bigint; shares: bigint } | null {
  if (s.totalShares === 0n || s.ptReserve === 0n || s.assetReserve === 0n) return null;
  return {
    assetIn: (ptIn * s.assetReserve + s.ptReserve - 1n) / s.ptReserve,
    shares: (ptIn * s.totalShares) / s.ptReserve,
  };
}

/**
 * The market's error text without a contract set, for callers that only have the failure and the
 * method: trade and liquidity calls read token codes (3, 10, 11, 13) as USTRY, PT or YT failures,
 * everything else as the market's own. Writes inside this app use `ustryErrorResolver`, which also
 * tells the series, the market and the tokens apart by the contract that reverted.
 */
export const marketErrorFormatter = (raw: string, method: string): string => ustryErrorMessage(raw, method);

/** Shares locked in the pool for ever on the first deposit (`MINIMUM_LIQUIDITY`). */
export const MINIMUM_LIQUIDITY = 1_000n;
/** The PT share of pool value a first deposit must land inside (1% to 99%). */
export const SAFE_MIN_PROPORTION = SCALAR_12 / 100n;
export const SAFE_MAX_PROPORTION = SCALAR_12 - SCALAR_12 / 100n;

/**
 * Whether the pool counts as empty, so the next deposit sets the ratio and needs the market
 * admin's signature. A pool every LP has left still holds the locked `MINIMUM_LIQUIDITY` shares
 * and dust reserves, so "empty" means no more than that, not literally zero.
 */
export function poolIsEmpty(
  s: Pick<UstryMarketSnapshot, 'ptReserve' | 'assetReserve' | 'totalShares'>,
): boolean {
  // Exactly the contract's rule (ustry-market 0.3.0 `add_liquidity`): no shares, only the locked
  // MINIMUM_LIQUIDITY shares left, or a zero reserve. Anything else is a live pool that takes
  // permissionless proportional deposits.
  return s.totalShares <= MINIMUM_LIQUIDITY || s.ptReserve === 0n || s.assetReserve === 0n;
}

/** PT's share of the value of a first deposit, SCALAR_12, valuing USTRY in face at `factor`, as the
 *  contract does. 0 when nothing is entered. */
export function firstDepositPtShare(ptIn: bigint, assetIn: bigint, factor: bigint): bigint {
  const usd = ustryToFace(assetIn, factor);
  const total = ptIn + usd;
  return total > 0n ? (ptIn * SCALAR_12) / total : 0n;
}
export const firstDepositInBand = (share: bigint) =>
  share >= SAFE_MIN_PROPORTION && share <= SAFE_MAX_PROPORTION;

/** SCALAR_12 fraction → percent with `digits` decimals. */
export function pct(x: bigint, digits = 2): string {
  return ((Number(x) / Number(SCALAR_12)) * 100).toFixed(digits) + '%';
}
