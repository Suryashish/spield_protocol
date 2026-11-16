/**
 * Liquidity for a USTRY series' PT/USTRY market (`spield-ustry-market`). Trading lives in
 * `UstryTradePanel`, laid out as the Blend trade panel.
 *
 * Shown only when the selected series has a market deployment (`series.ustry.market`). The pool
 * pairs PT (USD face) with USTRY tokens.
 */
import { useState } from 'react';
import { Droplets, Layers, Loader2, Percent, TrendingUp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import AmountField from '../sections/AmountField';
import EmptyState from '../sections/EmptyState';
import StatTile from '../sections/StatTile';
import { cn } from '@/lib/utils';
import { quantity, units } from '@/lib/ustry';
import {
  DEFAULT_SLIPPAGE_BPS,
  pct,
  proportionalAdd,
  writeAddLiquidity,
  writeRemoveLiquidity,
} from '@/lib/ustry-market';
import type { UstryDashboardModel } from './useUstryDashboard';
import type { UstryMarketModel } from './useUstryMarket';

type Props = { model: UstryDashboardModel };

const amountOf = (value: string) => {
  try {
    return quantity(value);
  } catch {
    return 0n;
  }
};

export function UstryLiquidity({ model: m, market }: Props & { market: UstryMarketModel }) {
  const d = market.data;
  const [mode, setMode] = useState<'add' | 'remove'>('add');
  const [ptValue, setPtValue] = useState('');
  const [assetValue, setAssetValue] = useState('');
  const [sharePct, setSharePct] = useState(100);
  const ptIn = amountOf(ptValue);
  const empty = !!d && d.totalShares === 0n;
  const suggested = d && ptIn > 0n ? proportionalAdd(d, ptIn) : null;
  // Following LPs deposit at the pool ratio; the first LP chooses both amounts.
  const assetIn = empty ? amountOf(assetValue) : (suggested?.assetIn ?? 0n);
  const minShares = suggested ? suggested.shares - (suggested.shares * DEFAULT_SLIPPAGE_BPS) / 10_000n : 0n;
  const ptBal = m.data?.holding.pt ?? 0n;
  const asBal = d?.walletAsset ?? 0n;
  const removeShares = d ? (d.lp.shares * BigInt(sharePct)) / 100n : 0n;
  const blockedAdd = !d ? market.error ?? 'Loading market…' : d.paused ? 'The market is paused.' : m.matured ? 'The series has matured.' : !d.custodyOk ? 'Deposits are frozen while the pool is short (likely a clawback).' : null;

  async function add() {
    if (!m.address || !d) return;
    const wallet = m.address;
    const ok = await m.run('Add liquidity', () =>
      writeAddLiquidity(m.activeSeries, wallet, ptIn, assetIn, empty ? 0n : minShares > 0n ? minShares : 1n),
    );
    if (ok) {
      setPtValue('');
      setAssetValue('');
    }
  }
  async function remove() {
    if (!m.address || !d || removeShares <= 0n) return;
    const wallet = m.address;
    const share = (x: bigint) => (x * BigInt(sharePct)) / 100n;
    // With full custody, bound each leg below the recorded position. During a clawback haircut
    // the pool pays pro-rata from what it holds, so a position-based bound would always revert.
    const slip = (x: bigint) => (d.custodyOk ? x - (x * DEFAULT_SLIPPAGE_BPS) / 10_000n : 0n);
    await m.run('Remove liquidity', () =>
      writeRemoveLiquidity(m.activeSeries, wallet, removeShares, slip(share(d.lp.pt)), slip(share(d.lp.asset))),
    );
  }

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatTile label="Your LP Shares" value={d ? units(d.lp.shares) : '—'} sub={d && d.totalShares > 0n ? `${((Number(d.lp.shares) / Number(d.totalShares)) * 100).toFixed(2)}% of the pool` : 'No position'} icon={Layers} />
        <StatTile label="Your PT in Pool" value={d ? units(d.lp.pt) : '—'} sub="USD face" icon={TrendingUp} tone="brand" />
        <StatTile label="Your USTRY in Pool" value={d ? units(d.lp.asset) : '—'} sub="Keeps earning NAV growth" icon={Droplets} />
        <StatTile label="Implied APY" value={d ? pct(d.impliedApy) : '—'} sub="Implied NAV growth" icon={Percent} />
      </div>
      {d && !d.custodyOk && (
        <p role="status" className="rounded-xl border border-danger/25 bg-danger/8 px-4 py-3 text-[13px] text-danger-text">
          The pool holds less USTRY or PT than its recorded reserves, most likely after an issuer
          clawback. Trading and new deposits are frozen. Withdrawals stay open and pay every LP the
          same pro-rata share of what the pool actually holds; if the shortfall is restored, LPs
          still in the pool recover it.
        </p>
      )}
      <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-12">
        <div className="lg:col-span-5">
          <Card className="h-full">
            <CardHeader>
              <CardTitle>Provide Liquidity</CardTitle>
              <CardDescription>
                Pair PT with USTRY. You earn swap fees, PT&apos;s pull to par, and the NAV growth on
                the USTRY half. Get PT on Deposit.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted/50 p-1" role="tablist" aria-label="Liquidity action">
                {(['add', 'remove'] as const).map((id) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={mode === id}
                    onClick={() => setMode(id)}
                    className={cn(
                      'rounded-md px-3 py-1.5 text-xs font-medium transition',
                      mode === id ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {id === 'add' ? 'Add' : 'Remove'}
                  </button>
                ))}
              </div>
              {mode === 'add' ? (
                <>
                  <AmountField label="PT" token="PT" value={ptValue} onChange={setPtValue} balance={m.address ? `${units(ptBal)} PT` : undefined} onMax={ptBal > 0n ? () => setPtValue(units(ptBal)) : undefined} invalid={ptIn > ptBal} />
                  {empty ? (
                    <AmountField label="USTRY" token="USTRY" value={assetValue} onChange={setAssetValue} balance={m.address ? `${units(asBal)} USTRY` : undefined} invalid={assetIn > asBal} hint="First liquidity: any ratio opens the pool at its configured rate." />
                  ) : (
                    <AmountField label="USTRY (at pool ratio)" token="USTRY" value={assetIn > 0n ? units(assetIn) : ''} placeholder="—" balance={m.address ? `${units(asBal)} USTRY` : undefined} invalid={assetIn > asBal} />
                  )}
                  {blockedAdd && <p className="text-[12px] text-ember-text">{blockedAdd}</p>}
                  <Button className="w-full" disabled={!m.address || !m.onCorrectNetwork || m.busy || !!blockedAdd || ptIn <= 0n || assetIn <= 0n || ptIn > ptBal || assetIn > asBal} onClick={() => void add()}>
                    {m.busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    {!m.address ? 'Connect wallet' : ptIn > ptBal || assetIn > asBal ? 'Insufficient balance' : 'Add liquidity'}
                  </Button>
                </>
              ) : (
                <>
                  <div className="space-y-2">
                    <div className="flex justify-between text-[12.5px]">
                      <span className="text-muted-foreground">Share of your position</span>
                      <span className="num">{sharePct}%</span>
                    </div>
                    <input type="range" min={1} max={100} value={sharePct} onChange={(e) => setSharePct(Number(e.target.value))} className="w-full" aria-label="Share of position to remove" />
                    <p className="text-[12px] text-muted-foreground">
                      ≈ {d ? units((d.lp.pt * BigInt(sharePct)) / 100n) : '—'} PT + {d ? units((d.lp.asset * BigInt(sharePct)) / 100n) : '—'} USTRY
                      {d && !d.custodyOk ? ' before the pro-rata haircut' : ''}
                    </p>
                  </div>
                  <Button className="w-full" disabled={!m.address || !m.onCorrectNetwork || m.busy || !d || removeShares <= 0n} onClick={() => void remove()}>
                    {m.busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    Remove liquidity
                  </Button>
                  <p className="text-[11px] text-muted-foreground">Always open — while paused, after maturity and during an oracle outage.</p>
                </>
              )}
            </CardContent>
          </Card>
        </div>
        <div className="lg:col-span-7">
          <Card className="h-full">
            <CardHeader>
              <CardTitle>Pool</CardTitle>
              <CardDescription>PT/USTRY reserves for {m.activeSeries.name}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 text-[12.5px]">
              {!d ? (
                <EmptyState icon={Droplets} title={market.error ? 'Market unavailable' : 'Loading pool…'} body={market.error ?? undefined} />
              ) : (
                <>
                  <Row label="PT reserve">{units(d.ptReserve)} PT</Row>
                  <Row label="USTRY reserve">{units(d.assetReserve)} USTRY (≈ ${units(d.assetReserveUsd).split('.')[0]} at high-water NAV)</Row>
                  <Row label="PT price">{d.ptPrice > 0n ? (Number(d.ptPrice) / 1e12).toFixed(6) : '—'}</Row>
                  <Row label="Implied NAV growth">{pct(d.impliedApy, 3)}</Row>
                  <Row label="YT minting">{d.ytEntryOpen ? 'Open' : 'Waiting on NAV / series'}</Row>
                  <Row label="Custody">{d.custodyOk ? 'Fully backed' : 'Short — exits pro-rata'}</Row>
                  <p className="pt-2 text-[11px] leading-relaxed text-muted-foreground">
                    Risks: PT and the pool&apos;s USTRY are worth less in dollars if NAV falls; the
                    issuer can claw back USTRY; small pools move a lot per trade.
                  </p>
                </>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <span className="text-muted-foreground">{label}</span>
      <span className="num text-right text-foreground">{children}</span>
    </div>
  );
}
