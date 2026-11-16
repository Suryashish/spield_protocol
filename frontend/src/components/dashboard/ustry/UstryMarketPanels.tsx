/**
 * PT/YT trading and liquidity for a USTRY series, against `spield-ustry-market`.
 *
 * Shown only when the selected series has a market deployment (`series.ustry.market`). Payments
 * are USTRY; PT and YT are USD face. A user holding USDC converts it on the panel beside this
 * one first — a classic DEX path payment cannot share a transaction with a contract call, so
 * USDC → PT/YT is honestly two signatures.
 */
import { useEffect, useState } from 'react';
import {
  CalendarClock,
  Droplets,
  Layers,
  Loader2,
  Percent,
  TrendingUp,
} from 'lucide-react';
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
  quoteBuyYtFace,
  quoteTrade,
  slippageBound,
  writeAddLiquidity,
  writeRemoveLiquidity,
  writeTrade,
  type TradeKind,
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
export function UstryMarketStats({ model: m, market }: Props & { market: UstryMarketModel }) {
  const d = market.data;
  const days = Math.max(0, Math.ceil((m.activeSeries.expiry - m.clock / 1000) / 86400));
  return (
    <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
      <StatTile
        label="PT Price"
        value={d && d.ptPrice > 0n ? (Number(d.ptPrice) / 1e12).toFixed(5) : '—'}
        sub="High-water dollars per $1 face"
        icon={TrendingUp}
        tone="brand"
        loading={!d && !market.error}
        info="What one dollar of PT face costs, in dollars at the series' high-water NAV. It rises to 1.0 at maturity."
      />
      <StatTile
        label="Implied APY"
        value={d ? pct(d.impliedApy) : '—'}
        sub="Implied NAV growth"
        icon={Percent}
        loading={!d && !market.error}
        info="The NAV growth rate the pool prices in. It is not a USD return: if NAV falls below its previous high, PT holders bear that loss in dollars."
      />
      <StatTile
        label="Pool Liquidity"
        value={d ? `$${units(d.ptReserve + d.assetReserveUsd).split('.')[0]}` : '—'}
        sub={d ? `${units(d.ptReserve).split('.')[0]} PT · ${units(d.assetReserve).split('.')[0]} USTRY` : 'USD face + USTRY at NAV'}
        icon={Droplets}
        loading={!d && !market.error}
      />
      <StatTile
        label="Maturity"
        value={days ? `${days}d` : 'Matured'}
        sub="Trading stops at maturity"
        icon={CalendarClock}
      />
    </div>
  );
}

const TRADES: { id: TradeKind; asset: 'PT' | 'YT'; side: 'Buy' | 'Sell'; hint: string }[] = [
  { id: 'buy_pt', asset: 'PT', side: 'Buy', hint: 'Lock the implied rate' },
  { id: 'sell_pt', asset: 'PT', side: 'Sell', hint: 'Exit before maturity' },
  { id: 'buy_yt', asset: 'YT', side: 'Buy', hint: 'Go long NAV growth' },
  { id: 'sell_yt', asset: 'YT', side: 'Sell', hint: 'Cash out the yield leg' },
];

