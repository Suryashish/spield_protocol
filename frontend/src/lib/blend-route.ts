import type { FundRoute, RouteEdge, RouteNode } from './ustry-route';

/**
 * How a Blend PT/YT trade moves the user's funds, as data, for the same route strip the USTRY
 * cards draw (`FundRoute`).
 *
 * The mechanics it describes (see `srstack.ts` for the calls themselves):
 * - **USDC in** is supplied to the Blend lending pool, which mints SR (Spield's share of that Blend
 *   position). That SR is what the PT/SR market trades. For PT the router does both hops in ONE
 *   signature; for YT a Blend supply plus a curve trade exceeds one Soroban transaction, so it is
 *   two (wrap, then buy).
 * - **SR in** skips Blend entirely: one signature straight to the market.
 * - **Sales** are the mirror image: the market pays SR, and for USDC that SR is withdrawn from
 *   Blend. PT does it in one signature through the router; YT needs two (sell, then unwrap).
 *
 * Each hop carries the signature it belongs to (`tx`), so the strip can show two hops moving
 * together under one wallet prompt.
 */

export type BlendCash = 'usdc' | 'sr';
export type BlendSide = 'buy' | 'sell';
export type BlendLeg = 'pt' | 'yt';

const USDC: RouteNode = { kind: 'usdc', label: 'USDC' };
const SR: RouteNode = { kind: 'sr', label: 'SR' };
const LEG: Record<BlendLeg, RouteNode> = {
  pt: { kind: 'pt', label: 'PT' },
  yt: { kind: 'yt', label: 'YT' },
};

const supply = (tx: number): RouteEdge => ({
  kind: 'blend',
  label: 'Blend pool',
  short: 'Blend',
  doing: 'Supplying USDC to the Blend pool for SR',
  tx,
});

const withdraw = (tx: number): RouteEdge => ({
  kind: 'blend',
  label: 'Blend pool',
  short: 'Blend',
  doing: 'Withdrawing USDC from the Blend pool',
  tx,
});

const market = (tx: number, doing: string): RouteEdge => ({
  kind: 'market',
  label: 'PT/SR market',
  short: 'AMM',
  doing,
  tx,
});

export function blendTradeRoute(side: BlendSide, leg: BlendLeg, cash: BlendCash): FundRoute {
  const token = LEG[leg];
  const name = token.label;

  if (side === 'buy') {
    if (cash === 'sr') {
      return { nodes: [SR, token], edges: [market(0, `Buying ${name} with SR`)] };
    }
    // USDC: PT is one router signature; YT is wrap then buy.
    const buyTx = leg === 'pt' ? 0 : 1;
    return {
      nodes: [USDC, SR, token],
      edges: [supply(0), market(buyTx, `Buying ${name} with SR`)],
    };
  }

  if (cash === 'sr') {
    return { nodes: [token, SR], edges: [market(0, `Selling ${name} for SR`)] };
  }
  // USDC: PT is one router signature; YT is sell then unwrap.
  const unwrapTx = leg === 'pt' ? 0 : 1;
  return {
    nodes: [token, SR, USDC],
    edges: [market(0, `Selling ${name} for SR`), withdraw(unwrapTx)],
  };
}
