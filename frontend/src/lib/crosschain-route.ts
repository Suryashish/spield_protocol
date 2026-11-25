import { BurnPendingError } from './cctp';
import type { FundRoute, RouteEdge, RouteNode } from './ustry-route';

/**
 * "How your funds move" routes for every flow that can start or end on another chain, as data for
 * the route strip (`FundRoute`). Two kinds of builders:
 *
 * - **Stellar routes** for each product flow, starting or ending in USDC on Stellar:
 *   Fixed Vault, SR Wrapper, mint/redeem PT + YT, Blend liquidity, USTRY liquidity. (Blend trades
 *   use `blendTradeRoute`, USTRY deposit/wrap/trades `fundRoute` / `tradeRoute`.)
 * - **`crossIn` / `crossOut`** put USDC on another chain in front of (or after) any such route:
 *   Circle CCTP carries it between the user's wallet on that chain and their Stellar wallet, shown
 *   as ONE simple hop (`<Chain> USDC` → Circle CCTP → `Stellar USDC`). A testnet-only conversion
 *   between Circle's USDC and the pool's is folded into that hop, not shown as its own stop.
 *
 * Signature counts follow what the journeys really ask for: a CCTP hop is approve + send on the
 * sending chain (send only from Solana) plus the receive on the other chain.
 */

/** Short display names for the CCTP chains (the strip's node labels are narrow). */
const CHAIN_LABEL: Record<string, string> = {
  ETH: 'Ethereum',
  BASE: 'Base',
  ARB: 'Arbitrum',
  OP: 'OP',
  POL: 'Polygon',
  AVAX: 'Avalanche',
  SOL: 'Solana',
  UNI: 'Unichain',
  LINEA: 'Linea',
  ARC: 'Arc',
};

export type ChainRef = { short: string; name: string; solana?: boolean };

const chainNode = (c: ChainRef): RouteNode => ({
  kind: 'chain',
  label: `${CHAIN_LABEL[c.short] ?? c.short} USDC`,
  chain: c.short,
});

const USDC: RouteNode = { kind: 'usdc', label: 'USDC' };
const SR: RouteNode = { kind: 'sr', label: 'SR' };

const shift = (edges: RouteEdge[], by: number): RouteEdge[] =>
  edges.map((e, i) => ({ ...e, tx: (e.tx ?? i) + by }));

/**
 * USDC on `chain` → Circle CCTP → USDC on Stellar → `route`. `route` must start with USDC on
 * Stellar.
 *
 * Kept deliberately simple for the user: one hop for the whole bridge. Where the product takes a
 * different USDC from the one Circle delivers (testnet Blend), that Stellar DEX conversion is part
 * of this hop (it adds one signature, counted here) rather than a stop of its own.
 */
export function crossIn(route: FundRoute, chain: ChainRef, convert = false): FundRoute {
  if (route.nodes[0]?.kind !== 'usdc') throw new Error('crossIn needs a route that starts in USDC.');
  const cctp: RouteEdge = {
    kind: 'cctp',
    label: 'Circle CCTP',
    short: 'CCTP',
    doing: convert
      ? `Bridging USDC from ${chain.name} to your Stellar wallet through Circle, then converting it for the pool`
      : `Bridging USDC from ${chain.name} to your Stellar wallet through Circle`,
    tx: 0,
    signatures: (chain.solana ? 2 : 3) + (convert ? 1 : 0),
  };
  return {
    nodes: [chainNode(chain), { ...route.nodes[0], label: 'Stellar USDC' }, ...route.nodes.slice(1)],
    edges: [cctp, ...shift(route.edges, 1)],
  };
}

/**
 * `route` → USDC on Stellar → Circle CCTP → USDC on `chain`. `route` must end with USDC on
 * Stellar. As with `crossIn`, a testnet conversion back into Circle USDC is folded into the bridge
 * hop (one more signature) instead of being shown as a stop.
 */
