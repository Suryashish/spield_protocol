import { useSyncExternalStore } from 'react';
import { Asset, Networks } from '@stellar/stellar-sdk';

import type { TransferMode } from './cctp';
import type { NetworkKey, SeriesConfig } from './series';

/**
 * **Deposit from another chain, as one journey.** A user starts with USDC on another chain and
 * ends with a Fixed-Rate Vault receipt on Stellar:
 *
 * ```text
 *  source chain ──CCTP burn──► Circle attestation ──mint_and_forward──► USDC in the user's
 *  Stellar wallet ──srvault.deposit──► fixed-rate receipt
 * ```
 *
 * This file holds the journey record, the pure decision rules, and a small shared store. The chain
 * work lives in `bridgeJourneyRunner.ts`.
 *
 * ## The safety rule
 *
 * Funds only ever move with the user's signature, and every stop leaves them as plain USDC in the
 * user's OWN Stellar wallet. Nothing is ever parked in a Spield contract on the user's behalf.
 *
 * ## Resuming without double-spending
 *
 * The receive itself can be asked about directly: Circle's Stellar MessageTransmitter exposes
 * `is_nonce_used(nonce)`, so a message whose nonce is already used was received (by this app, a
 * relayer, or another device) and is never minted again. The later steps have no such index (the
 * vault has no "receipts of owner"), so before each Stellar step the runner snapshots the wallet's
 * balance (`*BalanceBefore`) and the time it started. On resume, a balance that already moved by
 * the expected amount means the step happened and must not run again.
 *
 * The journey is created as soon as the source-chain burn hash is known, before its confirmation.
 * A burn that then reverts, or is never mined, ends the journey in `failed`: nothing was bridged.
 */

/**
 * Where the bridged USDC ends up. The `ustry*` targets are the USTRY (tokenized Treasury) product:
 * the USDC is first swapped into USTRY on the Stellar exchange (stage `swapping`), then used:
 *  - `ustryWrap`: series `deposit` into sUSTRY receipts;
 *  - `ustryMint`: series `deposit_split` into PT + YT;
 *  - `ustryBuyPt` / `ustryBuyYt`: a market buy of PT / YT;
 *  - `ustryLp`: liquidity in the PT/USTRY pool, paired with PT the wallet already holds.
 */
export type JourneyTarget =
  | 'vault' | 'sr' | 'lp' | 'mint' | 'buyPt' | 'buyYt'
  | 'ustryWrap' | 'ustryMint' | 'ustryBuyPt' | 'ustryBuyYt' | 'ustryLp';

/** The USTRY targets, in the order the product shows them. */
export const USTRY_TARGETS: readonly JourneyTarget[] = ['ustryWrap', 'ustryMint', 'ustryBuyPt', 'ustryBuyYt', 'ustryLp'];
export const isUstryTarget = (t: JourneyTarget | undefined): boolean => !!t && USTRY_TARGETS.includes(t);

/**
 * The contracts a USTRY journey acts on, copied from the series when the journey starts so a
 * later change of the UI's selected series (or of the series list) can never redirect it.
 * `asset` is the USTRY SAC; `market` the PT/USTRY pool (needed by buys, sells and liquidity).
 */
export type UstryJourneyContracts = {
  version: 1 | 2;
  series: string;
  oracle: string;
  receipt: string;
  pt: string;
  yt: string;
  asset: string;
  market?: string;
  /** Seconds; the oldest NAV an entry may be priced on. */
  maxAge: number;
  /** The series' maturity, unix seconds. */
  expiry: number;
  grace?: number;
};

/** Targets that first wrap the USDC into SR, then act with the SR (a second signature). */
export const WRAPS_FIRST: readonly JourneyTarget[] = ['lp', 'mint', 'buyYt'];

/**
 * A market fill more than 2% worse than the user reviewed stops the journey for their decision.
 * `reviewed` was quoted for `reviewedFor` USDC; it is scaled to the `amount` actually spent.
 */
