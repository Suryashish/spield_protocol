import { useEffect, useMemo, useState } from 'react';
import { Dialog as DialogPrimitive, Select as SelectPrimitive } from 'radix-ui';
import { AlertTriangle, Check, ChevronDown, CircleGauge, Loader2, ShieldCheck, Wallet, X, Zap } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { SelectContent } from '@/components/ui/select';
import { InfoTooltip } from '@/components/ui/tooltip';
import { useWallet } from '@/context/WalletContext';
import { useToast } from '@/context/ToastContext';
import { formatTokenUnits, getCctpConfig } from '@/lib/cctp';
import { NETWORK_KEY } from '@/lib/config';
import { shortenAddress } from '@/lib/stellar';
import { ustryAddLiquidityCard } from '@/lib/shareCard';
import { cn } from '@/lib/utils';
import { useCctpSource } from '@/lib/useCctpSource';
import { addAssetTrustline, receiveReadiness, type ReceiveReadiness } from '@/lib/horizon';
import { addr, readContract } from '@/lib/soroban';
import type { SeriesConfig } from '@/lib/series';
import { tokensFor } from '@/lib/ustry';
import { CONVERSION_PROFILES, MAX_CONVERSION_UNITS, MAX_NAV_DEVIATION_BPS } from '@/lib/ustry-conversion';
import { poolIsEmpty, proportionalAdd, type UstryMarketSnapshot } from '@/lib/ustry-market';
import {
  BRIDGE_MARGIN_SECS,
  CCTP_USDC,
  TERMS_ISSUE_TEXT,
  createJourney,
  journeyStore,
  toStellarUnits,
  type TermsIssue,
  type UstryJourneyContracts,
  type JourneyStart,
} from '@/lib/bridgeJourney';
import { advanceJourney } from '@/lib/bridgeJourneyRunner';
import {
  checkUstryExitSwap,
  defaultUstryDeps,
  planUstryEntry,
  ustryEntryIssue,
  ustryJourneyContracts,
  ustryJourneyStart,
  ustryWithdrawStart,
  type UstryCtx,
  assertNoOpenUstryJourney,
} from '@/lib/ustryJourney';
import { burnableUnits, fetchStellarSourceFeeBps, maxBurnPerMessage, stellarBurnFee } from '@/lib/stellarCctp';
import { createWithdrawal, withdrawChains, withdrawStore } from '@/lib/withdrawJourney';
import { advanceWithdrawal, type EvmHandle } from '@/lib/withdrawJourneyRunner';
import {
  crossIn,
  crossOut,
  ustryLpRoute,
  MIN_STELLAR_XLM,
  arrivalLabel,
  burnFailedAfterSendText,
  burnPendingText,
  standardWait,
  trackedBurn,
  MIN_CROSS_OUT_UNITS,
  TOO_SMALL_TO_SEND,
} from '@/lib/crosschain-route';
import AmountField from '../sections/AmountField';
import { NetworkIcon } from '../sections/networkIcons';
import FundRoute, { type RouteProgress } from './FundRoute';
import type { UstryActivityItem } from './useUstryDashboard';

/**
 * The USTRY Liquidity panel's cross-chain halves, on the same engines as the Blend Liquidity panel
 * (`LpCrossChain.tsx`), with the USTRY steps in between:
 *  - `UstryCrossChainAddLiquidity`: the USTRY side of an add is paid with USDC from another chain.
 *    Circle CCTP delivers it to the user's own Stellar wallet, the USDC the PT side needs is swapped
 *    into USTRY on the Stellar exchange (NAV-bounded), and `add_liquidity` pairs it with PT already
 *    in the wallet. Whatever is not needed (USDC, USTRY, PT) stays in the wallet.
 *  - `UstryRemoveToChain`: `remove_liquidity` into PT + USTRY; the PT side is sold on the pool
 *    before maturity (redeemed at the series after it, once finalized) or kept as PT; the USTRY is
 *    swapped into Circle's USDC and sent to the user's own wallet on an EVM chain.
 *
 * Every check that could strand funds runs before the first irreversible signature.
 */

const MIN_XLM = MIN_STELLAR_XLM;
/** The cross-chain strips only preview the route; the journey cards track their progress. */
const IDLE: RouteProgress = { state: 'idle' };
/** One swap of USDC into USTRY is capped at this (the exchange conversion's per-transaction cap). */
const MAX_ARRIVE = BigInt(MAX_CONVERSION_UNITS) * 10_000_000n;
/**
 * USDC sized for the USTRY a PT amount needs, over NAV: the swap may price up to the NAV bound
 * above NAV, plus 0.5% for the pool and the price moving in transit. Only the USDC the PT side
 * needs is swapped; the rest stays as USDC in the wallet.
 */
const SIZE_BUFFER_BPS = MAX_NAV_DEVIATION_BPS + 50n;

const ceilDiv = (a: bigint, b: bigint) => (b === 0n ? 0n : (a + b - 1n) / b);
/** USDC (7-decimal) for `ustry` USTRY at `nav` (USD per USTRY, 8 decimals), plus the buffer. */
const usdcForUstry = (ustry: bigint, nav: bigint): bigint => {
  if (ustry <= 0n || nav <= 0n) return 0n;
  const atNav = ceilDiv(ustry * nav, 100_000_000n);
  return atNav + ceilDiv(atNav * SIZE_BUFFER_BPS, 10_000n);
};
const toBig = (v: unknown): bigint => (typeof v === 'bigint' ? v : BigInt(String(v ?? 0)));
const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

/** The journey contracts of a series, or why it cannot go across chains. Never throws. */
const ustryCrossChainContracts = (series: SeriesConfig): { ids: UstryJourneyContracts; error: null } | { ids: null; error: string } => {
  try {
    const ids = ustryJourneyContracts(series);
    if (!ids.market) return { ids: null, error: 'This series has no liquidity pool.' };
    return { ids, error: null };
  } catch (e) {
    return { ids: null, error: errText(e, 'This series cannot be used across chains.') };
  }
};

/** Why a USTRY liquidity entry stopped, in the pool's words (not the vault's). */
const entryIssueText = (issue: TermsIssue, detail?: string): string => {
  const base = issue === 'unavailable'
    ? detail ?? 'The pool could not be read, or it has no liquidity yet. Try again in a moment.'
    : issue === 'matured'
      ? 'The pool has closed for this maturity.'
      : issue === 'paused'
        ? 'The pool or the series is paused right now.'
        : TERMS_ISSUE_TEXT[issue];
  return issue !== 'unavailable' && detail ? `${base} ${detail}` : base;
};

