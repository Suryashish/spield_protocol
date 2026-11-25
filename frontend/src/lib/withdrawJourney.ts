import { useSyncExternalStore } from 'react';

import type { StellarAsset, UstryJourneyContracts } from './bridgeJourney';
import { CCTP_USDC, USDC_CONVERSION, cctpUsdcContract } from './bridgeJourney';
import type { NetworkKey } from './series';
import { getCctpConfig, isSolanaSource, type CctpSource } from './cctp';
import { NETWORK_KEY } from './config';

/**
 * **Redeem a fixed-rate receipt to another chain, as one journey.** The mirror of the deposit
 * journey (`bridgeJourney.ts`):
 *
 * ```text
 *  srvault.redeem ──► USDC in the user's Stellar wallet ──(testnet: swap into Circle's USDC)──►
 *  approve + deposit_for_burn on Stellar ──► Circle attestation ──► receiveMessage on the EVM chain
 * ```
 *
 * Same safety rule: funds only move with the user's signature, and every pause leaves them as
 * USDC in the user's OWN wallet — on Stellar until the burn, then minted only to the user's own EVM
 * address, which the attested message itself is checked to name.
 *
 * Same resume discipline: every step re-reads the chain before acting. The burn's hash is saved
 * BEFORE it is sent (Circle can only find a burn by it), and the destination mint is checked
 * against `usedNonces` so it is never submitted twice.
 */

export type WithdrawStage =
  /** Liquidity only: remove the LP shares from the pool, into PT + SR in the Stellar wallet. */
  | 'removing'
  /** Liquidity only: turn the PT into USDC (sold before maturity, redeemed at face after it). */
  | 'exitingPt'
  /** Redeem the matured receipt (or unwrap the SR) into USDC in the Stellar wallet. */
  | 'redeeming'
  /** Testnet only: swap the vault's USDC into Circle's USDC, the one CCTP burns. */
  | 'converting'
  /** USTRY sources only: swap the USTRY the exit paid into Circle's USDC (NAV-bounded). */
  | 'swapping'
  /** Let Circle's TokenMessengerMinter take the amount (Circle's flow approves before burning). */
  | 'approving'
  /** Burn on Stellar for the user's EVM address. */
  | 'burning'
  /** Waiting for Circle to attest the burn. */
  | 'attesting'
  /** Mint on the destination chain (the user's EVM wallet signs and pays the gas). */
  | 'receiving'
  | 'complete';

/**
 * The `ustry*` sources are the USTRY product. Each exit pays USTRY into the wallet, which is then
 * swapped into Circle's USDC on the Stellar exchange (stage `swapping`) and sent:
 *  - `ustryUnwrap`: series `withdraw_receipts` (sUSTRY → USTRY, 1:1), stage `redeeming`;
 *  - `ustryCombine`: series `redeem` (PT + YT before finalization, PT alone after), `exitingPt`;
 *  - `ustrySellPt` / `ustrySellYt`: a market sale (PT after maturity is redeemed at face once the
 *    series is finalized), `exitingPt`;
 *  - `ustryLpRemove`: `remove_liquidity` into PT + USTRY (`removing`), then the PT side is sold or
 *    redeemed (`exitingPt`) or kept.
 */
export type WithdrawSource =
  | 'receipt' | 'sr' | 'lp' | 'redeemPy' | 'sellPt' | 'sellYt'
  | 'ustryUnwrap' | 'ustryCombine' | 'ustrySellPt' | 'ustrySellYt' | 'ustryLpRemove';

/** Sources whose first step is a router/market exit of PT or YT (the `exitingPt` stage). */
export const EXIT_FIRST: readonly WithdrawSource[] = ['redeemPy', 'sellPt', 'sellYt'];

export const USTRY_SOURCES: readonly WithdrawSource[] = ['ustryUnwrap', 'ustryCombine', 'ustrySellPt', 'ustrySellYt', 'ustryLpRemove'];
/** USTRY sources whose first step is the `exitingPt` stage. */
export const USTRY_EXIT_FIRST: readonly WithdrawSource[] = ['ustryCombine', 'ustrySellPt', 'ustrySellYt'];
export const isUstrySource = (s: WithdrawSource | undefined): boolean => !!s && USTRY_SOURCES.includes(s);

