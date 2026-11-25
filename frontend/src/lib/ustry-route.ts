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

/** `sr` is the Blend-backed SR share (see `blend-route.ts`). `chain` is USDC on another chain
 *  (its network icon comes from `chain`), `lp` a liquidity position. */
export type RouteNodeKind = 'usdc' | 'ustry' | 'ptyt' | 'pt' | 'yt' | 'receipt' | 'sr' | 'chain' | 'lp';
export type RouteNode = { kind: RouteNodeKind; label: string; chain?: string };
export type RouteEdge = {
  /** `dex`: the Stellar DEX swap. `series`: the series contract call. `market`: a trade on a
   *  PT/YT market. `blend`: a supply to, or withdrawal from, the Blend lending pool. */
  kind: 'dex' | 'series' | 'market' | 'blend' | 'cctp';
  /** Pill on the connector. `short` is used where the strip is narrow. */
  label: string;
  short: string;
  /** Status line while this edge's transaction is in flight. */
  doing: string;
  /**
   * Which wallet signature (0-based) carries this edge. Omitted means one signature per edge,
   * which is every USTRY route. Blend's router performs two hops in one signature, so its edges
   * share an index.
   */
  tx?: number;
  /** Wallet confirmations this hop takes (default 1). A Circle CCTP hop spans approve + send on
   *  one chain and the receive on the other. */
  signatures?: number;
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

/** A plain USDC ↔ USTRY swap on the Stellar DEX: one transaction, no series call. */
export function swapRoute(direction: 'buy' | 'sell'): FundRoute {
  return direction === 'buy'
    ? { nodes: [USDC, USTRY], edges: [DEX('USDC', 'USTRY')] }
    : { nodes: [USTRY, USDC], edges: [DEX('USTRY', 'USDC')] };
}

/** What a PT/YT trade is paid with or paid out in (USTRY, USDC or sUSTRY receipts). */
export type TradeRouteAsset = 'ustry' | 'usdc' | 'sustry';
const RECEIPT: RouteNode = { kind: 'receipt', label: 'sUSTRY' };
const WITHDRAW: RouteEdge = {
  kind: 'series',
  label: 'Withdraw',
  short: 'Withdraw',
  doing: 'Withdrawing sUSTRY to USTRY',
};
const DEPOSIT: RouteEdge = {
  kind: 'series',
  label: 'Deposit',
  short: 'Deposit',
  doing: 'Depositing USTRY as sUSTRY',
};

/**
 * How a PT/YT trade on the PT/USTRY market moves the user's funds. The market settles in USTRY,
 * so USDC adds a DEX swap and sUSTRY a receipt withdrawal before a buy (or after a sale) — each
 * one more transaction, as the trade panel runs them.
 */
export function tradeRoute(side: 'buy' | 'sell', leg: 'pt' | 'yt', asset: TradeRouteAsset): FundRoute {
  const token: RouteNode = leg === 'pt' ? { kind: 'pt', label: 'PT' } : { kind: 'yt', label: 'YT' };
  const name = leg.toUpperCase();
  const market: RouteEdge = {
    kind: 'market',
    label: side === 'buy' ? `Buy ${name}` : `Sell ${name}`,
    short: side === 'buy' ? 'Buy' : 'Sell',
    doing: side === 'buy' ? `Buying ${name} on the PT/USTRY market` : `Selling ${name} on the PT/USTRY market`,
  };
  if (side === 'buy')
    return asset === 'usdc'
      ? { nodes: [USDC, USTRY, token], edges: [DEX('USDC', 'USTRY'), market] }
      : asset === 'sustry'
        ? { nodes: [RECEIPT, USTRY, token], edges: [WITHDRAW, market] }
        : { nodes: [USTRY, token], edges: [market] };
  return asset === 'usdc'
    ? { nodes: [token, USTRY, USDC], edges: [market, DEX('USTRY', 'USDC')] }
    : asset === 'sustry'
      ? { nodes: [token, USTRY, RECEIPT], edges: [market, DEPOSIT] }
      : { nodes: [token, USTRY], edges: [market] };
}
