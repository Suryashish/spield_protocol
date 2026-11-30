/**
 * Liquidity for a USTRY series' PT/USTRY market (`spield-ustry-market`). Trading lives in
 * `UstryTradePanel`, laid out as the Blend trade panel.
 *
 * Shown only when the selected series has a market deployment (`series.ustry.market`). The pool
 * pairs PT (USD face) with USTRY tokens.
 */
import { useEffect, useRef, useState } from 'react';
import { Droplets, Layers, Loader2, Percent, TrendingUp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import AmountField from '../sections/AmountField';
import EmptyState from '../sections/EmptyState';
import StatTile from '../sections/StatTile';
import { cn } from '@/lib/utils';
import { quantity, units } from '@/lib/ustry';
import { ustryAddLiquidityCard } from '@/lib/shareCard';
import {
  DEFAULT_SLIPPAGE_BPS,
  firstDepositInBand,
  firstDepositPtShare,
  pct,
  poolIsEmpty,
  proportionalAdd,
  writeAddLiquidity,
  writeRemoveLiquidity,
} from '@/lib/ustry-market';
import type { UstryDashboardModel } from './useUstryDashboard';
import type { UstryMarketModel } from './useUstryMarket';
import { ustryJourneyContracts } from '@/lib/ustryJourney';
import { ustryLpRoute } from '@/lib/crosschain-route';
import FundRoute, { type RouteProgress } from './FundRoute';
import { JourneyList } from '../sections/BridgeJourney';
import { WithdrawList } from '../sections/VaultWithdraw';
import {
  UstryCrossChainAddLiquidity,
  UstryPayWithPicker,
  UstryReceiveOnPicker,
  UstryRemoveRoute,
  UstryRemoveToChain,
  type UstryPayWith,
  type UstryReceiveOn,
} from './UstryLiquidityCrossChain';

type Props = { model: UstryDashboardModel };

/** Remove-liquidity tolerance choices, in basis points. Each leg of a removal is bounded below its
 *  share of the pool read now, and a trade between the read and the confirmation moves PT against
 *  USTRY, so the bound has to leave room for that: 1% was too tight and reverted on a small trade. */
const REMOVE_TOLERANCE_BPS = [100n, 300n, 500n, 1_000n] as const;
const DEFAULT_REMOVE_TOLERANCE_BPS = 300n;

/** Whether the series can go across chains (USTRY v2, a market, this network, Circle's USDC). */
const crossChainReady = (series: UstryDashboardModel['activeSeries']): boolean => {
  try {
    return !!ustryJourneyContracts(series).market;
  } catch {
    return false;
  }
};

const amountOf = (value: string) => {
  try {
    return quantity(value);
  } catch {
    return 0n;
  }
};

/** The Stellar routes: an add pairs USTRY with PT from the wallet; a removal pays PT + USTRY. One
 *  signature each. (The cross-chain modes draw their own strips.) */
const LP_ADD_ROUTE = ustryLpRoute('enter', 'ustry');
const LP_REMOVE_ROUTE = ustryLpRoute('exit', 'ustry');
/** How long a finished add or removal stays checked off on the strip. */
const DONE_HOLD_MS = 4500;
const IDLE: RouteProgress = { state: 'idle' };

export function UstryLiquidity({ model: m, market }: Props & { market: UstryMarketModel }) {
  const d = market.data;
  const [mode, setMode] = useState<'add' | 'remove'>('add');
  // The Stellar add / removal on its route strip: one signature, then checked off for a moment.
  // Kept per action, so switching tabs mid-signature never shows it on the other tab's strip.
  const [run, setRun] = useState<{ mode: 'add' | 'remove'; progress: RouteProgress } | null>(null);
  const doneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (doneTimer.current) clearTimeout(doneTimer.current);
    },
    [],
  );
  const progress = run && run.mode === mode ? run.progress : IDLE;
  /** Runs one Stellar liquidity signature with the strip following it. Errors are in the toast. */
  const track = async (action: 'add' | 'remove', send: () => Promise<boolean>) => {
    if (doneTimer.current) clearTimeout(doneTimer.current);
    setRun({ mode: action, progress: { state: 'running', step: 0 } });
    const ok = await send();
    if (!ok) {
      setRun(null);
      return false;
    }
    setRun({ mode: action, progress: { state: 'done' } });
    doneTimer.current = setTimeout(() => setRun(null), DONE_HOLD_MS);
    return true;
  };
  const [ptValue, setPtValue] = useState('');
  const [assetValue, setAssetValue] = useState('');
  const [sharePct, setSharePct] = useState(100);
  const [removeTolBps, setRemoveTolBps] = useState<bigint>(DEFAULT_REMOVE_TOLERANCE_BPS);
  // Where the USTRY side of an add comes from, and where a removal goes: Stellar, or the user's
  // own wallet on another chain through Circle CCTP (USDC, swapped to and from USTRY on Stellar).
  const [payWith, setPayWith] = useState<UstryPayWith>('stellar');
  const [receiveOn, setReceiveOn] = useState<UstryReceiveOn>('stellar');
  const ptIn = amountOf(ptValue);
  // An empty pool (nobody in it, or only the locked dust) is opened by the market admin: the
  // contract needs the admin's signature as well as the LP's, and a PT share of 1% to 99%.
  const empty = !!d && poolIsEmpty(d);
  const isAdmin = !!m.address && !!d?.admin && m.address === d.admin;
  const factor = m.data?.state.factor ?? 0n;
  const suggested = d && ptIn > 0n ? proportionalAdd(d, ptIn) : null;
  // Following LPs deposit at the pool ratio; the first LP chooses both amounts.
  const assetIn = empty ? amountOf(assetValue) : (suggested?.assetIn ?? 0n);
  const minShares = suggested ? suggested.shares - (suggested.shares * DEFAULT_SLIPPAGE_BPS) / 10_000n : 0n;
  const ptBal = m.data?.holding.pt ?? 0n;
  const asBal = d?.walletAsset ?? 0n;
  const removeShares = d ? (d.lp.shares * BigInt(sharePct)) / 100n : 0n;
  /** A leg of the removal, less the user's tolerance for the pool moving before confirmation. */
  const minOut = (position: bigint) => {
    const part = (position * BigInt(sharePct)) / 100n;
    return part - (part * removeTolBps) / 10_000n;
  };
  const openShare = empty ? firstDepositPtShare(ptIn, assetIn, factor) : 0n;
  const openOutOfBand = empty && ptIn > 0n && assetIn > 0n && !firstDepositInBand(openShare);
  const blockedAdd = !d
    ? market.error ?? 'Loading market…'
    : d.paused
      ? 'The market is paused.'
      : m.matured
        ? 'The series has matured.'
        : !d.custodyOk
          ? 'Deposits are frozen while the pool is short (likely a clawback).'
          : empty && !isAdmin
            ? 'The pool has no liquidity yet. Only the market admin can open an empty pool.'
            : openOutOfBand
              ? `PT must be between 1% and 99% of the pool value. This deposit is ${(Number(openShare) / 1e10).toFixed(1)}% PT.`
              : null;

  // Cross-chain is offered only for a USTRY v2 series with a market on this build's network whose
  // swap trades Circle's USDC; anything else keeps the Stellar-only flows.
  const crossChainOk = crossChainReady(m.activeSeries);
  const crossAddOffered = crossChainOk && !empty && !m.matured;
  const crossAdd = mode === 'add' && payWith !== 'stellar' && crossAddOffered;
  const crossRemove = mode === 'remove' && receiveOn !== 'stellar' && crossChainOk;
  const nowSecs = Math.floor(m.clock / 1000);
  const refreshAll = () => {
    void m.refresh();
    void market.refresh();
  };

  async function add() {
    if (!m.address || !d) return;
    const wallet = m.address;
    const ok = await track('add', () =>
      m.run('Add liquidity', () =>
        writeAddLiquidity(m.activeSeries, wallet, ptIn, assetIn, empty ? 0n : minShares > 0n ? minShares : 1n),
        // The two legs the pool takes: PT in, and USTRY at the pool ratio (USTRY on this path).
        ustryAddLiquidityCard({ pt: ptIn, ustry: assetIn, paidUnit: 'USTRY', maturity: m.activeSeries.expiry }),
      ),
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
    const slip = (x: bigint) => (d.custodyOk ? x - (x * removeTolBps) / 10_000n : 0n);
    await track('remove', () =>
      m.run('Remove liquidity', () =>
        writeRemoveLiquidity(m.activeSeries, wallet, removeShares, slip(share(d.lp.pt)), slip(share(d.lp.asset))),
      ),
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
                    <AmountField label="USTRY" token="USTRY" value={assetValue} onChange={setAssetValue} balance={m.address ? `${units(asBal)} USTRY` : undefined} invalid={assetIn > asBal} hint="Opening a pool sets its starting ratio. The market admin signs, and PT must be 1% to 99% of the pool value." />
                  ) : crossAdd ? (
                    <UstryCrossChainAddLiquidity
                      chainId={payWith as number}
                      series={m.activeSeries}
                      pool={d}
                      nav={m.data?.latest.price ?? 0n}
                      ptUnits={ptIn > ptBal ? 0n : ptIn}
                      ptHeld={ptBal}
                      nowSecs={nowSecs}
                      blocked={blockedAdd}
                      onDone={refreshAll}
                      onRecorded={m.record}
                      picker={<UstryPayWithPicker value={payWith} onChange={setPayWith} disabled={m.busy} />}
                    />
                  ) : (
                    <AmountField
                      label="USTRY (at pool ratio)"
                      value={assetIn > 0n ? units(assetIn) : ''}
                      placeholder="—"
                      balance={m.address ? `${units(asBal)} USTRY` : undefined}
                      invalid={assetIn > asBal}
                      token={crossAddOffered ? undefined : 'USTRY'}
                      tokenControl={crossAddOffered ? <UstryPayWithPicker value={payWith} onChange={setPayWith} disabled={m.busy} /> : undefined}
                    />
                  )}
                  {!crossAdd && (
                    <>
                      <FundRoute
                        route={LP_ADD_ROUTE}
                        progress={progress}
                        preview={ptIn > 0n && assetIn > 0n && ptIn <= ptBal && assetIn <= asBal && !blockedAdd}
                      />
                      {blockedAdd && <p className="text-[12px] text-ember-text">{blockedAdd}</p>}
                      <Button className="w-full" disabled={!m.address || !m.onCorrectNetwork || m.busy || !!blockedAdd || ptIn <= 0n || assetIn <= 0n || ptIn > ptBal || assetIn > asBal} onClick={() => void add()}>
                        {m.busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                        {!m.address ? 'Connect wallet' : ptIn > ptBal || assetIn > asBal ? 'Insufficient balance' : 'Add liquidity'}
                      </Button>
                    </>
                  )}
                </>
              ) : (
                <>
                  <div className="space-y-2">
                    <div className="flex justify-between text-[12.5px]">
                      <span className="text-muted-foreground">Share of your position</span>
                      <span className="num">{sharePct}%</span>
                    </div>
                    <input type="range" min={1} max={100} value={sharePct} onChange={(e) => setSharePct(Number(e.target.value))} className="w-full" aria-label="Share of position to remove" />
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[12px] text-muted-foreground">
                        ≈ {d ? units((d.lp.pt * BigInt(sharePct)) / 100n) : '—'} PT + {d ? units((d.lp.asset * BigInt(sharePct)) / 100n) : '—'} USTRY
                        {d && !d.custodyOk ? ' before the pro-rata haircut' : ''}
                      </p>
                      {/* Remove: keep it on Stellar, or receive it as USDC on another chain. */}
                      {crossChainOk && <UstryReceiveOnPicker value={receiveOn} onChange={setReceiveOn} disabled={m.busy} />}
                    </div>
                  </div>
                  {crossRemove ? (
                    m.address && m.onCorrectNetwork ? (
                      <UstryRemoveToChain
                        chainId={receiveOn as number}
                        series={m.activeSeries}
                        shares={removeShares}
                        matured={m.matured}
                        disabled={m.busy || !d || removeShares <= 0n}
                        onStarted={() => setSharePct(100)}
                        onDone={refreshAll}
                      />
                    ) : (
                      <>
                        {/* The route the removal takes by default (PT side sold or redeemed). */}
                        <UstryRemoveRoute chainId={receiveOn as number} sellPt preview={!!d && removeShares > 0n} matured={m.matured} />
                        <Button className="w-full" disabled>
                          {!m.address ? 'Connect wallet' : 'Switch your Stellar wallet network'}
                        </Button>
                      </>
                    )
                  ) : (
                  <>
                  <FundRoute route={LP_REMOVE_ROUTE} progress={progress} preview={!!d && removeShares > 0n} />
                  <div className="flex flex-col gap-2 text-xs sm:flex-row sm:items-center sm:justify-between">
                    <span className="text-muted-foreground">Tolerance for price moves</span>
                    <div className="flex flex-wrap gap-1">
                      {REMOVE_TOLERANCE_BPS.map((bps) => (
                        <button
                          key={String(bps)}
                          type="button"
                          onClick={() => setRemoveTolBps(bps)}
                          className={
                            bps === removeTolBps
                              ? 'rounded-md border border-brand/60 bg-brand/10 px-2 py-1 font-medium text-brand-text tabular-nums'
                              : 'rounded-md border border-border px-2 py-1 text-muted-foreground tabular-nums hover:border-brand/40'
                          }
                        >
                          {Number(bps) / 100}%
                        </button>
                      ))}
                    </div>
                  </div>
                  <p className="text-[12px] text-muted-foreground">
                    {d && d.custodyOk
                      ? `Minimum you receive: ${units(minOut(d.lp.pt))} PT + ${units(minOut(d.lp.asset))} USTRY. If a trade moves the pool before you confirm, the removal is refused and nothing changes: try again or raise the tolerance.`
                      : 'The pool pays pro-rata from what it holds, so no minimum applies.'}
                  </p>
                  <Button className="w-full" disabled={!m.address || !m.onCorrectNetwork || m.busy || !d || removeShares <= 0n} onClick={() => void remove()}>
                    {m.busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    Remove liquidity
                  </Button>
                  <p className="text-[11px] text-muted-foreground">Always open — while paused, after maturity and during an oracle outage.</p>
                  </>
                  )}
                </>
              )}
              <JourneyList target="ustryLp" />
              <WithdrawList source="ustryLpRemove" />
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
                  {empty && (
                    <p role="status" className="rounded-lg border border-ember/25 bg-ember/8 px-3 py-2 text-ember-text">
                      The pool has no liquidity yet. Trading opens once the market admin adds the first liquidity.
                    </p>
                  )}
                  <Row label="PT reserve">{units(d.ptReserve)} PT</Row>
                  <Row label="USTRY reserve">{units(d.assetReserve)} USTRY (≈ ${units(d.assetReserveUsd).split('.')[0]} at high-water NAV)</Row>
                  <Row label="PT price (USD per $1 of face)">{d.ptPrice > 0n ? `$${(Number(d.ptPrice) / 1e12).toFixed(6)}` : '—'}</Row>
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
