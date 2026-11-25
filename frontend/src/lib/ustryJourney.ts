import { Asset, scValToNative, xdr } from '@stellar/stellar-sdk';

import {
  CCTP_USDC,
  cctpUsdcContract,
  isOpen,
  isUstryTarget,
  journeyStore,
  lpAddFloor,
  lpPlan,
  priceWorse,
  ytWrapAmount,
  type BridgeJourney,
  type JourneyStart,
  type JourneyTarget,
  type TermsIssue,
  type UstryJourneyContracts,
} from './bridgeJourney';
import { NETWORK_KEY } from './config';
import { horizon } from './horizon';
import type { NetworkKey, SeriesConfig } from './series';
import { addr, i128, readContract, server, simulateCall, u32, writeContract } from './soroban';
import {
  capRoom,
  faceFor,
  minFaceFor,
  readSplitCap,
  readUstryNav,
  tokensFor,
  type Observation,
  type UstryState,
  type V2Status,
} from './ustry';
import {
  CONVERSION_PROFILES,
  executeUstryConversion,
  missingTrustlines,
  quoteUstryConversion,
  type UstryConversionQuote,
} from './ustry-conversion';
import { ustryErrorResolver } from './ustry-errors';
import { poolIsEmpty, quoteTrade, solveYtFace } from './ustry-market';
import { isUstrySource, isWithdrawOpen, withdrawStore, type WithdrawJourney, type WithdrawStart } from './withdrawJourney';

/**
 * **USTRY cross-chain journeys**: the pieces both runners share for the USTRY (tokenized US
 * Treasury) product.
 *
 * ```text
 *  in:  CCTP USDC ──DEX swap (NAV-bounded)──► USTRY ──series / market action──► sUSTRY | PT+YT | PT | YT | LP
 *  out: sUSTRY | PT(+YT) | PT | YT | LP ──series / market exit──► USTRY ──DEX swap──► USDC ──CCTP──► EVM
 * ```
 *
 * The USDC the swap trades is Circle's (the conversion profile's default USDC is `CCTP_USDC` on
 * both networks), so nothing else is converted. Every contract call uses the ids stored on the
 * journey (`UstryJourneyContracts`), never the UI's active series, because a journey may resume
 * while another series is selected. The swap goes through the same core as the UI's conversion
 * (`quoteUstryConversion`): profile assets only, the NAV deviation bound, a fresh NAV for entries
 * (a stale one is accepted for exits), the minimum-output floor and the per-transaction cap.
 *
 * Series 1 (`version: 1`) is not supported: its exits need a fresh NAV and it can no longer settle.
 */

/** What a USTRY dependency needs to know about the journey. Both journey records satisfy it. */
export type UstryCtx = { recipient: string; environment: NetworkKey; ustry?: UstryJourneyContracts };

export type UstryMarketTerms = {
  paused: boolean;
  /** False after a clawback from the pool: trading refused. */
  custodyOk: boolean;
  /** Whether a YT buy can mint right now (the market's own answer). */
  ytEntryOpen: boolean;
  ptReserve: bigint;
  assetReserve: bigint;
  totalShares: bigint;
  expiry: number;
};

/** The series (and its market) as they stand, for entries and exits. */
export type UstryTerms = {
  version: 1 | 2;
  /** New exposure paused (exits never are). */
  paused: boolean;
  /** `status().entry_open`: fresh, non-drawdown NAV, unpaused, before expiry. */
  entryOpen: boolean;
  /** `status().fresh`: the newest folded NAV is inside `max_age`. */
  fresh: boolean;
  /** Custody below receipts + backing (issuer clawback): payouts and entries refused. */
  frozen: boolean;
  /** Stored state: finalized series redeem PT alone. */
  finalized: boolean;
  /** The folded factor a split mints at (`status().state.factor`). */
  factor: bigint;
  /** The stored factor `redeem` pays at. */
  storedFactor: bigint;
  /** Room under the receipt cap (`deposit`) and the split cap (`deposit_split`, YT buys). */
  receiptRoom: bigint;
  splitRoom: bigint;
  expiry: number;
  market: UstryMarketTerms | null;
};

/** A swap quote. The default dependency returns the full `UstryConversionQuote`. */
export type UstrySwapQuote = { amount: bigint; output: bigint; minimum: bigint; navStaleSecs?: number };

/**
 * The chain operations of the USTRY journeys, injectable for tests. Every read that a decision
 * rests on MUST throw when it cannot read (never "zero"); `onSigned` / `onSubmitting` are called
 * right before a transaction is sent, so the runner knows it may land.
 */