export function UstryTradePanel({ model: m, market }: Props & { market: UstryMarketModel }) {
  const [kind, setKind] = useState<TradeKind>('buy_pt');
  const [value, setValue] = useState('');
  const trade = TRADES.find((t) => t.id === kind)!;
  const d = market.data;
  const amount = amountOf(value);
  // Quotes are keyed by everything they depend on (including the last read), so a stale answer
  // is never shown for a newer input — it simply does not match the current key.
  const pool = d?.market ?? null;
  const quoteKey = pool && amount > 0n ? `${pool}:${kind}:${amount}:${d?.readAt}` : null;
  const [result, setResult] = useState<{ key: string; value: bigint; face: bigint } | null>(null);
  const quote = result && result.key === quoteKey ? result.value : null;
  // Buy YT only: the face actually delivered (≥ the amount asked for).
  const ytFace = result && result.key === quoteKey ? result.face : 0n;
  const quoting = !!quoteKey && quote === null;
  const holding = m.data?.holding;

  // Input asset and balance for each direction. Buy YT is exact-output: the user names the YT face.
  const inputToken = kind === 'buy_pt' ? 'USTRY' : kind === 'sell_pt' ? 'PT' : 'YT';
  const inputBalance =
    kind === 'buy_pt' ? d?.walletAsset : kind === 'sell_pt' ? holding?.pt : kind === 'sell_yt' ? holding?.yt : undefined;
  const outputToken = kind === 'buy_pt' ? 'PT' : 'USTRY';

  useEffect(() => {
    if (!quoteKey || !pool) return;
    let live = true;
    const t = setTimeout(() => {
      Promise.all([
        quoteTrade(pool, kind, amount),
        kind === 'buy_yt' ? quoteBuyYtFace(pool, amount) : Promise.resolve(0n),
      ])
        .then(([q, face]) => live && setResult({ key: quoteKey, value: q, face }))
        .catch(() => live && setResult({ key: quoteKey, value: 0n, face: 0n }));
    }, 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [quoteKey, pool, kind, amount]);

  const matured = m.matured;
  const blocked: string | null = !d
    ? market.error ?? 'Loading market…'
    : d.paused
      ? 'The market is paused for trading.'
      : matured
        ? 'This series has matured. Redeem PT on Deposit.'
        : !d.custodyOk
          ? 'Trading is frozen: the pool holds less than its reserves (likely an issuer clawback).'
          : kind === 'buy_yt' && !d.ytEntryOpen
            ? 'YT cannot be minted right now (NAV stale, below its previous high, or the series is paused or capped). PT trades and YT sales still work.'
            : null;
  const overBalance = inputBalance !== undefined && amount > inputBalance;
  const overCost = kind === 'buy_yt' && !!d && quote !== null && quote > d.walletAsset;
  const noQuote = amount > 0n && quote === 0n && !quoting;

  async function submit() {
    if (!m.address || !d) return;
    const wallet = m.address;
    const ok = await m.run(`${trade.side} ${trade.asset}`, async () => {
      const { bound } = await slippageBound(d.market, kind, amount, wallet);
      return writeTrade(m.activeSeries, wallet, kind, amount, bound);
    });
    if (ok) setValue('');
  }

  return (
    <Card className="h-full" data-tour="ustry-trade-panel">
      <CardHeader>
        <CardTitle>Trade PT &amp; YT</CardTitle>
        <CardDescription>
          Paid and received in USTRY. Have USDC? Convert it on the panel beside this one first.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted/50 p-1" role="tablist" aria-label="Trade">
          {TRADES.map((t) => {
            const active = kind === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => {
                  setKind(t.id);
                  setValue('');
                }}
                className={cn(
                  'rounded-md px-2 py-1.5 text-left transition',
                  active
                    ? t.side === 'Buy'
                      ? 'bg-background text-emerald-500 shadow-sm'
                      : 'bg-background text-amber-500 shadow-sm'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <span className="block text-xs font-medium">
                  {t.side} {t.asset}
                </span>
                <span className="block text-[10px] opacity-70">{t.hint}</span>
              </button>
            );
          })}
        </div>
        <AmountField
          label={kind === 'buy_yt' ? 'YT to buy (USD face)' : 'You pay'}
          token={inputToken}
          value={value}
          onChange={setValue}
          balance={inputBalance !== undefined && m.address ? `${units(inputBalance)} ${inputToken}` : undefined}
          onMax={inputBalance !== undefined && inputBalance > 0n ? () => setValue(units(inputBalance)) : undefined}
          invalid={overBalance}
        />
        <AmountField
          label={kind === 'buy_yt' ? 'You pay (estimated)' : 'You receive (estimated)'}
          token={outputToken}
          value={quote && quote > 0n ? units(quote) : ''}
          placeholder="—"
          loading={quoting}
          invalid={overCost}
          hint={
            kind === 'buy_yt'
              ? `${ytFace > amount ? `You receive ≈ ${units(ytFace)} YT (NAV rose since the last trade). ` : ''}A ${Number(DEFAULT_SLIPPAGE_BPS) / 100}% ceiling is signed; any unused USTRY is refunded in the same transaction.`
              : `Minimum output is set ${Number(DEFAULT_SLIPPAGE_BPS) / 100}% below the live price at signing.`
          }
        />
        {blocked && amount > 0n && <p className="text-[12px] leading-relaxed text-ember-text">{blocked}</p>}
        {noQuote && !blocked && (
          <p className="text-[12px] text-ember-text">The pool cannot fill this size right now. Try a smaller amount.</p>
        )}
        <Button
          className="w-full"
          disabled={
            !m.address ||
            !m.onCorrectNetwork ||
            m.busy ||
            !!blocked ||
            amount <= 0n ||
            overBalance ||
            overCost ||
            !quote
          }
          onClick={() => void submit()}
        >
          {m.busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {!m.address
            ? 'Connect wallet'
            : !m.onCorrectNetwork
              ? 'Switch your wallet network'
              : overBalance || overCost
                ? 'Insufficient balance'
                : `${trade.side} ${trade.asset}`}
        </Button>
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          PT pays its face in USTRY at the series&apos; high-water NAV at maturity — not guaranteed
          dollars. YT earns USTRY only when NAV rises above its previous high. Accrued YT yield is
          credited on sale; claim it on Yield.
        </p>
      </CardContent>
    </Card>
  );
}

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
