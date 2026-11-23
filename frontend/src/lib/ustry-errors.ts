/**
 * Plain-English messages for every error a USTRY v2 series or its PT/USTRY market can raise.
 *
 * Error codes are per contract, and they overlap: series codes 6, 9, 10, 11, 12 and 13 are also
 * Stellar Asset Contract (SAC) codes, and market codes 3, 10 and 11 mean something else inside the
 * USTRY token. So the contract that actually reverted is identified first (the deepest failing
 * diagnostic event in the simulation log) and only that contract's table applies. When the failure
 * carries no contract id, the called method decides between series, market and token.
 *
 * The tables are derived from the contract enums:
 * - `SeriesError` in `contracts/ustry-series/src/lib.rs` (codes 1 to 16);
 * - `MarketError` (120 to 129) and the shared `Error` codes the market raises
 *   (`contracts/shared/src/errors.rs`);
 * - the SAC and the claim tokens, which the series and the market call into.
 * `scripts/test-ustry-errors.mjs` checks that every code in those enums has a message.
 */
import type { UstryContractSet } from './series';

/** `SeriesError` (ustry-series). Codes the contract does not raise today are kept so a later
 *  build never shows a raw number. */
export const SERIES_ERRORS: Record<number, string> = {
  1: 'The series configuration was rejected. Refresh and try again.',
  2: 'Enter an amount greater than zero.',
  3: 'You do not hold that much. Before the series is finalized, PT can only be redeemed together with the same amount of YT.',
  4: 'This series has matured, so new deposits and splits are closed. Exits still work.',
  5: 'The series has not matured yet.',
  6: 'The NAV feed could not be read, so new deposits and splits are closed. Redeeming, claiming and withdrawing do not need it.',
  7: 'The NAV is older than the series allows, so new deposits and splits are closed until a fresh price is published. Exits still work.',
  8: 'The series cannot be finalized yet. It needs a NAV price dated after expiry, or the grace period to end.',
  9: 'NAV is below its previous high, so new deposits and splits are closed. Exits still work.',
  10: 'You would receive less than your minimum, so nothing was sent. Refresh and try again.',
  11: 'The amount is out of range, or too small to convert at the current NAV.',
  12: 'The series holds less USTRY than it owes (likely an issuer clawback), so it pays nothing out until the shortfall is restored.',
  13: 'The series is not linked to its receipt, PT and YT tokens.',
  14: 'New deposits and splits are paused. Exits still work.',
  15: 'This would pass a series cap: the receipt cap for sUSTRY deposits, or the split cap for new PT and YT. Try a smaller amount. Exits still work.',
  16: 'The series has not been finalized yet. Finalize it first, then redeem.',
};

/**
 * `spield-ustry-market`: its own codes (120 to 129) plus the shared `Error` codes its entry points
 * and admin calls raise. Codes 3, 10 and 11 also exist inside the USTRY token; see
 * {@link MARKET_TOKEN_ERRORS}, which takes precedence in trade and liquidity calls.
 */
export const MARKET_ERRORS: Record<number, string> = {
  1: 'The market is already set up.',
  2: 'The market is not set up yet.',
  3: 'Only the market admin can do this.',
  4: 'The market is paused for trading. Liquidity can still be withdrawn.',
  5: 'Enter an amount greater than zero.',
  6: 'The amount is too large for the pool arithmetic.',
  7: 'No admin change is waiting to be accepted.',
  8: 'No upgrade is scheduled.',
  9: 'The scheduled change is still inside its waiting period.',
  10: 'The waiting period is outside the allowed range.',
  11: 'The token does not use the expected number of decimals.',
  42: 'The series paid out less USTRY than the sale required. Try a smaller amount.',
  80: 'The pool cannot fill this size. Try a smaller amount.',
  81: 'The price moved past your limit, so nothing was traded. Refresh the quote and try again.',
  83: 'You do not hold that many liquidity shares.',
  84: 'That deposit does not match the pool ratio. Use the suggested USTRY amount. Opening an empty pool needs the market admin and PT between 1% and 99% of the pool value.',
  85: 'That fee is above the allowed ceiling.',
  101: 'This series has matured, so the market no longer trades. Remove liquidity and redeem PT on Deposit.',
  104: 'That treasury share is above the allowed ceiling.',
  105: 'You would receive less than your minimum, so nothing was traded.',
  106: 'That amount is too small to trade.',
  120: 'The NAV feed is unavailable, so YT cannot be bought right now. PT trades and YT sales still work.',
  121: 'The NAV is stale, so YT cannot be bought until a fresh price is published. PT trades and YT sales still work.',
  122: 'NAV is below its previous high, so the series is not minting new YT. PT trades and YT sales still work.',
  123: 'The series is paused for new deposits, so YT cannot be bought. Everything else still works.',
  124: 'The series split cap (PT and YT) is reached, so no new YT can be minted. PT trades and YT sales still work.',
  125: 'The series holds less USTRY than it owes (likely an issuer clawback). YT trades are frozen until it is restored.',
  126: 'The pool holds less than its recorded reserves (likely an issuer clawback). Trading is frozen. Liquidity withdrawals are paid pro-rata from what is held.',
  127: 'This market is not linked to a valid series.',
  128: 'The series refused the operation. Refresh and check your balances and the NAV.',
  129: 'No fee change is scheduled.',
};