const Notice = ({ tone, children }: { tone: 'error' | 'muted'; children: React.ReactNode }) => (
  <div className={cn(
    'flex items-start gap-2 rounded-lg border p-2.5 text-xs',
    tone === 'error' ? 'border-ember/30 bg-ember/10 text-ember-text' : 'border-border bg-muted/30 text-muted-foreground',
  )}>
    {tone === 'error' ? <AlertTriangle size={14} className="mt-0.5 shrink-0" /> : <ShieldCheck size={14} className="mt-0.5 shrink-0" />}
    <span>{children}</span>
  </div>
);

// ── Pickers ──────────────────────────────────────────────────────────────────────────────────────

export type UstryPayWith = 'stellar' | number;
export type UstryReceiveOn = 'stellar' | number;

const PICKER_ITEM = 'relative flex cursor-pointer items-center gap-2.5 rounded-lg py-2 pr-8 pl-2 outline-hidden select-none data-highlighted:bg-accent';

/**
 * The add's USTRY-side chip, as a "pay with" picker: USTRY from the Stellar wallet, or USDC from
 * another chain (swapped into USTRY on Stellar). The chains are the ones `useCctpSource` offers.
 */
export const UstryPayWithPicker = ({
  value,
  onChange,
  disabled,
}: {
  value: UstryPayWith;
  onChange: (next: UstryPayWith) => void;
  disabled?: boolean;
}) => {
  const sources = useMemo(() => {
    const all = getCctpConfig(NETWORK_KEY).sources;
    return NETWORK_KEY === 'testnet' ? all.filter((s) => s.fast) : all;
  }, []);
  const current = value === 'stellar' ? null : sources.find((s) => s.chainId === value);
  return (
    <SelectPrimitive.Root
      value={String(value)}
      onValueChange={(v) => onChange(v === 'stellar' ? 'stellar' : Number(v))}
      disabled={disabled}
    >
      <SelectPrimitive.Trigger
        aria-label="Pay with"
        data-testid="ustry-lp-pay-with"
        className="token-chip cursor-pointer gap-1.5 pr-2.5 pl-2 transition-colors duration-200 outline-none hover:border-line-strong focus-visible:border-brand/55 focus-visible:ring-3 focus-visible:ring-brand/15 disabled:cursor-not-allowed disabled:opacity-60 data-[state=open]:border-brand/50"
      >
        <NetworkIcon chainSymbol={current?.short ?? 'SRB'} size={18} />
        <span>{current ? 'USDC' : 'USTRY'}</span>
        <ChevronDown size={13} className="text-subtle" />
      </SelectPrimitive.Trigger>
      <SelectContent position="popper" align="end" sideOffset={6} className="max-h-80 w-64">
        {[{ id: 'stellar', label: 'USTRY · Stellar', short: 'SRB', note: 'In your Stellar wallet' },
          ...sources.map((s) => ({ id: String(s.chainId), label: `USDC · ${s.name}`, short: s.short, note: 'Bridged in by Circle, swapped into USTRY' })),
        ].map((o) => (
          <SelectPrimitive.Item key={o.id} value={o.id} className={PICKER_ITEM}>
            <NetworkIcon chainSymbol={o.short} size={22} />
            <span className="min-w-0 flex-1">
              <SelectPrimitive.ItemText>
                <span className="text-[13px] font-medium">{o.label}</span>
              </SelectPrimitive.ItemText>
              <span className="block text-[11px] text-muted-foreground">{o.note}</span>
            </span>
            <SelectPrimitive.ItemIndicator className="absolute right-2.5 text-brand-text">
              <Check size={14} />
            </SelectPrimitive.ItemIndicator>
          </SelectPrimitive.Item>
        ))}
      </SelectContent>
    </SelectPrimitive.Root>
  );
};

/** The removal's "receive on" picker: PT + USTRY on Stellar, or USDC on an EVM chain. */
export const UstryReceiveOnPicker = ({
  value,
  onChange,
  disabled,
}: {
  value: UstryReceiveOn;
  onChange: (next: UstryReceiveOn) => void;
  disabled?: boolean;
}) => {
  const chains = useMemo(() => withdrawChains(), []);
  const current = value === 'stellar' ? null : chains.find((s) => s.chainId === value);
  return (
    <SelectPrimitive.Root
      value={String(value)}
      onValueChange={(v) => onChange(v === 'stellar' ? 'stellar' : Number(v))}
      disabled={disabled}
    >
      <SelectPrimitive.Trigger
        aria-label="Receive on"
        data-testid="ustry-lp-receive-on"
        className="token-chip h-8 cursor-pointer gap-1.5 pr-2 pl-1.5 text-xs transition-colors outline-none hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-60 data-[state=open]:border-brand/50"
      >
        <NetworkIcon chainSymbol={current?.short ?? 'SRB'} size={16} />
        <span>{current ? current.name : 'Stellar'}</span>
        <ChevronDown size={12} className="text-subtle" />
      </SelectPrimitive.Trigger>
      <SelectContent position="popper" align="end" sideOffset={6} className="max-h-80 w-64">
        {[{ id: 'stellar', label: 'PT + USTRY on Stellar', short: 'SRB', note: 'Into your Stellar wallet' },
          ...chains.map((s) => ({ id: String(s.chainId), label: `USDC on ${s.name}`, short: s.short, note: 'Swapped into USDC, sent there by Circle' })),
        ].map((o) => (
          <SelectPrimitive.Item key={o.id} value={o.id} className={PICKER_ITEM}>
            <NetworkIcon chainSymbol={o.short} size={22} />
            <span className="min-w-0 flex-1">
              <SelectPrimitive.ItemText>
                <span className="text-[13px] font-medium">{o.label}</span>
              </SelectPrimitive.ItemText>
              <span className="block text-[11px] text-muted-foreground">{o.note}</span>
            </span>
            <SelectPrimitive.ItemIndicator className="absolute right-2.5 text-brand-text">
              <Check size={14} />
            </SelectPrimitive.ItemIndicator>
          </SelectPrimitive.Item>
        ))}
      </SelectContent>
    </SelectPrimitive.Root>
  );
};

// ── Add liquidity with USDC from another chain ────────────────────────────────────────────────────

type AddConfirm = {
  recipient: string;
  maxFee: bigint;
  sendUnits: bigint;
  /** USDC expected on Stellar, 7-decimal. */
  arrive: bigint;
  /** USDC the swap takes, and the USTRY it is quoted to give. */
  swapIn: bigint;
  ustryOut: bigint;
  /** PT paired, and the LP shares expected. */
  lpPt: bigint;
  shares: bigint;
};

type AddReadiness = ReceiveReadiness & { ustryTrust: boolean };

