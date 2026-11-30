import { useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  AlertTriangle,
  ArrowUpRight,
  CalendarClock,
  CheckCircle2,
  Code2,
  Coins,
  Droplets,
  History,
  Layers,
  Loader2,
  Lock,
  Package,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  Wallet,
  Wallet2,
  ExternalLink,
  Share2,
  type LucideIcon,
} from 'lucide-react';
import { useShareCard } from '@/context/ShareCardContext';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { InfoTooltip } from '@/components/ui/tooltip';
import AmountField from '../sections/AmountField';
import EmptyState from '../sections/EmptyState';
import StatTile from '../sections/StatTile';
import { cn } from '@/lib/utils';
import { explorerContract, explorerTx } from '@/lib/config';
import { FACTOR_SCALE, quantity, units } from '@/lib/ustry';
import { ustryClaimCard } from '@/lib/shareCard';
import { checkRecipient } from '@/lib/ustry-transfer';
import { CONVERSION } from '@/lib/ustry-conversion';
import type { UstryDashboardModel } from './useUstryDashboard';
import UstryConversion from './UstryConversion';
import UstryFinalize from './UstryFinalize';
import UstrySplit from './UstrySplit';
import UstryReceiptWrapper from './UstryReceiptWrapper';
import { UstryLiquidity } from './UstryMarketPanels';
import UstryMarketChart from './UstryMarketChart';
import UstryTradePanel from './UstryTradePanel';
import { useUstryMarket } from './useUstryMarket';

type Props = { model: UstryDashboardModel };
const date = (timestamp: number) =>
  // UTC, so every date on these pages matches the series selector's maturity date.
  new Date(timestamp * 1000).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
const amountOf = (value: string) => {
  try {
    return quantity(value);
  } catch {
    return 0n;
  }
};
function Pair({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 text-[12.5px]">
      <span className="text-muted-foreground">{label}</span>
      <span className="num text-right text-foreground">{children}</span>
    </div>
  );
}
export function UstryStats({
  model: m,
  kind = 'overview',
}: Props & { kind?: 'overview' | 'deposit' | 'liquidity' }) {
  const { data, address, loading, activeSeries, claimable } = m;
  const days = Math.max(0, Math.ceil((activeSeries.expiry - m.clock / 1000) / 86400));
  const shown = (value?: bigint) => (address && data && value !== undefined ? units(value) : '—');
  const walletBalances = m.usdcBalances.address === address ? m.usdcBalances : null;
  const usdcValue = address && walletBalances?.primary !== null && walletBalances?.primary !== undefined
    ? units(walletBalances.primary)
    : '—';
  // The figure is the default conversion USDC. Every layout keeps its tiles to a label and a
  // figure; what the captions used to say lives in each tile's info button.
  const [primaryUsdc, secondaryUsdc] = CONVERSION.usdc;
  const usdcInfo = `${primaryUsdc.short} in your wallet. Deposits can pay with it, and exits can pay out in it.${secondaryUsdc ? ` ${secondaryUsdc.short} is a different asset and is not counted here.` : ''}`;
  const maturityInfo = `${m.matured ? 'Matured on' : 'Matures on'} ${date(activeSeries.expiry)} (UTC). After the maturity observation is recorded, PT redeems for its frozen allocation of USTRY.`;
  if (kind === 'liquidity')
    return (
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatTile
          label="USDC Balance"
          value={usdcValue}
          icon={Wallet2}
          loading={loading && !!address && walletBalances?.primary == null}
          info={usdcInfo}
        />
        <StatTile
          label="Pool Liquidity"
          value="—"
          icon={Droplets}
          info="No USTRY PT liquidity pool is deployed for this series."
        />
        <StatTile
          label="LP Position"
          value="Unavailable"
          icon={Layers}
          info="There is no USTRY LP deployment, so there is no liquidity position to hold."
        />
        <StatTile label="Maturity" value={days ? `${days}d` : 'Matured'} icon={CalendarClock} info={maturityInfo} />
      </div>
    );
  // Overview and Deposit keep their tiles to a label and a figure; what the captions said lives
  // in each tile's info button instead.
  const deposit = kind === 'deposit';
  return (
    <div className="grid grid-cols-2 gap-4 lg:grid-cols-4" data-testid="ustry-stats">
      <StatTile
        label="USDC Balance"
        value={usdcValue}
        icon={Wallet2}
        tone={deposit ? 'default' : 'usdc'}
        loading={loading && !!address && walletBalances?.primary == null}
        info={usdcInfo}
      />
      <StatTile
        label={deposit ? 'PT Held' : 'Principal Face'}
        value={shown(data?.holding.pt)}
        icon={Layers}
        loading={loading && !data}
        info="Your principal token, measured in USD face and paid out in USTRY. It does not guarantee a dollar payout when USTRY NAV falls."
      />
      <StatTile
        label={deposit ? 'YT Held' : 'Claimable Yield'}
        value={shown(deposit ? data?.holding.yt : claimable)}
        icon={deposit ? Sparkles : TrendingUp}
        tone={!deposit && claimable > 0n ? 'positive' : 'default'}
        loading={loading && !data}
        info={
          deposit
            ? 'Your yield token. It earns the variable rate: the USTRY freed when NAV rises above its previous high. Claim it on the Yield page.'
            : 'USTRY your YT has earned so far, ready to claim on the Yield page without giving up your position.'
        }
      />
      <StatTile
        label="Maturity"
        value={days ? `${days}d` : 'Matured'}
        icon={CalendarClock}
        info={maturityInfo}
      />
    </div>
  );
}
/** `compact` (Overview) keeps the card to the title, the figures and the curve; the source and
 *  the caveat move into the info button. */