export type WithdrawJourney = {
  id: string;
  environment: NetworkKey;
  recipient: string; // Stellar address that owns the receipt
  seriesId: string;
  seriesName: string;
  vault: string;
  /** The vault's USDC contract (what redeem pays). */
  vaultUsdc: string;
  /**
   * What is turned into USDC first: a matured vault receipt (`receipt`, the default — journeys saved
   * before this field existed are receipt journeys), SR shares unwrapped (`sr`), or liquidity
   * removed from the PT/SR pool (`lp`) and both of its sides turned into USDC, PT + YT redeemed
   * at face (`redeemPy`, the Deposit page), or PT / YT sold on the market (`sellPt` / `sellYt`).
   */
  source?: WithdrawSource;
  /** The series' yield engine: its `balance` is the YT balance (`sellYt`). */
  yieldEngine?: string;
  /** Set when the user cancelled before anything was sold: nothing moved. */
  cancelled?: boolean;
  /** The SR contract and the shares to unwrap, for `source: 'sr'` (and `lp`, once removed). */
  sr?: string;
  srShares?: string;

  // -- `source: 'lp'` only --
  market?: string;
  router?: string;
  pt?: string;
  /** The series' maturity: before it the PT is sold on the pool, after it redeemed at face. */
  expiry?: number;
  /** LP shares to remove, 7-decimal. */
  lpShares?: string;
  /** What happens to the PT side: turned into USDC and sent too, or kept as PT on Stellar. */
  ptExit?: 'usdc' | 'keep';
  /** The PT sale the user reviewed: `ptQuoteUnits` USDC for `ptQuoteFor` PT. A worse price pauses. */
  ptQuoteUnits?: string;
  ptQuoteFor?: string;
  removeStartedAt?: number | null;
  removeLpBefore?: string | null;
  removePtBefore?: string | null;
  removeSrBefore?: string | null;
  removeHash?: string | null;
  /** PT and SR the removal paid, 7-decimal. */
  ptOutUnits?: string | null;
  srOutUnits?: string | null;
  ptExitStartedAt?: number | null;
  ptExitPtBefore?: string | null;
  ptExitUsdcBefore?: string | null;
  ptExitHash?: string | null;
  /** USDC the PT turned into, 7-decimal. */
  ptUsdcUnits?: string | null;

  // -- `source: 'ustry*'` (see `ustryJourney.ts`). These sources reuse the fields above in USTRY:
  //    `srShares` = sUSTRY receipts to unwrap; `ptOutUnits` = PT face / PT / YT to exit;
  //    `srOutUnits` = USTRY the LP removal paid; `ptUsdcUnits` = USTRY the PT/YT exit paid;
  //    `removeSrBefore` / `ptExitUsdcBefore` = USTRY balance snapshots; `ptQuoteUnits` = USTRY
  //    the reviewed sale paid for `ptQuoteFor` PT / YT; `redeemedUnits` = USDC the swap paid. --
  /** The USTRY series' contracts, stored at start. Set exactly when the source is a USTRY one. */
  ustry?: UstryJourneyContracts;
  /** Set when an exit transaction was signed (it may still land for ~180 s after). */
  actionSignedAt?: number | null;
  /** `ustryUnwrap`: started-marker and the USTRY balance before the withdrawal. */
  actionStartedAt?: number | null;
  actionInBefore?: string | null;
  actionUstryBefore?: string | null;
  /** The most USTRY the current exit should pay (an over-delivery beyond it is not swept up). */
  ustryExpectedUnits?: string | null;
  /** USTRY this journey's exits produced, to be swapped into USDC. */
  ustryUnits?: string | null;
  swapInUnits?: string | null;
  swapQuoteUnits?: string | null;
  swapMinUnits?: string | null;
  swapStartedAt?: number | null;
  swapSubmittedAt?: number | null;
  swapInBefore?: string | null;
  swapOutBefore?: string | null;
  swapHash?: string | null;
  /** The user closed the journey at the swap and kept the USTRY on Stellar. */
  keptUstry?: boolean;
  /** The user closed the journey before any burn (nothing left to send, or over Circle's limit). */
  closedUnsent?: boolean;
  /** The receipt id for `source: 'receipt'` (-1 for an SR withdrawal). */
  receiptId: number;
  /** What the receipt still owed / what the SR was worth when the journey started, 7-decimal. */
  expectedPayout: string;

  destChainId: number;
  destChainName: string;
  destShort: string;
  destDomain: number;
  destRpcUrl: string;
  destExplorer: string;
  destNativeSymbol: string;
  /** The user's own EVM address; the ONLY address the USDC can be minted to. */
  destAddress: string;

  /** Set when the vault's USDC must be swapped into Circle's USDC first (testnet). */
  convert: { from: StellarAsset; to: StellarAsset } | null;

  stage: WithdrawStage;
  startedAt: number;
  updatedAt: number;

  redeemStartedAt: number | null;
  redeemBalanceBefore: string | null;
  redeemCollectedBefore: string | null;
  redeemHash: string | null;
  /** Vault USDC the redeem actually paid, 7-decimal. */
  redeemedUnits: string | null;

  convertStartedAt: number | null;
  convertBalanceBefore: string | null;
  convertHash: string | null;
  convertedUnits: string | null;

  /** Circle USDC burned, 7-decimal (a multiple of 10). */
  burnUnits: string | null;
  maxFeeUnits: string | null;
  approveHash: string | null;
  burnHash: string | null;
  burnSubmittedAt: number | null;

  message: string | null;
  attestation: string | null;
  nonce: string | null;
  /** USDC minted on the destination chain, 6-decimal. */
  mintedUnits: string | null;
  receiveHash: string | null;

  error: string | null;
};