export const UstryCrossChainAddLiquidity = ({
  chainId,
  picker,
  series,
  pool,
  nav,
  ptUnits,
  ptHeld,
  nowSecs,
  blocked: outerBlocked,
  onDone,
  onRecorded,
}: {
  chainId: number;
  picker: React.ReactNode;
  series: SeriesConfig;
  /** The pool as last read (for the preview; the review re-reads everything). */
  pool: UstryMarketSnapshot | null;
  /** The latest USTRY NAV, USD per USTRY at 8 decimals (for the preview). 0 = unknown. */
  nav: bigint;
  /** PT the user wants to pair, 7-decimal. */
  ptUnits: bigint;
  /** PT the Stellar wallet holds now. */
  ptHeld: bigint;
  nowSecs: number;
  /** Why the panel cannot add right now (paused, matured, frozen, loading), or null. */
  blocked: string | null;
  onDone: () => void;
  /** Called with the finished add and its share card, so Activity can keep it (re-shareable). */
  onRecorded?: (item: UstryActivityItem) => void;
}) => {
  const src = useCctpSource(chainId);
  const stellar = useWallet();
  const toast = useToast();

  const [readiness, setReadiness] = useState<AddReadiness | null>(null);
  const [readinessTick, setReadinessTick] = useState(0);
  const [phase, setPhase] = useState<'idle' | 'checking' | 'approving' | 'burning' | 'journey'>('idle');
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState<AddConfirm | null>(null);
  const [trustlineBusy, setTrustlineBusy] = useState(false);

  const env = src.environment;
  const recipient = stellar.address ?? '';
  const ustryIssuer = CONVERSION_PROFILES[env].ustryIssuer;
  const resolved = useMemo(() => ustryCrossChainContracts(series), [series]);
  const ids = resolved.ids;
  const closesAt = Math.min(series.expiry, pool?.expiry ?? series.expiry);
  const blocked = resolved.error
    ?? outerBlocked
    ?? (!pool
      ? 'Loading the pool…'
      : poolIsEmpty(pool)
        ? 'The pool has no liquidity yet, so it cannot take an add from another chain.'
        : nowSecs >= series.expiry
          ? 'This series has matured, so its pool takes no new liquidity.'
          : nowSecs >= closesAt
            ? 'The pool has closed, so it takes no new liquidity.'
            : closesAt - nowSecs < BRIDGE_MARGIN_SECS[src.mode]
              ? 'The pool closes before a transfer could safely finish. Add with USTRY on Stellar instead.'
              : null);

  // Preview: the USTRY the pool takes for this PT, its USDC at NAV (plus the buffer), then what to
  // send so it still arrives after Circle's fee. The review re-sizes from live reads.
  const proportional = pool && ptUnits > 0n && !poolIsEmpty(pool) ? proportionalAdd(pool, ptUnits) : null;
  const needStellar = proportional ? usdcForUstry(proportional.assetIn, nav) : 0n;
  const net6 = ceilDiv(needStellar, 10n);
  const sendUnits = net6 > 0n ? net6 + src.feeFor(net6 + src.feeFor(net6).fee).fee : 0n;
  const overBalance = src.balance !== null && sendUnits > src.balance;
  const overPt = ptUnits > ptHeld;
  const overLimit = toStellarUnits(net6) > MAX_ARRIVE;

  const needsTrustline = readiness?.exists === true && (!readiness.hasTrustline || !readiness.ustryTrust);
  const readinessIssue = !readiness
    ? null
    : !readiness.exists
      ? 'Your Stellar account is not activated yet. Fund it with XLM first.'
      : readiness.spendableXlm < MIN_XLM
        ? `Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet for the Stellar signatures.`
        : null;
  const busy = phase !== 'idle';
  const sourceName = src.source?.name ?? 'the source chain';

  useEffect(() => {
    if (!recipient) {
      queueMicrotask(() => setReadiness(null));
      return;
    }
    let active = true;
    void Promise.all([
      receiveReadiness(recipient, CCTP_USDC[env]),
      receiveReadiness(recipient, { code: 'USTRY', issuer: ustryIssuer }),
    ])
      .then(([usdc, ustry]) => { if (active) setReadiness({ ...usdc, ustryTrust: ustry.hasTrustline }); })
      .catch(() => { if (active) setReadiness(null); });
    return () => { active = false; };
  }, [recipient, env, ustryIssuer, readinessTick]);

  const addTrustline = async () => {
    setTrustlineBusy(true);
    try {
      if (readiness && !readiness.hasTrustline) await addAssetTrustline(recipient, CCTP_USDC[env]);
      if (readiness && !readiness.ustryTrust) await addAssetTrustline(recipient, { code: 'USTRY', issuer: ustryIssuer });
      setFailed(false);
      setMessage('Trustlines added.');
    } catch (e) {
      setFailed(true);
      setMessage(errText(e, 'The trustline could not be added.'));
    } finally {
      setTrustlineBusy(false);
      setReadinessTick((n) => n + 1);
    }
  };

  /** Everything that could leave the bridged USDC unpairable is checked before anything is sent. */
  const review = async () => {
    setPhase('checking');
    setFailed(false);
    setMessage('');
    try {
      assertNoOpenUstryJourney(recipient, NETWORK_KEY);
      if (blocked) throw new Error(blocked);
      if (!ids) throw new Error('This series cannot be used across chains.');
      if (ptUnits <= 0n) throw new Error('Enter the PT you want to pair.');
      if (overPt) throw new Error('Your Stellar wallet holds less PT than that.');
      const locked = await src.verifyRecipient(recipient);
      const [ready, ustryReady] = await Promise.all([
        receiveReadiness(locked, CCTP_USDC[env]),
        receiveReadiness(locked, { code: 'USTRY', issuer: ustryIssuer }),
      ]);
      setReadiness({ ...ready, ustryTrust: ustryReady.hasTrustline });
      if (!ready.exists) throw new Error('Your Stellar account is not activated yet. Fund it with XLM first.');
      if (!ready.hasTrustline) throw new Error('Add the USDC trustline to your Stellar wallet first.');
      if (!ustryReady.hasTrustline) throw new Error('Add the USTRY trustline to your Stellar wallet first: the USDC is swapped into USTRY.');
      if (ready.spendableXlm < MIN_XLM) throw new Error(`Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet.`);
      const ctx: UstryCtx = { recipient: locked, environment: env, ustry: ids };
      const terms = await defaultUstryDeps.terms(ctx).catch((e: unknown) => {
        throw new Error(`The pool could not be read (${errText(e, 'unknown error')}). Try again in a moment.`);
      });
      const now = Math.floor(Date.now() / 1000);
      const issue = ustryEntryIssue('ustryLp', terms, now);
      if (issue) throw new Error(entryIssueText(issue));
      const m = terms.market!;
      if (Math.min(ids.expiry, m.expiry) - now < BRIDGE_MARGIN_SECS[src.mode])
        throw new Error('The pool closes before a transfer could safely finish. Add with USTRY on Stellar instead.');
      const ptNow = toBig(await readContract(ids.pt, 'balance', [addr(locked)]));
      if (ptNow < ptUnits) throw new Error('Your Stellar wallet holds less PT than that.');
      const navNow = await defaultUstryDeps.nav(ctx).catch(() => null);
      if (!navNow || navNow.price <= 0n) throw new Error('The USTRY NAV could not be read, so the swap cannot be priced. Nothing was sent; try again shortly.');
      // Size from the live pool and NAV, then the live fee.
      const need = usdcForUstry(ceilDiv(ptUnits * m.assetReserve, m.ptReserve), navNow.price);
      const n6 = ceilDiv(need, 10n);
      if (n6 <= 0n) throw new Error('This amount is too small to add.');
      if (toStellarUnits(n6) > MAX_ARRIVE)
        throw new Error(`One add from another chain is limited to ${MAX_CONVERSION_UNITS.toLocaleString('en-US')} USDC (the exchange's per-swap cap). Pair less PT.`);
      const first = await src.prepare(n6);
      const { fee: liveFee, maxFee } = await src.prepare(n6 + first.fee);
      const send = n6 + liveFee;
      if (src.balance !== null && send > src.balance) throw new Error(`You need ${formatTokenUnits(send, 6, 4)} USDC on ${sourceName}.`);
      const bridged = toStellarUnits(send - liveFee);
      // The engine's own plan, with the USDC that will arrive: route, NAV, trustlines, pool.
      const plan = await planUstryEntry(defaultUstryDeps, ctx, 'ustryLp', bridged, { nowSecs: now, lpPtUnits: ptUnits, ptHeld: ptNow });
      if (plan.issue !== null) throw new Error(entryIssueText(plan.issue, plan.detail));
      if ((plan.lpPt ?? 0n) < ptUnits)
        throw new Error('The exchange price moved while checking, so this USDC would not pair all of your PT. Nothing was sent; try again.');
      setConfirm({
        recipient: locked,
        maxFee,
        sendUnits: send,
        arrive: bridged,
        swapIn: plan.swapIn,
        ustryOut: plan.quote.output,
        lpPt: plan.lpPt ?? ptUnits,
        shares: plan.out,
      });
      setPhase('idle');
    } catch (e) {
      setFailed(true);
      setMessage(errText(e, 'Could not check the add.'));
      setPhase('idle');
    }
  };

  const start = async (cf: AddConfirm) => {
    setConfirm(null);
    setFailed(false);
    let fields: ReturnType<typeof ustryJourneyStart>;
    try {
      fields = ustryJourneyStart(series);
    } catch (e) {
      setFailed(true);
      setMessage(errText(e, 'This series cannot be used across chains.'));
      return;
    }
    const toastId = toast.push({ kind: 'pending', title: `Add liquidity from ${sourceName}`, message: 'Confirm in your wallet…' });
    // Every journey field is fixed BEFORE the burn, so nothing can throw once the USDC is sent.
    const sourceChain = src.source!;
    const journeyPlan: Omit<JourneyStart, 'id'> = {
      ...fields,
      environment: env,
      sourceChainShort: sourceChain.short,
      sourceChainName: sourceChain.name,
      mode: src.mode,
      amount: formatTokenUnits(cf.sendUnits, 6, 6).replaceAll(',', ''),
      amountUnits: cf.sendUnits.toString(),
      maxFeeUnits: cf.maxFee.toString(),
      recipient: cf.recipient,
      quotedPayout: cf.shares.toString(),
      target: 'ustryLp',
      lpPtUnits: ptUnits.toString(),
    };
    const outcome = await trackedBurn(
      (onSubmitted) => src.burn({ amountUnits: cf.sendUnits, recipient: cf.recipient, maxFee: cf.maxFee, onStatus: (status, text) => { setPhase(status); setMessage(text); }, onSubmitted }),
      // The USDC is on its way from here: the journey is saved first, so it can always resume.
      (id) => {
        journeyStore.add(createJourney({ ...journeyPlan, id }, Date.now()));
        setPhase('journey');
        setMessage(`Sent from ${sourceChain.name}. Waiting for it to confirm…`);
        toast.update(toastId, { message: `Sent from ${sourceChain.name}. Waiting for it to confirm…` });
      },
    );
    if (outcome.kind === 'notSent') {
      setPhase('idle');
      setFailed(true);
      const text = errText(outcome.error, 'Nothing was sent.');
      setMessage(text);
      toast.update(toastId, { kind: 'error', title: 'Add not started', message: text });
      return;
    }
    if (outcome.kind === 'failedAfterSend') {
      setPhase('idle');
      setFailed(true);
      const text = burnFailedAfterSendText(sourceChain.name, outcome.error);
      setMessage(text);
      toast.update(toastId, { kind: 'error', title: 'Add needs a check', message: text });
      return;
    }
    const hash = outcome.hash;
    setPhase('journey');
    setMessage('Sent. Waiting for Circle, then you sign on Stellar to receive, swap into USTRY and add.');
    // Sent but not confirmed yet: Circle attests it once it lands; the journey waits for that.
    if (outcome.kind === 'pending') setMessage(burnPendingText(sourceChain.name));
    const j = await advanceJourney(hash);
    setPhase('idle');
    src.refreshBalance();
    onDone();
    if (j?.stage === 'complete') {
      setMessage('Liquidity added. It earns the pool’s swap fees; see it under Your LP Shares.');
      // USDC sent from the source chain, in 7-decimal units, beside the PT paired with it (the
      // journey's own figure, else the reviewed one).
      const card = ustryAddLiquidityCard({
        pt: j.lpPtUnits ? BigInt(j.lpPtUnits) : cf.lpPt,
        ustry: toStellarUnits(cf.sendUnits),
        paidUnit: 'USDC',
        maturity: series.expiry,
      });
      toast.update(toastId, { kind: 'success', title: 'Liquidity added', message: `With USDC from ${j.sourceChainName}.`, hash: j.depositHash ?? undefined, share: card });
      if (j.depositHash) onRecorded?.({ hash: j.depositHash, label: `Liquidity added from ${j.sourceChainName}`, time: Date.now(), card });
    } else if (j?.stage === 'kept') {
      setFailed(true);
      setMessage('The pool closed before the liquidity could be added. Your USTRY stays in your Stellar wallet.');
      toast.update(toastId, { kind: 'error', title: 'Liquidity not added', message: 'Your USTRY is safe in your Stellar wallet.' });
    } else if (j?.termsIssue) {
      const held = j.ustryUnits != null ? 'USTRY' : 'USDC';
      setFailed(true);
      setMessage(`Your ${held} arrived, but the pool cannot take it as planned. Choose what to do in the card below.`);
      toast.update(toastId, { kind: 'error', title: 'Add needs your decision', message: `Your ${held} is safe in your Stellar wallet.` });
    } else {
      setFailed(true);
      setMessage(`${j?.error ?? 'Paused.'} Your progress is saved: continue from the card below.`);
      toast.update(toastId, { kind: 'error', title: 'Add paused', message: 'Continue from Liquidity.' });
    }
  };

  const connectSource = () => {
    setFailed(false);
    setMessage('');
    void src.connect().catch((e) => { setFailed(true); setMessage(errText(e, 'Could not connect.')); });
  };
  // A closed product never asks for a wallet: it says so first, and the button stays disabled.
  const closed = !busy && Boolean(blocked);
  const onClick = () => {
    if (closed) return;
    if (!stellar.isConnected) return stellar.openWalletPicker();
    if (!src.address) return connectSource();
    void review();
  };

  const cta = closed
    ? 'Not available here'
    : !stellar.isConnected
    ? 'Connect Stellar wallet'
    : !src.address
      ? `Connect ${sourceName} wallet`
      : phase === 'checking' ? 'Checking…'
        : phase === 'approving' ? 'Approving USDC…'
          : phase === 'burning' ? `Sending from ${sourceName}…`
            : phase === 'journey' ? 'Bridging and adding…'
              : blocked ? 'Not available here'
                : ptUnits <= 0n ? 'Enter a PT amount'
                  : overPt ? 'Insufficient PT'
                    : overLimit ? `Over the ${MAX_CONVERSION_UNITS.toLocaleString('en-US')} USDC limit`
                      : overBalance ? `Insufficient USDC on ${sourceName}`
                        : needsTrustline ? 'Add the trustlines first'
                          : `Add liquidity from ${sourceName}`;
  const disabled = busy || closed || (stellar.isConnected && Boolean(src.address) && (
    !stellar.onCorrectNetwork || Boolean(blocked) || ptUnits <= 0n || overPt || overLimit || overBalance || src.feeStatus !== 'ready' ||
    needsTrustline || Boolean(readinessIssue) || nav <= 0n || sendUnits <= 0n
  ));
  const missingLines = readiness ? [!readiness.hasTrustline && 'USDC', !readiness.ustryTrust && 'USTRY'].filter(Boolean).join(' and ') : '';
  // USDC on the source chain → Circle → USDC on Stellar → swapped into USTRY → added with the PT.
  // A preview only: the journey card tracks a transfer once it is sent.
  const srcShort = src.source?.short;
  const srcName = src.source?.name;
  const srcSolana = src.isSolana;
  const route = useMemo(
    () =>
      srcShort !== undefined && srcName !== undefined
        ? crossIn(ustryLpRoute('enter', 'usdc'), { short: srcShort, name: srcName, solana: srcSolana }, false)
        : null,
    [srcShort, srcName, srcSolana],
  );

  return (
    <div className="space-y-4" data-testid="ustry-crosschain-lp-add">
      <AmountField
        label="USDC you send"
        value={sendUnits > 0n ? formatTokenUnits(sendUnits, 6, 6).replaceAll(',', '') : ''}
        tokenControl={
          <span className="flex shrink-0 items-center gap-1.5">
            {!src.address && !closed && (
              <button
                type="button"
                onClick={connectSource}
                disabled={busy}
                aria-label={`Connect ${sourceName} wallet`}
                data-testid="connect-source-wallet"
                className="token-chip cursor-pointer gap-1 px-2 text-brand-text transition-colors duration-200 hover:border-brand/50 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <Wallet size={13} />
                <span className="text-[12px]">Connect</span>
              </button>
            )}
            {picker}
          </span>
        }
        balance={!src.address ? undefined : src.balance !== null ? `${formatTokenUnits(src.balance, 6, 2)} USDC on ${sourceName}` : src.balanceStatus === 'loading' ? '…' : `— on ${sourceName}`}
        invalid={overBalance || overLimit}
        hint={src.address && src.balanceStatus === 'error'
          ? `Switch your wallet to ${sourceName} to read its balance.`
          : proportional
            ? 'Matched to your PT at the pool ratio and the USTRY NAV, plus Circle’s fee'
            : undefined}
        hintTone={src.address && src.balanceStatus === 'error' ? 'ember' : undefined}
      />
      {src.address ? (
        <div className="flex items-center justify-between gap-2 text-[11.5px] text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <NetworkIcon chainSymbol={src.source?.short ?? ''} size={14} />
            {shortenAddress(src.address, 6, 4)} on {sourceName}
          </span>
          <span className="flex gap-2">
            {src.balanceStatus === 'error' && <button type="button" className="font-medium text-brand-text hover:underline" onClick={() => void src.activate()}>Switch network</button>}
            <button type="button" className="hover:text-foreground" onClick={src.disconnect}>Disconnect</button>
          </span>
        </div>
      ) : null}

      {/* As on the Stellar add: no divider or receive field, the route strip straight under the
          amounts; the cross-chain summary follows it. */}
      {route && (
        <FundRoute
          route={route}
          progress={IDLE}
          preview={ptUnits > 0n && sendUnits > 0n && !overPt && !overLimit && !overBalance && !blocked}
        />
      )}

      <div className="space-y-1.5 well rounded-lg p-3 text-[12.5px]">
        <div className="flex justify-between gap-3" data-testid="ustry-lp-adds-row">
          <span className="flex items-center gap-1 text-muted-foreground">
            You add
            <InfoTooltip size={11} content="The USDC the PT side needs is swapped into USTRY on the Stellar exchange, checked against the NAV, and added with your PT. The pool takes only the matching amount of each; anything left over (USDC, USTRY or PT) stays in your Stellar wallet." />
          </span>
          <span className="text-right">{proportional && nav > 0n ? `≈ ${formatTokenUnits(ptUnits, 7, 4)} PT + ${formatTokenUnits(proportional.assetIn, 7, 4)} USTRY` : '—'}</span>
        </div>
        <div className="flex justify-between">
          <span className="text-muted-foreground">LP shares</span>
          <span>{proportional && nav > 0n ? `≈ ${formatTokenUnits(proportional.shares, 7, 4)}` : '—'}</span>
        </div>
        <div className="flex justify-between">
          <span className="flex items-center gap-1 text-muted-foreground">
            Circle fee
            <InfoTooltip size={11} content="Circle CCTP moves native USDC from your chain to your own Stellar wallet. Fast charges a small fee and arrives in seconds; Standard is free and waits for the source chain to finalize." />
          </span>
          <span>{src.feeStatus === 'ready' && sendUnits > 0n ? `${formatTokenUnits(src.feeFor(sendUnits).fee, 6, 6)} USDC` : src.feeStatus === 'loading' ? '…' : '—'}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-muted-foreground">Arrives</span>
          {src.canChooseSpeed ? (
            <span className="flex gap-1">
              {(['fast', 'standard'] as const).map((s) => (
                <button key={s} type="button" disabled={busy} aria-pressed={src.mode === s} onClick={() => src.setMode(s)}
                  className={cn('flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px]', src.mode === s ? 'border-brand/50 bg-brand/10 text-brand-text' : 'border-border text-muted-foreground')}>
                  {s === 'fast' ? <Zap size={11} /> : <CircleGauge size={11} />}
                  {s === 'fast' ? 'Seconds' : standardWait(src.source?.short)}
                </button>
              ))}
            </span>
          ) : <span>{arrivalLabel(src.source?.short, src.mode)}</span>}
        </div>
        <div className="flex justify-between gap-3" data-testid="ustry-swap-row">
          <span className="flex items-center gap-1 text-muted-foreground">
            Swapped on Stellar
            <InfoTooltip size={11} content={`USDC into USTRY on the Stellar exchange, refused if the price is more than ${Number(MAX_NAV_DEVIATION_BPS) / 100}% from the USTRY NAV. Up to ${MAX_CONVERSION_UNITS.toLocaleString('en-US')} USDC per add.`} />
          </span>
          <span className="text-right">USDC → USTRY, within {Number(MAX_NAV_DEVIATION_BPS) / 100}% of NAV</span>
        </div>
        <div className="flex justify-between gap-3">
          <span className="text-muted-foreground">You sign</span>
          <span className="text-right">{src.isSolana ? 'Send' : 'Approve + send'} on {sourceName}, then receive + swap + add on Stellar</span>
        </div>
      </div>

      {blocked && <Notice tone="error">{blocked}</Notice>}
      {!blocked && nav <= 0n &&<Notice tone="error">The USTRY NAV could not be read, so the USDC needed cannot be sized yet.</Notice>}
      {overLimit && <Notice tone="error">One add from another chain is limited to {MAX_CONVERSION_UNITS.toLocaleString('en-US')} USDC (the exchange&apos;s per-swap cap). Pair less PT.</Notice>}
      {readinessIssue && !closed && <Notice tone="error">{readinessIssue}</Notice>}
      {src.feeStatus === 'error' && <Notice tone="error">{src.feeError} Adds from other chains pause until Circle&apos;s fee can be read.</Notice>}
      {needsTrustline && (
        <div className="space-y-2">
          <Notice tone="muted">Your Stellar wallet needs a {missingLines} trustline once, so it can receive USDC from {sourceName} and swap it into USTRY.</Notice>
          <Button size="sm" variant="outline" className="w-full" disabled={trustlineBusy} onClick={() => void addTrustline()}>
            {trustlineBusy && <Loader2 size={13} className="mr-1.5 animate-spin" />}
            Add {missingLines} trustline
          </Button>
        </div>
      )}
      {message && <Notice tone={failed ? 'error' : 'muted'}>{message}</Notice>}

      <Button onClick={onClick} disabled={disabled} className="h-11 w-full text-[14px] font-medium">
        {busy ? <Loader2 size={15} className="animate-spin" /> : <Wallet size={15} />}
        {cta}
      </Button>

      <DialogPrimitive.Root open={Boolean(confirm)} onOpenChange={(o) => { if (!o) setConfirm(null); }}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" />
          <DialogPrimitive.Content className="app-shell fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-xl" data-testid="ustry-lp-add-confirm">
            <div className="flex items-start justify-between gap-3">
              <div>
                <DialogPrimitive.Title className="text-base font-semibold">Add liquidity from {sourceName}</DialogPrimitive.Title>
                <DialogPrimitive.Description className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  Your USDC is sent to this Stellar address, which is fixed into the transfer. Check it before you confirm.
                </DialogPrimitive.Description>
              </div>
              <DialogPrimitive.Close className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"><X size={16} /></DialogPrimitive.Close>
            </div>
            {confirm && (
              <>
                <code className="mt-4 block well rounded-lg p-3 text-xs break-all">{confirm.recipient}</code>
                <div className="mt-3 space-y-2 well rounded-lg p-3 text-xs">
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You send</span><b>{formatTokenUnits(confirm.sendUnits, 6, 6)} USDC on {sourceName}</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Circle fee (max)</span><b>{formatTokenUnits(confirm.maxFee, 6, 6)} USDC</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Swapped on Stellar</span><b>≈ {formatTokenUnits(confirm.swapIn, 7, 4)} USDC → ≈ {formatTokenUnits(confirm.ustryOut, 7, 4)} USTRY</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Paired with</span><b>≈ {formatTokenUnits(confirm.lpPt, 7, 4)} PT from your wallet</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You receive</span><b>≈ {formatTokenUnits(confirm.shares, 7, 4)} LP shares</b></div>
                </div>
                <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
                  Only the USDC the PT side needs is swapped, within {Number(MAX_NAV_DEVIATION_BPS) / 100}% of the USTRY NAV; the pool takes only
                  the matching amount of each side, and anything left over stays in your Stellar wallet. Keep the PT in your wallet until
                  this finishes. If the pool or series closes, pauses or freezes, or the NAV is stale before your USDC arrives, nothing is
                  swapped: the USDC waits in your Stellar wallet for your decision.
                </p>
                <div className="mt-4 flex gap-2">
                  <Button variant="outline" className="flex-1" onClick={() => setConfirm(null)}>Cancel</Button>
                  <Button className="flex-1" onClick={() => void start(confirm)}>Confirm & send</Button>
                </div>
              </>
            )}
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </div>
  );
};