export function crossOut(route: FundRoute, chain: ChainRef, convert = false): FundRoute {
  if (route.nodes.at(-1)?.kind !== 'usdc') throw new Error('crossOut needs a route that ends in USDC.');
  const last = Math.max(-1, ...route.edges.map((e, i) => e.tx ?? i));
  const cctp: RouteEdge = {
    kind: 'cctp',
    label: 'Circle CCTP',
    short: 'CCTP',
    doing: convert
      ? `Converting the USDC, then bridging it from your Stellar wallet to ${chain.name} through Circle`
      : `Bridging USDC from your Stellar wallet to ${chain.name} through Circle`,
    tx: last + 1,
    signatures: 3 + (convert ? 1 : 0),
  };
  return {
    nodes: [...route.nodes.slice(0, -1), { ...route.nodes.at(-1)!, label: 'Stellar USDC' }, chainNode(chain)],
    edges: [...shift(route.edges, 0), cctp],
  };
}

// ── Stellar routes for the Blend product ────────────────────────────────────────────────────────

const supply = (tx: number): RouteEdge => ({
  kind: 'blend',
  label: 'Blend pool',
  short: 'Blend',
  doing: 'Supplying USDC to the Blend pool for SR',
  tx,
});
const withdraw = (tx: number, what = 'USDC'): RouteEdge => ({
  kind: 'blend',
  label: 'Blend pool',
  short: 'Blend',
  doing: `Withdrawing ${what} from the Blend pool`,
  tx,
});

/** Fixed-Rate Vault: one call each way (the vault does its own Blend and market work inside). */
export function vaultRoute(direction: 'enter' | 'exit'): FundRoute {
  const receipt: RouteNode = { kind: 'receipt', label: 'Receipt' };
  return direction === 'enter'
    ? {
        nodes: [USDC, receipt],
        edges: [{ kind: 'series', label: 'Fixed Vault', short: 'Vault', doing: 'Depositing USDC into the Fixed-Rate Vault' }],
      }
    : {
        nodes: [receipt, USDC],
        edges: [{ kind: 'series', label: 'Redeem', short: 'Redeem', doing: 'Redeeming the receipt for its USDC' }],
      };
}

/** SR Wrapper: USDC supplied to Blend for SR, or SR withdrawn back to USDC. One signature. */
export function srWrapRoute(direction: 'enter' | 'exit'): FundRoute {
  return direction === 'enter'
    ? { nodes: [USDC, SR], edges: [supply(0)] }
    : { nodes: [SR, USDC], edges: [withdraw(0)] };
}

/**
 * Deposit page, Blend: mint = wrap into SR, then split SR into PT + YT (two signatures);
 * redeem/combine = one router call that burns PT (+ YT) and withdraws the USDC from Blend.
 */
export function mintRoute(direction: 'enter' | 'exit', matured = false): FundRoute {
  const position: RouteNode = matured ? { kind: 'pt', label: 'PT' } : { kind: 'ptyt', label: 'PT + YT' };
  if (direction === 'enter')
    return {
      nodes: [USDC, SR, position],
      edges: [supply(0), { kind: 'series', label: 'Mint', short: 'Mint', doing: 'Splitting SR into PT + YT', tx: 1 }],
    };
  return {
    nodes: [position, SR, USDC],
    edges: [
      { kind: 'series', label: matured ? 'Redeem' : 'Combine', short: matured ? 'Redeem' : 'Combine', doing: matured ? 'Redeeming PT at face' : 'Burning PT + YT at face', tx: 0 },
      withdraw(0),
    ],
  };
}

/**
 * Blend liquidity. Add: USDC wrapped into SR, then added with PT from the wallet (two signatures).
 * Remove: the position comes out as PT + SR; the SR is withdrawn to USDC, and the PT side is sold
 * for USDC too when `sellPt` (one more signature) or, once `matured`, redeemed at face through the
 * router instead (same signature count).
 */
