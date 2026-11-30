import { useEffect, useMemo, useState } from 'react';
import { Dialog as DialogPrimitive, Select as SelectPrimitive } from 'radix-ui';
import {
  AlertTriangle,
  ArrowDown,
  Check,
  ChevronDown,
  CircleGauge,
  Loader2,
  ShieldCheck,
  TrendingUp,
  Wallet,
  X,
  Zap,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { SelectContent } from '@/components/ui/select';
import { InfoTooltip } from '@/components/ui/tooltip';
import { useWallet } from '@/context/WalletContext';
import { useToast } from '@/context/ToastContext';
import { formatTokenUnits, getCctpConfig, parseUsdcUnits } from '@/lib/cctp';
import { NETWORK_KEY } from '@/lib/config';
import { receiveReadiness, type ReceiveReadiness } from '@/lib/horizon';
import type { SeriesConfig } from '@/lib/series';
import { addr, readContract } from '@/lib/soroban';
import { shortenAddress } from '@/lib/stellar';
import { ustryBuyPtCard, ustryBuyYtCard } from '@/lib/shareCard';
import { units } from '@/lib/ustry';
import {
  CONVERSION,
  MAX_CONVERSION_UNITS,
  USTRY_ISSUER,
  addConversionTrustlines,
  missingTrustlines,
  swapAsset,
} from '@/lib/ustry-conversion';
import { ustryToFace, type TradeAsset } from '@/lib/ustry-market';
import { cn } from '@/lib/utils';
import { useCctpSource } from '@/lib/useCctpSource';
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
import { burnableUnits, fetchStellarSourceFeeBps, maxBurnPerMessage, stellarBurnFee } from '@/lib/stellarCctp';
import {
  checkUstryExitSwap,
  defaultUstryDeps,
  planUstryEntry,
  ustryHeldAs,
  ustryJourneyContracts,
  ustryJourneyStart,
  ustryWithdrawStart,
  type UstryCtx,
  type UstryDeps,
  assertNoOpenUstryJourney,
} from '@/lib/ustryJourney';
import { createWithdrawal, withdrawChains, withdrawStore } from '@/lib/withdrawJourney';
import { advanceWithdrawal, type EvmHandle } from '@/lib/withdrawJourneyRunner';
import AmountField from '../sections/AmountField';
import { NetworkIcon } from '../sections/networkIcons';
import { Disc, type PickerOption } from './AssetPicker';
import FundRoute, { type RouteProgress } from './FundRoute';
import type { UstryActivityItem } from './useUstryDashboard';
import { tradeRoute } from '@/lib/ustry-route';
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

/**
 * The USTRY Markets trade panel's cross-chain halves, on the USTRY journey engines
 * (`ustryJourney.ts`), laid out as the Blend panel's (`MarketCrossChain.tsx`):
 *  - `UstryCrossChainBuy`: pay for PT or YT with USDC on another chain. Circle CCTP brings the USDC
 *    to the user's own Stellar wallet, the journey swaps it for USTRY on the Stellar exchange
 *    (NAV-bounded), then buys on the PT/USTRY market.
 *  - `UstrySellToChain`: sell PT or YT on the market for USTRY, swap it for USDC, and receive the
 *    USDC on the user's own wallet on another (EVM) chain.
 *
 * Both stop for the user's decision when the market price moves more than 2% against what they
 * reviewed, and every stop leaves the funds (USDC or USTRY) in the user's own Stellar wallet.
 */

const MIN_XLM = MIN_STELLAR_XLM;
/** The cross-chain strip only previews the route; the journey card tracks its progress. */
const IDLE: RouteProgress = { state: 'idle' };
/** One journey's USDC goes through one DEX swap, which is capped (in whole USDC). */
const MAX_JOURNEY_USDC6 = BigInt(MAX_CONVERSION_UNITS) * 1_000_000n;

const Notice = ({ tone, children }: { tone: 'error' | 'muted'; children: React.ReactNode }) => (
  <div className={cn(
    'flex items-start gap-2 rounded-lg border p-2.5 text-xs',
    tone === 'error' ? 'border-ember/30 bg-ember/10 text-ember-text' : 'border-border bg-muted/30 text-muted-foreground',
  )}>
    {tone === 'error' ? <AlertTriangle size={14} className="mt-0.5 shrink-0" /> : <ShieldCheck size={14} className="mt-0.5 shrink-0" />}
    <span>{children}</span>
  </div>
);

const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

/**
 * The series' contracts for a journey, or why it cannot have one (Series 1, another network, no
 * market, or a conversion that does not trade Circle's USDC).
 */
const ustryCrossChainContracts = (
  series: SeriesConfig,
): { ids: UstryJourneyContracts; reason: null } | { ids: null; reason: string } => {
  try {
    const ids = ustryJourneyContracts(series);
    if (!ids.market) return { ids: null, reason: 'This series has no PT/YT market.' };
    return { ids, reason: null };
  } catch (e) {
    return { ids: null, reason: errText(e, 'This series cannot be used across chains.') };
  }
};

/** The two classic assets the swap trades, as the panel's conversion uses them. */
const usdcAsset = () => swapAsset('USDC', CONVERSION.usdc[0].issuer);
const ustryAsset = () => swapAsset('USTRY', USTRY_ISSUER);

// ── Pay with / Receive in: Stellar assets, then USDC on another chain ───────────────────────────

/** What a buy is paid with (or a sale paid in): a Stellar asset, or USDC on another chain (its id). */
export type UstryPay = TradeAsset | number;

/**
 * The trade field's token chip, as one choice: the Stellar assets the panel always offered
 * (USTRY, USDC, sUSTRY), then USDC on every chain Circle can bring it from (`pay`) or send it to
 * from Stellar (`receive`, EVM only). `chains: false` leaves the chains out (a series that cannot
 * be used across chains).
 */
export const UstryPayPicker = ({
  value,
  onChange,
  options,
  balances,
  disabled,
  chains = true,
  direction = 'pay',
}: {
  value: UstryPay;
  onChange: (next: UstryPay) => void;
  options: PickerOption<TradeAsset>[];
  /** Stellar wallet balances, 7-decimal; null hides a figure. */
  balances?: Partial<Record<TradeAsset, bigint | null>>;
  disabled?: boolean;
  chains?: boolean;
  direction?: 'pay' | 'receive';
}) => {
  const receive = direction === 'receive';
  // Pay: the same chains as every other "pay with USDC on…" picker (on testnet Circle only offers
  // Fast). Receive: the chains a Stellar burn can be minted on.
  const sources = useMemo(() => {
    if (!chains) return [];
    if (receive) return withdrawChains();
    const all = getCctpConfig(NETWORK_KEY).sources;
    return NETWORK_KEY === 'testnet' ? all.filter((s) => s.fast) : all;
  }, [receive, chains]);
  const chain = typeof value === 'number' ? (sources.find((s) => s.chainId === value) ?? null) : null;
  const stellarValue = typeof value === 'number' ? null : value;
  const itemClass =
    'relative flex cursor-pointer items-center gap-2.5 rounded-lg py-2 pr-8 pl-2 outline-hidden select-none data-highlighted:bg-accent';
  return (
    <SelectPrimitive.Root
      value={String(value)}
      onValueChange={(v) => onChange(v === 'ustry' || v === 'usdc' || v === 'sustry' ? v : Number(v))}
      disabled={disabled}
    >
      <SelectPrimitive.Trigger
        aria-label={receive ? 'Receive in' : 'Pay with'}
        data-testid={receive ? 'ustry-receive-picker' : 'ustry-pay-picker'}
        className="token-chip cursor-pointer gap-1.5 pr-2.5 pl-2 transition-colors duration-200 outline-none hover:border-line-strong focus-visible:border-brand/55 focus-visible:ring-3 focus-visible:ring-brand/15 disabled:cursor-not-allowed disabled:opacity-60 data-[state=open]:border-brand/50"
      >
        {stellarValue ? <Disc asset={stellarValue} size="sm" /> : <NetworkIcon chainSymbol={chain?.short ?? ''} size={18} />}
        <span>{stellarValue ? (options.find((o) => o.id === stellarValue)?.name ?? stellarValue) : 'USDC'}</span>
        <ChevronDown size={13} className="text-subtle" />
      </SelectPrimitive.Trigger>
      <SelectContent position="popper" align="end" sideOffset={6} className="max-h-80 w-64">
        <SelectPrimitive.Group>
          {sources.length > 0 && (
            <SelectPrimitive.Label className="px-2 pt-1 pb-0.5 text-[10.5px] font-medium tracking-wide text-subtle uppercase">
              Stellar wallet
            </SelectPrimitive.Label>
          )}
          {options.map((o) => {
            const balance = balances?.[o.id];
            return (
              <SelectPrimitive.Item key={o.id} value={o.id} className={itemClass}>
                <Disc asset={o.id} size="md" />
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline justify-between gap-2">
                    <SelectPrimitive.ItemText>
                      <span className="text-[13px] font-medium">{o.name}</span>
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
        </SelectPrimitive.Group>
        {sources.length > 0 && (
          <SelectPrimitive.Group>
            <SelectPrimitive.Label className="px-2 pt-2 pb-0.5 text-[10.5px] font-medium tracking-wide text-subtle uppercase">
              {receive ? 'USDC to another chain' : 'USDC from another chain'}
            </SelectPrimitive.Label>
            {sources.map((s) => (
              <SelectPrimitive.Item key={s.chainId} value={String(s.chainId)} className={itemClass}>
                <NetworkIcon chainSymbol={s.short} size={22} />
                <span className="min-w-0 flex-1">
                  <SelectPrimitive.ItemText>
                    <span className="text-[13px] font-medium">{s.name} · USDC</span>
                  </SelectPrimitive.ItemText>
                  <span className="block text-[11px] text-muted-foreground">
                    {receive ? 'Sent to your wallet there by Circle' : 'Bridged in for you by Circle'}
                  </span>
                </span>
                <SelectPrimitive.ItemIndicator className="absolute right-2.5 text-brand-text">
                  <Check size={14} />
                </SelectPrimitive.ItemIndicator>
              </SelectPrimitive.Item>
            ))}
          </SelectPrimitive.Group>
        )}
      </SelectContent>
    </SelectPrimitive.Root>
  );
};

// ── Buy PT or YT with USDC from another chain ─────────────────────────────────────────────────────

/** For the preview only: the trustlines are shown (and added) separately, so the quote still shows. */
const PREVIEW_DEPS: UstryDeps = { ...defaultUstryDeps, missingTrustlines: async () => [] };

/** What a stop means for a USTRY market buy, in this panel's words. */
const buyIssueText = (issue: TermsIssue, detail: string | undefined, word: 'PT' | 'YT'): string => {
  switch (issue) {
    case 'matured':
      return 'The market has closed for this series, so it can no longer be bought.';
    case 'paused':
      return 'The market (or, for YT, the series) is paused right now.';
    case 'closed':
      return 'YT cannot be minted right now (NAV stale, below its previous high, or the series is paused or capped). PT buys still work.';
    case 'cap':
      return 'This much YT would pass the series PT and YT cap. Try a smaller amount.';
    case 'price':
      return TERMS_ISSUE_TEXT.price;
    case 'unavailable':
      return detail ?? `The market cannot fill a ${word} buy of this size right now.`;
    default:
      return detail ? `${TERMS_ISSUE_TEXT[issue]} ${detail}` : TERMS_ISSUE_TEXT[issue];
  }
};

/** What the USDC that arrives buys now. `swapIn` < `usdc` when a thin YT pool caps the fill. */
type BuyPreview =
  | { issue: TermsIssue; detail?: string }
  | { issue: null; usdc: bigint; swapIn: bigint; ustry: bigint; out: bigint };

type BuyConfirm = {
  recipient: string;
  maxFee: bigint;
  sendUnits: bigint;
  /** Stellar USDC expected to arrive (after Circle's fee): what the price is quoted for. */
  arrive: bigint;
  /** USDC swapped and spent; the rest of `arrive` stays in the Stellar wallet (thin YT pool). */
  swapIn: bigint;
  /** USTRY the swap is expected to pay. */
  ustry: bigint;
  /** PT (buyPt) or YT face (buyYt) that buys now. */
  payout: bigint;
};

export const UstryCrossChainBuy = ({
  chainId,
  side,
  picker,
  series,
  factor,
  nowMs,
  onSettled,
  onRecorded,
}: {
  chainId: number;
  side: 'pt' | 'yt';
  picker: React.ReactNode;
  series: SeriesConfig;
  /** The series' folded factor (for the PT fixed-return line), 0 when unknown. */
  factor: bigint;
  /** The dashboard clock (ms). */
  nowMs: number;
  /** Called once a journey stops or finishes, so the dashboard can re-read balances. */
  onSettled: () => void;
  /** Called with the finished buy and its share card, so Activity can keep it (re-shareable). */
  onRecorded?: (item: UstryActivityItem) => void;
}) => {
  const src = useCctpSource(chainId);
  const stellar = useWallet();
  const toast = useToast();

  const [amount, setAmount] = useState('');
  const [preview, setPreview] = useState<{ key: string; value: BuyPreview } | null>(null);
  const [readiness, setReadiness] = useState<{ key: string; value: ReceiveReadiness | null; missing: string[] | null; error: string } | null>(null);
  const [readinessTick, setReadinessTick] = useState(0);
  const [phase, setPhase] = useState<'idle' | 'checking' | 'approving' | 'burning' | 'journey'>('idle');
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState<BuyConfirm | null>(null);
  const [trustlineBusy, setTrustlineBusy] = useState(false);

  const env = src.environment;
  const cross = useMemo(() => ustryCrossChainContracts(series), [series]);
  const ids = cross.ids;
  const target = side === 'pt' ? 'ustryBuyPt' : 'ustryBuyYt';
  const word = side === 'pt' ? 'PT' : 'YT';
  const recipient = stellar.address ?? '';
  const nowSecs = Math.floor(nowMs / 1000);
  const amountUnits = useMemo(() => parseUsdcUnits(amount), [amount]);
  const { fee } = src.feeFor(amountUnits);
  /** Stellar USDC expected to arrive (7-decimal). */
  const expected = toStellarUnits(amountUnits > fee ? amountUnits - fee : 0n);
  const overLimit = amountUnits > MAX_JOURNEY_USDC6;
  const blocked = cross.reason
    ? cross.reason
    : nowSecs >= series.expiry
      ? 'This series has matured, so its market is closed.'
      : series.expiry - nowSecs < BRIDGE_MARGIN_SECS[src.mode]
        ? 'The market closes before a transfer could safely finish. Pay with a Stellar asset instead.'
        : null;
  const overBalance = src.balance !== null && amountUnits > src.balance;
  const busy = phase !== 'idle';
  const sourceName = src.source?.name ?? 'the source chain';

  // The quote, keyed by everything it depends on (a stale one is never shown).
  const previewKey = ids && recipient && !blocked && !overLimit && expected > 0n ? `${series.id}:${target}:${expected}:${recipient}` : null;
  const shown = preview && preview.key === previewKey ? preview.value : null;
  const previewLoading = previewKey !== null && shown === null;
  useEffect(() => {
    if (!previewKey || !ids) return;
    let active = true;
    const t = window.setTimeout(() => {
      void (async () => {
        let value: BuyPreview;
        try {
          const ctx: UstryCtx = { recipient, environment: NETWORK_KEY, ustry: ids };
          const plan = await planUstryEntry(PREVIEW_DEPS, ctx, target, expected, { nowSecs: Math.floor(Date.now() / 1000) });
          value = plan.issue !== null
            ? { issue: plan.issue, detail: plan.detail }
            : { issue: null, usdc: expected, swapIn: plan.swapIn, ustry: plan.quote.output, out: plan.out };
        } catch (e) {
          value = { issue: 'unavailable', detail: errText(e, 'The market could not be read. Try again in a moment.') };
        }
        if (active) setPreview({ key: previewKey, value });
      })();
    }, 400);
    return () => { active = false; window.clearTimeout(t); };
    // `previewKey` carries the series, `target`, `expected` and `recipient`.
  }, [previewKey, ids, recipient, target, expected]);

  // The Stellar wallet: activated, XLM for the signatures, Circle's USDC and USTRY trustlines.
  const readinessKey = recipient ? `${recipient}:${readinessTick}` : null;
  const ready = readiness && readiness.key === readinessKey ? readiness : null;
  useEffect(() => {
    if (!readinessKey) return;
    let active = true;
    void (async () => {
      let value: ReceiveReadiness | null = null;
      let missing: string[] | null = null;
      let error = '';
      try {
        value = await receiveReadiness(recipient, CCTP_USDC[env]);
        if (value.exists) missing = (await missingTrustlines(recipient, [usdcAsset(), ustryAsset()])).map((a) => a.code);
      } catch (e) {
        error = errText(e, 'Your Stellar wallet could not be read.');
      }
      if (active) setReadiness({ key: readinessKey, value, missing, error });
    })();
    return () => { active = false; };
  }, [readinessKey, recipient, env]);

  const needsTrustline = !!ready?.value?.exists && !!ready.missing && ready.missing.length > 0;
  const readinessIssue = !ready
    ? null
    : ready.error
      ? ready.error
      : !ready.value?.exists
        ? 'Your Stellar account is not activated yet. Fund it with XLM first.'
        : ready.value.spendableXlm < MIN_XLM
          ? `Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet for the Stellar signatures.`
          : null;
  const issue = shown && shown.issue !== null ? buyIssueText(shown.issue, shown.detail, word) : null;
  const plan = shown && shown.issue === null ? shown : null;
  const noFill = plan !== null && plan.out <= 0n;

  const addTrustlines = async () => {
    if (!recipient) return;
    setTrustlineBusy(true);
    const id = toast.push({ kind: 'pending', title: 'Add asset trustlines', message: 'Confirm in your wallet…' });
    try {
      const missing = await missingTrustlines(recipient, [usdcAsset(), ustryAsset()]);
      if (missing.length) {
        const r = await addConversionTrustlines(recipient, series.id, missing);
        toast.update(id, { kind: 'success', title: 'Trustlines added', hash: r.hash, message: undefined });
      } else {
        toast.update(id, { kind: 'success', title: 'Trustlines already in place', message: undefined });
      }
      setFailed(false);
      setMessage('USDC and USTRY trustlines are in place.');
    } catch (e) {
      const text = errText(e, 'The trustlines could not be added.');
      toast.update(id, { kind: 'error', title: 'Trustline setup failed', message: text });
      setFailed(true);
      setMessage(text);
    } finally {
      setTrustlineBusy(false);
      setReadinessTick((n) => n + 1);
    }
  };

  /** Everything that could leave the bridged USDC unable to buy is checked before anything is sent. */
  const review = async () => {
    setPhase('checking');
    setFailed(false);
    setMessage('');
    try {
      assertNoOpenUstryJourney(recipient, NETWORK_KEY);
      if (blocked || !ids) throw new Error(blocked ?? 'This series cannot be used across chains.');
      if (amountUnits <= 0n) throw new Error('Enter an amount.');
      if (overLimit) throw new Error(`One buy from another chain is limited to ${MAX_CONVERSION_UNITS.toLocaleString('en-US')} USDC (the Stellar exchange swap cap). Send less, or buy in parts.`);
      const locked = await src.verifyRecipient(recipient);
      const { fee: liveFee, maxFee } = await src.prepare(amountUnits);
      if (liveFee >= amountUnits) throw new Error('This amount is too small to cover Circle’s fee.');
      const acct = await receiveReadiness(locked, CCTP_USDC[env]);
      if (!acct.exists) throw new Error('Your Stellar account is not activated yet. Fund it with XLM first.');
      if (!acct.hasTrustline) throw new Error('Add the USDC and USTRY trustlines to your Stellar wallet first.');
      if (acct.spendableXlm < MIN_XLM) throw new Error(`Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet.`);
      const missing = await missingTrustlines(locked, [usdcAsset(), ustryAsset()]);
      if (missing.length) throw new Error(`Add a ${missing.map((a) => a.code).join(' and ')} trustline to your Stellar wallet first.`);
      const ctx: UstryCtx = { recipient: locked, environment: env, ustry: ids };
      // The market refuses every trade at or after its expiry: leave room for the bridge and the
      // Stellar signatures, measured against the market's own expiry as well as the series'.
      let terms;
      try {
        terms = await defaultUstryDeps.terms(ctx);
      } catch (e) {
        throw new Error(`The series could not be read (${errText(e, 'unknown error')}). Nothing was sent; try again in a moment.`, { cause: e });
      }
      const closes = Math.min(series.expiry, terms.expiry, terms.market?.expiry ?? series.expiry);
      if (closes - Math.floor(Date.now() / 1000) < BRIDGE_MARGIN_SECS[src.mode]) {
        throw new Error('The market closes before a transfer could safely finish. Pay with a Stellar asset instead.');
      }
      const bridged = toStellarUnits(amountUnits - liveFee);
      // The same plan the journey runs once the USDC arrives: series and market open, NAV fresh,
      // a fair swap route inside the NAV bound, cap room, and a market fill.
      const p = await planUstryEntry(defaultUstryDeps, ctx, target, bridged, { nowSecs: Math.floor(Date.now() / 1000) });
      if (p.issue !== null) throw new Error(`${buyIssueText(p.issue, p.detail, word)} Nothing was sent.`);
      if (p.out <= 0n) throw new Error(`The market cannot fill a ${word} buy of this size right now. Nothing was sent; try a smaller amount or again shortly.`);
      setPreview({ key: `${series.id}:${target}:${bridged}:${locked}`, value: { issue: null, usdc: bridged, swapIn: p.swapIn, ustry: p.quote.output, out: p.out } });
      setConfirm({ recipient: locked, maxFee, sendUnits: amountUnits, arrive: bridged, swapIn: p.swapIn, ustry: p.quote.output, payout: p.out });
      setPhase('idle');
    } catch (e) {
      setFailed(true);
      setMessage(errText(e, 'Could not check the buy.'));
      setPhase('idle');
    }
  };

  const start = async (cf: BuyConfirm) => {
    setConfirm(null);
    setFailed(false);
    let journeyFields: ReturnType<typeof ustryJourneyStart>;
    try {
      journeyFields = ustryJourneyStart(series);
    } catch (e) {
      setFailed(true);
      setMessage(errText(e, 'This series cannot be used across chains.'));
      return;
    }
    const toastId = toast.push({ kind: 'pending', title: `Buy ${word} from ${sourceName}`, message: 'Confirm in your wallet…' });
    // Every journey field is fixed BEFORE the burn, so nothing can throw once the USDC is sent.
    const sourceChain = src.source!;
    const journeyPlan: Omit<JourneyStart, 'id'> = {
      ...journeyFields,
      environment: env,
      sourceChainShort: sourceChain.short,
      sourceChainName: sourceChain.name,
      mode: src.mode,
      amount: formatTokenUnits(cf.sendUnits, 6, 6).replaceAll(',', ''),
      amountUnits: cf.sendUnits.toString(),
      maxFeeUnits: cf.maxFee.toString(),
      recipient: cf.recipient,
      target,
      // The reviewed price: without it the 2% price guard would not apply.
      quotedPayout: cf.payout.toString(),
      quotedFor: cf.arrive.toString(),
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
      toast.update(toastId, { kind: 'error', title: 'Buy not started', message: text });
      return;
    }
    if (outcome.kind === 'failedAfterSend') {
      setPhase('idle');
      setFailed(true);
      const text = burnFailedAfterSendText(sourceChain.name, outcome.error);
      setMessage(text);
      toast.update(toastId, { kind: 'error', title: 'Buy needs a check', message: text });
      return;
    }
    const hash = outcome.hash;
    setAmount('');
    setPhase('journey');
    setMessage('Sent. Waiting for Circle, then you sign on Stellar to receive, swap for USTRY and buy.');
    // Sent but not confirmed yet: Circle attests it once it lands; the journey waits for that.
    if (outcome.kind === 'pending') setMessage(burnPendingText(sourceChain.name));
    const j = await advanceJourney(hash);
    setPhase('idle');
    src.refreshBalance();
    onSettled();
    if (j?.stage === 'complete') {
      const left = BigInt(j.ustryLeftUnits ?? '0');
      setFailed(false);
      setMessage(`${side === 'pt'
        ? 'PT bought. It is in your Stellar wallet and redeems for its USTRY at maturity.'
        : 'YT bought. It is in your Stellar wallet, collecting the NAV growth on its face.'}${left > 0n ? ` ${formatTokenUnits(left, 7, 4)} USTRY the buy did not need stays in your wallet.` : ''}`);
      // USDC sent from the source chain, in 7-decimal units. What was bought is the journey's own
      // figure; the reviewed quote only stands in when the journey did not record one.
      const paid = toStellarUnits(cf.sendUnits);
      const got = j.outUnits ? BigInt(j.outUnits) : cf.payout;
      const card = side === 'pt'
        ? ustryBuyPtCard({ paid, paidUnit: 'USDC', pt: got, expiry: series.expiry })
        : ustryBuyYtCard({ paid, paidUnit: 'USDC', yt: got, expiry: series.expiry });
      toast.update(toastId, { kind: 'success', title: `${word} bought`, message: `With USDC from ${j.sourceChainName}.`, hash: j.depositHash ?? undefined, share: card });
      if (j.depositHash) onRecorded?.({ hash: j.depositHash, label: `${word} bought from ${j.sourceChainName}`, time: Date.now(), card });
    } else if (j?.stage === 'kept') {
      const held = ustryHeldAs(j) === 'ustry' ? 'USTRY' : 'USDC';
      setFailed(true);
      setMessage(`The market closed before the buy, so nothing was bought. Your ${held} stays in your Stellar wallet.`);
      toast.update(toastId, { kind: 'error', title: 'Buy stopped', message: `Your ${held} is safe in your Stellar wallet.` });
    } else if (j?.termsIssue) {
      const held = ustryHeldAs(j) === 'ustry' ? 'USTRY' : 'USDC';
      setFailed(true);
      setMessage(`Your USDC arrived, but the buy cannot go ahead as reviewed. Choose what to do in the card below.`);
      toast.update(toastId, { kind: 'error', title: 'Buy needs your decision', message: `Your ${held} is safe in your Stellar wallet.` });
    } else {
      setFailed(true);
      setMessage(`${(j?.error ?? 'Paused.').replace(/^PRICE:/, '')} Your progress is saved: continue from the card below.`);
      toast.update(toastId, { kind: 'error', title: 'Buy paused', message: 'Continue from Markets.' });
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
            : phase === 'journey' ? 'Bridging and buying…'
              : !stellar.onCorrectNetwork ? 'Switch your wallet network'
                : blocked ? 'Not available here'
                  : amountUnits <= 0n ? 'Enter an amount'
                    : overLimit ? `At most ${MAX_CONVERSION_UNITS.toLocaleString('en-US')} USDC per buy`
                      : overBalance ? `Insufficient USDC on ${sourceName}`
                        : needsTrustline ? 'Add the trustlines first'
                          : issue ? (shown?.issue === 'unavailable' ? `Cannot buy ${word} right now` : 'Not available right now')
                            : noFill ? 'The pool cannot fill this size'
                              : `Buy ${word} from ${sourceName}`;
  const disabled = busy || closed || (stellar.isConnected && Boolean(src.address) && (
    !stellar.onCorrectNetwork || Boolean(blocked) || amountUnits <= 0n || overLimit || overBalance || src.feeStatus !== 'ready' ||
    !ready || needsTrustline || Boolean(readinessIssue) || Boolean(issue) || noFill || previewLoading || !plan
  ));

  const out = plan && plan.out > 0n ? plan.out : null;
  const leftUsdc = plan && plan.swapIn < plan.usdc ? plan.usdc - plan.swapIn : 0n;
  const leverage = side === 'yt' && out !== null && plan && plan.swapIn > 0n ? Number(out) / Number(plan.swapIn) : 0;
  const fixedReturn = side === 'pt' && out !== null && plan && factor > 0n ? out - ustryToFace(plan.ustry, factor) : 0n;
  // Days to expiry on the dashboard clock, as the Stellar buy's yield-multiplier line shows them.
  const days = Math.max(0, Math.ceil((series.expiry - nowMs / 1000) / 86400));
  // USDC on the source chain → Circle → USDC on Stellar → the USDC buy route (DEX swap, then the
  // market). A preview only: the journey card below tracks a transfer once it is sent.
  const srcShort = src.source?.short;
  const srcName = src.source?.name;
  const srcSolana = src.isSolana;
  const route = useMemo(
    () =>
      srcShort !== undefined && srcName !== undefined
        ? crossIn(tradeRoute('buy', side, 'usdc'), { short: srcShort, name: srcName, solana: srcSolana }, false)
        : null,
    [srcShort, srcName, srcSolana, side],
  );

  return (
    <div className="space-y-4" data-testid="ustry-crosschain-buy">
      <AmountField
        label={side === 'yt' ? 'You spend (USDC)' : 'You pay (USDC)'}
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
        onMax={src.balance !== null ? () => setAmount(formatTokenUnits(src.balance!, 6, 6).replaceAll(',', '')) : undefined}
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

      {/* Same divider and receive box as the Stellar buy, so switching "Pay with" to another chain
          changes only where the USDC comes from. */}
      <div className="flex justify-center">
        <ArrowDown className="h-4 w-4 text-muted-foreground" aria-hidden />
      </div>

      <div className="rounded-lg border bg-muted/30 p-3 text-sm">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <span>You receive ({word})</span>
          </span>
          <span className="flex items-center gap-2">
            <span className="font-medium tabular-nums" data-testid="crosschain-buy-out">
              {previewLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : out !== null ? `≈ ${formatTokenUnits(out, 7, 4)}` : noFill ? 'no quote' : '—'}
            </span>
          </span>
        </div>

        {leverage > 0 && out !== null && plan && (
          <div className="mt-2.5 space-y-2 text-xs">
            <div className="flex items-center gap-1.5 font-medium text-emerald-500">
              <TrendingUp className="h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>≈ {leverage.toFixed(1)}× notional yield multiplier (0 liquidation risk)</span>
            </div>
            <p className="leading-normal text-muted-foreground">
              Receiving <strong className="text-foreground">≈ {formatTokenUnits(out, 7, 4)} YT</strong>: collects
              100% of the NAV growth on <strong className="text-foreground">${formatTokenUnits(out, 7, 4)}</strong>{' '}
              of USTRY face for {days} days.
            </p>
            <div className="rounded-md border border-primary/20 bg-primary/5 p-2 text-foreground">
              <div className="flex items-center justify-between font-medium">
                <span>Expected cost:</span>
                <span className="font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                  ≈ {formatTokenUnits(plan.swapIn, 7, 4)} USDC
                </span>
              </div>
              <p className="mt-1 text-[11px] leading-tight text-muted-foreground">
                Any USTRY the buy does not use stays in your Stellar wallet as USTRY.
              </p>
            </div>
          </div>
        )}

        {fixedReturn > 0n && (
          <p className="mt-2 text-xs text-muted-foreground">
            ≈ ${formatTokenUnits(fixedReturn, 7, 4)} of fixed return at the series&apos; high-water NAV, locked in
            now and paid in USTRY at maturity.
          </p>
        )}

        {!recipient && amountUnits > 0n && (
          <p className="mt-2 text-xs text-muted-foreground">Connect your Stellar wallet to see what this buys.</p>
        )}

        {side === 'yt' && out !== null && leftUsdc > 0n && plan && (
          <p className="mt-2 text-xs text-amber-600 dark:text-amber-500" data-testid="yt-depth-note">
            The pool can only sell ≈ {formatTokenUnits(out, 7, 4)} YT right now. Only ≈ {formatTokenUnits(plan.swapIn, 7, 4)} USDC
            is swapped and spent; the other ≈ {formatTokenUnits(leftUsdc, 7, 4)} USDC stays in your Stellar wallet. Send less to avoid bridging it.
          </p>
        )}

        {noFill && (
          <p className="mt-2 text-xs text-muted-foreground">
            The pool cannot fill that size right now. Try a smaller amount — this is a liquidity
            limit, not a problem with your position.
          </p>
        )}
      </div>

      {route && (
        <FundRoute route={route} progress={IDLE} preview={expected > 0n && !overLimit && !overBalance && !blocked} />
      )}

      <div className="space-y-1.5 well rounded-lg p-3 text-[12.5px]">
        <div className="flex justify-between" data-testid="arrives-row">
          <span className="flex items-center gap-1 text-muted-foreground">
            Arrives on Stellar
            <InfoTooltip size={11} content="The USDC that reaches your Stellar wallet after Circle’s fee. The journey only ever uses this USDC, never other funds in your wallet." />
          </span>
          <span>{expected > 0n ? `${formatTokenUnits(expected, 7, 4)} USDC` : '—'}</span>
        </div>
        <div className="flex justify-between gap-3" data-testid="swap-row">
          <span className="flex items-center gap-1 text-muted-foreground">
            Swapped for USTRY
            <InfoTooltip size={11} content="On the Stellar exchange, with a minimum output and a bound against the USTRY NAV: a swap priced too far from the NAV is refused, and nothing is bought." />
          </span>
          <span className="text-right">{plan ? `${formatTokenUnits(plan.swapIn, 7, 4)} USDC → ≈ ${formatTokenUnits(plan.ustry, 7, 4)} USTRY` : '—'}</span>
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
              {(['fast', 'standard'] as const).map((mo) => (
                <button key={mo} type="button" disabled={busy} aria-pressed={src.mode === mo} onClick={() => src.setMode(mo)}
                  className={cn('flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px]', src.mode === mo ? 'border-brand/50 bg-brand/10 text-brand-text' : 'border-border text-muted-foreground')}>
                  {mo === 'fast' ? <Zap size={11} /> : <CircleGauge size={11} />}
                  {mo === 'fast' ? 'Seconds' : standardWait(src.source?.short)}
                </button>
              ))}
            </span>
          ) : <span>{arrivalLabel(src.source?.short, src.mode)}</span>}
        </div>
        <div className="flex justify-between gap-3">
          <span className="flex items-center gap-1 text-muted-foreground">
            Price guard
            <InfoTooltip size={11} content="If the market price is more than 2% worse when your USDC arrives than when you confirmed, nothing is bought: the journey stops and you choose to buy at the new price or keep the funds in your Stellar wallet." />
          </span>
          <span>Stops if 2% worse</span>
        </div>
        <div className="flex justify-between gap-3">
          <span className="text-muted-foreground">You sign</span>
          <span className="text-right">
            {src.isSolana ? 'Send' : 'Approve + send'} on {sourceName}, then receive + swap + buy on Stellar
          </span>
        </div>
      </div>

      {blocked && <Notice tone="error">{blocked}</Notice>}
      {overLimit && !blocked && (
        <Notice tone="error">
          One buy from another chain is limited to {MAX_CONVERSION_UNITS.toLocaleString('en-US')} USDC, the most one Stellar exchange swap takes. Send less, or buy in parts.
        </Notice>
      )}
      {issue && <Notice tone="error">{issue}</Notice>}
      {readinessIssue && !closed && <Notice tone="error">{readinessIssue}</Notice>}
      {src.feeStatus === 'error' && <Notice tone="error">{src.feeError} Buys from other chains pause until Circle&apos;s fee can be read.</Notice>}
      {needsTrustline && (
        <div className="space-y-2">
          <Notice tone="muted">
            Your Stellar wallet needs {ready?.missing?.join(' and ')} trustline{(ready?.missing?.length ?? 0) > 1 ? 's' : ''} once: USDC to receive it from {sourceName}, USTRY for the swap before the buy.
          </Notice>
          <Button size="sm" variant="outline" className="w-full" disabled={trustlineBusy} onClick={() => void addTrustlines()}>
            {trustlineBusy && <Loader2 size={13} className="mr-1.5 animate-spin" />}
            Add {ready?.missing?.join(' + ')} trustline{(ready?.missing?.length ?? 0) > 1 ? 's' : ''}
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
          <DialogPrimitive.Content className="app-shell fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-xl" data-testid="ustry-buy-confirm">
            <div className="flex items-start justify-between gap-3">
              <div>
                <DialogPrimitive.Title className="text-base font-semibold">Buy {word} from {sourceName}</DialogPrimitive.Title>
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
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Arrives on Stellar</span><b>≈ {formatTokenUnits(confirm.arrive, 7, 4)} USDC</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Swapped for USTRY</span><b>≈ {formatTokenUnits(confirm.swapIn, 7, 4)} USDC → {formatTokenUnits(confirm.ustry, 7, 4)} USTRY</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You receive</span><b>≈ {formatTokenUnits(confirm.payout, 7, 4)} {word}</b></div>
                  {confirm.swapIn < confirm.arrive && (
                    <div className="flex justify-between gap-4"><span className="text-muted-foreground">Stays in your Stellar wallet</span><b>≈ {formatTokenUnits(confirm.arrive - confirm.swapIn, 7, 4)} USDC (the pool cannot fill more now)</b></div>
                  )}
                </div>
                <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
                  On Stellar the USDC is swapped for USTRY on the exchange (bounded by the USTRY NAV), then the USTRY buys {word} on
                  the market at no less than 99% of the live quote.{side === 'yt' ? ' Any USTRY the buy does not use stays in your Stellar wallet as USTRY.' : ''}{' '}
                  If the price is more than 2% worse when your USDC arrives, or the market closes or pauses first, nothing is bought:
                  the funds wait in your Stellar wallet for your decision.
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

// ── Sell PT or YT and receive USDC on another chain ───────────────────────────────────────────────

type SellReview = {
  /** PT or YT sold, 7-decimal. */
  amount: bigint;
  /** USTRY the sale pays on Stellar. */
  ustry: bigint;
  /** USDC that USTRY swaps into on Stellar. */
  usdc: bigint;
  burn: bigint;
  fee: bigint;
  /** USDC minted on the destination chain, 6-decimal. */
  arrives: bigint;
  /** Set when the swap is bounded by a NAV older than the series' freshness limit (seconds). */
  navStaleSecs?: number;
};

/**
 * Sell `amount` of PT or YT and send the proceeds as USDC to the user's own wallet on `chainId`.
 * Rendered by the trade panel in place of its Sell button when the user picks another chain.
 */
export const UstrySellToChain = ({
  chainId,
  side,
  amount,
  disabled,
  series,
  onStarted,
  onSettled,
}: {
  chainId: number;
  side: 'pt' | 'yt';
  /** PT or YT to sell, 7-decimal. */
  amount: bigint;
  disabled: boolean;
  series: SeriesConfig;
  onStarted: () => void;
  /** Called once the journey stops or finishes, so the dashboard can re-read balances. */
  onSettled: () => void;
}) => {
  const stellar = useWallet();
  const toast = useToast();
  const src = useCctpSource(chainId);
  const handle: EvmHandle | null = src.address && src.evmProvider ? { address: src.address, provider: src.evmProvider, activate: src.activate } : null;
  const chain = withdrawChains().find((s) => s.chainId === chainId);
  const cross = useMemo(() => ustryCrossChainContracts(series), [series]);
  const ids = cross.ids;
  const word = side === 'pt' ? 'PT' : 'YT';
  const [checking, setChecking] = useState(false);
  const [review, setReview] = useState<SellReview | null>(null);
  const [problem, setProblem] = useState('');

  const connect = () => {
    setProblem('');
    void src.connect().catch((e) => setProblem(errText(e, 'Could not connect.')));
  };

  /** Everything that could strand the funds is checked before the first signature. */
  const check = async () => {
    if (!stellar.address || !handle || !chain) return;
    setChecking(true);
    setProblem('');
    try {
      assertNoOpenUstryJourney(stellar.address, NETWORK_KEY);
      if (!ids) throw new Error(cross.reason ?? 'This series cannot be used across chains.');
      if (amount <= 0n) throw new Error(`Enter the ${word} you want to sell.`);
      if (Math.floor(Date.now() / 1000) >= series.expiry) {
        throw new Error(side === 'yt'
          ? 'This series has matured, so YT can no longer be sold. Its earned yield stays claimable on Stellar.'
          : 'This series has matured, so the market is closed. Redeem your PT in Deposit instead.');
      }
      const ready = await receiveReadiness(stellar.address, CCTP_USDC[NETWORK_KEY]);
      if (!ready.exists) throw new Error('Your Stellar account is not activated.');
      if (ready.spendableXlm < MIN_XLM) throw new Error(`Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet for the Stellar signatures.`);
      const ctx: UstryCtx = { recipient: stellar.address, environment: NETWORK_KEY, ustry: ids };
      const held = await readContract<bigint>(side === 'pt' ? ids.pt : ids.yt, 'balance', [addr(stellar.address)]);
      if (BigInt(held) < amount) throw new Error(`Your Stellar wallet holds less ${word} than that.`);
      let terms;
      try {
        terms = await defaultUstryDeps.terms(ctx);
      } catch (e) {
        throw new Error(`The series could not be read (${errText(e, 'unknown error')}). Try again in a moment.`, { cause: e });
      }
      const m = terms.market;
      if (!m) throw new Error('The market could not be read. Try again in a moment.');
      if (Math.floor(Date.now() / 1000) >= m.expiry) throw new Error('The market has closed for this series.');
      if (m.paused) throw new Error(`Trading is paused right now. Your ${word} stays in your wallet; try again later.`);
      if (!m.custodyOk) throw new Error(`Trading is frozen: the pool holds less than its reserves (likely an issuer clawback). Your ${word} stays in your wallet.`);
      // A YT sale recombines at the series, which pays nothing while its custody is short.
      if (side === 'yt' && terms.frozen) throw new Error('The series is frozen: it holds less USTRY than it owes (likely an issuer clawback), so YT cannot be sold until that is restored.');
      const ustry = await defaultUstryDeps.sellOut(ctx, side === 'pt' ? 'sell_pt' : 'sell_yt', amount);
      if (ustry <= 0n) throw new Error(`The market cannot buy this ${word} right now. Try a smaller amount or again shortly.`);
      // The whole way out, before anything moves: trustlines, a fair NAV-bounded swap under the
      // swap cap, and Circle's per-transfer limit.
      const max = await maxBurnPerMessage(NETWORK_KEY);
      const out = await checkUstryExitSwap(defaultUstryDeps, ctx, ustry, max);
      if (out.issue !== null) throw new Error(out.issue);
      let navStaleSecs: number | undefined;
      try {
        const q = await defaultUstryDeps.quoteSwap(ctx, 'sell', ustry, await defaultUstryDeps.nav(ctx).catch(() => null));
        navStaleSecs = q.navStaleSecs;
      } catch {
        navStaleSecs = undefined;
      }
      const burn = burnableUnits(out.usdcOut);
      if (burn <= 0n) throw new Error('This amount is too small to send.');
      const { fee } = stellarBurnFee(burn, await fetchStellarSourceFeeBps(getCctpConfig(NETWORK_KEY), chain.domain));
      const arrives = (burn - fee) / 10n;
      if (arrives < MIN_CROSS_OUT_UNITS) throw new Error(TOO_SMALL_TO_SEND);
      setReview({ amount, ustry, usdc: out.usdcOut, burn, fee, arrives, navStaleSecs });
    } catch (e) {
      setProblem(errText(e, 'Could not check the sale.'));
    } finally {
      setChecking(false);
    }
  };

  const start = async () => {
    if (!review || !stellar.address || !handle || !chain) return;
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
      expectedPayout: review.usdc.toString(),
      destChainId: chain.chainId,
      destChainName: chain.name,
      destShort: chain.short,
      destDomain: chain.domain,
      destRpcUrl: chain.rpcUrl,
      destExplorer: chain.explorer,
      destNativeSymbol: chain.nativeSymbol,
      destAddress: handle.address,
      source: side === 'pt' ? 'ustrySellPt' : 'ustrySellYt',
      ptOutUnits: review.amount.toString(),
      // The reviewed sale: `ptQuoteUnits` USTRY for `ptQuoteFor` PT / YT. 2% worse pauses.
      ptQuoteUnits: review.ustry.toString(),
      ptQuoteFor: review.amount.toString(),
    }, Date.now());
    withdrawStore.add(j);
    onStarted();
    const toastId = toast.push({ kind: 'pending', title: `Sell ${word} to ${chain.name}`, message: 'Confirm each step in your wallets…' });
    const done = await advanceWithdrawal(j.id, { evm: handle });
    onSettled();
    if (done?.stage === 'complete' && done.cancelled) toast.update(toastId, { kind: 'error', title: 'Sale cancelled', message: `Your ${word} stays in your Stellar wallet.` });
    else if (done?.stage === 'complete' && done.keptUstry) toast.update(toastId, { kind: 'error', title: 'Sale kept on Stellar', message: 'Your USTRY stays in your Stellar wallet.' });
    else if (done?.stage === 'complete') toast.update(toastId, { kind: 'success', title: `USDC received on ${chain.name}`, message: `Your ${word} was sold and sent.` });
    else toast.update(toastId, { kind: 'error', title: 'Sale paused', message: done?.error?.replace(/^(PT_PRICE|PT_KEEP|USTRY_SWAP):/, '') ?? 'Continue it from the card below.' });
  };

  return (
    <div className="space-y-2" data-testid="ustry-crosschain-sell">
      {!src.address ? (
        <Button className="h-11 w-full gap-1.5" variant="outline" onClick={connect} disabled={disabled || checking} data-testid="connect-dest-wallet">
          <Wallet size={15} /> Connect your {chain?.name ?? ''} wallet
        </Button>
      ) : (
        <Button className="h-11 w-full" disabled={disabled || checking || amount <= 0n || !ids} onClick={() => void check()}>
          {checking ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden /> : null}
          Sell {word} to {chain?.name}
        </Button>
      )}
      {!ids && cross.reason && <p className="text-xs text-ember-text">{cross.reason}</p>}
      {problem && <p className="text-xs text-ember-text">{problem}</p>}

      <DialogPrimitive.Root open={Boolean(review)} onOpenChange={(o) => { if (!o) setReview(null); }}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" />
          <DialogPrimitive.Content className="app-shell fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-xl" data-testid="ustry-sell-confirm">
            <div className="flex items-start justify-between gap-3">
              <div>
                <DialogPrimitive.Title className="text-base font-semibold">Sell {word} to {chain?.name}</DialogPrimitive.Title>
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
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You sell</span><b>{formatTokenUnits(review.amount, 7, 4)} {word}</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Paid on Stellar</span><b>≈ {formatTokenUnits(review.ustry, 7, 4)} USTRY</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Swapped for USDC</span><b>≈ {formatTokenUnits(review.usdc, 7, 4)} USDC</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Circle fee</span><b>{formatTokenUnits(review.fee, 7, 4)} USDC</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You receive on {chain?.name}</span><b>≈ {formatTokenUnits(review.arrives, 6, 6)} USDC</b></div>
                </div>
                {review.navStaleSecs !== undefined && (
                  <p className="mt-3 text-[11px] leading-relaxed text-amber-600 dark:text-amber-500">
                    The USTRY NAV feed is behind, so the swap is bounded by the last published NAV. A sale never waits on the feed.
                  </p>
                )}
                <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
                  You sign on Stellar to sell, swap the USTRY for USDC on the exchange (bounded by the USTRY NAV), approve and send,
                  then once on {chain?.name} to receive (it needs a little {chain?.nativeSymbol} for the network fee). Each Stellar step
                  has a floor at most 1% under its quote, and if the sale would pay more than 2% less USTRY than shown here, it pauses
                  for your decision. If the swap cannot go through, the USTRY waits in your Stellar wallet and you can keep it.
                  {side === 'yt' ? ' Selling YT does not pay out the yield it has already earned: that stays claimable on Stellar (Yield).' : ''} Until it is
                  sent, everything stays in your Stellar wallet.
                </p>
                <div className="mt-4 flex gap-2">
                  <Button variant="outline" className="flex-1" onClick={() => setReview(null)}>Cancel</Button>
                  <Button className="flex-1" onClick={() => void start()}>Confirm & sell</Button>
                </div>
              </>
            )}
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </div>
  );
};
