import { Droplets, Percent, Wallet2, TrendingUp } from 'lucide-react';

import StatTile from './StatTile';
import { useProtocol } from '@/context/ProtocolContext';
import { useWallet } from '@/context/WalletContext';
import { formatUsd } from '@/lib/soroban';
import { poolValueUsd, impliedApyPct } from '@/lib/v2adapters';
import { MARKET_DEPLOYED } from '@/lib/config';

/** USDC bigint (7dp) from a human USD number, for reusing formatUsd on derived values. */
const usdFromHuman = (v: number) => BigInt(Math.round(v * 1e7));

/**
 * Liquidity summary strip — the at-a-glance header for the Liquidity page.
 *
 * Mirrors the Vault / Deposit strips: surfaces the four figures an LP weighs before
 * supplying — the pool's total value, the swap fee they'll earn, the value of their
 * own position, and the curve's implied APY — so the add/remove panel and the position
 * card below can stay focused on actions.
 */
const LpStatsStrip = () => {
  const { isConnected } = useWallet();
  const { marketStats: m, lpPosition, loading } = useProtocol();

  const tvl = poolValueUsd(m);
  const apyPct = impliedApyPct(m);
  const hasLiquidity = !!m && (m.ptReserve > 0n || m.usdcReserve > 0n);

  // The LP's own position value in USDC terms (PT claim × price + USDC claim).
  const yourValue =
    lpPosition && m
      ? poolValueUsd({ ...m, ptReserve: lpPosition.ptClaim, usdcReserve: lpPosition.usdcClaim })
      : 0;
  const hasPosition = !!lpPosition && lpPosition.shares > 0n;

  return (
    <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
      {/* Label and figure only; what each tile means lives in its info button. */}
      <StatTile
        label="Pool TVL"
        value={MARKET_DEPLOYED && hasLiquidity ? formatUsd(usdFromHuman(tvl)) : '—'}
        tone="usdc"
        icon={Droplets}
        loading={loading}
        info="Combined value of the PT and USDC reserves in the AMM pool."
      />
      <StatTile
        label="Swap Fee"
        value={MARKET_DEPLOYED && m && m.feeBps > 0 ? `${m.feeBps.toFixed(2)} bps` : '—'}
        icon={Percent}
        loading={loading}
        info="The current dynamic swap fee. Liquidity providers keep 80% of it, and it shrinks toward expiry."
      />
      <StatTile
        label="Your Liquidity"
        value={isConnected && hasPosition ? formatUsd(usdFromHuman(yourValue)) : '—'}
        tone={isConnected && hasPosition ? 'positive' : 'default'}
        icon={Wallet2}
        loading={loading}
        info="Estimated value of your LP shares, redeemable for the underlying PT + USDC."
      />
      <StatTile
        label="Implied APY"
        value={MARKET_DEPLOYED && hasLiquidity && apyPct > 0 ? `${apyPct.toFixed(2)}%` : '—'}
        tone="ember"
        icon={TrendingUp}
        loading={loading}
        info="Annualized rate implied by the PT discount below par on the time-decay curve."
      />
    </div>
  );
};

export default LpStatsStrip;