export type WithdrawStart = Pick<
  WithdrawJourney,
  | 'environment' | 'recipient' | 'seriesId' | 'seriesName' | 'vault' | 'vaultUsdc' | 'receiptId'
  | 'expectedPayout' | 'destChainId' | 'destChainName' | 'destShort' | 'destDomain' | 'destRpcUrl'
  | 'destExplorer' | 'destNativeSymbol' | 'destAddress' | 'convert' | 'source' | 'sr' | 'srShares'
  | 'market' | 'router' | 'pt' | 'expiry' | 'lpShares' | 'ptExit' | 'ptQuoteUnits' | 'ptQuoteFor'
  | 'yieldEngine' | 'ptOutUnits' | 'ustry'
>;

export const createWithdrawal = (start: WithdrawStart, nowMs: number): WithdrawJourney => ({
  ...start,
  id: `w-${start.environment}-${start.source && start.source !== 'receipt' ? start.source : start.receiptId}-${nowMs}`,
  stage: start.source === 'lp' || start.source === 'ustryLpRemove'
    ? 'removing'
    : start.source && (EXIT_FIRST.includes(start.source) || USTRY_EXIT_FIRST.includes(start.source))
      ? 'exitingPt'
      : 'redeeming',
  ...(start.ustry
    ? {
        actionSignedAt: null,
        actionStartedAt: null,
        actionInBefore: null,
        actionUstryBefore: null,
        ustryExpectedUnits: null,
        ustryUnits: null,
        swapInUnits: null,
        swapQuoteUnits: null,
        swapMinUnits: null,
        swapStartedAt: null,
        swapSubmittedAt: null,
        swapInBefore: null,
        swapOutBefore: null,
        swapHash: null,
      }
    : {}),
  startedAt: nowMs,
  updatedAt: nowMs,
  removeStartedAt: null,
  removeLpBefore: null,
  removePtBefore: null,
  removeSrBefore: null,
  removeHash: null,
  ptOutUnits: start.ptOutUnits ?? null,
  srOutUnits: null,
  ptExitStartedAt: null,
  ptExitPtBefore: null,
  ptExitUsdcBefore: null,
  ptExitHash: null,
  ptUsdcUnits: null,
  redeemStartedAt: null,
  redeemBalanceBefore: null,
  redeemCollectedBefore: null,
  redeemHash: null,
  redeemedUnits: null,
  convertStartedAt: null,
  convertBalanceBefore: null,
  convertHash: null,
  convertedUnits: null,
  burnUnits: null,
  maxFeeUnits: null,
  approveHash: null,
  burnHash: null,
  burnSubmittedAt: null,
  message: null,
  attestation: null,
  nonce: null,
  mintedUnits: null,
  receiveHash: null,
  error: null,
});