/** Stellar Asset Contract errors (the USTRY token) that a transfer inside a call can raise. */
export const SAC_ERRORS: Record<number, string> = {
  1: 'The USTRY token hit an internal error. Try again.',
  2: 'The USTRY token does not support that operation.',
  3: 'The USTRY token is already set up.',
  4: 'The USTRY token refused the signature.',
  5: 'The USTRY token could not verify the signature.',
  6: 'An account in this transfer does not exist on the network yet. Fund it first.',
  8: 'The USTRY amount cannot be negative.',
  9: 'The USTRY allowance is too small for this amount.',
  10: 'Your wallet does not hold enough USTRY for this. Refresh your balance and try a smaller amount.',
  11: 'This USTRY balance is frozen by the issuer, so it cannot move right now.',
  12: 'The USTRY amount is too large for the token to handle.',
  13: 'This wallet has no USTRY trustline. Add the trustline, then try again.',
};

/** Receipt, PT and YT token contracts (the shared `rwa-token` enum). */
export const CLAIM_TOKEN_ERRORS: Record<number, string> = {
  3: 'You do not hold that much of this token.',
  5: 'Enter an amount greater than zero.',
  100: 'The spender allowance is smaller than the amount being moved.',
};

/**
 * With no diagnostic naming the reverting contract, a market trade or liquidity call can only be
 * failing inside a token it moves: the market's own trade and liquidity entry points never raise
 * these codes. They are kept out of {@link MARKET_ERRORS} so an admin call cannot collide.
 */
export const MARKET_TOKEN_ERRORS: Record<number, string> = {
  3: 'Your wallet does not hold that much PT or YT. Refresh your balances and try a smaller amount.',
  10: SAC_ERRORS[10],
  11: SAC_ERRORS[11],
  13: SAC_ERRORS[13],
};

/** Series entry points, as the dApp calls them. */
export const SERIES_METHODS: ReadonlySet<string> = new Set([
  'deposit',
  'deposit_split',
  'split',
  'withdraw_receipts',
  'redeem',
  'claim_yield',
  'finalize',
  'sync',
]);
/** Market trade and liquidity entry points, where the token codes above can surface. */
export const MARKET_TOKEN_METHODS: ReadonlySet<string> = new Set([
  'swap_exact_asset_for_pt',
  'swap_exact_pt_for_asset',
  'buy_yt_exact_out',
  'sell_yt_exact_in',
  'add_liquidity',
  'remove_liquidity',
]);

const TRUSTLINE_MISSING = 'This wallet needs a USTRY trustline for this transaction. Add the USTRY trustline, then try again.';
const NOT_ENOUGH_USTRY_OR_MIN = 'You would receive less than your minimum, or your wallet does not hold enough USTRY.';
const LP_MOVED =
  'The pool moved while you were confirming, so your payout would have fallen below your limit. Nothing was removed. Try again, or raise the tolerance.';
const LP_ADD_AUTH =
  'Opening an empty pool needs the market admin to sign as well. Only the admin can add the first liquidity.';
/** The series itself says "insolvent"; the app says what the user sees. */
const BARE_TWELVE =
  'The series reports it holds less USTRY than it owes (likely an issuer clawback), or the USTRY token refused the amount. Refresh and try again.';

const label = (method: string) => method.replaceAll('_', ' ');

/** The root failure in a host error: the deepest failing diagnostic event (the log is newest
 *  first, so it is the last one), else the bare `Error(Contract, #N)`. */