export function blendLpRoute(direction: 'enter' | 'exit', sellPt = false, matured = false): FundRoute {
  const lp: RouteNode = { kind: 'lp', label: 'LP' };
  if (direction === 'enter')
    return {
      nodes: [USDC, SR, lp],
      edges: [supply(0), { kind: 'market', label: 'Add with PT', short: 'Add', doing: 'Adding SR with your PT to the pool', tx: 1 }],
    };
  const ptHop: RouteEdge = matured
    ? {
        ...withdraw(1, 'the SR'),
        label: 'Redeem PT + Blend',
        short: 'Redeem+Blend',
        doing: 'Redeeming the PT at face and withdrawing the SR from the Blend pool',
        signatures: 2,
      }
    : { ...withdraw(1, 'the SR (and the PT sold)'), label: 'Sell PT + Blend', short: 'Sell+Blend', signatures: 2 };
  return {
    nodes: [lp, { kind: 'sr', label: sellPt ? 'PT + SR' : 'SR' }, USDC],
    edges: [
      { kind: 'market', label: 'Remove', short: 'Remove', doing: 'Removing your liquidity as PT + SR', tx: 0 },
      sellPt ? ptHop : withdraw(1, 'the SR'),
    ],
  };
}

// ── Stellar routes for the USTRY product ────────────────────────────────────────────────────────

const ustryDex = (from: string, to: string): RouteEdge => ({
  kind: 'dex',
  label: 'Stellar DEX',
  short: 'DEX',
  doing: `Swapping ${from} for ${to} on the Stellar DEX`,
});

/**
 * USTRY liquidity, paid in or out in USDC. Add: USDC swapped for USTRY, then added with PT from
 * the wallet. Remove: the position comes out as PT + USTRY (the PT side sold for USTRY when
 * `sellPt`), then the USTRY is swapped for USDC.
 */
export function ustryLpRoute(direction: 'enter' | 'exit', asset: 'usdc' | 'ustry', sellPt = false, matured = false): FundRoute {
  const lp: RouteNode = { kind: 'lp', label: 'LP' };
  const USTRY: RouteNode = { kind: 'ustry', label: 'USTRY' };
  const add: RouteEdge = { kind: 'market', label: 'Add with PT', short: 'Add', doing: 'Adding USTRY with your PT to the pool' };
  // After maturity the PT side is redeemed at the series rather than sold on the pool.
  const ptVerb = matured ? 'redeem' : 'sell';
  const remove: RouteEdge = {
    kind: 'market',
    label: sellPt ? `Remove + ${ptVerb} PT` : 'Remove',
    short: 'Remove',
    doing: sellPt
      ? matured
        ? 'Removing your liquidity and redeeming the PT side for USTRY'
        : 'Removing your liquidity and selling the PT side for USTRY'
      : 'Removing your liquidity as PT + USTRY',
    signatures: sellPt ? 2 : 1,
  };
  if (direction === 'enter')
    return asset === 'usdc'
      ? { nodes: [USDC, USTRY, lp], edges: [ustryDex('USDC', 'USTRY'), add] }
      : { nodes: [USTRY, lp], edges: [add] };
  return asset === 'usdc'
    ? { nodes: [lp, { ...USTRY, label: sellPt ? 'USTRY' : 'PT + USTRY' }, USDC], edges: [remove, ustryDex('USTRY', 'USDC')] }
    : { nodes: [lp, { ...USTRY, label: 'PT + USTRY' }], edges: [{ ...remove, label: 'Remove', signatures: 1 }] };
}

// ── Shared limits and labels for the cross-chain flows ──────────────────────────────────────────

/**
 * Spendable XLM the Stellar wallet should keep for a cross-chain flow's Stellar signatures. Each
 * Stellar step costs well under 0.1 XLM, so this leaves ample room without turning away holders
 * with a small balance above the reserve.
 */