/**
 * The swap a withdrawal from a vault paying `vaultUsdc` needs before Circle can burn it: null when
 * the vault already pays Circle's USDC (mainnet), `undefined` when there is no known route.
 */
export const withdrawConversionFor = (
  network: NetworkKey,
  vaultUsdc: string,
): { from: StellarAsset; to: StellarAsset } | null | undefined => {
  if (vaultUsdc === cctpUsdcContract(network)) return null;
  const c = USDC_CONVERSION[network];
  return c && c.toContract === vaultUsdc ? { from: c.to, to: CCTP_USDC[network] } : undefined;
};

/**
 * EVM chains Circle can mint to from Stellar on this network. Solana is excluded: receiving there
 * needs a different program call and a pre-created token account, neither documented for
 * Stellar-sourced transfers.
 */
export const withdrawChains = (): CctpSource[] =>
  getCctpConfig(NETWORK_KEY).sources.filter((s) => !isSolanaSource(s));

export const isWithdrawOpen = (j: WithdrawJourney): boolean => j.stage !== 'complete';

/** Has a burn been sent (or may have been)? From then on the journey must never be abandoned. */
export const pastPointOfNoReturn = (j: WithdrawJourney): boolean =>
  j.burnHash !== null || ['attesting', 'receiving', 'complete'].includes(j.stage);

// ── Shared store (localStorage-backed, one copy for every component) ────────────────────────────

const STORAGE_KEY = 'spield.withdrawJourneys.v1';
const MAX = 25;
let items: WithdrawJourney[] = [];
let loaded = false;
const listeners = new Set<() => void>();

const ensureLoaded = () => {
  if (loaded) return;
  loaded = true;
  if (typeof window === 'undefined') return;
  try {
    const parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '[]');
    items = Array.isArray(parsed)
      ? (parsed as WithdrawJourney[]).filter((j) => typeof j?.id === 'string' && typeof j?.stage === 'string')
      : [];
  } catch {
    items = [];
  }
};

const commit = (next: WithdrawJourney[]) => {
  // Never drop an unfinished withdrawal to make room: it may hold a burn that still needs minting.
  const open = next.filter(isWithdrawOpen);
  const done = next.filter((j) => !isWithdrawOpen(j));
  items = [...open, ...done].slice(0, Math.max(MAX, open.length)).sort((a, b) => b.startedAt - a.startedAt);
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    // Storage unavailable: the journey still runs in this tab; it just cannot resume after a reload.
  }
  listeners.forEach((l) => l());
};