export const PRICE_TOLERANCE_BPS = 200n;

/**
 * USDC to wrap for a YT buy. A thin pool caps the YT it can sell at once, so the fillable size can
 * cost far less SR than the whole amount wraps into (`srPreview`). Then only that cost (+2%, the
 * buy refunds the rest) is wrapped and the remainder stays as USDC instead of idle SR.
 */
export const ytWrapAmount = (usdc: bigint, srPreview: bigint, cost: bigint): bigint => {
  if (usdc <= 0n || srPreview <= 0n || cost <= 0n || cost * 100n >= srPreview * 98n) return usdc;
  const need = (usdc * (cost + cost / 50n + 10n)) / srPreview + 1n;
  return need < usdc ? need : usdc;
};

/** What arrived on Stellar in the series' USDC (after the testnet conversion). */
export const arrivedUnits = (j: BridgeJourney): bigint =>
  BigInt((j.convert ? j.convertedUnits : j.receivedUnits) ?? j.expectedUnits ?? '0');
export const priceWorse = (fresh: bigint, reviewed: bigint, reviewedFor: bigint, amount: bigint): boolean => {
  if (reviewed <= 0n || reviewedFor <= 0n) return false;
  const expected = (reviewed * amount) / reviewedFor;
  return fresh < (expected * (10_000n - PRICE_TOLERANCE_BPS)) / 10_000n;
};

export type JourneyStage =
  /** Burned on the source chain; waiting for Circle's attestation. */
  | 'attesting'
  /** Attested; the Stellar `mint_and_forward` is next (or in flight). */
  | 'receiving'
  /**
   * Received, but in a different USDC from the one the vault takes (testnet only today): it is
   * swapped on the Stellar exchange next, with a fair-price floor, before the terms re-check.
   */
  | 'converting'
  /** USDC is in the wallet; terms are re-checked before depositing. Stops here if they changed. */
  | 'review'
  /**
   * USTRY targets only: the USDC is swapped into USTRY on the Stellar exchange (NAV-bounded, with
   * a minimum output). After it, the journey holds USTRY (`ustryUnits` is set).
   */
  | 'swapping'
  /** The vault deposit is next (or in flight). */
  | 'depositing'
  /** Deposited: a fixed-rate receipt exists. */
  | 'complete'
  /** The user chose to keep the USDC in their wallet instead of depositing. */
  | 'kept'
  /**
   * Terminal: the source-chain burn reverted or was never mined, so nothing left the source
   * wallet and nothing will arrive. `error` says which, in words for the user.
   */
  | 'failed';

/** Why a journey stopped at `review` instead of depositing. */
export type TermsIssue =
  | 'matured' | 'rate' | 'capacity' | 'cap' | 'paused' | 'unavailable' | 'pt' | 'price'
  // USTRY targets:
  /** The NAV is stale, future-dated or missing, so an entry swap cannot be priced. */
  | 'nav'
  /** The series (or the market, for YT) is not taking new entries right now. */
  | 'closed'
  /** Custody shortfall (issuer clawback) in the series or the pool. */
  | 'frozen'
  /** The exchange has no route inside the NAV bound for this amount (or it is over the cap). */
  | 'route'
  /** The wallet lacks a usable USTRY or USDC trustline for the swap. */
  | 'trustline'
  /** None of this journey's USDC / USTRY is left in the wallet (moved elsewhere). */
  | 'gone';

/** A classic Stellar asset. */
export type StellarAsset = { code: string; issuer: string };