// ── Remove liquidity to another chain ─────────────────────────────────────────────────────────────

type RemoveReview = {
  shares: bigint;
  pt: bigint;
  ustry: bigint;
  ptExit: 'usdc' | 'keep';
  /** USTRY the PT side pays (sale before maturity, redemption after it); 0 when kept. */
  ptUstry: bigint;
  /** USDC the swap of all the USTRY is quoted to pay, 7-decimal. */
  usdcOut: bigint;
  fee: bigint;
  arrives: bigint;
  matured: boolean;
  custodyOk: boolean;
};

/**
 * The route strip for a removal to `chainId`: remove (and sell or redeem the PT side when `sellPt`),
 * swap the USTRY into USDC on Stellar, then Circle carries it there. A preview only: the journey
 * card tracks a removal once it starts.
 */
export const UstryRemoveRoute = ({ chainId, sellPt, preview, matured = false }: { chainId: number; sellPt: boolean; preview: boolean; matured?: boolean }) => {
  const chain = withdrawChains().find((s) => s.chainId === chainId);
  const short = chain?.short;
  const name = chain?.name;
  const route = useMemo(
    () => (short !== undefined && name !== undefined ? crossOut(ustryLpRoute('exit', 'usdc', sellPt, matured), { short, name }, false) : null),
    [short, name, sellPt, matured],
  );
  return route ? <FundRoute route={route} progress={IDLE} preview={preview} /> : null;
};

