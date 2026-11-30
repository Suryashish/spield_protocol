import { useEffect, useMemo, useState } from 'react';
import { Dialog as DialogPrimitive, Select as SelectPrimitive } from 'radix-ui';
import { AlertTriangle, ArrowDown, Check, ChevronDown, CircleGauge, Loader2, ShieldCheck, Wallet, X, Zap } from 'lucide-react';
import type { Asset } from '@stellar/stellar-sdk';

import { Button } from '@/components/ui/button';
import { SelectContent } from '@/components/ui/select';
import { InfoTooltip } from '@/components/ui/tooltip';
import { useWallet } from '@/context/WalletContext';
import { useSeries } from '@/context/SeriesContext';
import { useToast } from '@/context/ToastContext';
import { formatTokenUnits, getCctpConfig, parseUsdcUnits, type CctpSource } from '@/lib/cctp';
import { NETWORK_KEY } from '@/lib/config';
import { shortenAddress } from '@/lib/stellar';
import { ustryDepositCard, ustrySplitCard } from '@/lib/shareCard';
import { cn } from '@/lib/utils';
import { useCctpSource } from '@/lib/useCctpSource';
import { receiveReadiness, type ReceiveReadiness } from '@/lib/horizon';
import { addr, readContract } from '@/lib/soroban';
import {
  BRIDGE_MARGIN_SECS,
  CCTP_USDC,
  TERMS_ISSUE_TEXT,
  createJourney,
  journeyStore,
  toStellarUnits,
  type JourneyTarget,
  type UstryJourneyContracts,
  type JourneyStart,
} from '@/lib/bridgeJourney';
import { advanceJourney } from '@/lib/bridgeJourneyRunner';
import { burnableUnits, fetchStellarSourceFeeBps, maxBurnPerMessage, stellarBurnFee } from '@/lib/stellarCctp';
import { createWithdrawal, withdrawChains, withdrawStore, type WithdrawSource } from '@/lib/withdrawJourney';
import { advanceWithdrawal, type EvmHandle } from '@/lib/withdrawJourneyRunner';
import { tokensFor, units } from '@/lib/ustry';
import { addConversionTrustlines, MAX_CONVERSION_UNITS, missingTrustlines } from '@/lib/ustry-conversion';
import { fundRoute, type FundAsset } from '@/lib/ustry-route';
import {
  crossIn,
  MIN_STELLAR_XLM,
  arrivalLabel,
  burnFailedAfterSendText,
  burnPendingText,
  standardWait,
  trackedBurn,
  MIN_CROSS_OUT_UNITS,
  TOO_SMALL_TO_SEND,
} from '@/lib/crosschain-route';
import {
  checkUstryExitSwap,
  defaultUstryDeps,
  planUstryEntry,
  readUstryTerms,
  ustryHeldAs,
  ustryJourneyContracts,
  ustryJourneyStart,
  ustrySwapAssets,
  ustryWithdrawStart,
  type UstryEntryPlan,
  assertNoOpenUstryJourney,
} from '@/lib/ustryJourney';
import AmountField from '../sections/AmountField';
import { NetworkIcon } from '../sections/networkIcons';
import { Disc } from './AssetPicker';
import FundRoute, { type RouteProgress } from './FundRoute';
import type { UstryActivityItem } from './useUstryDashboard';

/**
 * The USTRY Deposit and SR Wrapper's cross-chain halves, on the same engines as Blend's
 * (`SrCrossChain.tsx`, `DepositCrossChain.tsx`):
 *  - `UstryCrossChainIn`: pay with USDC on another chain. Circle delivers it to the user's own
 *    Stellar wallet, it is swapped into USTRY on the Stellar exchange (NAV-bounded), then
 *    deposited into sUSTRY receipts (`ustryWrap`) or split into PT + YT (`ustryMint`).
 *  - `UstryCrossChainOut`: unwrap sUSTRY (`ustryUnwrap`) or combine / redeem PT (+ YT)
 *    (`ustryCombine`) into USTRY, swap it into Circle's USDC, and send it to the user's own wallet
 *    on an EVM chain.
 *
 * Series 1 is never offered (its exits need a fresh NAV and it can no longer settle), and nothing
 * is offered for a series this build's network or USDC does not match (`ustryJourneyContracts`
 * refuses those), so on a network with no USTRY v2 series these stay dormant.
 */

const MIN_XLM = MIN_STELLAR_XLM;
/** The cross-chain strip only previews the route; the journey card tracks its progress. */
const IDLE: RouteProgress = { state: 'idle' };
/** One cross-chain journey moves at most this much: the DEX swap is capped per transaction. */
const MAX_USDC6 = BigInt(MAX_CONVERSION_UNITS) * 1_000_000n;
const MAX_USTRY7 = BigInt(MAX_CONVERSION_UNITS) * 10_000_000n;
const LIMIT = MAX_CONVERSION_UNITS.toLocaleString('en-US');

const Notice = ({ tone, children }: { tone: 'error' | 'muted'; children: React.ReactNode }) => (
  <div className={cn(
    'flex items-start gap-2 rounded-lg border p-2.5 text-xs',
    tone === 'error' ? 'border-ember/30 bg-ember/10 text-ember-text' : 'border-border bg-muted/30 text-muted-foreground',
  )}>
    {tone === 'error' ? <AlertTriangle size={14} className="mt-0.5 shrink-0" /> : <ShieldCheck size={14} className="mt-0.5 shrink-0" />}
    <span>{children}</span>
  </div>
);

const toBig = (v: unknown): bigint => (typeof v === 'bigint' ? v : BigInt(String(v ?? 0)));
const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
const fmt7 = (v: bigint) => formatTokenUnits(v, 7, 4);
/** An entry plan's stop, as one sentence (the engine's own detail when it has one). */
const planIssueText = (p: { issue: NonNullable<UstryEntryPlan['issue']>; detail?: string }) =>
  p.detail && p.detail !== TERMS_ISSUE_TEXT[p.issue] ? `${TERMS_ISSUE_TEXT[p.issue]} ${p.detail}` : TERMS_ISSUE_TEXT[p.issue];