export type BridgeJourney = {
  /** The source-chain burn hash. Unique per journey; also the Iris lookup key. */
  id: string;
  environment: NetworkKey;
  sourceChainShort: string;
  sourceChainName: string;
  mode: TransferMode;
  /** Human amount the user entered on the source chain. */
  amount: string;
  /** Burned amount in CCTP (6-decimal) units. */
  amountUnits: string;
  /** The maximum Circle fee the user accepted, 6-decimal units. */
  maxFeeUnits: string;
  /** The Stellar address the burn was locked to. */
  recipient: string;

  // ── The maturity the user chose (copied, so a later edit of the series list cannot move it) ─
  seriesId: string;
  seriesName: string;
  vault: string;
  sr: string;
  usdc: string;
  maturity: number;
  quotedRateBps: number;
  /** Payout the vault quoted at the start, in 7-decimal Stellar units. Informational. */
  quotedPayout: string;

  /**
   * Where the USDC goes in the end: a Fixed-Rate Vault deposit (`vault`, the default — journeys
   * saved before this field existed are vault journeys), a wrap into SR (`sr`), or liquidity in
   * the PT/SR pool (`lp`), paired with PT the wallet already holds; a mint of PT + YT at par
   * (`mint`, the Deposit page); or a market buy of PT (`buyPt`) or YT (`buyYt`).
   */
  target?: JourneyTarget;

  // -- `target: 'mint' | 'buyPt' | 'buyYt'` --
  /** The series' yield engine (mints PT + YT; its `balance` is the YT balance) and router. */
  yieldEngine?: string;
  router?: string;
  /**
   * The price the user reviewed: `quotedPayout` PT (buyPt) or YT face (buyYt) for `quotedFor`
   * USDC on Stellar. A fill more than 2% worse than this, scaled to the actual amount, stops.
   */
  quotedFor?: string;
  /** The final action (mint / buy) and the PT or YT balance just before it, for resuming. */
  actionStartedAt?: number | null;
  actionBefore?: string | null;
  /** PT (mint, buyPt) or YT (buyYt) the action delivered, 7-decimal. */
  outUnits?: string | null;
  /** buyYt: SR from this journey's wrap the buy did not need (refunded, stays in the wallet). */
  srLeftUnits?: string | null;

  // -- `target: 'ustry*'` (see `ustryJourney.ts`) --
  /** The USTRY series' contracts, stored at start. Set exactly when the target is a USTRY one. */
  ustry?: UstryJourneyContracts;
  /** USDC sent into the USDC → USTRY swap, its quoted USTRY and on-chain minimum (7-decimal). */
  swapInUnits?: string | null;
  swapQuoteUnits?: string | null;
  swapMinUnits?: string | null;
  swapStartedAt?: number | null;
  /** Set right before the swap is submitted: until its 90 s window passes it may still land. */
  swapSubmittedAt?: number | null;
  swapUsdcBefore?: string | null;
  swapUstryBefore?: string | null;
  swapHash?: string | null;
  /** USTRY this journey's swap produced. Set ⇔ the swap is done (the journey then holds USTRY). */
  ustryUnits?: string | null;
  /** Set when the action was signed (it may land for ~180 s after), and the USTRY before it. */
  actionSignedAt?: number | null;
  actionUstryBefore?: string | null;
  /** The action's transaction hash, saved right before it is sent (resume decides from it). */
  actionHash?: string | null;
  /** USTRY offered to the action, and what it was expected to deliver (YT face for a YT buy). */
  actionInUnits?: string | null;
  actionExpectUnits?: string | null;
  /** USTRY from this journey the action did not take (refund, pool ratio): stays in the wallet. */
  ustryLeftUnits?: string | null;
  /** Why a USTRY journey stopped, in detail (the route or NAV error), beside `termsIssue`. */
  termsDetail?: string | null;

  // ── `target: 'lp'` only ─────────────────────────────────────────────────────────────────────
  /** The PT/SR market and the PT contract of the series the liquidity goes into. */
  market?: string;
  pt?: string;
  /** PT the user planned to pair, 7-decimal. Re-sized at review to what the USDC can match. */
  lpPtUnits?: string;
  /** SR the wrap produced (the SR side of the add), 7-decimal. Set once the wrap is done. */
  srUnits?: string | null;
  wrapHash?: string | null;
  wrapSrBefore?: string | null;
  lpStartedAt?: number | null;
  lpSharesBefore?: string | null;
  /** LP shares the add minted, 7-decimal. */
  lpShares?: string | null;

  /** The USDC contract CCTP delivers to (Circle's). Absent on journeys from before conversion. */
  receiveUsdc?: string;
  /** Set when that USDC must be swapped into the vault's USDC on the Stellar exchange. */
  convert?: { from: StellarAsset; to: StellarAsset } | null;

  stage: JourneyStage;
  startedAt: number;
  updatedAt: number;

  /** Best estimate of what lands on Stellar, 7-decimal units (`(amount - feeExecuted) * 10`). */
  expectedUnits: string | null;
  /** What actually arrived, 7-decimal units, once known. */
  receivedUnits: string | null;
  mintHash: string | null;
  mintStartedAt: number | null;
  mintBalanceBefore: string | null;

  /** The vault's USDC the swap produced, 7-decimal units. */
  convertedUnits?: string | null;
  convertHash?: string | null;
  convertStartedAt?: number | null;
  convertBalanceBefore?: string | null;

  depositUnits: string | null;
  depositHash: string | null;
  depositStartedAt: number | null;
  depositBalanceBefore: string | null;

  termsIssue: TermsIssue | null;
  error: string | null;
};