export const MIN_STELLAR_XLM = 1.5;

/**
 * The least USDC (6 decimals) worth sending OUT to another chain: below this, the receive there
 * costs a meaningful share of what arrives.
 */
export const MIN_CROSS_OUT_UNITS = 1_000_000n;
export const TOO_SMALL_TO_SEND =
  'Too small to send to another chain (the receive costs gas there). Redeem on Stellar instead.';

/**
 * Chains whose Standard transfers wait for Ethereum finality. On the others (Polygon, Avalanche,
 * Solana, Arc...) Circle attests Standard quickly, which is also why it offers no Fast there.
 */
const ETHEREUM_FAMILY = new Set(['ETH', 'BASE', 'ARB', 'OP', 'UNI', 'LINEA']);

/**
 * How long a Standard transfer from `short` usually takes to be confirmed by Circle: a short label
 * ("~15–20 min") or, with `inSentence`, words for a sentence ("15–20 minutes").
 */
export const standardWait = (short: string | null | undefined, inSentence = false): string =>
  short && ETHEREUM_FAMILY.has(short)
    ? inSentence ? '15–20 minutes' : '~15–20 min'
    : inSentence ? 'a few minutes' : 'A few minutes';

/** The "Arrives" label for a transfer from `short` at `mode`. */
export const arrivalLabel = (short: string | null | undefined, mode: 'fast' | 'standard'): string =>
  mode === 'fast' ? 'In seconds' : standardWait(short);

// ── Tracking a source-chain burn from the moment it is sent ─────────────────────────────────────

/** What happened to a source-chain burn. Only `notSent` means no USDC left the user's wallet. */
export type BurnOutcome =
  | { kind: 'confirmed'; hash: string }
  /** Sent, but its confirmation timed out: it may still land, and Circle will attest it if so. */
  | { kind: 'pending'; hash: string }
  /** Sent, then something failed (e.g. the wallet reported a revert). The journey is saved. */
  | { kind: 'failedAfterSend'; hash: string; error: unknown }
  | { kind: 'notSent'; error: unknown };

/**
 * Run a source-chain burn so it is tracked the moment its hash is known, BEFORE confirmation:
 * `track(hash)` (which saves the journey) runs from `onSubmitted`, and again (deduplicated) from
 * the resolved hash or a `BurnPendingError`, so a burn is never left untracked. Everything `track`
 * needs must be computed before `send` is called, so nothing can throw after the USDC is sent.
 */
export async function trackedBurn(
  send: (onSubmitted: (hash: string) => void) => Promise<string>,
  track: (hash: string) => void,
): Promise<BurnOutcome> {
  let sent: string | null = null;
  const onSubmitted = (hash: string) => {
    if (sent !== null) return;
    sent = hash;
    try {
      track(hash);
    } catch (error) {
      // Never let bookkeeping break the wallet flow; the burn still resolves with its hash.
      console.error('Could not save the cross-chain journey', error);
    }
  };
  try {
    const hash = await send(onSubmitted);
    onSubmitted(hash);
    return { kind: 'confirmed', hash };
  } catch (error) {
    if (error instanceof BurnPendingError) {
      onSubmitted(error.hash);
      return { kind: 'pending', hash: error.hash };
    }
    if (sent !== null) return { kind: 'failedAfterSend', hash: sent, error };
    return { kind: 'notSent', error };
  }
}

/** The message for a burn that was sent but has not confirmed yet. */
export const burnPendingText = (chainName: string): string =>
  `Sent from ${chainName}; waiting for it to confirm. It is tracked below and continues by itself.`;

/** The message for a burn that failed after it was sent. */
export const burnFailedAfterSendText = (chainName: string, error: unknown): string =>
  `${error instanceof Error ? error.message : 'The transfer failed.'} It was already sent from ${chainName}, so it is tracked below: check it there before trying again.`;