export function UstryNavChart({ model: m, compact = false }: Props & { compact?: boolean }) {
  const source =
    m.activeSeries.network === 'mainnet'
      ? 'USTRY NAV per token · RedStone SEP-40 observations'
      : 'Issuer sandbox NAV per USTRY · recorded relay observations';
  const samples = (m.data?.history ?? [])
    .filter((p) => p.price > 0n && Number(p.timestamp) <= m.clock / 1000)
    .map((p) => ({ time: Number(p.timestamp), nav: Number(units(p.price, 8)) }));
  const prices = samples.map((p) => p.nav);
  const low = prices.length ? Math.min(...prices) : 0;
  const high = prices.length ? Math.max(...prices) : 1;
  const padding = Math.max((high - low) * 0.15, high * 0.0001);
  return (
    <Card className="overflow-hidden rounded-xl">
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <CardTitle className="flex items-center gap-2">
            USTRY NAV
            {compact && (
              <InfoTooltip
                title="USTRY NAV"
                content={`${source}. NAV can rise or fall: this is the underlying asset price, not a fixed return or your portfolio's performance. The figure on the right is the latest observation.`}
              />
            )}
          </CardTitle>
          {!compact && <CardDescription>{source}</CardDescription>}
        </div>
        <div className="flex items-stretch gap-3">
          <div className="text-right">
            <div className="eyebrow flex items-center justify-end gap-1.5">
              <TrendingUp size={13} className="text-brand-text" />
              Asset NAV
            </div>
            <div className="num font-display text-[22px] font-medium tracking-[-0.02em] text-brand-text sm:text-[26px]">
              {m.data ? `$${units(m.data.latest.price, 8)}` : '—'}{' '}
              <span className="text-xs font-normal text-muted-foreground">/ USTRY</span>
            </div>
            {!compact && <div className="eyebrow">Last observation</div>}
          </div>
          <div className="w-px self-stretch bg-border" />
          <div className="text-right">
            <div className="eyebrow">Samples</div>
            <div className="num font-display text-[22px] font-medium tracking-[-0.02em] sm:text-[26px]">
              {samples.length}
            </div>
            {!compact && <div className="eyebrow">Recorded</div>}
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {m.loading && !m.data ? (
          <div className="h-64 animate-pulse rounded-xl bg-muted" />
        ) : samples.length < 2 ? (
          <EmptyState
            className="h-64"
            icon={TrendingUp}
            title={samples.length ? 'Building NAV history…' : 'NAV observations unavailable'}
            body={
              compact
                ? undefined
                : samples.length
                  ? 'We have one recorded price observation. The curve fills in as the NAV relay records new updates.'
                  : 'Refresh to load the series price history. No historical prices are estimated.'
            }
          />
        ) : (
          <>
            <ResponsiveContainer width="100%" height={264}>
              <AreaChart data={samples} margin={{ top: 8, right: 10, left: 0, bottom: 0 }}>
                <CartesianGrid vertical={false} stroke="var(--border)" strokeDasharray="3 3" />
                <XAxis
                  dataKey="time"
                  axisLine={false}
                  tickLine={false}
                  tick={{ fill: 'var(--muted-foreground)', fontSize: 11 }}
                  tickFormatter={(t) =>
                    new Date(Number(t) * 1000).toLocaleDateString(undefined, {
                      month: 'short',
                      day: 'numeric',
                    })
                  }
                />
                <YAxis
                  width={85}
                  domain={[Math.max(0, low - padding), high + padding]}
                  axisLine={false}
                  tickLine={false}
                  tick={{ fill: 'var(--muted-foreground)', fontSize: 11 }}
                  tickFormatter={(n) =>
                    `$${Number(n).toLocaleString(undefined, { minimumFractionDigits: 4, maximumFractionDigits: 8 })}`
                  }
                />
                <Tooltip
                  labelFormatter={(t) => new Date(Number(t) * 1000).toLocaleString()}
                  formatter={(v) => [`$${Number(v).toFixed(8)}`, 'NAV / USTRY']}
                  contentStyle={{
                    background: 'var(--card)',
                    border: '1px solid var(--border)',
                    borderRadius: 8,
                    fontSize: 12,
                  }}
                />
                <Area
                  type="linear"
                  dataKey="nav"
                  stroke="var(--brand)"
                  fill="var(--brand)"
                  fillOpacity={0.1}
                  dot={{ r: 3 }}
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
            {!compact && (
              <p className="mt-3 text-[12px] leading-relaxed text-muted-foreground">
                NAV can rise or fall. This chart shows the underlying asset price, not a fixed
                return or your portfolio performance.
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
function UstryPortfolioChart({ model: m }: Props) {
  const d = m.data;
  const values = d
    ? [
        { name: 'Receipts', value: (d.holding.receipt * d.latest.price) / 100_000_000n },
        {
          name: 'PT allocation',
          value: (((d.holding.pt * d.state.factor) / FACTOR_SCALE) * d.latest.price) / 100_000_000n,
        },
        { name: 'Earned yield', value: (m.claimable * d.latest.price) / 100_000_000n },
      ]
    : [];
  const hasPosition = values.some((v) => v.value > 0n);
  return (
    <Card className="overflow-hidden rounded-xl">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Portfolio Composition
          <InfoTooltip
            title="Portfolio composition"
            content="Estimated USD value of your sUSTRY receipts, PT principal allocation and earned yield, at the last available NAV. Future YT yield is not priced, and nominal PT face and market value can differ."
          />
        </CardTitle>
      </CardHeader>
      <CardContent>
        {m.loading && !d ? (
          <div className="h-64 animate-pulse rounded-xl bg-muted" />
        ) : !m.address || !hasPosition ? (
          <EmptyState
            className="h-64"
            icon={Layers}
            title={m.address ? 'No positions yet' : 'Connect your wallet'}
          />
        ) : (
          <>
            <ResponsiveContainer width="100%" height={264}>
              <BarChart
                data={values.map((v) => ({ name: v.name, value: Number(units(v.value)) }))}
                margin={{ top: 8, right: 0, left: -16, bottom: 0 }}
              >
                <CartesianGrid vertical={false} stroke="var(--border)" strokeDasharray="3 3" />
                <XAxis
                  dataKey="name"
                  axisLine={false}
                  tickLine={false}
                  tick={{ fill: 'var(--muted-foreground)', fontSize: 11 }}
                />
                <YAxis
                  axisLine={false}
                  tickLine={false}
                  width={48}
                  tick={{ fill: 'var(--muted-foreground)', fontSize: 11 }}
                  tickFormatter={(n) => `$${n}`}
                />
                <Tooltip
                  formatter={(v) => [`$${Number(v).toFixed(7)}`, 'Value at last NAV']}
                  contentStyle={{
                    background: 'var(--card)',
                    border: '1px solid var(--border)',
                    borderRadius: 8,
                  }}
                />
                <Bar
                  dataKey="value"
                  fill="var(--brand)"
                  radius={[4, 4, 0, 0]}
                  isAnimationActive={false}
                />
              </BarChart>
            </ResponsiveContainer>
          </>
        )}
      </CardContent>
    </Card>
  );
}
/** `compact` (Overview) moves the description into the info button and drops the read-path
 *  note, keeping the contract link. */
export function UstrySolvencyCard({ model: m, compact = false }: Props & { compact?: boolean }) {
  const d = m.data;
  const owed = d ? d.state.receipts + d.state.backing : 0n;
  const covered = !!d && d.custody >= owed;
  const ratio = d ? (owed > 0n ? Number((d.custody * 10_000n) / owed) / 100 : 100) : null;
  const share = d && d.custody > 0n ? Math.min(100, Number((owed * 10_000n) / d.custody) / 100) : 0;
  const surplus = d && d.custody > owed ? d.custody - owed : 0n;
  const Icon = covered ? ShieldCheck : ShieldAlert;
  if (m.loading && !d)
    return (
      <Card className="rounded-xl">
        <CardContent>
          <div className="h-44 animate-pulse rounded-xl bg-muted" />
        </CardContent>
      </Card>
    );
  return (
    <Card
      className={cn(
        'overflow-hidden rounded-xl',
        d && (covered ? 'border-brand/30' : 'border-danger/40'),
      )}
    >
      <CardContent className="@container space-y-5">
        <div className="flex flex-col gap-4 @md:flex-row @md:items-center @md:justify-between">
          <div className="flex min-w-0 items-center gap-3">
            <div
              className={cn(
                'grid size-11 shrink-0 place-items-center rounded-xl @md:size-14 @md:rounded-2xl',
                covered ? 'bg-brand/10 text-brand-text' : 'well text-subtle',
              )}
            >
              <Icon className="size-6 @md:size-7" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h3 className="font-display text-[19px] font-medium tracking-[-0.02em] @md:text-[21px]">
                  {d ? (covered ? 'Covered' : 'Under-backed') : 'Awaiting data'}
                </h3>
                <InfoTooltip
                  title="USTRY backing"
                  content={
                    compact
                      ? 'Live USTRY held by the series against what it owes (unsplit receipts plus PT/YT allocations), read on chain. Measured in USTRY, not dollars, so coverage does not guarantee dollar principal.'
                      : 'USTRY custody covers unsplit receipts and PT/YT token allocations. Token coverage does not guarantee dollar principal.'
                  }
                />
              </div>
              {!compact && (
                <p className="mt-1 text-[12.5px] leading-relaxed text-muted-foreground @md:text-[13px]">
                  Live USTRY custody vs. token obligations, read on-chain. Measured in USTRY, not
                  dollars.
                </p>
              )}
            </div>
          </div>
          <div className="shrink-0 @md:text-right">
            <p className="eyebrow">Collateralization</p>
            <p
              className={cn(
                'num mt-1 font-display text-[26px] leading-none font-medium tracking-[-0.025em] @md:text-[32px]',
                covered ? 'text-brand-text' : 'text-subtle',
              )}
            >
              {ratio === null ? '—' : `${ratio.toFixed(2)}%`}
            </p>
          </div>
        </div>
        <div className="flex h-3 w-full overflow-hidden rounded-full bg-muted">
          <div
            className={cn('h-full', covered ? 'bg-brand' : 'bg-danger')}
            style={{ width: `${share}%` }}
          />
          <div className="h-full bg-brand/30" style={{ width: d ? `${100 - share}%` : '0%' }} />
        </div>
        <div className="grid grid-cols-3 gap-2 max-[359px]:grid-cols-1 @md:gap-3">
          {(
            [
              ['Backing', d ? units(d.custody) : '—', 'USTRY held by the series.', true, undefined],
              [
                'Obligations',
                d ? units(owed) : '—',
                'Unsplit receipts plus PT/YT token allocations, in USTRY.',
                false,
                covered ? 'bg-brand' : 'bg-danger',
              ],
              [
                'Surplus',
                d ? `+${units(surplus)}` : '—',
                'Unallocated USTRY, including rounding; not a promised yield payout.',
                true,
                'bg-brand/30',
              ],
            ] as const
          ).map(([label, value, info, positive, dot]) => (
            <div key={label} className="min-w-0 well rounded-lg p-2 @md:p-3">
              <div className="flex items-center justify-between gap-1">
                <p className="flex items-center gap-1 eyebrow @md:gap-1.5">
                  {dot && <span className={cn('h-2 w-2 shrink-0 rounded-sm', dot)} />}
                  <span className="truncate">{label}</span>
                </p>
                <InfoTooltip content={info} size={11} />
              </div>
              <p
                className={cn(
                  'num mt-1 truncate font-display text-[15px] leading-tight font-medium tracking-[-0.015em] sm:text-[17px]',
                  positive && 'text-brand-text',
                )}
                title={`${value} USTRY`}
              >
                {value}
              </p>
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border pt-4">
          {!compact && (
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Code2 size={13} />
              Read live from{' '}
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
                {m.data?.version === 2 ? 'status() + balance()' : 'state() + balance()'}
              </code>
            </span>
          )}
          <a
            className="inline-flex items-center gap-1 text-xs font-semibold text-brand-text hover:underline"
            href={explorerContract(m.c.series)}
            target="_blank"
            rel="noreferrer"
          >
            View series contract <ExternalLink size={11} />
          </a>
        </div>
      </CardContent>
    </Card>
  );
}
export function UstryOverview({ model }: Props) {
  return (
    <div className="space-y-6">
      <div data-tour="overview-stats">
        <UstryStats model={model} />
      </div>
      <UstryNavChart model={model} compact />
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-12">
        <div className="lg:col-span-8">
          <UstryPortfolioChart model={model} />
        </div>
        <div className="lg:col-span-4">
          <UstrySolvencyCard model={model} compact />
        </div>
      </div>
    </div>
  );
}
function UstryTransfer({ model: m }: Props) {
  const [token, setToken] = useState<'receipt' | 'pt' | 'yt'>('pt');
  const [recipient, setRecipient] = useState('');
  const [amount, setAmount] = useState('');
  // The review is tied to exactly what was reviewed: change the token, address or amount and it
  // closes, so what the user confirms is always what they read.
  const [reviewed, setReviewed] = useState<string | null>(null);
  const [confirmedContract, setConfirmedContract] = useState(false);
  const entered = amountOf(amount);
  const to = recipient.trim();
  const reviewKey = `${token}|${to}|${entered}`;
  const reviewing = reviewed === reviewKey;
  const check = checkRecipient(to, m.c, m.address);
  const symbol = token === 'receipt' ? 'sUSTRY' : token.toUpperCase();
  const available = m.data
    ? token === 'receipt'
      ? m.data.holding.receipt
      : token === 'pt'
        ? m.data.holding.pt
        : m.data.holding.yt
    : 0n;
  const recipientOk = check.kind === 'account' || check.kind === 'contract';
  const needsConfirm = check.kind === 'contract';
  const baseDisabled =
    !m.address ||
    !m.onCorrectNetwork ||
    m.busy ||
    m.loading ||
    !!m.error ||
    entered <= 0n ||
    entered > available ||
    !recipientOk ||
    (token === 'yt' && m.unsafe);
  async function submit() {
    if (baseDisabled || !reviewing || (needsConfirm && !confirmedContract)) return;
    if (await m.transfer(token, to, entered, needsConfirm && confirmedContract)) {
      setRecipient('');
      setAmount('');
      setReviewed(null);
      setConfirmedContract(false);
    }
  }
  return (
    <details className="border-t border-border pt-4">
      <summary className="cursor-pointer text-[13px] font-medium">
        Transfer receipt / PT / YT
      </summary>
      <div className="mt-4 space-y-3">
        <label className="block space-y-1.5">
          <span className="eyebrow">Token</span>
          <select
            aria-label="Transfer token"
            className="h-10 w-full rounded-lg border border-border bg-sunken px-3 text-sm"
            value={token}
            disabled={m.busy}
            onChange={(e) => setToken(e.target.value as typeof token)}
          >
            <option value="receipt">sUSTRY receipt</option>
            <option value="pt">PT-USTRY</option>
            <option value="yt">YT-USTRY</option>
          </select>
        </label>
        <label className="block space-y-1.5">
          <span className="eyebrow">Recipient Stellar address</span>
          <Input
            aria-label="Token recipient"
            value={recipient}
            disabled={m.busy}
            onChange={(e) => {
              setRecipient(e.target.value);
              setConfirmedContract(false);
            }}
            placeholder="G… or C…"
          />
        </label>
        {(check.kind === 'invalid' || check.kind === 'self' || check.kind === 'own-contract') && (
          <p role="alert" className="text-xs leading-relaxed text-danger-text">
            {check.message}
          </p>
        )}
        <AmountField
          label="Transfer amount"
          token={symbol}
          value={amount}
          onChange={setAmount}
          balance={units(available)}
          onMax={available > 0n ? () => setAmount(units(available)) : undefined}
          disabled={m.busy}
          invalid={entered > available}
        />
        {!reviewing ? (
          <Button
            variant="outline"
            className="w-full"
            disabled={baseDisabled}
            onClick={() => {
              setConfirmedContract(false);
              setReviewed(reviewKey);
            }}
          >
            Review transfer
          </Button>
        ) : (
          <div className="well space-y-3 rounded-lg p-3 text-[12.5px]" data-testid="ustry-transfer-review">
            <p className="font-medium text-foreground">Check before you send</p>
            <Pair label="You send">
              {units(entered)} {symbol}
            </Pair>
            <div className="space-y-1">
              <span className="text-muted-foreground">To</span>
              <p className="mono break-all text-foreground">{to}</p>
            </div>
            {check.kind === 'contract' && (
              <label className="flex items-start gap-2 text-danger-text">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={confirmedContract}
                  disabled={m.busy}
                  onChange={(e) => setConfirmedContract(e.target.checked)}
                />
                <span>
                  This is a contract address. Contracts usually cannot send tokens back, so they may
                  be lost for good. I understand and want to send anyway.
                </span>
              </label>
            )}
            <p className="text-muted-foreground">Transfers cannot be undone.</p>
            <div className="grid grid-cols-2 gap-2">
              <Button variant="outline" disabled={m.busy} onClick={() => setReviewed(null)}>
                Back
              </Button>
              <Button
                disabled={baseDisabled || (needsConfirm && !confirmedContract)}
                onClick={() => void submit()}
              >
                Confirm transfer
              </Button>
            </div>
          </div>
        )}
      </div>
    </details>
  );
}
/** PositionsPanel's dashed frame for an empty slot. */
function EmptySlot(props: React.ComponentProps<typeof EmptyState>) {
  return (
    <div className="flex flex-1 flex-col justify-center rounded-xl border border-dashed border-border">
      <EmptyState {...props} />
    </div>
  );
}
/** Same shell as the Blend PositionsPanel: ruled header, refresh, scrollable body. */
/** `compact` (the Deposit page) keeps the panel to its data; the description moves into the info
 *  button and the empty states drop their explanations. */
export function UstryPositions({
  model: m,
  receipt = false,
  compact = false,
}: Props & { receipt?: boolean; compact?: boolean }) {
  const d = m.data;
  const hasPosition =
    !!d && (d.holding.pt > 0n || d.holding.yt > 0n || d.holding.receipt > 0n || m.claimable > 0n);
  return (
    <Card className="flex h-full flex-col gap-0 overflow-hidden rounded-xl py-0">
      <div className="flex items-start justify-between border-b border-border px-5 py-4">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="font-display text-[15px] font-medium tracking-[-0.015em]">
              {receipt ? 'Your Receipt Position' : 'Your Positions'}
            </h3>
            <InfoTooltip
              title={receipt ? 'sUSTRY receipts' : 'PT / YT positions'}
              content={
                compact
                  ? receipt
                    ? 'Your sUSTRY receipts and PT/YT for this series. sUSTRY is measured in USTRY units; PT and YT in USD face. Payouts are in USTRY, whose NAV can fall. Unwrap in the wrapper card, or transfer below.'
                    : 'Your PT, YT and sUSTRY for this series. PT and YT are measured in USD face; sUSTRY in USTRY units. Payouts are in USTRY, whose NAV can fall. Combine in the Deposit card, claim yield on the Yield page, or transfer below.'
                  : 'PT and YT are measured in USD face; sUSTRY receipts are measured in USTRY units. Payouts are in USTRY, whose NAV can fall.'
              }
            />
          </div>
          {!compact && (
            <p className="mt-0.5 text-xs text-muted-foreground">
              {receipt
                ? 'Unsplit receipts and PT/YT balances for this series.'
                : 'Manage your tranches — claim yield, combine, or transfer.'}
            </p>
          )}
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() => void m.refresh()}
          disabled={m.loading || m.busy}
          className="-mr-1 shrink-0 text-muted-foreground hover:text-foreground"
          title="Refresh"
        >
          <RefreshCw size={14} className={cn(m.loading && 'animate-spin')} />
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col space-y-3 overflow-y-auto p-5 lg:max-h-128">
        {!m.address ? (
          <EmptySlot
            icon={Coins}
            title="Connect your wallet"
            body={compact ? undefined : 'Connect your wallet to view and manage your PT/YT and sUSTRY balances.'}
          />
        ) : m.loading && !d ? (
          <div className="space-y-3">
            {[0, 1].map((i) => (
              <div key={i} className="h-40 animate-pulse rounded-xl bg-muted" />
            ))}
          </div>
        ) : !hasPosition ? (
          <EmptySlot
            icon={Layers}
            title="No open positions"
            body={
              compact
                ? undefined
                : receipt
                  ? 'Wrap USDC or USTRY to receive your first sUSTRY receipt.'
                  : 'Deposit USDC or USTRY to mint your first PT + YT position.'
            }
          />
        ) : (
          <div className="well rounded-xl p-4">
            <div className="flex items-center gap-3">
              <div className="well grid size-9 shrink-0 place-items-center rounded-lg text-muted-foreground">
                <Layers size={16} />
              </div>
              <div>
                <p className="text-[13.5px] font-medium">Your {m.activeSeries.name} position</p>
                {!compact && (
                  <p className="text-xs text-muted-foreground">Matures {date(m.activeSeries.expiry)}</p>
                )}
              </div>
            </div>
            <div className="mt-4 grid grid-cols-3 gap-3 text-center">
              {(
                [
                  ['PT', 'text-brand-text', d!.holding.pt],
                  ['YT', 'text-ember-text', d!.holding.yt],
                  ['sUSTRY', 'text-brand-text', d!.holding.receipt],
                ] as const
              ).map(([symbol, tone, value]) => (
                <div key={symbol} className="rounded-lg border border-border bg-card py-2.5">
                  <p className={cn('text-xs font-semibold', tone)}>{symbol}</p>
                  <p className="num mt-1 text-[14px] font-medium">{units(value)}</p>
                </div>
              ))}
            </div>
            <div className="mt-4 space-y-2">
              <Pair label="PT principal allocation">
                {units((d!.holding.pt * d!.state.factor) / FACTOR_SCALE)} USTRY
              </Pair>
              <Pair label="Claimable yield">{units(m.claimable)} USTRY</Pair>
            </div>
          </div>
        )}
        <UstryTransfer model={m} />
      </div>
    </Card>
  );
}
export function UstryDeposit({ model }: Props) {
  return (
    <div className="space-y-6">
      <UstryStats model={model} kind="deposit" />
      <UstryFinalize model={model} />
      <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-12">
        <div className="space-y-4 lg:col-span-5" data-tour="deposit-panel">
          <UstryReceiptWrapper model={model} product="ptyt" compact />
          <UstrySplit model={model} />
        </div>
        <div className="lg:col-span-7">
          <UstryPositions model={model} compact />
        </div>
      </div>
    </div>
  );
}
export function UstryReceipts({ model }: Props) {
  return (
    <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-12" data-tour="srwrap-panel">
      <div className="space-y-4 lg:col-span-5">
        <UstryReceiptWrapper model={model} compact />
        <UstrySplit model={model} />
      </div>
      <div className="lg:col-span-7">
        <UstryPositions model={model} receipt compact />
      </div>
    </div>
  );
}
/** SrYieldPanel's row: label and info button on the left, figure on the right. */
function YieldRow({ label, value, info }: { label: string; value: string; info: string }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b py-2.5 last:border-b-0">
      <div className="flex items-center gap-1.5 text-sm">
        <span>{label}</span>
        <InfoTooltip content={info} size={12} />
      </div>
      <div className="shrink-0 font-medium tabular-nums">{value}</div>
    </div>
  );
}
export function UstryYield({ model: m }: Props) {
  const d = m.data;
  const rows = [
    [
      'Claimable now',
      `${m.address && d ? units(m.claimable) : '0'} USTRY`,
      'USTRY your YT has earned and you can claim now. Claiming does not burn or reduce your YT.',
    ],
    [
      'YT face held',
      `${m.address && d ? units(d.holding.yt) : '0'} YT`,
      'The USD face of YT earning USTRY yield for your wallet.',
    ],
    [
      'High-water NAV',
      d ? `$${units(d.state.high_water, 8)}` : '—',
      'New yield accrues only above this level: YT earns when USTRY NAV rises above its previous high, and a recovery below it earns nothing new.',
    ],
    [
      'Accruing until',
      m.matured ? 'matured' : `${Math.max(0, Math.ceil((m.activeSeries.expiry - m.clock / 1000) / 86400))} days`,
      m.matured
        ? 'This series has matured. Accrued yield remains claimable with no deadline.'
        : `Yield keeps accruing until maturity on ${date(m.activeSeries.expiry)} (UTC).`,
    ],
  ] as const;
  return (
    <div className="space-y-4" data-tour="yield-panel">
      <UstryFinalize model={m} />
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center justify-between">
            <span className="flex items-center gap-2">
              <Sparkles className="h-4 w-4" />
              Yield
            </span>
            <InfoTooltip
              title="Yield & claiming"
              content="What your YT has earned, claimable to USTRY without giving up the position: claiming leaves your YT balance unchanged. A recovery below the previous NAV high earns no new yield."
            />
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 gap-x-8 gap-y-1 sm:grid-cols-2">
            {rows.map(([label, value, info]) => (
              <YieldRow key={label} label={label} value={value} info={info} />
            ))}
          </div>
          <Button
            className="w-full"
            disabled={
              !!m.address &&
              (!m.onCorrectNetwork || m.busy || m.loading || m.unsafe || m.frozen || m.claimable <= 0n)
            }
            onClick={() =>
              !m.address
                ? m.openWalletPicker()
                : void m.transact('Claim USTRY yield', 'claim_yield', undefined, 0n, () =>
                    // The entitlement shown on this page when the user clicked (not a balance delta).
                    ustryClaimCard({ amount: m.claimable, yt: m.data?.holding.yt }),
                  )
            }
          >
            {!m.address ? (
              <Wallet className="mr-2 h-4 w-4" aria-hidden />
            ) : m.busy ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Coins className="mr-2 h-4 w-4" />
            )}
            {!m.address
              ? 'Connect wallet'
              : !m.onCorrectNetwork
                ? 'Switch your wallet network'
                : m.data?.cannotSettle
                  ? 'Locked: series cannot settle'
                  : m.claimable > 0n
                  ? m.data?.syncChangesPayout
                    ? `Sync NAV & claim ${units(m.claimable)} USTRY (2 signatures)`
                    : `Claim ${units(m.claimable)} USTRY`
                  : 'Nothing to claim yet'}
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
export function UstryMarkets({ model }: Props) {
  // With a PT/USTRY pool deployed, Markets is laid out exactly as Blend's: the market chart beside
  // the trade panel, which takes USTRY, USDC or sUSTRY itself. Without one it is the NAV chart and
  // the USDC conversion, as before.
  // Keyed so a series or wallet switch starts from a clean read, never the previous pool's.
  if (model.c.market)
    return <UstryPtYtMarkets key={`${model.activeSeries.id}:${model.address ?? ''}`} model={model} />;
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-12">
        <div className="lg:col-span-8">
          <UstryNavChart model={model} compact />
        </div>
        <div className="lg:col-span-4" data-tour="markets-panel">
          <UstryConversion
            busyParent={model.busy}
            nav={model.data?.latest ?? null}
            onConfirmed={model.onConverted}
          />
        </div>
      </div>
    </div>
  );
}
function UstryPtYtMarkets({ model }: Props) {
  const market = useUstryMarket(model);
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-12">
        <div className="lg:col-span-8">
          <UstryMarketChart model={model} market={market} />
        </div>
        <div className="lg:col-span-4" data-tour="markets-panel">
          <UstryTradePanel model={model} market={market} />
        </div>
      </div>
    </div>
  );
}
export function UstryPool({ model }: Props) {
  const market = useUstryMarket(model);
  return <UstryLiquidity model={model} market={market} />;
}
export function UstrySolvency({ model: m }: Props) {
  const d = m.data;
  const risks: [LucideIcon, string, string, 'high' | 'medium'][] = [
    [
      ShieldAlert,
      'NAV can fall',
      'Token coverage does not guarantee USD principal. PT and yield payouts remain in USTRY.',
      'high',
    ],
    m.data?.version === 2
      ? [
          TrendingUp,
          m.activeSeries.network === 'mainnet'
            ? 'New deposits depend on the RedStone NAV feed'
            : 'New deposits depend on the NAV relay',
          'A stale or unavailable NAV pauses new deposits only. Combine, claims and transfers never read the feed, and maturity finalizes on a post-expiry price or after the grace period.',
          'medium',
        ]
      : [
          TrendingUp,
          'Prices depend on the NAV relay',
          'Priced actions stop when observations are stale. Missing maturity history can delay settlement.',
          'medium',
        ],
    [
      Lock,
      'Issuer controls apply',
      'USTRY issuer freezes or clawbacks can prevent token transfers and withdrawals.',
      'high',
    ],
    [
      Coins,
      'Cash exits depend on liquidity',
      'USDC conversion uses executable Stellar DEX quotes, so it depends on order book liquidity. Spield does not redeem USTRY for fiat on your behalf.',
      'medium',
    ],
  ];
  return (
    <div className="space-y-6" data-tour="solvency-panel">
      <UstrySolvencyCard model={m} />
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-500" aria-hidden />
            Risks you are taking
          </CardTitle>
          <CardDescription>
            The honest version. Read this before depositing — not after.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="rounded-lg border bg-muted/30 p-3">
            <div className="mb-2 flex items-center gap-2 text-sm font-medium">
              <Lock className="h-3.5 w-3.5" aria-hidden />
              Deposit cap
            </div>
            <div className="grid grid-cols-3 gap-3 text-sm">
              <div>
                <div className="text-xs text-muted-foreground">
                  {d?.splitCap != null ? 'Receipt cap' : 'Cap'}
                </div>
                <div className="tabular-nums">{d ? units(d.cap) : '—'} USTRY</div>
              </div>
              {d?.splitCap != null && (
                <div>
                  <div className="text-xs text-muted-foreground">Split cap (PT/YT)</div>
                  <div className="tabular-nums">{units(d.splitCap)} USTRY</div>
                </div>
              )}
              <div>
                <div className="text-xs text-muted-foreground">Backing</div>
                <div className="tabular-nums">{d ? units(d.custody) : '—'} USTRY</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">Matures</div>
                <div className="tabular-nums">{date(m.activeSeries.expiry)}</div>
              </div>
            </div>
            <p className="mt-2 text-[11px] text-muted-foreground">
              {d?.splitCap != null
                ? 'The receipt cap limits sUSTRY deposits and the split cap limits new PT and YT. Both are enforced on chain and gate new entries only, so neither can block a withdrawal.'
                : 'The cap is enforced on chain and gates deposits only, so it can never block a withdrawal.'}
            </p>
          </div>
          <ul className="space-y-3">
            {risks.map(([Icon, title, body, severity]) => (
              <li key={title} className="flex gap-3">
                <Icon
                  className={
                    severity === 'high'
                      ? 'mt-0.5 h-4 w-4 shrink-0 text-destructive'
                      : 'mt-0.5 h-4 w-4 shrink-0 text-amber-500'
                  }
                  aria-hidden
                />
                <div>
                  <div className="text-sm font-medium">{title}</div>
                  <p className="text-xs leading-relaxed text-muted-foreground">{body}</p>
                </div>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Series configuration</CardTitle>
          <CardDescription>
            {m.activeSeries.network === 'mainnet'
              ? 'USTRY · RedStone NAV feed · Stellar mainnet'
              : 'USTRY Series · Etherfuse sandbox · Stellar testnet'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
            <Pair label="Settlement">
              {d?.settledOnChain
                ? 'Finalized on chain'
                : d?.cannotSettle
                  ? 'Cannot settle: the NAV feed missed maturity'
                  : d?.finalizable
                  ? 'Ready to finalize'
                  : m.matured
                    ? d?.version === 2 && m.c.grace
                      ? `Waiting for a post-expiry NAV, or grace until ${date(m.activeSeries.expiry + m.c.grace)}`
                      : 'Pending boundary observation'
                    : 'Not yet matured'}
            </Pair>
            <Pair label="Last NAV observation">
              {d ? new Date(Number(d.latest.timestamp) * 1000).toLocaleString() : '—'}
            </Pair>
            <Pair label="NAV freshness limit">{(m.c.maxAge / 3600).toFixed(0)} hours</Pair>
            <Pair label="NAV source">
              {m.activeSeries.network === 'mainnet'
                ? 'RedStone · 12h heartbeat / 0.1% move'
                : d?.version === 2
                  ? 'Spield relay · 4h cadence / 0.1% move'
                  : 'Spield relay · 12h heartbeat / 0.1% move'}
            </Pair>
            {d?.version === 2 && (
              <Pair label="Stale NAV blocks">New deposits only</Pair>
            )}
          </div>
          <p className="text-[12px] leading-relaxed text-muted-foreground">
            The relay records when it observed Etherfuse’s sandbox quote. That timestamp is not a
            verified underlying Treasury valuation time.
          </p>
          <UstryFinalize model={m} />
          <details className="border-t border-border pt-4">
            <summary className="flex cursor-pointer items-center gap-2 text-[13px] font-medium">
              <Code2 size={14} />
              Contract addresses
            </summary>
            <div className="mt-3 space-y-3">
              {Object.entries(m.c)
                .filter(([, v]) => typeof v === 'string')
                .map(([label, value]) => (
                  <div key={label}>
                    <p className="eyebrow mb-1">{label}</p>
                    <a
                      className="mono break-all text-xs text-brand-text"
                      href={explorerContract(String(value))}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {String(value)}
                      <ArrowUpRight className="ml-1 inline" size={12} />
                    </a>
                  </div>
                ))}
            </div>
          </details>
        </CardContent>
      </Card>
    </div>
  );
}
export function UstryActivity({ model: m }: Props) {
  const { share } = useShareCard();
  return (
    <Card className="gap-0 overflow-hidden rounded-xl py-0">
      <div className="flex items-center justify-between border-b border-border px-5 py-4">
        <h3 className="flex items-center gap-2 font-display text-[15px] font-medium tracking-[-0.015em]">
          Activity
          <InfoTooltip content="Your confirmed USTRY deposits, claims, transfers and redemptions for this series. The list is kept on this device, so another browser shows its own." />
        </h3>
      </div>
      {!m.address || !m.activity.length ? (
        <EmptyState icon={History} title={m.address ? 'No activity yet' : 'Connect your wallet'} />
      ) : (
        <div className="divide-y divide-border">
          {m.activity.map((a) => (
            <div
              key={a.hash}
              className="flex items-center justify-between gap-3 px-5 py-3.5 transition-colors duration-200 hover:bg-accent/60"
            >
              <div className="flex min-w-0 items-center gap-3">
                <div className="well grid size-8 shrink-0 place-items-center rounded-lg text-subtle">
                  <CheckCircle2 size={15} />
                </div>
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{a.label}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {new Date(a.time).toLocaleString()}
                  </p>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-3">
                {/* Reserve the share slot so the explorer links stay aligned on every row. */}
                <span className="grid size-[13px] place-items-center">
                  {a.card && (
                    <button
                      type="button"
                      onClick={() => a.card && share(a.card)}
                      className="text-muted-foreground transition-colors hover:text-foreground"
                      title="Share this"
                      aria-label="Share this"
                    >
                      <Share2 size={13} />
                    </button>
                  )}
                </span>
                <a
                  href={explorerTx(a.hash)}
                  target="_blank"
                  rel="noreferrer"
                  className="text-muted-foreground transition-colors hover:text-foreground"
                  title="View on explorer"
                >
                  <ExternalLink size={13} />
                </a>
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
/** Sections with no USTRY deployment. The Fixed-Rate Vault is not one: `DashboardPage` sends it
 *  to the Blend vault. */
export function UstryUnavailable({ model: m }: Props) {
  const navigate = useNavigate();
  return (
    <div className="space-y-6">
      <UstryStats model={m} kind="liquidity" />
      <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-12">
        <div className="lg:col-span-5">
          <Card className="h-full">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                Provide Liquidity
                <InfoTooltip
                  title="No USTRY pool"
                  content="No USTRY PT liquidity pool is deployed for this series. Existing USTRY can be converted to USDC on Markets; that conversion does not trade PT or create LP tokens."
                />
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <EmptyState icon={Droplets} title="Unavailable for USTRY" />
              <Button className="w-full" disabled>
                Provide Liquidity unavailable
              </Button>
            </CardContent>
          </Card>
        </div>
        <div className="lg:col-span-7">
          <Card className="h-full">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                Your liquidity position
                <InfoTooltip
                  title="No USTRY LP deployment"
                  content="There is no USTRY liquidity position to hold. Your USTRY receipt, PT and YT balances remain on the SR Wrapper and Deposit pages."
                />
              </CardTitle>
            </CardHeader>
            <CardContent>
              <EmptyState
                icon={Package}
                title="No USTRY LP deployment"
                action={
                  <Button variant="outline" onClick={() => navigate('/markets')}>
                    Go to Markets
                  </Button>
                }
              />
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