/** The fields fixed when the burn is made; everything else starts empty. */
export type JourneyStart = Pick<
  BridgeJourney,
  | 'id' | 'environment' | 'sourceChainShort' | 'sourceChainName' | 'mode' | 'amount' | 'amountUnits'
  | 'maxFeeUnits' | 'recipient' | 'seriesId' | 'seriesName' | 'vault' | 'sr' | 'usdc' | 'maturity'
  | 'quotedRateBps' | 'quotedPayout' | 'receiveUsdc' | 'convert' | 'target' | 'market' | 'pt' | 'lpPtUnits'
  | 'yieldEngine' | 'router' | 'quotedFor' | 'ustry'
>;

export const createJourney = (start: JourneyStart, nowMs: number): BridgeJourney => ({
  ...start,
  stage: 'attesting',
  startedAt: nowMs,
  updatedAt: nowMs,
  expectedUnits: null,
  receivedUnits: null,
  mintHash: null,
  mintStartedAt: null,
  mintBalanceBefore: null,
  convertedUnits: null,
  convertHash: null,
  convertStartedAt: null,
  convertBalanceBefore: null,
  depositUnits: null,
  depositHash: null,
  depositStartedAt: null,
  depositBalanceBefore: null,
  srUnits: null,
  wrapHash: null,
  wrapSrBefore: null,
  lpStartedAt: null,
  lpSharesBefore: null,
  lpShares: null,
  actionStartedAt: null,
  actionBefore: null,
  outUnits: null,
  srLeftUnits: null,
  ...(start.ustry
    ? {
        swapInUnits: null,
        swapQuoteUnits: null,
        swapMinUnits: null,
        swapStartedAt: null,
        swapSubmittedAt: null,
        swapUsdcBefore: null,
        swapUstryBefore: null,
        swapHash: null,
        ustryUnits: null,
        actionSignedAt: null,
        actionUstryBefore: null,
        actionHash: null,
        actionInUnits: null,
        actionExpectUnits: null,
        ustryLeftUnits: null,
        termsDetail: null,
      }
    : {}),
  termsIssue: null,
  error: null,
});

// ── Pure rules ──────────────────────────────────────────────────────────────────────────────────

/**
 * The USDC that Circle CCTP mints on Stellar: Circle's own issuer on each network. On mainnet it is
 * the same USDC the Blend vaults take; on testnet it is NOT (testnet Blend uses Blend's own test
 * USDC), which is why `maturityOptions` compares contract ids instead of assuming.
 */