/**
 * Remove `shares` of liquidity and send it as USDC to the user's own wallet on `chainId`. Rendered by
 * the Liquidity panel in place of its Remove button when the user picks another chain.
 */
export const UstryRemoveToChain = ({
  chainId,
  series,
  shares,
  matured,
  disabled,
  onStarted,
  onDone,
}: {
  chainId: number;
  series: SeriesConfig;
  shares: bigint;
  matured: boolean;
  disabled: boolean;
  onStarted: () => void;
  onDone: () => void;
}) => {
  const stellar = useWallet();
  const toast = useToast();
  const src = useCctpSource(chainId);
  const handle: EvmHandle | null = src.address && src.evmProvider ? { address: src.address, provider: src.evmProvider, activate: src.activate } : null;
  const chain = withdrawChains().find((s) => s.chainId === chainId);
  const resolved = useMemo(() => ustryCrossChainContracts(series), [series]);
  const [ptExit, setPtExit] = useState<'usdc' | 'keep'>('usdc');
  const [checking, setChecking] = useState(false);
  const [review, setReview] = useState<RemoveReview | null>(null);
  const [problem, setProblem] = useState('');

  const connect = () => {
    setProblem('');
    void src.connect().catch((e) => setProblem(errText(e, 'Could not connect.')));
  };

  /** Everything that could strand the funds is checked before the first signature. */
  const check = async () => {
    if (!stellar.address || !handle || !chain) return;
    setProblem('');
    const ids = resolved.ids;
    if (!ids) {
      setProblem(resolved.error ?? 'This series cannot be used across chains.');
      return;
    }
    setChecking(true);
    try {
      assertNoOpenUstryJourney(stellar.address, NETWORK_KEY);
      if (shares <= 0n) throw new Error('Choose how much liquidity to remove.');
      const ready = await receiveReadiness(stellar.address, CCTP_USDC[NETWORK_KEY]);
      if (!ready.exists) throw new Error('Your Stellar account is not activated.');
      if (ready.spendableXlm < MIN_XLM) throw new Error(`Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet for the Stellar signatures.`);
      const ctx: UstryCtx = { recipient: stellar.address, environment: NETWORK_KEY, ustry: ids };
      const pos = await defaultUstryDeps.lpPosition(ctx);
      if (pos.shares <= 0n) throw new Error('This wallet holds no liquidity in this pool.');
      const take = shares < pos.shares ? shares : pos.shares;
      const pt = (pos.pt * take) / pos.shares;
      const ustry = (pos.asset * take) / pos.shares;
      const terms = await defaultUstryDeps.terms(ctx).catch((e: unknown) => {
        throw new Error(`The series could not be read (${errText(e, 'unknown error')}). Try again in a moment.`);
      });
      const m = terms.market;
      if (!m) throw new Error('The pool could not be read. Try again in a moment.');
      const isMatured = Math.floor(Date.now() / 1000) >= ids.expiry;
      const KEEP = ' Choose “Keep as PT” to send only the USTRY side, or try again later.';
      let ptUstry = 0n;
      if (ptExit === 'usdc' && pt > 0n) {
        if (!isMatured) {
          if (m.paused) throw new Error(`The market is paused, so the PT side cannot be sold now.${KEEP}`);
          if (!m.custodyOk) throw new Error(`Trading is frozen: the pool holds less than its reserves (likely an issuer clawback), so the PT side cannot be sold.${KEEP}`);
          ptUstry = await defaultUstryDeps.sellOut(ctx, 'sell_pt', pt);
          if (ptUstry <= 0n) throw new Error(`The pool cannot buy the PT side right now.${KEEP}`);
        } else {
          if (terms.frozen) throw new Error(`The series is frozen (likely an issuer clawback), so the PT cannot be redeemed now.${KEEP}`);
          if (!terms.finalized) throw new Error('This series has matured but is not finalized yet, so the PT cannot be redeemed alone. Finalize it from the USTRY dashboard first, or choose “Keep as PT”.');
          ptUstry = tokensFor(pt, terms.storedFactor);
          if (ptUstry <= 0n) throw new Error(`The PT side is too small to redeem.${KEEP}`);
        }
      }
      // The whole way out: trustlines, a fair NAV-bounded route for all of the USTRY, Circle's limit.
      const out = await checkUstryExitSwap(defaultUstryDeps, ctx, ustry + ptUstry, await maxBurnPerMessage(NETWORK_KEY));
      if (out.issue !== null) throw new Error(out.issue);
      const burn = burnableUnits(out.usdcOut);
      if (burn <= 0n) throw new Error('This amount is too small to send.');
      const { fee } = stellarBurnFee(burn, await fetchStellarSourceFeeBps(getCctpConfig(NETWORK_KEY), chain.domain));
      if (burn <= fee) throw new Error('This amount is too small to cover Circle’s fee.');
      if ((burn - fee) / 10n < MIN_CROSS_OUT_UNITS) throw new Error(TOO_SMALL_TO_SEND);
      setReview({
        shares: take,
        pt,
        ustry,
        ptExit: pt > 0n ? ptExit : 'usdc',
        ptUstry,
        usdcOut: out.usdcOut,
        fee,
        arrives: (burn - fee) / 10n,
        matured: isMatured,
        custodyOk: m.custodyOk,
      });
    } catch (e) {
      setProblem(errText(e, 'Could not check the removal.'));
    } finally {
      setChecking(false);
    }
  };

  const start = async () => {
    if (!review || !stellar.address || !handle || !chain) return;
    const rv = review;
    setReview(null);
    let fields: ReturnType<typeof ustryWithdrawStart>;
    try {
      fields = ustryWithdrawStart(series);
    } catch (e) {
      setProblem(errText(e, 'This series cannot be used across chains.'));
      return;
    }
    const j = createWithdrawal({
      ...fields,
      environment: NETWORK_KEY,
      recipient: stellar.address,
      expectedPayout: rv.usdcOut.toString(),
      destChainId: chain.chainId,
      destChainName: chain.name,
      destShort: chain.short,
      destDomain: chain.domain,
      destRpcUrl: chain.rpcUrl,
      destExplorer: chain.explorer,
      destNativeSymbol: chain.nativeSymbol,
      destAddress: handle.address,
      source: 'ustryLpRemove',
      lpShares: rv.shares.toString(),
      ptExit: rv.ptExit,
      // The sale the user reviewed (USTRY for PT): a fill more than 2% worse pauses for a decision.
      ...(rv.ptExit === 'usdc' && !rv.matured && rv.ptUstry > 0n ? { ptQuoteUnits: rv.ptUstry.toString(), ptQuoteFor: rv.pt.toString() } : {}),
    }, Date.now());
    withdrawStore.add(j);
    onStarted();
    const toastId = toast.push({ kind: 'pending', title: `Remove liquidity to ${chain.name}`, message: 'Confirm each step in your wallets…' });
    const done = await advanceWithdrawal(j.id, { evm: handle });
    onDone();
    if (done?.stage === 'complete' && !done.keptUstry && !done.cancelled) toast.update(toastId, { kind: 'success', title: `USDC received on ${chain.name}`, message: 'Your liquidity was removed and sent.' });
    else if (done?.stage === 'complete') toast.update(toastId, { kind: 'error', title: 'Removal stopped', message: 'See the card below.' });
    else toast.update(toastId, { kind: 'error', title: 'Removal paused', message: done?.error?.replace(/^(PT_PRICE|PT_KEEP|USTRY_SWAP):/, '') ?? 'Continue it from the card below.' });
  };

  const options: readonly (readonly ['usdc' | 'keep', string])[] = matured
    ? [['usdc', 'Redeem, send it too'], ['keep', 'Keep as PT on Stellar']]
    : [['usdc', 'Sell for USDC, send it too'], ['keep', 'Keep as PT on Stellar']];

  return (
    <div className="space-y-3" data-testid="ustry-crosschain-lp-remove">
      <div className="space-y-1.5">
        <div className="flex items-center gap-1 text-[12px] text-muted-foreground">
          The PT side
          <InfoTooltip
            size={11}
            content={matured
              ? 'After maturity PT redeems at the series for USTRY once the series is finalized; that USTRY is swapped into USDC and sent with the rest. Keeping it leaves the PT in your Stellar wallet.'
              : 'Before maturity PT is worth a little under $1 of face. Selling it on the pool (for USTRY, then swapped into USDC) sends it with the rest; keeping it leaves the PT in your Stellar wallet, to redeem after maturity.'}
          />
        </div>
        <div className="grid grid-cols-2 gap-1 well rounded-lg p-1" role="radiogroup" aria-label="The PT side">
          {options.map(([k, label]) => (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={ptExit === k}
              disabled={disabled || checking}
              onClick={() => setPtExit(k)}
              className={cn(
                'rounded-md px-2 py-1.5 text-[11.5px] font-medium transition-all',
                ptExit === k ? 'border border-border bg-card text-foreground shadow-float-sm' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <UstryRemoveRoute chainId={chainId} sellPt={ptExit === 'usdc'} preview={shares > 0n} matured={matured} />
      {resolved.error ? (
        <p className="text-xs text-ember-text">{resolved.error}</p>
      ) : !src.address ? (
        <Button className="h-11 w-full gap-1.5" variant="outline" onClick={connect} disabled={disabled || checking} data-testid="connect-dest-wallet">
          <Wallet size={15} /> Connect your {chain?.name ?? ''} wallet
        </Button>
      ) : (
        <Button className="h-11 w-full" disabled={disabled || checking || shares <= 0n} onClick={() => void check()}>
          {checking ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden /> : null}
          Remove to {chain?.name}
        </Button>
      )}
      {problem && <p className="text-xs text-ember-text">{problem}</p>}

      <DialogPrimitive.Root open={Boolean(review)} onOpenChange={(o) => { if (!o) setReview(null); }}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" />
          <DialogPrimitive.Content className="app-shell fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-xl" data-testid="ustry-lp-remove-confirm">
            <div className="flex items-start justify-between gap-3">
              <div>
                <DialogPrimitive.Title className="text-base font-semibold">Remove liquidity to {chain?.name}</DialogPrimitive.Title>
                <DialogPrimitive.Description className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  Your USDC can only be minted to this address on {chain?.name}. Check it before you confirm.
                </DialogPrimitive.Description>
              </div>
              <DialogPrimitive.Close className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"><X size={16} /></DialogPrimitive.Close>
            </div>
            {review && handle && (
              <>
                <code className="mt-4 block well rounded-lg p-3 text-xs break-all">{handle.address}</code>
                <div className="mt-3 space-y-2 well rounded-lg p-3 text-xs">
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You remove</span><b>{formatTokenUnits(review.shares, 7, 4)} LP shares</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Into</span><b>≈ {formatTokenUnits(review.pt, 7, 4)} PT + {formatTokenUnits(review.ustry, 7, 4)} USTRY</b></div>
                  {review.ptUstry > 0n ? (
                    <div className="flex justify-between gap-4"><span className="text-muted-foreground">{review.matured ? 'PT redeemed at the series' : 'PT sold on the pool'}</span><b>≈ {formatTokenUnits(review.ptUstry, 7, 4)} USTRY</b></div>
                  ) : review.pt > 0n ? (
                    <div className="flex justify-between gap-4"><span className="text-muted-foreground">PT</span><b>Stays in your Stellar wallet</b></div>
                  ) : null}
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Swapped on Stellar</span><b>≈ {formatTokenUnits(review.ustry + review.ptUstry, 7, 4)} USTRY → ≈ {formatTokenUnits(review.usdcOut, 7, 4)} USDC</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Circle fee</span><b>{formatTokenUnits(review.fee, 7, 4)} USDC</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You receive on {chain?.name}</span><b>≈ {formatTokenUnits(review.arrives, 6, 6)} USDC</b></div>
                </div>
                <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
                  You sign on Stellar to remove{review.ptUstry > 0n ? (review.matured ? ', redeem the PT' : ', sell the PT') : ''}, swap the USTRY into USDC,
                  approve and send, then once on {chain?.name} to receive (it needs a little {chain?.nativeSymbol} for the network fee).
                  {review.custodyOk
                    ? 'The removal has a floor 1% under your share'
                    : 'The pool is short (likely an issuer clawback), so the removal pays every LP pro-rata from what it holds, with no floor: you may receive less than shown'}
                  {review.ptUstry > 0n ? ', the PT step pays at least 99% of its quote,' : ''} and the swap stays within{' '}
                  {Number(MAX_NAV_DEVIATION_BPS) / 100}% of the USTRY NAV.
                  {' '}Until it is sent, everything stays in your Stellar wallet; if the swap cannot go, you can keep the USTRY there.
                </p>
                <div className="mt-4 flex gap-2">
                  <Button variant="outline" className="flex-1" onClick={() => setReview(null)}>Cancel</Button>
                  <Button className="flex-1" onClick={() => void start()}>Confirm & remove</Button>
                </div>
              </>
            )}
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </div>
  );
};