export function rootFailure(raw: string): { contract?: string; code?: number } {
  const events = [
    ...(raw || '').matchAll(/contract:(C[A-Z2-7]{55}), topics:\[error, Error\(Contract, #(\d+)\)\]/g),
  ];
  const root = events.at(-1);
  if (root) return { contract: root[1], code: Number(root[2]) };
  const bare = /Error\(Contract, #(\d+)\)/.exec(raw || '');
  return bare ? { code: Number(bare[1]) } : {};
}

const dateTimeUtc = (secs: number) =>
  new Date(secs * 1000).toLocaleString('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }) + ' UTC';

type Scope = Pick<UstryContractSet, 'series' | 'asset' | 'receipt' | 'pt' | 'yt'> &
  Partial<Pick<UstryContractSet, 'market' | 'expiry' | 'grace'>>;

function seriesMessage(code: number, method: string, scope?: Scope): string | undefined {
  if (code === 8 && scope?.expiry !== undefined && scope.grace !== undefined)
    return `The series cannot be finalized yet. It needs a NAV price dated after expiry, or the grace period to end on ${dateTimeUtc(scope.expiry + scope.grace)}.`;
  if (code === 3) {
    if (method === 'split' || method === 'withdraw_receipts') return 'You do not hold that many sUSTRY receipts.';
    if (method === 'redeem')
      return 'You do not hold that much PT. Until the series is finalized, PT can only be redeemed together with the same amount of YT.';
    if (method === 'transfer') return 'You do not hold that much of this token.';
  }
  return SERIES_ERRORS[code];
}

/**
 * Turn a simulation failure from a USTRY v2 series, its market or the tokens they call into plain
 * English. `scope` names the contracts so the failing one can be told apart; without it the
 * method alone decides (used by callers that do not hold a contract set).
 */
export function ustryErrorMessage(raw: string, method: string, scope?: Scope): string {
  const text = raw || '';
  if (/trustline entry is missing/.test(text)) return TRUSTLINE_MISSING;
  if (/Error\(Auth,/.test(text) && method === 'add_liquidity') return LP_ADD_AUTH;
  const { contract, code } = rootFailure(text);
  const seriesCall = SERIES_METHODS.has(method) || method === 'transfer';
  const generic = () =>
    seriesCall
      ? `USTRY ${label(method)} was rejected. Refresh the series and check balances, NAV, minimum output and the USTRY trustline. ${text.slice(0, 160)}`
      : `${label(method)} was rejected. Refresh and check balances. ${text.slice(0, 160)}`;
  if (code === undefined) {
    if (/balance is not sufficient|resulting balance is not within the allowed range/.test(text))
      return SAC_ERRORS[10];
    return generic();
  }
  const unknown = (owner: string) => `${label(method)} failed with ${owner} contract error #${code}.`;

  if (scope && contract) {
    if (contract === scope.series) return seriesMessage(code, method, scope) ?? unknown('series');
    if (scope.market && contract === scope.market)
      return (
        (method === 'remove_liquidity' && (code === 81 || code === 105) ? LP_MOVED : undefined) ??
        MARKET_ERRORS[code] ??
        unknown('market')
      );
    if (contract === scope.asset) return SAC_ERRORS[code] ?? unknown('USTRY token');
    if (contract === scope.receipt || contract === scope.pt || contract === scope.yt)
      return CLAIM_TOKEN_ERRORS[code] ?? unknown('token');
    return unknown('another');
  }

  // No contract id: the method decides.
  if (seriesCall) {
    // #13 is `Binding` in the series, which only fails at deploy time. In a user call it is the
    // asset contract's missing trustline.
    if (code === 13) return SAC_ERRORS[13];
    if (code === 12) return BARE_TWELVE;
    if (code === 10 && (method === 'deposit_split' || method === 'split')) return NOT_ENOUGH_USTRY_OR_MIN;
    if (method === 'transfer') return CLAIM_TOKEN_ERRORS[code] ?? seriesMessage(code, method, scope) ?? generic();
    return seriesMessage(code, method, scope) ?? generic();
  }
  if (method === 'remove_liquidity' && (code === 81 || code === 105)) return LP_MOVED;
  if (MARKET_TOKEN_METHODS.has(method)) return MARKET_TOKEN_ERRORS[code] ?? MARKET_ERRORS[code] ?? generic();
  return MARKET_ERRORS[code] ?? generic();
}

/** A formatter for `writeContract`: series, market and token errors told apart by contract. */
export const ustryErrorResolver =
  (scope: Scope) =>
  (raw: string, method: string): string =>
    ustryErrorMessage(raw, method, scope);