export const withdrawStore = {
  all: (): WithdrawJourney[] => {
    ensureLoaded();
    return items;
  },
  get: (id: string) => withdrawStore.all().find((j) => j.id === id),
  add: (j: WithdrawJourney) => {
    ensureLoaded();
    if (!items.some((x) => x.id === j.id)) commit([j, ...items]);
  },
  update: (id: string, patch: Partial<WithdrawJourney>): WithdrawJourney | undefined => {
    ensureLoaded();
    let updated: WithdrawJourney | undefined;
    commit(items.map((j) => (j.id === id ? (updated = { ...j, ...patch, updatedAt: Date.now() }) : j)));
    return updated;
  },
  /** Only a finished withdrawal can be removed from the list. */
  remove: (id: string) => {
    ensureLoaded();
    commit(items.filter((j) => j.id !== id || isWithdrawOpen(j)));
  },
  subscribe: (l: () => void) => {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};

export const useWithdrawals = (network: NetworkKey): WithdrawJourney[] => {
  const all = useSyncExternalStore(withdrawStore.subscribe, withdrawStore.all, () => []);
  return all.filter((j) => j.environment === network);
};

/** The PT sale paused on a worse price: keep the PT instead, and carry on with the SR side. */
export const keepPtAndContinue = (id: string) => {
  const j = withdrawStore.get(id);
  if (!j || j.stage !== 'exitingPt' || j.ptExitStartedAt) return;
  if (j.source === 'ustryLpRemove') {
    // USTRY liquidity: the USTRY side the removal paid goes on to the swap; the PT stays.
    withdrawStore.update(id, { ptExit: 'keep', stage: 'swapping', ptUsdcUnits: '0', ustryUnits: j.srOutUnits ?? '0', error: null });
    return;
  }
  if (isUstrySource(j.source)) return;
  withdrawStore.update(id, { ptExit: 'keep', stage: 'redeeming', ptUsdcUnits: '0', error: null });
};

/**
 * Cancel a sale or redemption that has not started selling (e.g. it paused on a worse price).
 * Nothing has moved yet, so the PT / YT simply stays in the wallet.
 *
 * USTRY sources can also be cancelled at their first step before it started (a pre-check paused
 * them: NAV, route, size, Circle limit): `ustryUnwrap` at `redeeming`, `ustryLpRemove` at
 * `removing`, the others at `exitingPt`.
 */
export const cancelBeforeExit = (id: string) => {
  const j = withdrawStore.get(id);
  if (!j || !j.source) return;
  const ok = EXIT_FIRST.includes(j.source)
    ? j.stage === 'exitingPt' && !j.ptExitStartedAt
    : USTRY_EXIT_FIRST.includes(j.source)
      ? j.stage === 'exitingPt' && !j.ptExitStartedAt && !j.ustryUnits
      : j.source === 'ustryUnwrap'
        ? j.stage === 'redeeming' && !j.actionStartedAt
        : j.source === 'ustryLpRemove'
          ? j.stage === 'removing' && !j.removeStartedAt
          : false;
  if (!ok) return;
  withdrawStore.update(id, { stage: 'complete', cancelled: true, error: null });
};

/**
 * USTRY sources: stop at the swap and keep the USTRY the exit paid in the Stellar wallet (e.g. the
 * exchange has no fair route, or the NAV is unavailable). Nothing has been burned; the journey
 * closes with `keptUstry`. Refused while a swap that was submitted could still land.
 */
export const keepUstryInWallet = (id: string, nowMs = Date.now()) => {
  const j = withdrawStore.get(id);
  if (!j || !isUstrySource(j.source) || j.stage !== 'swapping') return;
  if (j.swapSubmittedAt && nowMs - j.swapSubmittedAt < USTRY_SWAP_SETTLE_MS) return;
  // A swap that was sent and not yet resolved may have landed (the wallet would hold USDC, not
  // USTRY): `keepUstryInWalletChecked` (withdrawJourneyRunner) resolves it from its hash first.
  if (j.swapHash) return;
  withdrawStore.update(id, { stage: 'complete', keptUstry: true, error: null });
};

/**
 * USTRY sources: close a withdrawal that cannot send (nothing of it is left to burn, or it is over
 * Circle's limit), before any burn was signed. Whatever USDC of it remains stays in the Stellar
 * wallet; the journey closes with `closedUnsent`.
 */
export const closeUstryBeforeSend = (id: string) => {
  const j = withdrawStore.get(id);
  if (!j || !isUstrySource(j.source) || j.burnHash || !(j.stage === 'approving' || j.stage === 'burning')) return;
  withdrawStore.update(id, { stage: 'complete', closedUnsent: true, error: null });
};

/** A submitted DEX swap (90 s time bound) may land until this long after it was submitted. */
export const USTRY_SWAP_SETTLE_MS = 3 * 60 * 1000;
/** A signed Soroban action (180 s time bound) may land until this long after it was signed. */
export const USTRY_ACTION_SETTLE_MS = 4 * 60 * 1000;

/** An open withdrawal already working on this receipt (so its Redeem button must not run again). */
export const openWithdrawalFor = (all: WithdrawJourney[], receiptId: number, vault: string) =>
  all.find((j) => isWithdrawOpen(j) && (j.source ?? 'receipt') === 'receipt' && j.receiptId === receiptId && j.vault === vault);