export type UstryDeps = {
  terms: (ctx: UstryCtx) => Promise<UstryTerms>;
  /** The newest NAV observation from the series' own oracle (as `readUstry` reads `latest`). */
  nav: (ctx: UstryCtx) => Promise<Observation | null>;
  /** Which swap assets ('USDC', 'USTRY') have no trustline; throws when one is not authorized. */
  missingTrustlines: (ctx: UstryCtx) => Promise<string[]>;
  /** `buy`: USDC → USTRY for `amount` USDC; `sell`: USTRY → USDC for `amount` USTRY. Throws when unfair. */
  quoteSwap: (ctx: UstryCtx, side: 'buy' | 'sell', amount: bigint, nav: Observation | null) => Promise<UstrySwapQuote>;
  swap: (ctx: UstryCtx, q: UstrySwapQuote, onSubmitting: (hash: string) => void) => Promise<string>;
  /** PT the market gives for `ustry` (a simulation of the real call when possible). 0 = no fill. */
  buyPtOut: (ctx: UstryCtx, ustry: bigint) => Promise<bigint>;
  /** The largest YT face whose quoted cost fits `budget` USTRY, and that cost. 0 = no fill. */
  ytFace: (ctx: UstryCtx, budget: bigint) => Promise<{ face: bigint; cost: bigint }>;
  /** USTRY a sale of `amount` PT / YT pays now (a simulation when possible). 0 = no fill. */
  sellOut: (ctx: UstryCtx, kind: 'sell_pt' | 'sell_yt', amount: bigint) => Promise<bigint>;
  /** `(shares, pt claim, USTRY claim)` in the market. MUST throw when it cannot read. */
  lpPosition: (ctx: UstryCtx) => Promise<{ shares: bigint; pt: bigint; asset: bigint }>;
  deposit: (ctx: UstryCtx, tokens: bigint, onSigned: (hash: string) => void) => Promise<string>;
  depositSplit: (ctx: UstryCtx, tokens: bigint, minFace: bigint, onSigned: (hash: string) => void) => Promise<string>;
  buyPt: (ctx: UstryCtx, ustry: bigint, minPt: bigint, onSigned: (hash: string) => void) => Promise<string>;
  buyYt: (ctx: UstryCtx, face: bigint, maxIn: bigint, onSigned: (hash: string) => void) => Promise<string>;
  addLiquidity: (ctx: UstryCtx, pt: bigint, ustry: bigint, minShares: bigint, onSigned: (hash: string) => void) => Promise<string>;
  withdrawReceipts: (ctx: UstryCtx, amount: bigint, onSigned: (hash: string) => void) => Promise<string>;
  redeem: (ctx: UstryCtx, face: bigint, minTokens: bigint, onSigned: (hash: string) => void) => Promise<string>;
  sell: (ctx: UstryCtx, kind: 'sell_pt' | 'sell_yt', amount: bigint, minOut: bigint, onSigned: (hash: string) => void) => Promise<string>;
  removeLiquidity: (ctx: UstryCtx, shares: bigint, minPt: bigint, minAsset: bigint, onSigned: (hash: string) => void) => Promise<string>;
  /**
   * What became of a transaction this journey sent: `SUCCESS` (with the contract's return value,
   * or for a DEX swap the amount `received`, when known), `FAILED`, or `NOT_FOUND` (not seen yet,
   * or never sent). MUST throw when it cannot ask (a network error is never "not found").
   * Optional so older dependency sets stay valid; the chain lookup is used when absent.
   */
  txOutcome?: (ctx: UstryCtx, hash: string, kind: 'swap' | 'contract') => Promise<TxOutcome>;
};

