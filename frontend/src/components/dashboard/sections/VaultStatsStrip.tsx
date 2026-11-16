import { Percent, CalendarClock, Gauge, Wallet2 } from 'lucide-react';

import StatTile from './StatTile';
import { useProtocol } from '@/context/ProtocolContext';
import { useWallet } from '@/context/WalletContext';
import { useSeries } from '@/context/SeriesContext';
import { formatUsd } from '@/lib/soroban';
import { VAULT_DEPLOYED } from '@/lib/config';

const bpsToPct = (bps: number) => (bps / 100).toFixed(2);

/** Days until (or since) maturity, formatted as a short countdown + date. */
const maturityLabel = (maturity: number | null): { value: string; sub: string } => {
  if (!maturity) return { value: '—', sub: 'Maturity not set' };
  const now = Math.floor(Date.now() / 1000);
  const days = Math.ceil((maturity - now) / 86400);
  // UTC, so it matches the series picker's maturity date in every time zone.
  const date = new Date(maturity * 1000).toLocaleDateString(undefined, {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
  if (days > 0) return { value: `${days}d`, sub: `Matures ${date}` };
  return { value: 'Matured', sub: `On ${date}` };
};

/**
 * Vault summary strip — the at-a-glance header for the Fixed-Rate Vault page.
 *
 * Surfaces the four numbers a depositor cares about before doing anything: the live
 * fixed APR, the maturity countdown, how much coupon capacity the vault has left, and
 * the wallet's own locked total. Keeping these here lets the deposit panel and receipts
 * list stay focused on actions rather than repeating vault health figures.
 */
const VaultStatsStrip = () => {
  const { isConnected } = useWallet();
  const { vaultStats, receipts, loading } = useProtocol();
  const { activeSeries } = useSeries();

  const mat = maturityLabel(vaultStats?.maturity ?? activeSeries.expiry);
  const yoursTotal = receipts.reduce((sum, r) => sum + r.payout, 0n);
  const rateBps = vaultStats?.rateBps ?? Math.round(activeSeries.fixedAprPct * 100);

  return (
    <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
      {/* Label and figure only; what each tile means lives in its info button. */}
      <StatTile
        label="Fixed APR"
        value={VAULT_DEPLOYED ? `${bpsToPct(rateBps)}%` : '—'}
        tone="brand"
        icon={Percent}
        loading={loading}
        info="The fixed annual return you lock for the full term, funded 1:1 by PT the vault holds."
      />
      <StatTile
        label="Maturity"
        value={VAULT_DEPLOYED ? mat.value : '—'}
        icon={CalendarClock}
        loading={loading}
        info={`${VAULT_DEPLOYED ? `${mat.sub}. ` : 'The vault is not deployed. '}At maturity, fixed payouts become redeemable at par.`}
      />
      <StatTile
        label="Capacity Left"
        value={VAULT_DEPLOYED && vaultStats ? formatUsd(vaultStats.couponCapacity) : '—'}
        icon={Gauge}
        loading={loading}
        info="How much fixed coupon the vault can still back for new deposits, from the spare PT it holds."
      />
      <StatTile
        label="Your Locked"
        value={isConnected ? formatUsd(yoursTotal) : '—'}
        tone={isConnected && yoursTotal > 0n ? 'positive' : 'default'}
        icon={Wallet2}
        loading={loading}
        info={`Your total fixed payout at maturity${isConnected ? `, across ${receipts.length} open receipt${receipts.length === 1 ? '' : 's'}` : ''}.`}
      />
    </div>
  );
};

export default VaultStatsStrip;