// ── Pickers ───────────────────────────────────────────────────────────────────────────────────────

/** A USTRY funding asset on Stellar, or USDC on another chain (its chain id). */
export type UstryChainChoice = FundAsset | number;

const ASSET_OPTIONS: { id: FundAsset; name: string; note: string }[] = [
  { id: 'usdc', name: 'USDC', note: 'Swapped on the Stellar DEX' },
  { id: 'ustry', name: 'USTRY', note: 'Direct, no swap' },
];

/**
 * The wrapper's USDC / USTRY chip, extended with USDC on other chains: one control for "pay with"
 * (sources Circle can bridge in from) or "receive in" (EVM chains Circle can send to). Without
 * `crossChain` it is the plain USDC / USTRY choice.
 */
export const UstryChainPicker = ({
  label,
  value,
  onChange,
  disabled,
  balances,
  direction,
  crossChain,
}: {
  label: string;
  value: UstryChainChoice;
  onChange: (next: UstryChainChoice) => void;
  disabled?: boolean;
  balances?: Partial<Record<FundAsset, bigint | null>>;
  /** `in`: chains Circle bridges in from (testnet: Fast ones only, as `useCctpSource`). `out`: EVM
   *  chains Circle can send to from Stellar. */
  direction: 'in' | 'out';
  /** False when the series cannot go cross-chain: only USDC / USTRY on Stellar are offered. */
  crossChain: boolean;
}) => {
  const chains = useMemo(() => {
    if (!crossChain) return [];
    if (direction === 'out') return withdrawChains();
    const all = getCctpConfig(NETWORK_KEY).sources;
    return NETWORK_KEY === 'testnet' ? all.filter((s) => s.fast) : all;
  }, [crossChain, direction]);
  const current = typeof value === 'number' ? chains.find((s) => s.chainId === value) : undefined;
  return (
    <SelectPrimitive.Root
      value={String(value)}
      onValueChange={(v) => onChange(v === 'usdc' || v === 'ustry' ? v : Number(v))}
      disabled={disabled}
    >
      <SelectPrimitive.Trigger
        aria-label={label}
        data-testid={direction === 'in' ? 'ustry-pay-picker' : 'ustry-receive-picker'}
        className="token-chip cursor-pointer gap-1.5 pr-2.5 pl-2 transition-colors duration-200 outline-none hover:border-line-strong focus-visible:border-brand/55 focus-visible:ring-3 focus-visible:ring-brand/15 disabled:cursor-not-allowed disabled:opacity-60 data-[state=open]:border-brand/50"
      >
        {current ? <NetworkIcon chainSymbol={current.short} size={18} /> : <Disc asset={value === 'ustry' ? 'ustry' : 'usdc'} size="sm" />}
        <span>{value === 'ustry' ? 'USTRY' : 'USDC'}</span>
        <ChevronDown size={13} className="text-subtle" />
      </SelectPrimitive.Trigger>
      <SelectContent position="popper" align="end" sideOffset={6} className="max-h-80 w-64">
        {ASSET_OPTIONS.map((o) => {
          const balance = balances?.[o.id];
          return (
            <SelectPrimitive.Item
              key={o.id}
              value={o.id}
              className="relative flex cursor-pointer items-center gap-2.5 rounded-lg py-2 pr-8 pl-2 outline-hidden select-none data-highlighted:bg-accent"
            >
              <Disc asset={o.id} size="md" />
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline justify-between gap-2">
                  <SelectPrimitive.ItemText>
                    <span className="text-[13px] font-medium">{o.name}{chains.length > 0 ? ' · Stellar' : ''}</span>
                  </SelectPrimitive.ItemText>
                  {balance !== undefined && balance !== null && (
                    <span className="num truncate text-[11px] text-muted-foreground">{units(balance)}</span>
                  )}
                </span>
                <span className="block text-[11px] text-muted-foreground">{o.note}</span>
              </span>
              <SelectPrimitive.ItemIndicator className="absolute right-2.5 text-brand-text">
                <Check size={14} />
              </SelectPrimitive.ItemIndicator>
            </SelectPrimitive.Item>
          );
        })}
        {chains.map((s) => (
          <SelectPrimitive.Item
            key={s.chainId}
            value={String(s.chainId)}
            className="relative flex cursor-pointer items-center gap-2.5 rounded-lg py-2 pr-8 pl-2 outline-hidden select-none data-highlighted:bg-accent"
          >
            <NetworkIcon chainSymbol={s.short} size={22} />
            <span className="min-w-0 flex-1">
              <SelectPrimitive.ItemText>
                <span className="text-[13px] font-medium">USDC {direction === 'in' ? '·' : 'on'} {s.name}</span>
              </SelectPrimitive.ItemText>
              <span className="block text-[11px] text-muted-foreground">
                {direction === 'in' ? 'Bridged in for you by Circle' : 'Sent there for you by Circle'}
              </span>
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

// ── Pay with USDC from another chain ──────────────────────────────────────────────────────────────

type InConfirm = {
  recipient: string;
  amount: string;
  amountUnits: bigint;
  maxFee: bigint;
  /** Circle USDC expected on Stellar, the USDC swapped, the USTRY it buys (quote, minimum). */
  expected: bigint;
  swapIn: bigint;
  ustry: bigint;
  ustryMin: bigint;
  /** sUSTRY receipts, or PT (= YT) face. */
  out: bigint;
  target: JourneyTarget;
  start: ReturnType<typeof ustryJourneyStart>;
  seriesName: string;
  expiry: number;
};

export const UstryCrossChainIn = ({
  chainId,
  product,
  picker,
  onSettled,
  onRecorded,
  compact = false,
}: {
  chainId: number;
  product: 'receipt' | 'ptyt';
  picker: React.ReactNode;
  /** Called after a journey stops (finished or paused), to refresh the dashboard's balances. */
  onSettled?: () => void;
  /** Called with the finished deposit and its share card, so Activity can keep it (re-shareable). */
  onRecorded?: (item: UstryActivityItem) => void;
  /** The wrapper's `compact` layout: the receive fields drop their hints, as the Stellar form's do. */
  compact?: boolean;
}) => {
  const src = useCctpSource(chainId);
  const stellar = useWallet();
  const { activeSeries } = useSeries();
  const toast = useToast();
  const [nowSecs, setNowSecs] = useState(() => Math.floor(Date.now() / 1000));

  const [amount, setAmount] = useState('');
  const [plan, setPlan] = useState<{ for: bigint; plan: UstryEntryPlan } | null>(null);
  const [planLoading, setPlanLoading] = useState(false);
  const [readiness, setReadiness] = useState<ReceiveReadiness | null>(null);
  const [missing, setMissing] = useState<{ assets: Asset[]; error: string | null } | null>(null);
  const [readinessTick, setReadinessTick] = useState(0);
  const [phase, setPhase] = useState<'idle' | 'checking' | 'approving' | 'burning' | 'journey'>('idle');
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState<InConfirm | null>(null);
  const [trustlineBusy, setTrustlineBusy] = useState(false);

  const env = src.environment;
  const mint = product === 'ptyt';
  const target: JourneyTarget = mint ? 'ustryMint' : 'ustryWrap';
  const verb = mint ? 'Deposit' : 'Wrap';
  const recipient = stellar.address ?? '';
  const support = useMemo(() => {
    try {
      return { contracts: ustryJourneyContracts(activeSeries), error: null };
    } catch (e) {
      return { contracts: null, error: errText(e, 'This series cannot be used across chains.') };
    }
  }, [activeSeries]);
  const contracts = support.contracts;
  const ctx = useMemo(
    () => (contracts && recipient ? { recipient, environment: env, ustry: contracts } : null),
    [contracts, recipient, env],
  );
  const amountUnits = useMemo(() => parseUsdcUnits(amount), [amount]);
  const { fee } = src.feeFor(amountUnits);
  const expected = toStellarUnits(amountUnits > fee ? amountUnits - fee : 0n);
  const overLimit = amountUnits > MAX_USDC6;
  const overBalance = src.balance !== null && amountUnits > src.balance;
  const blocked = !contracts
    ? support.error
    : nowSecs >= activeSeries.expiry
      ? `This series has matured, so it takes no new ${mint ? 'mints' : 'deposits'}.`
      : activeSeries.expiry - nowSecs < BRIDGE_MARGIN_SECS[src.mode]
        ? `This series matures before a transfer could safely finish. ${verb} with USDC or USTRY on Stellar instead.`
        : null;
  const current = plan && plan.for === expected ? plan.plan : null;
  const planIssue = current && current.issue !== null ? current : null;
  const planOk = current && current.issue === null ? current : null;
  const needsTrustline = readiness?.exists === true && (!readiness.hasTrustline || (missing !== null && missing.assets.length > 0));
  const lineError = missing?.error ?? null;
  const readinessIssue = !readiness
    ? null
    : !readiness.exists
      ? 'Your Stellar account is not activated yet. Fund it with XLM first.'
      : readiness.spendableXlm < MIN_XLM
        ? `Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet for the Stellar signatures.`
        : null;
  const busy = phase !== 'idle';
  const sourceName = src.source?.name ?? 'the source chain';

  // A slow clock: the maturity margin and a fresh quote, without reading the time during render.
  useEffect(() => {
    const t = window.setInterval(() => setNowSecs(Math.floor(Date.now() / 1000)), 30_000);
    return () => window.clearInterval(t);
  }, []);

  // The engine's own entry plan (terms, trustlines, NAV, swap route, cap) for what would arrive.
  useEffect(() => {
    if (!ctx || blocked || expected <= 0n || overLimit) {
      queueMicrotask(() => { setPlan(null); setPlanLoading(false); });
      return;
    }
    let active = true;
    queueMicrotask(() => { if (active) setPlanLoading(true); });
    const t = window.setTimeout(() => {
      void planUstryEntry(defaultUstryDeps, ctx, target, expected, { nowSecs })
        .catch((e): UstryEntryPlan => ({ issue: 'unavailable', detail: errText(e, 'The series could not be read.') }))
        .then((next) => {
          if (!active) return;
          setPlan({ for: expected, plan: next });
          setPlanLoading(false);
        });
    }, 400);
    return () => { active = false; window.clearTimeout(t); };
  }, [ctx, blocked, target, expected, overLimit, nowSecs]);

  useEffect(() => {
    if (!recipient) {
      queueMicrotask(() => { setReadiness(null); setMissing(null); });
      return;
    }
    let active = true;
    void receiveReadiness(recipient, CCTP_USDC[env])
      .then(async (r) => {
        if (!active) return;
        setReadiness(r);
        if (!r.exists) { setMissing(null); return; }
        const { usdc, ustry } = ustrySwapAssets(env);
        try {
          const assets = await missingTrustlines(recipient, [usdc, ustry]);
          if (active) setMissing({ assets, error: null });
        } catch (e) {
          if (active) setMissing({ assets: [], error: errText(e, 'The trustlines could not be read.') });
        }
      })
      .catch(() => { if (active) { setReadiness(null); setMissing(null); } });
    return () => { active = false; };
  }, [recipient, env, readinessTick]);

  // One signature adds whichever of Circle's USDC and USTRY the wallet still lacks.
  const addTrustlines = async () => {
    setTrustlineBusy(true);
    try {
      const { usdc, ustry } = ustrySwapAssets(env);
      const lacking = await missingTrustlines(recipient, [usdc, ustry]);
      if (lacking.length) await addConversionTrustlines(recipient, activeSeries.id, lacking);
      setFailed(false);
      setMessage('USDC and USTRY trustlines added.');
    } catch (e) {
      setFailed(true);
      setMessage(errText(e, 'The trustlines could not be added.'));
    } finally {
      setTrustlineBusy(false);
      setReadinessTick((n) => n + 1);
    }
  };

  /** Everything that could leave the bridged USDC stuck short of USTRY is checked before anything is sent. */
  const review = async () => {
    setPhase('checking');
    setFailed(false);
    setMessage('');
    try {
      assertNoOpenUstryJourney(recipient, NETWORK_KEY);
      if (blocked) throw new Error(blocked);
      if (amountUnits <= 0n) throw new Error('Enter an amount.');
      if (overLimit) throw new Error(`One transfer into USTRY takes at most ${LIMIT} USDC: the Stellar exchange swap is capped per transaction. Send a smaller amount.`);
      if (overBalance) throw new Error(`You hold less USDC than that on ${sourceName}.`);
      const now = Math.floor(Date.now() / 1000);
      if (activeSeries.expiry - now < BRIDGE_MARGIN_SECS[src.mode]) {
        throw new Error(`This series matures before a transfer could safely finish. ${verb} with USDC or USTRY on Stellar instead.`);
      }
      // Everything the journey stores is fixed here, before the burn: it can never throw after it.
      const start = ustryJourneyStart(activeSeries);
      const c = ustryJourneyContracts(activeSeries);
      const locked = await src.verifyRecipient(recipient);
      const { fee: liveFee, maxFee } = await src.prepare(amountUnits);
      if (amountUnits <= liveFee) throw new Error('This amount does not cover Circle’s fee.');
      const ready = await receiveReadiness(locked, CCTP_USDC[env]);
      setReadiness(ready);
      if (!ready.exists) throw new Error('Your Stellar account is not activated yet. Fund it with XLM first.');
      if (!ready.hasTrustline) throw new Error('Add the USDC and USTRY trustlines to your Stellar wallet first.');
      if (ready.spendableXlm < MIN_XLM) throw new Error(`Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet.`);
      const { usdc, ustry } = ustrySwapAssets(env);
      const lacking = await missingTrustlines(locked, [usdc, ustry]);
      setMissing({ assets: lacking, error: null });
      if (lacking.length) throw new Error(`Add the ${lacking.map((a) => a.code).join(' and ')} trustline${lacking.length > 1 ? 's' : ''} to your Stellar wallet first: the USDC is swapped into USTRY there.`);
      const bridged = toStellarUnits(amountUnits - liveFee);
      const p = await planUstryEntry(defaultUstryDeps, { recipient: locked, environment: env, ustry: c }, target, bridged, { nowSecs: now });
      if (p.issue !== null) throw new Error(`${planIssueText(p)} Nothing was sent.`);
      if (p.out <= 0n) throw new Error(`This amount is too small to ${mint ? 'mint' : 'wrap'}.`);
      setPlan({ for: bridged, plan: p });
      setConfirm({
        recipient: locked,
        amount,
        amountUnits,
        maxFee,
        expected: bridged,
        swapIn: p.swapIn,
        ustry: p.quote.output,
        ustryMin: p.quote.minimum,
        out: p.out,
        target,
        start,
        seriesName: activeSeries.name,
        expiry: activeSeries.expiry,
      });
      setPhase('idle');
    } catch (e) {
      setFailed(true);
      setMessage(errText(e, `Could not check the ${mint ? 'deposit' : 'wrap'}.`));
      setPhase('idle');
    }
  };

  const start = async (cf: InConfirm) => {
    setConfirm(null);
    setFailed(false);
    const toastId = toast.push({ kind: 'pending', title: `${verb} from ${sourceName}`, message: 'Confirm in your wallet…' });
    // Every journey field is fixed BEFORE the burn, so nothing can throw once the USDC is sent.
    const sourceChain = src.source!;
    const journeyPlan: Omit<JourneyStart, 'id'> = {
      ...cf.start,
      environment: env,
      sourceChainShort: sourceChain.short,
      sourceChainName: sourceChain.name,
      mode: src.mode,
      amount: cf.amount,
      amountUnits: cf.amountUnits.toString(),
      maxFeeUnits: cf.maxFee.toString(),
      recipient: cf.recipient,
      target: cf.target,
      quotedPayout: cf.out.toString(),
    };
    const outcome = await trackedBurn(
      (onSubmitted) => src.burn({ amountUnits: cf.amountUnits, recipient: cf.recipient, maxFee: cf.maxFee, onStatus: (status, text) => { setPhase(status); setMessage(text); }, onSubmitted }),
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
      toast.update(toastId, { kind: 'error', title: `${verb} not started`, message: text });
      return;
    }
    if (outcome.kind === 'failedAfterSend') {
      setPhase('idle');
      setFailed(true);
      const text = burnFailedAfterSendText(sourceChain.name, outcome.error);
      setMessage(text);
      toast.update(toastId, { kind: 'error', title: `${verb} needs a check`, message: text });
      return;
    }
    const hash = outcome.hash;
    setAmount('');
    setPhase('journey');
    setMessage(`Sent. Waiting for Circle, then you sign on Stellar to receive, swap into USTRY and ${mint ? 'mint' : 'wrap'}.`);
    // Sent but not confirmed yet: Circle attests it once it lands; the journey waits for that.
    if (outcome.kind === 'pending') setMessage(burnPendingText(sourceChain.name));
    const j = await advanceJourney(hash);
    setPhase('idle');
    src.refreshBalance();
    onSettled?.();
    const held = j ? ustryHeldAs(j) : 'usdc';
    const heldName = held === 'ustry' ? 'USTRY' : 'USDC';
    if (j?.stage === 'complete') {
      const out = j.outUnits ? `${fmt7(BigInt(j.outUnits))} ` : '';
      setFailed(false);
      setMessage(mint ? `Minted ${out}PT + ${out}YT. They are in your Stellar wallet.` : `Wrapped into ${out}sUSTRY. It is in your Stellar wallet.`);
      // USDC sent from the source chain, in 7-decimal units. What arrived is the journey's own
      // figure; the reviewed quote only stands in when the journey did not record one.
      const sent = toStellarUnits(cf.amountUnits);
      const got = j.outUnits ? BigInt(j.outUnits) : cf.out;
      const card = mint
        ? ustrySplitCard({ amount: sent, paidUnit: 'USDC', pt: got, yt: got, maturity: cf.expiry })
        : ustryDepositCard({ amount: sent, paidUnit: 'USDC', receipts: got });
      const title = mint ? 'PT + YT minted' : 'Wrapped into sUSTRY';
      toast.update(toastId, { kind: 'success', title, message: `With USDC from ${j.sourceChainName}.`, hash: j.depositHash ?? undefined, share: card });
      if (j.depositHash) onRecorded?.({ hash: j.depositHash, label: `${title} from ${j.sourceChainName}`, time: Date.now(), card });
    } else if (j?.stage === 'kept') {
      setFailed(true);
      setMessage(`The series matured before the ${mint ? 'mint' : 'deposit'}, so nothing was ${mint ? 'minted' : 'wrapped'}. Your ${heldName} is in your Stellar wallet.`);
      toast.update(toastId, { kind: 'error', title: `Kept as ${heldName}`, message: `The series matured before the ${mint ? 'mint' : 'deposit'}.` });
    } else if (j?.termsIssue) {
      setFailed(true);
      setMessage(`Your USDC arrived${held === 'ustry' ? ' and was swapped into USTRY' : ''}, but it cannot be ${mint ? 'minted' : 'wrapped'} right now. Choose what to do in the card below.`);
      toast.update(toastId, { kind: 'error', title: `${verb} needs your decision`, message: `Your ${heldName} is safe in your Stellar wallet.` });
    } else {
      setFailed(true);
      setMessage(`${j?.error ?? 'Paused.'} Your progress is saved: continue from the card below.`);
      toast.update(toastId, { kind: 'error', title: `${verb} paused`, message: `Continue from ${mint ? 'Deposit' : 'the SR Wrapper'}.` });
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

  const showPlanIssue = planIssue && !(planIssue.issue === 'trustline' && (needsTrustline || lineError));
  const cta = closed
    ? 'Not available here'
    : !stellar.isConnected
    ? 'Connect Stellar wallet'
    : !src.address
      ? `Connect ${sourceName} wallet`
      : phase === 'checking' ? 'Checking…'
        : phase === 'approving' ? 'Approving USDC…'
          : phase === 'burning' ? `Sending from ${sourceName}…`
            : phase === 'journey' ? `Bridging and ${mint ? 'minting' : 'wrapping'}…`
              : blocked ? 'Not available here'
                : amountUnits <= 0n ? 'Enter an amount'
                  : overLimit ? `At most ${LIMIT} USDC per transfer`
                    : overBalance ? `Insufficient USDC on ${sourceName}`
                      : needsTrustline ? 'Add the trustlines first'
                        : planIssue ? `USTRY cannot take this right now`
                          : `${verb} from ${sourceName}`;
  const disabled = busy || closed || (stellar.isConnected && Boolean(src.address) && (
    !stellar.onCorrectNetwork || Boolean(blocked) || amountUnits <= 0n || overLimit || overBalance || src.feeStatus !== 'ready' ||
    needsTrustline || Boolean(lineError) || Boolean(readinessIssue) || planLoading || !planOk
  ));
  const outEstimate = planOk ? planOk.out : null;
  const receiveValue = outEstimate !== null ? `≈ ${fmt7(outEstimate)}` : '';
  // USDC on the source chain → Circle → USDC on Stellar → the USDC deposit route (DEX swap, then
  // the series). A preview only: the journey card below tracks a transfer once it is sent. Entry
  // closes at maturity, so the position is always PT + YT here.
  const srcShort = src.source?.short;
  const srcName = src.source?.name;
  const srcSolana = src.isSolana;
  const route = useMemo(
    () =>
      srcShort !== undefined && srcName !== undefined
        ? crossIn(fundRoute(product, 'enter', 'usdc', false), { short: srcShort, name: srcName, solana: srcSolana }, false)
        : null,
    [srcShort, srcName, srcSolana, product],
  );

  return (
    <div className="space-y-4" data-testid="ustry-crosschain-in">
      <AmountField
        label="You pay (USDC)"
        value={amount}
        onChange={setAmount}
        disabled={busy}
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
        onMax={src.balance !== null ? () => setAmount(formatTokenUnits(src.balance! < MAX_USDC6 ? src.balance! : MAX_USDC6, 6, 6).replaceAll(',', '')) : undefined}
        invalid={overBalance || overLimit}
        hint={src.address && src.balanceStatus === 'error' ? `Switch your wallet to ${sourceName} to read its balance.` : undefined}
        hintTone="ember"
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

      {/* Same divider and receive fields as the Stellar deposit / wrap, so switching "Pay with" to
          another chain changes only where the USDC comes from. */}
      <div className="flex items-center gap-3 py-0.5">
        <span className="rule-soft flex-1" aria-hidden="true" />
        <span className="grid size-7 shrink-0 place-items-center rounded-full border border-border bg-card text-subtle shadow-float-sm">
          <ArrowDown size={12} />
        </span>
        <span className="rule-soft flex-1" aria-hidden="true" />
      </div>

      {mint ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <div data-testid="ustry-receive-pt">
            <AmountField
              label="You receive"
              token="PT"
              value={receiveValue}
              hint={compact ? undefined : 'USD face; redemption value can vary'}
              hintTone="brand"
              loading={planLoading}
            />
          </div>
          <div data-testid="ustry-receive-yt">
            <AmountField
              label="You receive"
              token="YT"
              value={receiveValue}
              hint={compact ? undefined : 'Variable yield'}
              hintTone="ember"
              loading={planLoading}
            />
          </div>
        </div>
      ) : (
        <div data-testid="ustry-receive-sustry">
          <AmountField
            label="You receive"
            tokenControl={
              // The Stellar wrap's receive chip, fixed to sUSTRY: a cross-chain wrap always lands as receipts.
              <span className="token-chip gap-1.5 pr-2.5 pl-2">
                <Disc asset="sustry" size="sm" />
                <span>sUSTRY</span>
              </span>
            }
            value={receiveValue}
            hint={compact ? undefined : planLoading ? 'Updating live quote…' : 'Live exchange quote; output can change until confirmed'}
            hintTone="brand"
            loading={planLoading}
          />
        </div>
      )}

      {route && (
        <FundRoute route={route} progress={IDLE} preview={expected > 0n && !overLimit && !overBalance && !blocked} />
      )}

      <div className="space-y-1.5 well rounded-lg p-3 text-[12.5px]">
        <div className="flex justify-between gap-3" data-testid="ustry-swap-row">
          <span className="flex items-center gap-1 text-muted-foreground">
            Swapped on Stellar
            <InfoTooltip size={11} content="The USDC that reaches your Stellar wallet after Circle's fee is swapped into USTRY on the Stellar exchange, at a rate checked against the series' NAV, with an on-chain minimum." />
          </span>
          <span className="text-right">
            {planOk
              ? `${fmt7(planOk.swapIn)} USDC → ≈ ${fmt7(planOk.quote.output)} USTRY`
              : expected > 0n ? `${fmt7(expected)} USDC → USTRY` : '—'}
          </span>
        </div>
        <div className="flex justify-between">
          <span className="flex items-center gap-1 text-muted-foreground">
            Circle fee
            <InfoTooltip size={11} content="Circle CCTP moves native USDC from your chain to your own Stellar wallet. Fast charges a small fee and arrives in seconds; Standard is free and waits for the source chain to finalize." />
          </span>
          <span>{src.feeStatus === 'ready' ? `${formatTokenUnits(fee, 6, 6)} USDC` : src.feeStatus === 'loading' ? '…' : '—'}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-muted-foreground">Arrives</span>
          {src.canChooseSpeed ? (
            <span className="flex gap-1">
              {(['fast', 'standard'] as const).map((m) => (
                <button key={m} type="button" disabled={busy} aria-pressed={src.mode === m} onClick={() => src.setMode(m)}
                  className={cn('flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px]', src.mode === m ? 'border-brand/50 bg-brand/10 text-brand-text' : 'border-border text-muted-foreground')}>
                  {m === 'fast' ? <Zap size={11} /> : <CircleGauge size={11} />}
                  {m === 'fast' ? 'Seconds' : standardWait(src.source?.short)}
                </button>
              ))}
            </span>
          ) : <span>{arrivalLabel(src.source?.short, src.mode)}</span>}
        </div>
        <div className="flex justify-between gap-3">
          <span className="text-muted-foreground">You sign</span>
          <span className="text-right">{src.isSolana ? 'Send' : 'Approve + send'} on {sourceName}, then receive + swap + {mint ? 'mint' : 'wrap'} on Stellar</span>
        </div>
      </div>

      {blocked && <Notice tone="error">{blocked}</Notice>}
      {overLimit && <Notice tone="error">One transfer into USTRY takes at most {LIMIT} USDC: the Stellar exchange swap is capped per transaction.</Notice>}
      {showPlanIssue && <Notice tone="error">{planIssueText(planIssue)}</Notice>}
      {lineError && <Notice tone="error">{lineError}</Notice>}
      {readinessIssue && !closed && <Notice tone="error">{readinessIssue}</Notice>}
      {src.feeStatus === 'error' && <Notice tone="error">{src.feeError} {mint ? 'Deposits' : 'Wraps'} from other chains pause until Circle&apos;s fee can be read.</Notice>}
      {needsTrustline && !lineError && (
        <div className="space-y-2" data-testid="ustry-in-trustlines">
          <Notice tone="muted">Your Stellar wallet needs USDC (Circle) and USTRY trustlines once: it receives the USDC from {sourceName} and swaps it into USTRY.</Notice>
          <Button size="sm" variant="outline" className="w-full" disabled={trustlineBusy} onClick={() => void addTrustlines()}>
            {trustlineBusy && <Loader2 size={13} className="mr-1.5 animate-spin" />}
            Add USDC + USTRY trustlines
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
          <DialogPrimitive.Content className="app-shell fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-xl" data-testid="ustry-in-confirm">
            <div className="flex items-start justify-between gap-3">
              <div>
                <DialogPrimitive.Title className="text-base font-semibold">{verb} from {sourceName}</DialogPrimitive.Title>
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
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You send</span><b>{confirm.amount} USDC on {sourceName}</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Circle fee (max)</span><b>{formatTokenUnits(confirm.maxFee, 6, 6)} USDC</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Arrives on Stellar</span><b>≈ {fmt7(confirm.expected)} USDC</b></div>
                  <div className="flex justify-between gap-4">
                    <span className="text-muted-foreground">Swapped on Stellar</span>
                    <b className="text-right">≈ {fmt7(confirm.ustry)} USTRY, at least {fmt7(confirm.ustryMin)}</b>
                  </div>
                  <div className="flex justify-between gap-4">
                    <span className="text-muted-foreground">You receive</span>
                    <b>≈ {mint ? `${fmt7(confirm.out)} PT + ${fmt7(confirm.out)} YT` : `${fmt7(confirm.out)} sUSTRY`}</b>
                  </div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Series</span><b>{confirm.seriesName} · matures {new Date(confirm.expiry * 1000).toLocaleDateString()}</b></div>
                </div>
                <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
                  You sign {src.isSolana ? 'once' : 'twice'} on {sourceName}, then three times on Stellar: receive the USDC, swap it into
                  USTRY on the Stellar exchange (at a rate checked against the NAV, with an on-chain minimum), and{' '}
                  {mint ? 'mint PT + YT' : 'wrap it into sUSTRY'}. If the series pauses, fills its cap, loses a fresh NAV or the exchange
                  has no fair rate before then, nothing is swapped: the USDC waits in your Stellar wallet for your decision. If it stops
                  after the swap, the USTRY waits there instead.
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

// ── Receive USDC on another chain ─────────────────────────────────────────────────────────────────

type OutReview = {
  owner: string;
  destAddress: string;
  chain: CctpSource;
  source: WithdrawSource;
  amount: bigint;
  /** Combine before finalization burns equal YT; a finalized series redeems PT alone. */
  burnsYt: boolean;
  redeem: boolean;
  ustry: bigint;
  usdc: bigint;
  burn: bigint;
  fee: bigint;
  arrives: bigint;
  start: ReturnType<typeof ustryWithdrawStart>;
};

/**
 * Unwrap `amount` sUSTRY (SR Wrapper) or combine / redeem `amount` PT (+ YT) face (Deposit) into
 * USTRY, swap it into USDC and send it to the user's own wallet on `chainId`. Rendered by the
 * wrapper in place of its Unwrap / Combine button when the user picks another chain to receive on.
 */
export const UstryCrossChainOut = ({
  chainId,
  product,
  amount,
  matured,
  disabled,
  onStarted,
  onSettled,
}: {
  chainId: number;
  product: 'receipt' | 'ptyt';
  /** sUSTRY to unwrap, or PT face to combine / redeem, 7-decimal. */
  amount: bigint;
  /** Whether the series has matured (labels only; the check reads the time itself). */
  matured: boolean;
  disabled: boolean;
  onStarted: () => void;
  onSettled?: () => void;
}) => {
  const stellar = useWallet();
  const toast = useToast();
  const { activeSeries } = useSeries();
  const src = useCctpSource(chainId);
  const handle: EvmHandle | null = src.address && src.evmProvider ? { address: src.address, provider: src.evmProvider, activate: src.activate } : null;
  const chain = withdrawChains().find((s) => s.chainId === chainId);
  const [checking, setChecking] = useState(false);
  const [review, setReview] = useState<OutReview | null>(null);
  const [problem, setProblem] = useState('');
  const receipt = product === 'receipt';
  const verb = receipt ? 'Unwrap' : matured ? 'Redeem' : 'Combine';
  const buttonClass = receipt ? 'w-full' : 'h-11 w-full text-[14px] font-medium';

  const connect = () => {
    setProblem('');
    void src.connect().catch((e) => setProblem(errText(e, 'Could not connect.')));
  };

  /** Everything that could strand the funds is checked before the first signature. */
  const check = async () => {
    if (!stellar.address || !handle || !chain) return;
    const owner = stellar.address;
    const destAddress = handle.address;
    setChecking(true);
    setProblem('');
    try {
      assertNoOpenUstryJourney(owner, NETWORK_KEY);
      const start = ustryWithdrawStart(activeSeries);
      const c: UstryJourneyContracts = ustryJourneyContracts(activeSeries);
      if (amount <= 0n) throw new Error(`Enter an amount of ${receipt ? 'sUSTRY' : 'PT'} to ${verb.toLowerCase()}.`);
      const ready = await receiveReadiness(owner, CCTP_USDC[NETWORK_KEY]);
      if (!ready.exists) throw new Error('Your Stellar account is not activated.');
      if (!ready.hasTrustline) throw new Error('Add a USDC (Circle) trustline to your Stellar wallet first: the USTRY is swapped into it before sending.');
      if (ready.spendableXlm < MIN_XLM) throw new Error(`Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet for the Stellar signatures.`);
      const terms = await readUstryTerms(c);
      if (terms.frozen) throw new Error('The series is frozen: it holds less USTRY than it owes (likely an issuer clawback), so it pays nothing until that is restored. Nothing has moved.');
      const isMatured = Math.floor(Date.now() / 1000) >= c.expiry;
      let ustry: bigint;
      let burnsYt = false;
      if (receipt) {
        const held = toBig(await readContract(c.receipt, 'balance', [addr(owner)]));
        if (held < amount) throw new Error('Your Stellar wallet holds less sUSTRY than that.');
        ustry = amount;
      } else {
        const [pt, yt] = await Promise.all([
          readContract(c.pt, 'balance', [addr(owner)]).then(toBig),
          readContract(c.yt, 'balance', [addr(owner)]).then(toBig),
        ]);
        if (pt < amount) throw new Error('Your Stellar wallet holds less PT than that.');
        if (!terms.finalized) {
          // Until the series is final, a redemption burns equal YT with the PT.
          if (yt < amount) {
            throw new Error(isMatured
              ? 'This series has matured but is not finalized yet, so redeeming now burns equal YT, and your wallet holds less YT than that. Finalize the series first (or redeem to Stellar, which finalizes and redeems in one action), then redeem PT alone. Nothing has moved.'
              : 'Before maturity this burns equal PT and YT, and your wallet holds less YT than that.');
          }
          burnsYt = true;
        }
        // `redeem` pays exactly ⌊face × stored factor⌋ in USTRY.
        ustry = tokensFor(amount, terms.storedFactor);
        if (ustry <= 0n) throw new Error('This amount is too small to redeem.');
      }
      if (ustry > MAX_USTRY7) throw new Error(`This pays ${fmt7(ustry)} USTRY, and one Stellar exchange swap takes at most ${LIMIT} USTRY. Send a smaller amount, or receive it on Stellar.`);
      const maxBurn = await maxBurnPerMessage(NETWORK_KEY);
      const swap = await checkUstryExitSwap(defaultUstryDeps, { recipient: owner, environment: NETWORK_KEY, ustry: c }, ustry, maxBurn);
      if (swap.issue !== null) throw new Error(swap.issue);
      const burn = burnableUnits(swap.usdcOut);
      if (burn <= 0n) throw new Error('This amount is too small to send.');
      const { fee } = stellarBurnFee(burn, await fetchStellarSourceFeeBps(getCctpConfig(NETWORK_KEY), chain.domain));
      const arrives = (burn - fee) / 10n;
      if (arrives < MIN_CROSS_OUT_UNITS) throw new Error(TOO_SMALL_TO_SEND);
      setReview({
        owner,
        destAddress,
        chain,
        source: receipt ? 'ustryUnwrap' : 'ustryCombine',
        amount,
        burnsYt,
        redeem: !receipt && isMatured,
        ustry,
        usdc: swap.usdcOut,
        burn,
        fee,
        arrives,
        start,
      });
    } catch (e) {
      setProblem(errText(e, `Could not check the ${receipt ? 'unwrap' : 'redemption'}.`));
    } finally {
      setChecking(false);
    }
  };

  const start = async () => {
    const r = review;
    if (!r) return;
    setReview(null);
    // The wallets must still be the ones reviewed: the USDC can only ever be minted to destAddress.
    if (!handle || handle.address !== r.destAddress || stellar.address !== r.owner) {
      setProblem('A wallet changed since you reviewed this. Nothing has moved; review it again.');
      return;
    }
    const j = createWithdrawal({
      ...r.start,
      environment: NETWORK_KEY,
      recipient: r.owner,
      expectedPayout: r.usdc.toString(),
      destChainId: r.chain.chainId,
      destChainName: r.chain.name,
      destShort: r.chain.short,
      destDomain: r.chain.domain,
      destRpcUrl: r.chain.rpcUrl,
      destExplorer: r.chain.explorer,
      destNativeSymbol: r.chain.nativeSymbol,
      destAddress: r.destAddress,
      source: r.source,
      ...(r.source === 'ustryUnwrap' ? { srShares: r.amount.toString() } : { ptOutUnits: r.amount.toString() }),
    }, Date.now());
    withdrawStore.add(j);
    onStarted();
    const title = r.source === 'ustryUnwrap' ? 'Unwrap' : r.redeem ? 'Redeem' : 'Combine';
    const toastId = toast.push({ kind: 'pending', title: `${title} to ${r.chain.name}`, message: 'Confirm each step in your wallets…' });
    const done = await advanceWithdrawal(j.id, { evm: handle });
    onSettled?.();
    if (done?.stage === 'complete' && !done.cancelled && !done.keptUstry) {
      toast.update(toastId, {
        kind: 'success',
        title: `USDC received on ${r.chain.name}`,
        message: r.source === 'ustryUnwrap' ? 'Your sUSTRY was unwrapped, swapped and sent.' : `Your ${r.burnsYt ? 'PT + YT were combined' : 'PT was redeemed'}, swapped and sent.`,
      });
    } else {
      toast.update(toastId, { kind: 'error', title: `${title} paused`, message: done?.error?.replace(/^(USTRY_SWAP|PT_PRICE|PT_KEEP):/, '') ?? 'Continue it from the card below.' });
    }
  };

  return (
    <div className="space-y-2" data-testid="ustry-crosschain-out">
      {!src.address ? (
        <Button className={cn(buttonClass, 'gap-1.5')} variant="outline" onClick={connect} disabled={disabled || checking} data-testid="connect-dest-wallet">
          <Wallet size={15} /> Connect your {chain?.name ?? ''} wallet
        </Button>
      ) : (
        <Button className={buttonClass} disabled={disabled || checking || amount <= 0n || !stellar.onCorrectNetwork} onClick={() => void check()}>
          {checking ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden /> : null}
          {verb} to {chain?.name}
        </Button>
      )}
      {src.address && (
        <div className="flex items-center justify-between gap-2 text-[11.5px] text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <NetworkIcon chainSymbol={chain?.short ?? ''} size={14} />
            {shortenAddress(src.address, 6, 4)} on {chain?.name}
          </span>
          <button type="button" className="hover:text-foreground" onClick={src.disconnect}>Disconnect</button>
        </div>
      )}
      {problem && <p className="text-xs text-ember-text" role="alert">{problem}</p>}

      <DialogPrimitive.Root open={Boolean(review)} onOpenChange={(o) => { if (!o) setReview(null); }}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" />
          <DialogPrimitive.Content className="app-shell fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-xl" data-testid="ustry-out-confirm">
            <div className="flex items-start justify-between gap-3">
              <div>
                <DialogPrimitive.Title className="text-base font-semibold">
                  {review ? (review.source === 'ustryUnwrap' ? 'Unwrap' : review.redeem ? 'Redeem' : 'Combine') : verb} to {review?.chain.name ?? chain?.name}
                </DialogPrimitive.Title>
                <DialogPrimitive.Description className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  Your USDC can only be minted to this address on {review?.chain.name ?? chain?.name}. Check it before you confirm.
                </DialogPrimitive.Description>
              </div>
              <DialogPrimitive.Close className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"><X size={16} /></DialogPrimitive.Close>
            </div>
            {review && (
              <>
                <code className="mt-4 block well rounded-lg p-3 text-xs break-all">{review.destAddress}</code>
                <div className="mt-3 space-y-2 well rounded-lg p-3 text-xs">
                  <div className="flex justify-between gap-4">
                    <span className="text-muted-foreground">{review.source === 'ustryUnwrap' ? 'You unwrap' : 'You burn'}</span>
                    <b>{review.source === 'ustryUnwrap'
                      ? `${fmt7(review.amount)} sUSTRY`
                      : review.burnsYt
                        ? `${fmt7(review.amount)} PT + ${fmt7(review.amount)} YT`
                        : `${fmt7(review.amount)} PT`}</b>
                  </div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Paid out on Stellar</span><b>{review.source === 'ustryUnwrap' ? '' : '≈ '}{fmt7(review.ustry)} USTRY</b></div>
                  <div className="flex justify-between gap-4">
                    <span className="text-muted-foreground">Swapped on Stellar</span>
                    <b>≈ {fmt7(review.usdc)} USDC</b>
                  </div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Circle fee</span><b>{fmt7(review.fee)} USDC</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You receive on {review.chain.name}</span><b>≈ {formatTokenUnits(review.arrives, 6, 6)} USDC</b></div>
                </div>
                <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
                  You sign on Stellar to {review.source === 'ustryUnwrap' ? 'unwrap the sUSTRY' : review.burnsYt ? 'combine the PT + YT' : 'redeem the PT'}, swap the
                  USTRY into USDC on the Stellar exchange (at a rate checked against the NAV, with an on-chain minimum), approve and send,
                  then once on {review.chain.name} to receive (it needs a little {review.chain.nativeSymbol} for the network fee). If the
                  exchange has no fair rate when it is time to swap, it pauses with the USTRY in your Stellar wallet: try again, or keep it.
                  Until it is sent, everything stays in your Stellar wallet.
                </p>
                <div className="mt-4 flex gap-2">
                  <Button variant="outline" className="flex-1" onClick={() => setReview(null)}>Cancel</Button>
                  <Button className="flex-1" onClick={() => void start()}>
                    Confirm & {review.source === 'ustryUnwrap' ? 'unwrap' : review.redeem ? 'redeem' : 'combine'}
                  </Button>
                </div>
              </>
            )}
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </div>
  );
};