export type TxOutcome = { status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND'; value?: unknown; received?: bigint };

// ── Constants ───────────────────────────────────────────────────────────────────────────────────

/** Share of a YT budget held back for the cost moving between the quote and the buy (1%). */
export const USTRY_YT_SLIPPAGE_BPS = 100n;
/** Minimum output of a market trade, as a share of the expected output (99%). */
export const USTRY_TRADE_MIN_BPS = 9_900n;
/** Minimum payout of a series `redeem`, as a share of the exact payout (the UI's 99.5%). */
export const USTRY_REDEEM_MIN_BPS = 9_950n;

// ── Series helpers (for the UI that starts journeys) ────────────────────────────────────────────

/** The contracts a journey stores, from a USTRY v2 series config. Throws for anything else. */
export const ustryJourneyContracts = (series: SeriesConfig): UstryJourneyContracts => {
  const c = series.ustry;
  if (series.source !== 'ustry' || !c) throw new Error('Not a USTRY series.');
  if (c.version !== 2) throw new Error('Series 1 cannot be used across chains: its exits need a fresh NAV and it can no longer settle.');
  if (series.network !== NETWORK_KEY) throw new Error(`This USTRY series is not on ${NETWORK_KEY}.`);
  const p = CONVERSION_PROFILES[series.network];
  if (p.usdc[0].issuer !== CCTP_USDC[series.network].issuer)
    throw new Error('The USTRY conversion does not trade the USDC that Circle delivers on this network.');
  // Horizon lists many spoof USTRY issuers. A journey converts USDC into the profile's USTRY, so a
  // series built on any other asset would receive tokens it cannot use.
  if (c.asset !== new Asset('USTRY', p.ustryIssuer).contractId(p.passphrase))
    throw new Error('This series does not use the genuine USTRY asset.');
  return {
    version: 2,
    series: c.series,
    oracle: c.oracle,
    receipt: c.receipt,
    pt: c.pt,
    yt: c.yt,
    asset: c.asset,
    ...(c.market ? { market: c.market } : {}),
    maxAge: c.maxAge,
    expiry: series.expiry,
    ...(c.grace !== undefined ? { grace: c.grace } : {}),
  };
};

/**
 * The series-specific fields of `createJourney` for a USTRY target. The UI adds the source-chain
 * fields, the target, and (buys) `quotedPayout` + `quotedFor`, (liquidity) `lpPtUnits`.
 */
export const ustryJourneyStart = (
  series: SeriesConfig,
): Pick<JourneyStart, 'seriesId' | 'seriesName' | 'vault' | 'sr' | 'usdc' | 'maturity' | 'quotedRateBps' | 'receiveUsdc' | 'convert' | 'ustry'> => {
  const ustry = ustryJourneyContracts(series);
  const usdc = cctpUsdcContract(series.network);
  return {
    seriesId: series.id,
    seriesName: series.name,
    vault: '',
    sr: '',
    usdc,
    receiveUsdc: usdc,
    convert: null,
    maturity: series.expiry,
    quotedRateBps: 0,
    ustry,
  };
};

/**
 * The series-specific fields of `createWithdrawal` for a USTRY source. The UI adds the destination
 * fields, the source, `expectedPayout` and the amount (`srShares`, `ptOutUnits` or `lpShares`).
 */
export const ustryWithdrawStart = (
  series: SeriesConfig,
): Pick<WithdrawStart, 'seriesId' | 'seriesName' | 'vault' | 'vaultUsdc' | 'receiptId' | 'convert' | 'expiry' | 'ustry'> => ({
  seriesId: series.id,
  seriesName: series.name,
  vault: '',
  vaultUsdc: cctpUsdcContract(series.network),
  receiptId: -1,
  convert: null,
  expiry: series.expiry,
  ustry: ustryJourneyContracts(series),
});

/** The two classic assets the swap trades on `network`: Circle's USDC and genuine USTRY. */
export const ustrySwapAssets = (network: NetworkKey): { usdc: Asset; ustry: Asset } => {
  const p = CONVERSION_PROFILES[network];
  return { usdc: new Asset('USDC', p.usdc[0].issuer), ustry: new Asset('USTRY', p.ustryIssuer) };
};

const idsOf = (ctx: UstryCtx): UstryJourneyContracts => {
  const c = ctx.ustry;
  if (!c) throw new Error('This journey has no USTRY series.');
  if (c.version !== 2) throw new Error('Series 1 is not supported for cross-chain journeys.');
  if (ctx.environment !== NETWORK_KEY) throw new Error(`This journey is on ${ctx.environment}; switch the app to it.`);
  return c;
};
const marketOf = (ctx: UstryCtx): string => {
  const m = idsOf(ctx).market;
  if (!m) throw new Error('No PT/YT market is deployed for this USTRY series.');
  return m;
};

// ── Reads ───────────────────────────────────────────────────────────────────────────────────────

type ChainConfig = { asset: string; oracle: string; expiry: bigint; paused: boolean; tokens: string[]; cap?: bigint };

const big = (v: unknown): bigint => {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
  throw new Error('Unexpected contract value.');
};

/** The market's state, refusing a market whose on-chain bindings differ from the stored ids. */
export async function readUstryMarketTerms(c: UstryJourneyContracts): Promise<UstryMarketTerms> {
  const market = c.market;
  if (!market) throw new Error('No PT/YT market is deployed for this USTRY series.');
  const [series, pt, yt, asset, reserves, total, paused, custodyOk, ytEntryOpen, expiry] = await Promise.all([
    readContract<string>(market, 'series'),
    readContract<string>(market, 'pt_token'),
    readContract<string>(market, 'yt_token'),
    readContract<string>(market, 'asset_token'),
    readContract<unknown[]>(market, 'reserves'),
    readContract<unknown>(market, 'total_shares'),
    readContract<boolean>(market, 'is_paused'),
    readContract<boolean>(market, 'custody_ok'),
    readContract<boolean>(market, 'yt_entry_open'),
    readContract<unknown>(market, 'expiry'),
  ]);
  if (series !== c.series || pt !== c.pt || yt !== c.yt || asset !== c.asset)
    throw new Error('On-chain market identity differs from this journey.');
  return {
    paused: paused === true,
    custodyOk: custodyOk === true,
    ytEntryOpen: ytEntryOpen === true,
    ptReserve: big(reserves[0]),
    assetReserve: big(reserves[1]),
    totalShares: big(total),
    expiry: Number(big(expiry)),
  };
}

/** The series (and market) terms, refusing a series whose on-chain identity differs. */
export async function readUstryTerms(c: UstryJourneyContracts): Promise<UstryTerms> {
  if (c.version !== 2) throw new Error('Series 1 is not supported for cross-chain journeys.');
  const [cfg, status, stored, splitCap, custody, market] = await Promise.all([
    readContract<ChainConfig>(c.series, 'config'),
    readContract<V2Status>(c.series, 'status'),
    readContract<UstryState>(c.series, 'state'),
    readSplitCap(c),
    readContract<unknown>(c.asset, 'balance', [addr(c.series)]).then(big),
    c.market ? readUstryMarketTerms(c) : Promise.resolve(null),
  ]);
  if (
    cfg.asset !== c.asset ||
    cfg.oracle !== c.oracle ||
    Number(cfg.expiry) !== c.expiry ||
    cfg.tokens.join() !== [c.receipt, c.pt, c.yt].join()
  )
    throw new Error('On-chain series identity differs from this journey.');
  const state = status.state;
  const caps = { state, cap: big(cfg.cap ?? 0n), splitCap };
  return {
    version: 2,
    paused: cfg.paused === true,
    entryOpen: status.entry_open === true,
    fresh: status.fresh === true,
    frozen: custody < big(state.receipts) + big(state.backing),
    finalized: stored.finalized === true,
    factor: big(state.factor),
    storedFactor: big(stored.factor),
    receiptRoom: capRoom('deposit', caps),
    splitRoom: capRoom('split', caps),
    expiry: Number(cfg.expiry),
    market,
  };
}

// ── Default dependencies (real chain) ───────────────────────────────────────────────────────────

const scopeOf = (c: UstryJourneyContracts) => ({
  series: c.series,
  asset: c.asset,
  receipt: c.receipt,
  pt: c.pt,
  yt: c.yt,
  market: c.market,
  expiry: c.expiry,
  grace: c.grace,
});
const write = async (
  ctx: UstryCtx,
  contract: string,
  method: string,
  args: Parameters<typeof writeContract>[3],
  onSigned: (hash: string) => void,
): Promise<string> =>
  // The journey names every contract itself, so a change of the UI's selected series while the
  // wallet prompt is open does not affect it.
  (await writeContract(ctx.recipient, contract, method, args, ustryErrorResolver(scopeOf(idsOf(ctx))), onSigned, { ignoreSeriesChange: true })).hash;

/** The amount a DEX strict-send path payment delivered, from its transaction result. */
const pathPaymentReceived = (resultXdr: string): bigint | undefined => {
  try {
    const r = xdr.TransactionResult.fromXDR(resultXdr, 'base64');
    const op = r.result().results()[0].tr().pathPaymentStrictSendResult().success();
    return BigInt(op.last().amount().toString());
  } catch {
    return undefined;
  }
};

/** Soroban RPC first (it has the contract's return value), then Horizon (longer history). */
export const chainTxOutcome = async (hash: string, kind: 'swap' | 'contract'): Promise<TxOutcome> => {
  if (kind === 'contract') {
    try {
      const r = await server.getTransaction(hash);
      if (r.status === 'SUCCESS') {
        let value: unknown;
        try {
          value = r.returnValue ? scValToNative(r.returnValue) : undefined;
        } catch {
          value = undefined;
        }
        return { status: 'SUCCESS', value };
      }
      if (r.status === 'FAILED') return { status: 'FAILED' };
    } catch {
      // Fall through to Horizon.
    }
  }
  try {
    const t = await horizon.transactions().transaction(hash).call();
    if (!t.successful) return { status: 'FAILED' };
    return { status: 'SUCCESS', ...(kind === 'swap' ? { received: pathPaymentReceived(t.result_xdr) } : {}) };
  } catch (e) {
    if ((e as { response?: { status?: number } } | null)?.response?.status === 404) return { status: 'NOT_FOUND' };
    throw e;
  }
};

const TRADE_ENTRY = { buy_pt: 'swap_exact_asset_for_pt', sell_pt: 'swap_exact_pt_for_asset', sell_yt: 'sell_yt_exact_in' } as const;
/** What the real entry point would pay (a simulation as the user), else the stored-NAV quote. */
const expectedTrade = async (ctx: UstryCtx, kind: 'buy_pt' | 'sell_pt' | 'sell_yt', amount: bigint): Promise<bigint> => {
  if (amount <= 0n) return 0n;
  const market = marketOf(ctx);
  const simulated = await simulateCall(market, TRADE_ENTRY[kind], [addr(ctx.recipient), i128(amount), i128(0n), u32(0)], ctx.recipient);
  if (simulated !== null && simulated > 0n) return simulated;
  return quoteTrade(market, kind, amount).catch(() => 0n);
};

export const defaultUstryDeps: UstryDeps = {
  terms: (ctx) => readUstryTerms(idsOf(ctx)),
  nav: (ctx) => readUstryNav(idsOf(ctx)),
  missingTrustlines: async (ctx) => {
    idsOf(ctx);
    const { usdc, ustry } = ustrySwapAssets(ctx.environment);
    return (await missingTrustlines(ctx.recipient, [usdc, ustry])).map((a) => a.code);
  },
  quoteSwap: (ctx, side, amount, nav) => {
    const c = idsOf(ctx);
    const { usdc, ustry } = ustrySwapAssets(ctx.environment);
    return quoteUstryConversion(
      ctx.recipient,
      { network: ctx.environment, asset: c.asset, maxAge: c.maxAge },
      side === 'buy' ? usdc : ustry,
      side === 'buy' ? ustry : usdc,
      amount,
      nav,
    );
  },
  swap: async (ctx, q, onSubmitting) => {
    idsOf(ctx);
    return (await executeUstryConversion(ctx.recipient, q as UstryConversionQuote, onSubmitting)).hash;
  },
  buyPtOut: (ctx, ustry) => expectedTrade(ctx, 'buy_pt', ustry),
  ytFace: (ctx, budget) => {
    const market = marketOf(ctx);
    return solveYtFace(budget, (f) => quoteTrade(market, 'buy_yt', f).catch(() => 0n));
  },
  sellOut: (ctx, kind, amount) => expectedTrade(ctx, kind, amount),
  lpPosition: async (ctx) => {
    const t = await readContract<unknown[]>(marketOf(ctx), 'lp_position', [addr(ctx.recipient)]);
    return { shares: big(t[0]), pt: big(t[1]), asset: big(t[2]) };
  },
  deposit: (ctx, tokens, onSigned) =>
    write(ctx, idsOf(ctx).series, 'deposit', [addr(ctx.recipient), i128(tokens)], onSigned),
  depositSplit: (ctx, tokens, minFace, onSigned) =>
    write(ctx, idsOf(ctx).series, 'deposit_split', [addr(ctx.recipient), i128(tokens), i128(minFace)], onSigned),
  buyPt: (ctx, ustry, minPt, onSigned) =>
    write(ctx, marketOf(ctx), TRADE_ENTRY.buy_pt, [addr(ctx.recipient), i128(ustry), i128(minPt), u32(0)], onSigned),
  buyYt: (ctx, face, maxIn, onSigned) =>
    write(ctx, marketOf(ctx), 'buy_yt_exact_out', [addr(ctx.recipient), i128(face), i128(maxIn), u32(0)], onSigned),
  addLiquidity: (ctx, pt, ustry, minShares, onSigned) =>
    write(ctx, marketOf(ctx), 'add_liquidity', [addr(ctx.recipient), i128(pt), i128(ustry), i128(minShares)], onSigned),
  withdrawReceipts: (ctx, amount, onSigned) =>
    write(ctx, idsOf(ctx).series, 'withdraw_receipts', [addr(ctx.recipient), i128(amount)], onSigned),
  redeem: (ctx, face, minTokens, onSigned) =>
    write(ctx, idsOf(ctx).series, 'redeem', [addr(ctx.recipient), i128(face), i128(minTokens)], onSigned),
  sell: (ctx, kind, amount, minOut, onSigned) =>
    write(ctx, marketOf(ctx), TRADE_ENTRY[kind], [addr(ctx.recipient), i128(amount), i128(minOut), u32(0)], onSigned),
  removeLiquidity: (ctx, shares, minPt, minAsset, onSigned) =>
    write(ctx, marketOf(ctx), 'remove_liquidity', [addr(ctx.recipient), i128(shares), i128(minPt), i128(minAsset)], onSigned),
  txOutcome: (ctx, hash, kind) => {
    idsOf(ctx);
    return chainTxOutcome(hash, kind);
  },
};

// ── Did an earlier transaction land? ────────────────────────────────────────────────────────────

/**
 * A failure after which the transaction can never land, so a retry cannot double-spend: thrown
 * before it was signed / submitted, rejected at submission (`Submission failed:`), reverted
 * (`Transaction failed on-chain`), or refused by Horizon (HTTP 400). Anything else after signing
 * (a network or failover error, a timeout) may still land and is resolved from its hash.
 */
export const isTerminalFailure = (e: unknown, sent: boolean): boolean => {
  if (!sent) return true;
  const msg = e instanceof Error ? e.message : String(e);
  return (
    msg.startsWith('Submission failed:') ||
    msg.startsWith('Transaction failed on-chain') ||
    msg === 'Transaction did not succeed.' ||
    (e as { name?: string } | null)?.name === 'SwapRefusedError'
  );
};

export type Resolution =
  | { state: 'landed'; value?: unknown; received?: bigint }
  | { state: 'notLanded' }
  | { state: 'pending' }
  | { state: 'unclear' };

/**
 * Whether a step that was started earlier landed, decided from its hash: `SUCCESS` landed,
 * `FAILED` did not, `NOT_FOUND` is pending until its time bound has passed. No hash means it was
 * never sent (the hash is saved right before sending). Only a hash that is not found after its
 * time bound (or beyond the history the network keeps) falls back to balances, and then only
 * agreeing balances decide: the input fell AND the output rose (landed), or neither moved (not
 * landed). Anything else is `unclear` and the journey pauses rather than guess.
 */
export async function resolveSubmitted(
  u: UstryDeps,
  ctx: UstryCtx,
  p: {
    hash: string | null | undefined;
    at: number | null | undefined;
    nowMs: number;
    settleMs: number;
    kind: 'swap' | 'contract';
    inputDropped: () => Promise<boolean>;
    outputRose: () => Promise<boolean>;
  },
): Promise<Resolution> {
  if (!p.hash) return { state: 'notLanded' };
  const o = await (u.txOutcome ?? defaultUstryDeps.txOutcome!)(ctx, p.hash, p.kind);
  if (o.status === 'SUCCESS') return { state: 'landed', value: o.value, received: o.received };
  if (o.status === 'FAILED') return { state: 'notLanded' };
  if (!p.at || p.nowMs - p.at < p.settleMs) return { state: 'pending' };
  const [dropped, rose] = await Promise.all([p.inputDropped(), p.outputRose()]);
  if (dropped && rose) return { state: 'landed' };
  if (!dropped && !rose) return { state: 'notLanded' };
  return { state: 'unclear' };
}

export const UNCLEAR = (hash: string | null | undefined) =>
  `Could not confirm whether the earlier transaction ${hash ?? ''} landed: the network no longer reports it and your balances do not settle it. Check it in the explorer; nothing more is sent until it is clear.`;

// ── One USTRY transfer per wallet at a time ─────────────────────────────────────────────────────

export type OpenUstryJourney = { kind: 'deposit'; journey: BridgeJourney } | { kind: 'withdraw'; journey: WithdrawJourney };

/**
 * Any open USTRY cross-chain journey (deposit or withdrawal) of `wallet` on `network`, or null.
 * The UI blocks starting a second one while this returns a journey: each journey tells its own
 * funds from the wallet's by balance snapshots, which overlapping journeys would confuse.
 */
export const openUstryJourneyFor = (wallet: string, network: NetworkKey, exceptId?: string): OpenUstryJourney | null => {
  const d = journeyStore
    .all()
    .find((j) => j.id !== exceptId && isUstryTarget(j.target) && j.recipient === wallet && j.environment === network && isOpen(j));
  if (d) return { kind: 'deposit', journey: d };
  const w = withdrawStore
    .all()
    .find((j) => j.id !== exceptId && isUstrySource(j.source) && j.recipient === wallet && j.environment === network && isWithdrawOpen(j));
  return w ? { kind: 'withdraw', journey: w } : null;
};

/**
 * Refuse to start a second USTRY cross-chain transfer while one is still open for this wallet:
 * each journey only spends what arrived after its own balance snapshot, so two at once could
 * mistake each other's funds. Call before the first irreversible step (a burn or a Stellar exit).
 */
export const assertNoOpenUstryJourney = (wallet: string, network: NetworkKey): void => {
  const open = openUstryJourneyFor(wallet, network);
  if (!open) return;
  throw new Error(
    `Another USTRY transfer for this wallet is still open (${open.kind === 'deposit' ? 'one arriving from another chain' : 'one going to another chain'}). Finish it, or close it from its card, before starting a new one.`,
  );
};

/** Is this open journey moving funds on Stellar right now (past its first snapshot)? */
const midStep = (o: OpenUstryJourney): boolean => {
  if (o.kind === 'deposit') {
    const j = o.journey;
    return j.stage !== 'attesting' && !(j.stage === 'receiving' && !j.mintStartedAt);
  }
  const j = o.journey;
  if (!['removing', 'exitingPt', 'redeeming', 'swapping', 'approving', 'burning'].includes(j.stage)) return false;
  if (j.stage === 'burning' && j.burnHash) return false;
  const first = j.source === 'ustryLpRemove' ? 'removing' : j.source === 'ustryUnwrap' ? 'redeeming' : 'exitingPt';
  if (j.stage !== first) return true;
  return !!(j.removeStartedAt || j.ptExitStartedAt || j.actionStartedAt);
};

/**
 * The other USTRY journey of the same wallet that is mid-step, which blocks this one from taking
 * its first balance snapshot, or null. The engine checks it before every journey's first
 * balance-sensitive step, so overlapping journeys never share funds even if the UI let two start.
 */
export const ustryJourneyBusy = (selfId: string, wallet: string, network: NetworkKey): OpenUstryJourney | null => {
  const others: OpenUstryJourney[] = [
    ...journeyStore.all().filter((j) => j.id !== selfId && isUstryTarget(j.target) && j.recipient === wallet && j.environment === network && isOpen(j)).map((journey) => ({ kind: 'deposit' as const, journey })),
    ...withdrawStore.all().filter((j) => j.id !== selfId && isUstrySource(j.source) && j.recipient === wallet && j.environment === network && isWithdrawOpen(j)).map((journey) => ({ kind: 'withdraw' as const, journey })),
  ];
  return others.find(midStep) ?? null;
};

export const BUSY_TEXT = (o: OpenUstryJourney) =>
  `Another USTRY ${o.kind === 'deposit' ? 'transfer from another chain' : 'transfer to another chain'} for this wallet (${o.journey.seriesName}) is in progress. Finish or close it first, then continue: this keeps each transfer's funds apart. Nothing has moved.`;

// ── Pure rules ──────────────────────────────────────────────────────────────────────────────────

const SERIES_ENTRY: readonly JourneyTarget[] = ['ustryWrap', 'ustryMint', 'ustryBuyYt'];
const MARKET_ENTRY: readonly JourneyTarget[] = ['ustryBuyPt', 'ustryBuyYt', 'ustryLp'];

/**
 * Can `target` enter the series / market at all right now (before any amount)? The first issue,
 * or null. Series entries (wrap, mint, YT buy) need the series open (`entry_open`: fresh,
 * non-drawdown NAV, unpaused, before maturity) and unfrozen; market entries (PT / YT buys,
 * liquidity) need the market open, holding its reserves, and (YT) able to mint.
 */
export const ustryEntryIssue = (target: JourneyTarget, terms: UstryTerms | null, nowSecs: number): TermsIssue | null => {
  if (!terms || terms.version !== 2) return 'unavailable';
  if (nowSecs >= terms.expiry) return 'matured';
  if (SERIES_ENTRY.includes(target)) {
    if (terms.frozen) return 'frozen';
    if (terms.paused) return 'paused';
    if (!terms.fresh) return 'nav';
    if (!terms.entryOpen) return 'closed';
  }
  if (MARKET_ENTRY.includes(target)) {
    const m = terms.market;
    if (!m) return 'unavailable';
    if (nowSecs >= m.expiry) return 'matured';
    if (m.paused) return 'paused';
    if (!m.custodyOk) return 'frozen';
    if (target === 'ustryBuyYt' && !m.ytEntryOpen) return 'closed';
    if (poolIsEmpty(m)) return 'unavailable';
  }
  return null;
};

/**
 * Can the action run now, with the USTRY already swapped? As `ustryEntryIssue`, except for
 * `ustryWrap`: a plain series `deposit` reads no NAV (receipts need no price), so after the swap
 * only maturity, frozen custody and the pause switch stop it (the receipt cap is checked against
 * the amount). The swap into USTRY itself always needed a fresh NAV.
 */
export const ustryActionIssue = (target: JourneyTarget, terms: UstryTerms | null, nowSecs: number): TermsIssue | null => {
  if (target !== 'ustryWrap') return ustryEntryIssue(target, terms, nowSecs);
  if (!terms || terms.version !== 2) return 'unavailable';
  if (nowSecs >= terms.expiry) return 'matured';
  if (terms.frozen) return 'frozen';
  if (terms.paused) return 'paused';
  return null;
};

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** A swap-quote failure as a stop: the NAV (stale, future, missing) or the route. */
export const swapIssue = (e: unknown): { issue: TermsIssue; detail: string } => ({
  issue: (e as { name?: string } | null)?.name === 'NavUnavailableError' ? 'nav' : 'route',
  detail: errText(e),
});

/** The reviewed price: `out` (PT, or YT face) the user was shown for `forUsdc` USDC. */
export type ReviewedPrice = { out: bigint; forUsdc: bigint };

export type UstryEntryPlan =
  | { issue: TermsIssue; detail?: string }
  | {
      issue: null;
      /** USDC to swap (never more than offered; less for a thin YT pool or a short PT side). */
      swapIn: bigint;
      /** The swap quote for `swapIn` (its `output` is the USTRY expected). */
      quote: UstrySwapQuote;
      /** What the action is expected to deliver: receipts, PT face (mint), PT, YT face, or LP shares. */
      out: bigint;
      /** Liquidity: the PT that pairs with the USTRY. */
      lpPt?: bigint;
    };

/**
 * **The entry plan** for bridged USDC, before anything is signed: the same reads and rules the
 * engine applies right before the swap. The UI calls it for its preview and pre-burn check
 * (without `reviewed`), then stores `out` as `quotedPayout` and `usdc` as `quotedFor` for buys.
 *
 * Stops (`issue`) on: maturity, frozen custody, paused series / market, stale NAV, entry closed,
 * missing trustlines, an unfair or impossible swap route (incl. over `MAX_CONVERSION_UNITS`), cap
 * room, no market fill, a price more than 2% worse than `reviewed` (unless `acceptPrice`), and
 * (liquidity) less PT held than planned (unless `acceptLessPt`).
 */
export async function planUstryEntry(
  u: UstryDeps,
  ctx: UstryCtx,
  target: JourneyTarget,
  usdc: bigint,
  opts: {
    nowSecs: number;
    reviewed?: ReviewedPrice | null;
    acceptPrice?: boolean;
    /** The USDC the reviewed price is scaled to (default `usdc`). */
    priceBasis?: bigint;
    /** Liquidity: PT the user planned to pair, and PT the wallet holds now. */
    lpPtUnits?: bigint;
    ptHeld?: bigint;
    acceptLessPt?: boolean;
  },
): Promise<UstryEntryPlan> {
  if (usdc <= 0n) return { issue: 'unavailable', detail: 'Nothing to swap.' };
  let terms: UstryTerms;
  try {
    terms = await u.terms(ctx);
  } catch (e) {
    return { issue: 'unavailable', detail: errText(e) };
  }
  const base = ustryEntryIssue(target, terms, opts.nowSecs);
  if (base) return { issue: base };
  try {
    const missing = await u.missingTrustlines(ctx);
    if (missing.length) return { issue: 'trustline', detail: `Add a ${missing.join(' and ')} trustline to your Stellar wallet first.` };
  } catch (e) {
    return { issue: 'trustline', detail: errText(e) };
  }
  const nav = await u.nav(ctx).catch(() => null);
  let quote: UstrySwapQuote;
  try {
    quote = await u.quoteSwap(ctx, 'buy', usdc, nav);
  } catch (e) {
    return swapIssue(e);
  }
  const est = quote.output;
  const worse = (fresh: bigint) =>
    !!opts.reviewed && !opts.acceptPrice && priceWorse(fresh, opts.reviewed.out, opts.reviewed.forUsdc, opts.priceBasis ?? usdc);
  let swapIn = usdc;
  let out: bigint;
  let lpPt: bigint | undefined;
  if (target === 'ustryWrap') {
    if (est > terms.receiptRoom) return { issue: 'cap' };
    out = est;
  } else if (target === 'ustryMint') {
    if (est > terms.splitRoom) return { issue: 'cap' };
    if (minFaceFor(est, terms.factor) <= 0n) return { issue: 'unavailable', detail: 'This amount is too small to mint.' };
    out = faceFor(est, terms.factor);
  } else if (target === 'ustryBuyPt') {
    out = await u.buyPtOut(ctx, est);
    if (out <= 0n) return { issue: 'unavailable', detail: 'The pool cannot fill a PT buy of this size right now.' };
    if (worse(out)) return { issue: 'price' };
  } else if (target === 'ustryBuyYt') {
    const { face, cost } = await u.ytFace(ctx, (est * 10_000n) / (10_000n + USTRY_YT_SLIPPAGE_BPS));
    if (face <= 0n || cost <= 0n) return { issue: 'unavailable', detail: 'The pool cannot fill a YT buy right now.' };
    if (tokensFor(face, terms.factor) > terms.splitRoom) return { issue: 'cap' };
    if (worse(face)) return { issue: 'price' };
    // A thin pool fills less YT than the whole amount buys: swap only what the buy needs.
    swapIn = ytWrapAmount(usdc, est, cost + (cost * USTRY_YT_SLIPPAGE_BPS) / 10_000n + 1n);
    out = face;
  } else if (target === 'ustryLp') {
    const m = terms.market!;
    const res = lpPlan(
      {
        paused: m.paused,
        expiry: m.expiry,
        ptReserve: m.ptReserve,
        srReserve: m.assetReserve,
        totalShares: m.totalShares,
        sr: { paused: false, srHeadroom: null, previewShares: est, minShares: 0n },
      },
      usdc,
      opts.lpPtUnits ?? 0n,
      opts.ptHeld ?? 0n,
      opts.nowSecs,
      opts.acceptLessPt === true,
    );
    if (res.issue !== null) return { issue: res.issue };
    swapIn = res.plan.usdc;
    lpPt = res.plan.pt;
    out = res.plan.shares;
  } else {
    return { issue: 'unavailable', detail: 'Not a USTRY target.' };
  }
  if (swapIn < usdc) {
    try {
      quote = await u.quoteSwap(ctx, 'buy', swapIn, nav);
    } catch (e) {
      return swapIssue(e);
    }
  }
  return { issue: null, swapIn, quote, out, ...(lpPt !== undefined ? { lpPt } : {}) };
}

/**
 * Before an exit's first signature: can the USTRY it will pay (`expectedUstry`) be swapped to
 * USDC and sent? Needs both trustlines, a NAV (a stale one is fine for a sale), a fair route
 * under the cap, and an output inside Circle's per-transfer limit (`maxBurn`, null = unknown).
 * Returns the reason to pause (nothing has moved), or the expected USDC.
 */
export async function checkUstryExitSwap(
  u: UstryDeps,
  ctx: UstryCtx,
  expectedUstry: bigint,
  maxBurn: bigint | null,
): Promise<{ issue: string } | { issue: null; usdcOut: bigint }> {
  if (expectedUstry <= 0n) return { issue: 'There is nothing to send.' };
  try {
    const missing = await u.missingTrustlines(ctx);
    if (missing.length)
      return { issue: `Add a ${missing.join(' and ')} trustline to your Stellar wallet first: the USTRY is swapped into Circle's USDC before sending. Nothing has moved.` };
  } catch (e) {
    return { issue: `${errText(e)} Nothing has moved.` };
  }
  const nav = await u.nav(ctx).catch(() => null);
  let q: UstrySwapQuote;
  try {
    q = await u.quoteSwap(ctx, 'sell', expectedUstry, nav);
  } catch (e) {
    return { issue: `The exchange cannot swap the USTRY this pays into USDC right now: ${errText(e)} Nothing has moved; try again shortly.` };
  }
  if (maxBurn !== null && q.output > maxBurn)
    return { issue: `Circle limits one transfer to ${(Number(maxBurn) / 1e7).toFixed(4)} USDC. Send a smaller amount. Nothing has moved.` };
  return { issue: null, usdcOut: q.output };
}

/** Which asset a USTRY deposit journey holds right now: USDC before its swap, USTRY after. */
export const ustryHeldAs = (j: Pick<BridgeJourney, 'ustryUnits'>): 'usdc' | 'ustry' => (j.ustryUnits != null ? 'ustry' : 'usdc');

/** Reviewed buy price on a deposit journey, or null when none was stored. */
export const reviewedOf = (j: Pick<BridgeJourney, 'quotedPayout' | 'quotedFor'>): ReviewedPrice | null => {
  const out = /^\d+$/.test(j.quotedPayout ?? '') ? BigInt(j.quotedPayout) : 0n;
  const forUsdc = /^\d+$/.test(j.quotedFor ?? '') ? BigInt(j.quotedFor!) : 0n;
  return out > 0n && forUsdc > 0n ? { out, forUsdc } : null;
};

/** `lpAddFloor` against the USTRY pool's reserves. */
export const ustryLpAddFloor = (pt: bigint, ustry: bigint, m: Pick<UstryMarketTerms, 'ptReserve' | 'assetReserve' | 'totalShares'>) =>
  lpAddFloor(pt, ustry, { ptReserve: m.ptReserve, srReserve: m.assetReserve, totalShares: m.totalShares });
