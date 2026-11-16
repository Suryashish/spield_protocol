/**
 * How a USTRY deposit or exit moves the user's funds, as data. The deposit card draws it (the
 * route strip) and runs it (one wallet confirmation per edge), so what the user is shown and
 * what the app signs come from the same description.
 *
 * Two funding assets:
 * - USDC: swapped for USTRY on the Stellar DEX in the user's own wallet, then deposited (or the
 *   reverse on exit). Two transactions, because a Soroban call cannot share a transaction with
 *   a classic path payment.
 * - USTRY: deposited into, or paid out of, the series directly. One transaction, no swap, and
 *   on exit no NAV feed or DEX liquidity involved at all.
 */

export type FundAsset = 'usdc' | 'ustry';
export type RouteProduct = 'receipt' | 'ptyt';
export type RouteDirection = 'enter' | 'exit';

export type RouteNodeKind = 'usdc' | 'ustry' | 'ptyt' | 'pt' | 'receipt';
export type RouteNode = { kind: RouteNodeKind; label: string };
export type RouteEdge = {
  /** `dex`: the Stellar DEX swap. `series`: the series contract call. */
  kind: 'dex' | 'series';
  /** Pill on the connector. `short` is used where the strip is narrow. */
  label: string;
  short: string;
  /** Status line while this edge's transaction is in flight. */
  doing: string;
};
export type FundRoute = {
  nodes: RouteNode[];
  edges: RouteEdge[];
};

const USDC: RouteNode = { kind: 'usdc', label: 'USDC' };
const USTRY: RouteNode = { kind: 'ustry', label: 'USTRY' };
const DEX = (from: string, to: string): RouteEdge => ({
  kind: 'dex',
  label: 'Stellar DEX',
  short: 'DEX',
  doing: `Swapping ${from} for ${to} on the Stellar DEX`,
});

export function fundRoute(
  product: RouteProduct,
  direction: RouteDirection,
  asset: FundAsset,
  matured = false,
): FundRoute {
  const position: RouteNode =
    product === 'receipt'
      ? { kind: 'receipt', label: 'sUSTRY' }
      : matured
        ? { kind: 'pt', label: 'PT' }
        : { kind: 'ptyt', label: 'PT + YT' };
  const action =
    product === 'receipt'
      ? direction === 'enter'
        ? 'Deposit'
        : 'Withdraw'
      : direction === 'enter'
        ? 'Mint'
        : matured
          ? 'Redeem'
          : 'Combine';
  const series: RouteEdge = {
    kind: 'series',
    label: action,
    short: action,
    doing:
      direction === 'enter'
        ? product === 'receipt'
          ? 'Depositing USTRY into the series for sUSTRY'
          : 'Depositing USTRY and minting PT + YT'
        : product === 'receipt'
          ? 'Withdrawing USTRY from the series'
          : matured
            ? 'Redeeming PT for its USTRY'
            : 'Burning PT + YT for their USTRY',
  };
  if (direction === 'enter')
    return asset === 'usdc'
      ? { nodes: [USDC, USTRY, position], edges: [DEX('USDC', 'USTRY'), series] }
      : { nodes: [USTRY, position], edges: [series] };
  return asset === 'usdc'
    ? { nodes: [position, USTRY, USDC], edges: [series, DEX('USTRY', 'USDC')] }
    : { nodes: [position, USTRY], edges: [series] };
}