export const CCTP_USDC: Record<NetworkKey, { code: string; issuer: string }> = {
  mainnet: { code: 'USDC', issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN' },
  testnet: { code: 'USDC', issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5' },
};

/** The Soroban contract id of {@link CCTP_USDC} on `network`. */
export const cctpUsdcContract = (network: NetworkKey): string =>
  new Asset(CCTP_USDC[network].code, CCTP_USDC[network].issuer).contractId(
    network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET,
  );

/**
 * Where the vault's USDC is NOT the USDC Circle delivers, how to get from one to the other on the
 * Stellar exchange. Only testnet needs it: testnet Blend uses Blend's own test USDC, and Spield runs
 * a testnet desk (`spield_testnet_usdc_desk`) offering it 1:1 for Circle's test USDC. Mainnet has
 * no entry, because there both are Circle's USDC and nothing is converted.
 */
export const USDC_CONVERSION: Partial<Record<NetworkKey, { to: StellarAsset; toContract: string }>> = {
  testnet: {
    to: { code: 'USDC', issuer: 'GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56' },
    toContract: 'CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU',
  },
};

/**
 * The swap a deposit into a vault taking `vaultUsdc` needs: null when Circle's USDC goes straight
 * in, `undefined` when it cannot be reached at all (no known route).
 */
export const conversionFor = (
  network: NetworkKey,
  vaultUsdc: string,
): { from: StellarAsset; to: StellarAsset } | null | undefined => {
  if (vaultUsdc === cctpUsdcContract(network)) return null;
  const c = USDC_CONVERSION[network];
  return c && c.toContract === vaultUsdc ? { from: CCTP_USDC[network], to: c.to } : undefined;
};

/**
 * Both sides are dollar stablecoins, so a fair conversion returns at least this share of what goes
 * in (99%). The swap is sent with this as its minimum: a worse fill fails instead of losing money.
 */
export const SWAP_MIN_BPS = 9_900n;
export const swapFloor = (amount: bigint): bigint => (amount * SWAP_MIN_BPS) / 10_000n;

/** CCTP messages are 6-decimal; the Stellar mint scales by 10 (Circle, "CCTP on Stellar"). */
export const toStellarUnits = (cctpUnits: bigint): bigint => cctpUnits * 10n;

/**
 * What the mint will deliver, from Circle's decoded message when it is there, else the
 * fee-protected minimum the user agreed to. Never more than was burned.
 */
export const expectedReceive = (
  amountUnits: bigint,
  maxFeeUnits: bigint,
  decoded?: { amount?: string | null; feeExecuted?: string | null } | null,
): bigint => {
  const amount = decoded?.amount != null && /^\d+$/.test(decoded.amount) ? BigInt(decoded.amount) : null;
  const fee = decoded?.feeExecuted != null && /^\d+$/.test(decoded.feeExecuted) ? BigInt(decoded.feeExecuted) : null;
  const net = amount !== null && fee !== null && amount <= amountUnits && fee <= amount
    ? amount - fee
    : amountUnits > maxFeeUnits ? amountUnits - maxFeeUnits : 0n;
  return toStellarUnits(net);
};

/**
 * How long a maturity must stay open after the burn: the bridge itself, plus time for the user to
 * sign two Stellar transactions. Standard waits for source finality (≈15–20 min on Ethereum, and
 * Circle can take up to an hour); Fast settles in seconds.
 */
export const BRIDGE_MARGIN_SECS: Record<TransferMode, number> = {
  standard: 3 * 60 * 60,
  fast: 60 * 60,
};

/**
 * The vault reserves this much PT per open receipt on top of the payout (`RECEIPT_RESERVE` in
 * `srvault`: REDEEM_DUST 2 + PARTIAL_LEG_BUDGET 64). Plus a small slack for PT minting rounding.
 */
export const VAULT_RECEIPT_RESERVE = 66n;
const capacityNeeded = (coupon: bigint): bigint => coupon + VAULT_RECEIPT_RESERVE + 100n;

export type MaturityOption = {
  series: SeriesConfig;
  /** Why it cannot be chosen, or null when it can. */
  blocked: string | null;
};

/**
 * Every Blend maturity on this network, each either selectable or carrying the reason it is not.
 * `cctpUsdc` is the USDC contract CCTP delivers to; a vault that takes any other USDC would leave
 * the bridged funds undepositable, so it is never offered.
 */
export const maturityOptions = (
  series: SeriesConfig[],
  network: NetworkKey,
  cctpUsdc: string,
  mode: TransferMode,
  nowSecs: number,
): MaturityOption[] =>
  series
    .filter((s) => s.source === 'blend' && s.network === network && !!s.contracts?.vault)
    .map((s) => ({
      series: s,
      blocked:
        nowSecs >= s.expiry
          ? 'Matured'
          : s.contracts!.usdc !== cctpUsdc && conversionFor(network, s.contracts!.usdc) === undefined
            ? 'Takes a different USDC than the bridge delivers'
            : s.expiry - nowSecs < BRIDGE_MARGIN_SECS[mode]
              ? 'Matures before the transfer can safely finish'
              : null,
    }));

export type VaultTerms = {
  rateBps: number;
  coupon: bigint;
  couponCapacity: bigint;
  srHeadroom: bigint | null;
  paused: boolean;
  maturity: number;
};

/**
 * Can `amount` (7-decimal) go into the vault on these terms? Returns the first blocking issue, or
 * null. A LOWER rate than quoted stops the journey for the user to decide; a higher one does not.
 */
export const termsIssue = (
  terms: VaultTerms | null,
  amount: bigint,
  quotedRateBps: number,
  nowSecs: number,
): TermsIssue | null => {
  if (!terms) return 'unavailable';
  if (nowSecs >= terms.maturity) return 'matured';
  if (terms.paused) return 'paused';
  if (terms.srHeadroom !== null && terms.srHeadroom < amount) return 'cap';
  if (terms.couponCapacity < capacityNeeded(terms.coupon)) return 'capacity';
  if (terms.rateBps < quotedRateBps) return 'rate';
  return null;
};

/** What SR itself allows right now: deposits open, and room under its cap. */
export type SrTerms = {
  paused: boolean;
  srHeadroom: bigint | null;
  /** SR the contract itself previews for the amount (`preview_deposit`): what the user is shown. */
  previewShares: bigint;
  /** The floor sent with the wrap: 1% under the preview. */
  minShares: bigint;
};

/**
 * Can `amount` be wrapped into SR? A wrap has no rate, coupon or maturity to protect, so only the
 * pause switch and the deposit cap can stop it.
 */
export const srTermsIssue = (terms: SrTerms | null, amount: bigint): TermsIssue | null => {
  if (!terms) return 'unavailable';
  if (terms.paused) return 'paused';
  if (terms.srHeadroom !== null && terms.srHeadroom < amount) return 'cap';
  return null;
};

/** The PT/SR pool and SR as they stand, for pairing bridged USDC with PT. */
export type LpTerms = {
  paused: boolean;
  expiry: number;
  ptReserve: bigint;
  srReserve: bigint;
  totalShares: bigint;
  /** SR's own state for wrapping the USDC (pause, cap, preview of the whole amount). */
  sr: SrTerms;
};

export type LpPlan = {
  /** USDC to wrap: only what the PT side needs, never more than arrived. */
  usdc: bigint;
  /** PT to pair: what the USDC can match, never more than planned or held. */
  pt: bigint;
  /** SR the wrap is expected to give, and the LP shares the add should mint. */
  sr: bigint;
  shares: bigint;
};

/** `a * b / c`, rounded down; 0 when `c` is 0. */
const mulDiv = (a: bigint, b: bigint, c: bigint): bigint => (c === 0n ? 0n : (a * b) / c);

/**
 * How bridged `usdc` (7-decimal) pairs with PT in the pool, or why it cannot.
 *
 * The pool mints `min(pt·total/ptRes, sr·total/srRes)` and takes only the proportional amount of
 * each side, so the add is sized to whichever side is short: if the USDC buys less SR than the PT
 * needs, less PT goes in and the rest stays in the wallet; if it buys more, only the USDC the PT
 * needs is wrapped and the rest stays as USDC. `ptHeld` below the plan stops the journey ('pt') for
 * the user to decide, unless `acceptLessPt`.
 */
export const lpPlan = (
  terms: LpTerms | null,
  usdc: bigint,
  ptPlanned: bigint,
  ptHeld: bigint,
  nowSecs: number,
  acceptLessPt = false,
): { issue: TermsIssue } | { issue: null; plan: LpPlan } => {
  if (!terms || terms.totalShares <= 0n || terms.ptReserve <= 0n || terms.srReserve <= 0n) return { issue: 'unavailable' };
  if (nowSecs >= terms.expiry) return { issue: 'matured' };
  if (terms.paused || terms.sr.paused) return { issue: 'paused' };
  if (terms.sr.srHeadroom !== null && terms.sr.srHeadroom < usdc) return { issue: 'cap' };
  if (ptHeld <= 0n || (ptHeld < ptPlanned && !acceptLessPt)) return { issue: 'pt' };
  const srAll = terms.sr.previewShares;
  if (usdc <= 0n || srAll <= 0n) return { issue: 'unavailable' };
  let pt = ptPlanned < ptHeld ? ptPlanned : ptHeld;
  const byPt = mulDiv(pt, terms.totalShares, terms.ptReserve);
  const bySr = mulDiv(srAll, terms.totalShares, terms.srReserve);
  if (bySr < byPt) {
    // The USDC is the short side: pair only the PT it can match (0.1% under, for the wrap's rounding).
    const shares = (bySr * 999n) / 1000n;
    pt = mulDiv(shares, terms.ptReserve, terms.totalShares) + 1n;
    return shares > 0n
      ? { issue: null, plan: { usdc, pt, sr: srAll, shares } }
      : { issue: 'unavailable' };
  }
  // The PT is the short side: wrap only the USDC its SR needs, plus 0.2% for rounding and drift.
  const srNeed = mulDiv(pt, terms.srReserve, terms.ptReserve) + 1n;
  let wrap = mulDiv(usdc, srNeed, srAll);
  wrap += wrap / 500n + 10n;
  if (wrap > usdc) wrap = usdc;
  const sr = mulDiv(srAll, wrap, usdc);
  const shares = byPt < mulDiv(sr, terms.totalShares, terms.srReserve) ? byPt : mulDiv(sr, terms.totalShares, terms.srReserve);
  return shares > 0n ? { issue: null, plan: { usdc: wrap, pt, sr, shares } } : { issue: 'unavailable' };
};

/**
 * What the add itself sends, from what the wallet holds right before it: both sides offered in
 * full, and a floor 1% under the shares they are worth at the live reserves. The pool takes only
 * the proportional amount of each, so nothing beyond that leaves the wallet.
 */
export const lpAddFloor = (pt: bigint, sr: bigint, reserves: { ptReserve: bigint; srReserve: bigint; totalShares: bigint }): bigint => {
  const byPt = mulDiv(pt, reserves.totalShares, reserves.ptReserve);
  const bySr = mulDiv(sr, reserves.totalShares, reserves.srReserve);
  const shares = byPt < bySr ? byPt : bySr;
  return (shares * 99n) / 100n;
};

export const TERMS_ISSUE_TEXT: Record<TermsIssue, string> = {
  matured: 'This maturity has closed, so it can no longer take deposits.',
  rate: 'The fixed rate is now lower than when you started.',
  capacity: 'The vault no longer has enough capacity to back the coupon on this amount.',
  cap: 'The protocol deposit cap has no room left for this amount.',
  paused: 'Deposits are paused right now.',
  unavailable: 'The vault could not be read. Try again in a moment.',
  pt: 'Your wallet now holds less PT than you planned to pair with this USDC.',
  price: 'The market price is now more than 2% worse than when you started.',
  nav: 'The USTRY NAV feed is stale or unavailable, so the swap into USTRY cannot be priced safely right now.',
  closed: 'The series is not taking new entries right now (NAV below its previous high, or the series or market is closed).',
  frozen: 'The series or pool is frozen: it holds less USTRY than it owes (likely an issuer clawback).',
  route: 'The Stellar exchange cannot swap this amount at a fair price (inside the NAV bound) right now.',
  trustline: 'Your wallet needs usable USTRY and USDC trustlines for the swap.',
  gone: 'None of the funds from this transfer are left in your wallet.',
};

/** The deposit never exceeds what was bridged, nor what the wallet holds. */
export const depositAmount = (received: bigint, walletBalance: bigint): bigint =>
  received < walletBalance ? received : walletBalance;

/** Did a step that was started (balance snapshot `before`) already move the wallet by `expected`? */
export const balanceShowsReceived = (before: bigint, now: bigint, expected: bigint): boolean =>
  expected > 0n && now - before >= (expected * 99n) / 100n;
export const balanceShowsDeposited = (before: bigint, now: bigint, amount: bigint): boolean =>
  amount > 0n && before - now >= (amount * 99n) / 100n;

export const isOpen = (j: BridgeJourney): boolean =>
  j.stage !== 'complete' && j.stage !== 'kept' && j.stage !== 'failed';

// ── Shared store (localStorage-backed, one copy for every component) ────────────────────────────

const STORAGE_KEY = 'spield.bridgeJourneys.v1';
const MAX_JOURNEYS = 25;
let journeys: BridgeJourney[] = [];
let loaded = false;
const listeners = new Set<() => void>();

const load = (): BridgeJourney[] => {
  if (typeof window === 'undefined') return [];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(parsed)
      ? (parsed as BridgeJourney[]).filter((j) => typeof j?.id === 'string' && typeof j?.stage === 'string')
      : [];
  } catch {
    return [];
  }
};

const ensureLoaded = () => {
  if (!loaded) {
    journeys = load();
    loaded = true;
  }
};

const commit = (next: BridgeJourney[]) => {
  // Never drop an unfinished journey to make room: it may hold a burn that still needs receiving
  // (Circle can only find it by this record's hash). Only finished ones are trimmed.
  const open = next.filter(isOpen);
  const done = next.filter((j) => !isOpen(j));
  journeys = [...open, ...done]
    .slice(0, Math.max(MAX_JOURNEYS, open.length))
    .sort((a, b) => b.startedAt - a.startedAt);
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(STORAGE_KEY, JSON.stringify(journeys));
  } catch {
    // Storage may be unavailable (private mode). The journey still runs; it just cannot resume.
  }
  listeners.forEach((l) => l());
};

export const journeyStore = {
  all: (): BridgeJourney[] => {
    ensureLoaded();
    return journeys;
  },
  get: (id: string): BridgeJourney | undefined => journeyStore.all().find((j) => j.id === id),
  add: (j: BridgeJourney) => {
    ensureLoaded();
    if (journeys.some((x) => x.id === j.id)) return;
    commit([j, ...journeys]);
  },
  update: (id: string, patch: Partial<BridgeJourney>): BridgeJourney | undefined => {
    ensureLoaded();
    let updated: BridgeJourney | undefined;
    commit(journeys.map((j) => (j.id === id ? (updated = { ...j, ...patch, updatedAt: Date.now() }) : j)));
    return updated;
  },
  remove: (id: string) => {
    ensureLoaded();
    commit(journeys.filter((j) => j.id !== id));
  },
  subscribe: (l: () => void) => {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};

/** Every journey on `network`, newest first, re-rendering on any change. */
export const useJourneys = (network: NetworkKey): BridgeJourney[] => {
  const all = useSyncExternalStore(journeyStore.subscribe, journeyStore.all, () => []);
  return all.filter((j) => j.environment === network);
};
