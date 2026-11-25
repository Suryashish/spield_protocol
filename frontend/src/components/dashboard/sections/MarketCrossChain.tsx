import { useEffect, useMemo, useState } from 'react';
import { Dialog as DialogPrimitive, Select as SelectPrimitive } from 'radix-ui';
import {
  AlertTriangle,
  ArrowDown,
  Check,
  ChevronDown,
  CircleGauge,
  Layers,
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
import { useSeries } from '@/context/SeriesContext';
import { useProtocol } from '@/context/ProtocolContext';
import { useToast } from '@/context/ToastContext';
import { formatTokenUnits, getCctpConfig, parseUsdcUnits } from '@/lib/cctp';
import { NETWORK_KEY } from '@/lib/config';
import { shortenAddress } from '@/lib/stellar';
import { cn } from '@/lib/utils';
import { useCctpSource } from '@/lib/useCctpSource';
import {
  addAssetTrustline,
  quoteStrictSend,
  receiveReadiness,
  setupSrPtTrustline,
  type ReceiveReadiness,
} from '@/lib/horizon';
import { addr, i128, readContract } from '@/lib/soroban';
import {
  BRIDGE_MARGIN_SECS,
  CCTP_USDC,
  TERMS_ISSUE_TEXT,
  cctpUsdcContract,
  conversionFor,
  createJourney,
  journeyStore,
  srTermsIssue,
  swapFloor,
  toStellarUnits,
  type TermsIssue,
  ytWrapAmount,
  type JourneyStart,
} from '@/lib/bridgeJourney';
import { advanceJourney, readSrTerms, solveYtFaceOnMarket } from '@/lib/bridgeJourneyRunner';
import { burnableUnits, fetchStellarSourceFeeBps, maxBurnPerMessage, stellarBurnFee } from '@/lib/stellarCctp';
import { createWithdrawal, withdrawChains, withdrawConversionFor, withdrawStore } from '@/lib/withdrawJourney';
import { advanceWithdrawal, type EvmHandle } from '@/lib/withdrawJourneyRunner';
import { blendTradeRoute } from '@/lib/blend-route';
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
import AmountField from './AmountField';
import { NetworkIcon } from './networkIcons';
import FundRoute from '../ustry/FundRoute';

/**
 * The Markets trade panel's cross-chain halves, on the same engines as the Fixed Vault, the SR
 * Wrapper and Liquidity:
 *  - `CrossChainBuy`: pay for PT or YT with USDC on another chain. Circle CCTP brings the USDC to
 *    the user's own Stellar wallet, then the journey buys: PT through the router in one
 *    transaction, YT by wrapping into SR and buying on the market (unspent SR is refunded).
 *  - `SellToChain`: sell PT (router, for USDC) or YT (market, for SR, then unwrapped) and receive
 *    the USDC on the user's own wallet on another chain.
 *
 * Both stop for the user's decision when the market price moves more than 2% against what they
 * reviewed, and every stop leaves the funds in the user's own Stellar wallet.
 */

const MIN_XLM = MIN_STELLAR_XLM;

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

/** A contract's pause switch: true / false, or null when it cannot be read (never "not paused"). */
const readPaused = (contract: string): Promise<boolean | null> =>
  readContract(contract, 'is_paused', []).then((v) => v === true).catch(() => null);

/** `CODE:ISSUER` as recorded for the series' PT, or null when malformed. */
const parseAsset = (pair: string | undefined): { code: string; issuer: string } | null => {
  const [code, issuer] = (pair ?? '').split(':');
  return code && issuer ? { code, issuer } : null;
};

export type MarketSide = 'pt' | 'yt';

// ── Pay with: USDC on Stellar, SR, or USDC on another chain ──────────────────────────────────────

/** What a buy is paid with: USDC or SR in the Stellar wallet, or USDC on another chain (its id). */
export type MarketPay = 'usdc' | 'sr' | number;

/**
 * The trade field's token chip, as one choice of what to pay with: the two Stellar assets the
 * panel always offered, then USDC on every chain Circle can bring it from.
 */
export const MarketPayPicker = ({
  value,
  onChange,
  balances,
  disabled,
  direction = 'pay',
}: {
  value: MarketPay;
  onChange: (next: MarketPay) => void;
  /** Stellar wallet balances, 7-decimal; null hides a figure. */
  balances?: { usdc: bigint | null; sr: bigint | null };
  disabled?: boolean;
  /**
   * `pay`: what a buy is paid with (chains Circle can bring USDC from). `receive`: what a sale pays
   * out in (chains Circle can send USDC to from Stellar — EVM only).
   */
  direction?: 'pay' | 'receive';
}) => {
  const receive = direction === 'receive';
  // Pay: the same chains as every other "pay with USDC on…" picker (on testnet Circle only offers
  // Fast). Receive: the chains a Stellar burn can be minted on.
  const sources = useMemo(() => {
    if (receive) return withdrawChains();
    const all = getCctpConfig(NETWORK_KEY).sources;
    return NETWORK_KEY === 'testnet' ? all.filter((s) => s.fast) : all;
  }, [receive]);
  const current = typeof value === 'number' ? sources.find((s) => s.chainId === value) : null;
  const options: { id: string; name: string; note: string; icon: React.ReactNode; balance: bigint | null }[] = [
    { id: 'usdc', name: 'USDC · Stellar', note: receive ? 'Into your Stellar wallet' : 'Wrapped into SR for you', icon: <NetworkIcon chainSymbol="SRB" size={22} />, balance: balances?.usdc ?? null },
    {
      id: 'sr',
      name: 'SR',
      note: receive ? 'Straight from the market, one signature' : 'Straight to the market, one signature',
      icon: (
        <span aria-hidden="true" className="grid size-[22px] shrink-0 place-items-center rounded-full border border-brand/30 bg-brand/10 text-brand-text">
          <Layers size={12} strokeWidth={2} />
        </span>
      ),
      balance: balances?.sr ?? null,
    },
    ...sources.map((s) => ({
      id: String(s.chainId),
      name: `USDC · ${s.name}`,
      note: receive ? 'Sent to your wallet there by Circle' : 'Bridged in for you by Circle',
      icon: <NetworkIcon chainSymbol={s.short} size={22} />,
      balance: null,
    })),
  ];
  return (
    <SelectPrimitive.Root
      value={String(value)}
      onValueChange={(v) => onChange(v === 'usdc' || v === 'sr' ? v : Number(v))}
      disabled={disabled}
    >
      <SelectPrimitive.Trigger
        aria-label={receive ? 'Receive in' : 'Pay with'}
        data-testid={receive ? 'market-receive-picker' : 'market-pay-picker'}
        className="token-chip cursor-pointer gap-1.5 pr-2.5 pl-2 transition-colors duration-200 outline-none hover:border-line-strong focus-visible:border-brand/55 focus-visible:ring-3 focus-visible:ring-brand/15 disabled:cursor-not-allowed disabled:opacity-60 data-[state=open]:border-brand/50"
      >
        {value === 'sr' ? (
          <span aria-hidden="true" className="grid size-[18px] shrink-0 place-items-center rounded-full border border-brand/30 bg-brand/10 text-brand-text">
            <Layers size={10} strokeWidth={2} />
          </span>
        ) : (
          <NetworkIcon chainSymbol={current?.short ?? 'SRB'} size={18} />
        )}
        <span>{value === 'sr' ? 'SR' : 'USDC'}</span>
        <ChevronDown size={13} className="text-subtle" />
      </SelectPrimitive.Trigger>
      <SelectContent position="popper" align="end" sideOffset={6} className="max-h-80 w-64">
        {options.map((o) => (
          <SelectPrimitive.Item
            key={o.id}
            value={o.id}
            className="relative flex cursor-pointer items-center gap-2.5 rounded-lg py-2 pr-8 pl-2 outline-hidden select-none data-highlighted:bg-accent"
          >
            {o.icon}
            <span className="min-w-0 flex-1">
              <span className="flex items-baseline justify-between gap-2">
                <SelectPrimitive.ItemText>
                  <span className="text-[13px] font-medium">{o.name}</span>
                </SelectPrimitive.ItemText>
                {o.balance !== null && (
                  <span className="num truncate text-[11px] text-muted-foreground">{formatTokenUnits(o.balance, 7, 2)}</span>
                )}
              </span>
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

// ── Buy PT or YT with USDC from another chain ─────────────────────────────────────────────────────

/** The live preview for what is expected to arrive: PT (buyPt) or YT face (buyYt), and SR's terms. */
/** `used`: the USDC actually spent (a thin pool can cap a YT buy below the amount sent). */
type BuyPreview = { out: bigint; issue: TermsIssue | null; used?: bigint };

/** For a YT buy: the USDC the fillable face actually needs, as the journey will size its wrap. */
const ytUsed = async (market: string, arrive: bigint, srPreview: bigint, face: bigint): Promise<bigint> => {
  if (face <= 0n) return arrive;
  const cost = toBig(await readContract(market, 'quote_buy_yt', [i128(face)]).catch(() => 0n));
  return ytWrapAmount(arrive, srPreview, cost);
};

type BuyConfirm = {
  recipient: string;
  maxFee: bigint;
  sendUnits: bigint;
  /** Stellar USDC expected to arrive and be spent (after Circle's fee and, on testnet, the conversion). */
  arrive: bigint;
  /** PT (buyPt) or YT face (buyYt) that USDC buys now. */
  payout: bigint;
  /** USDC actually spent; the rest of `arrive` stays in the Stellar wallet (thin-pool YT buys). */
  used: bigint;
};

export const CrossChainBuy = ({
  chainId,
  side,
  picker,
}: {
  chainId: number;
  side: MarketSide;
  picker: React.ReactNode;
}) => {
  const src = useCctpSource(chainId);
  const stellar = useWallet();
  const { activeSeries } = useSeries();
  const { trustlines, trustlinesKnown, refresh: refreshProtocol } = useProtocol();
  const toast = useToast();
  const [nowSecs] = useState(() => Math.floor(Date.now() / 1000));

  const [amount, setAmount] = useState('');
  const [preview, setPreview] = useState<BuyPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [readiness, setReadiness] = useState<ReceiveReadiness | null>(null);
  const [readinessTick, setReadinessTick] = useState(0);
  const [vaultTrust, setVaultTrust] = useState<boolean | null>(null);
  const [swapOut, setSwapOut] = useState<bigint | null>(null);
  const [phase, setPhase] = useState<'idle' | 'checking' | 'approving' | 'burning' | 'journey'>('idle');
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState<BuyConfirm | null>(null);
  const [trustlineBusy, setTrustlineBusy] = useState(false);

  const env = src.environment;
  const c = activeSeries.contracts;
  const seriesUsdc = c?.usdc;
  const cSr = c?.sr;
  const cRouter = c?.router;
  const cMarket = c?.market;
  const word = side === 'pt' ? 'PT' : 'YT';
  const recipient = stellar.address ?? '';
  const amountUnits = useMemo(() => parseUsdcUnits(amount), [amount]);
  const { fee } = src.feeFor(amountUnits);
  const expected = toStellarUnits(amountUnits > fee ? amountUnits - fee : 0n);
  const conversion = useMemo(() => (seriesUsdc ? conversionFor(env, seriesUsdc) : undefined), [env, seriesUsdc]);
  const blocked = !c?.market || !c?.router || !c?.pt || !c?.yieldEngine || !c?.sr
    ? 'This series has no market to buy from.'
    : conversion === undefined
      ? 'This market takes a different USDC from the one Circle delivers, so bridged USDC could not buy here.'
      : nowSecs >= activeSeries.expiry
        ? 'This series has matured, so its market is closed.'
        : activeSeries.expiry - nowSecs < BRIDGE_MARGIN_SECS[src.mode]
          ? 'The market closes before a transfer could safely finish. Buy with USDC on Stellar instead.'
          : null;
  /** What reaches the market, in the series' USDC: null while the testnet conversion is quoted. */
  const arrive = conversion ? swapOut : expected;
  const swapUnfair = Boolean(conversion) && swapOut !== null && expected > 0n && swapOut < swapFloor(expected);
  const overBalance = src.balance !== null && amountUnits > src.balance;
  const needsTrustline = readiness?.exists === true && (!readiness.hasTrustline || (Boolean(conversion) && vaultTrust === false));
  // PT is a classic asset: the wallet must trust it before the router can deliver any. YT is a
  // contract token and needs nothing.
  const needsPt = side === 'pt' && stellar.isConnected && stellar.onCorrectNetwork && trustlinesKnown && !trustlines.ready;
  const readinessIssue = !readiness
    ? null
    : !readiness.exists
      ? 'Your Stellar account is not activated yet. Fund it with XLM first.'
      : readiness.spendableXlm < MIN_XLM
        ? `Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet for the Stellar signatures.`
        : null;
  const issue = preview?.issue ?? null;
  const noFill = preview !== null && !issue && preview.out <= 0n;
  const busy = phase !== 'idle';
  const sourceName = src.source?.name ?? 'the source chain';
  // "How your funds move": USDC on the source chain, Circle CCTP to the Stellar wallet (and the
  // testnet conversion), then the same Stellar buy as the panel's own (PT: one router signature;
  // YT: wrap, then buy). A preview only: the journey card tracks the steps once it runs.
  const sourceShort = src.source?.short;
  const sourceChainName = src.source?.name;
  const sourceSolana = src.isSolana;
  const convert = Boolean(conversion);
  const route = useMemo(
    () => (sourceShort && sourceChainName
      ? crossIn(blendTradeRoute('buy', side, 'usdc'), { short: sourceShort, name: sourceChainName, solana: sourceSolana }, convert)
      : null),
    [sourceShort, sourceChainName, sourceSolana, side, convert],
  );

  useEffect(() => {
    if (!conversion || expected <= 0n) {
      queueMicrotask(() => setSwapOut(null));
      return;
    }
    let active = true;
    const t = window.setTimeout(() => {
      void quoteStrictSend(conversion.from, conversion.to, expected)
        .then((r) => { if (active) setSwapOut(r?.output ?? 0n); })
        .catch(() => { if (active) setSwapOut(0n); });
    }, 300);
    return () => { active = false; window.clearTimeout(t); };
  }, [conversion, expected]);

  // What the arriving USDC buys right now: SR's own terms first (both routes wrap), then the PT
  // the router quotes, or the YT face the SR buys on the market.
  useEffect(() => {
    if (!cSr || !cRouter || !cMarket || arrive === null || arrive <= 0n) {
      queueMicrotask(() => { setPreview(null); setPreviewLoading(false); });
      return;
    }
    let active = true;
    queueMicrotask(() => { if (active) setPreviewLoading(true); });
    const t = window.setTimeout(() => {
      void (async () => {
        let next: BuyPreview;
        try {
          const terms = await readSrTerms(cSr, arrive);
          const srIssue = srTermsIssue(terms, arrive);
          if (srIssue || !terms) next = { out: 0n, issue: srIssue ?? 'unavailable' };
          else if (side === 'pt') next = { out: toBig(await readContract(cRouter, 'quote_buy_pt_with_usdc', [i128(arrive)]).catch(() => 0n)), issue: null };
          else {
            const face = await solveYtFaceOnMarket(cMarket, terms.previewShares);
            next = { out: face, issue: null, used: await ytUsed(cMarket, arrive, terms.previewShares, face) };
          }
        } catch {
          next = { out: 0n, issue: 'unavailable' };
        }
        if (!active) return;
        setPreview(next);
        setPreviewLoading(false);
      })();
    }, 400);
    return () => { active = false; window.clearTimeout(t); };
  }, [cSr, cRouter, cMarket, side, arrive]);

  useEffect(() => {
    if (!recipient) {
      queueMicrotask(() => setReadiness(null));
      return;
    }
    let active = true;
    void receiveReadiness(recipient, CCTP_USDC[env])
      .then((r) => { if (active) setReadiness(r); })
      .catch(() => { if (active) setReadiness(null); });
    if (conversion) {
      void receiveReadiness(recipient, conversion.to)
        .then((r) => { if (active) setVaultTrust(r.hasTrustline); })
        .catch(() => { if (active) setVaultTrust(null); });
    }
    return () => { active = false; };
  }, [recipient, env, readinessTick, conversion]);

  const addTrustline = async () => {
    setTrustlineBusy(true);
    try {
      if (readiness && !readiness.hasTrustline) await addAssetTrustline(recipient, CCTP_USDC[env]);
      if (conversion && vaultTrust === false) await addAssetTrustline(recipient, conversion.to);
      setFailed(false);
      setMessage('USDC trustline added.');
    } catch (e) {
      setFailed(true);
      setMessage(e instanceof Error ? e.message : 'The trustline could not be added.');
    } finally {
      setTrustlineBusy(false);
      setReadinessTick((n) => n + 1);
    }
  };

  const enablePt = async () => {
    setTrustlineBusy(true);
    try {
      await setupSrPtTrustline(recipient);
      setFailed(false);
      setMessage('PT enabled in your Stellar wallet.');
    } catch (e) {
      setFailed(true);
      setMessage(e instanceof Error ? e.message : 'PT could not be enabled.');
    } finally {
      setTrustlineBusy(false);
      void refreshProtocol();
    }
  };

  /** Everything that could leave the bridged USDC unable to buy is checked before anything is sent. */
  const review = async () => {
    setPhase('checking');
    setFailed(false);
    setMessage('');
    try {
      if (blocked || !c) throw new Error(blocked ?? 'This series has no market to buy from.');
      if (amountUnits <= 0n) throw new Error('Enter an amount.');
      const locked = await src.verifyRecipient(recipient);
      const { fee: liveFee, maxFee } = await src.prepare(amountUnits);
      if (liveFee >= amountUnits) throw new Error('This amount is too small to cover Circle’s fee.');
      const ready = await receiveReadiness(locked, CCTP_USDC[env]);
      setReadiness(ready);
      if (!ready.exists) throw new Error('Your Stellar account is not activated yet. Fund it with XLM first.');
      if (!ready.hasTrustline) throw new Error('Add the USDC trustline to your Stellar wallet first.');
      if (ready.spendableXlm < MIN_XLM) throw new Error(`Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet.`);
      if (side === 'pt') {
        const ptAsset = parseAsset(c.ptAsset);
        if (!ptAsset) throw new Error('This series’ PT could not be identified.');
        const ptReady = await receiveReadiness(locked, ptAsset);
        if (!ptReady.hasTrustline) throw new Error('Enable PT in your Stellar wallet first, so it can receive the PT you buy.');
      }
      // The market refuses every trade at or after its expiry: leave room for the bridge and the
      // Stellar signatures, measured against the market's own expiry as well as the series'.
      const [marketExpiry, marketPaused] = await Promise.all([
        readContract(c.market, 'expiry', []).then((v) => Number(toBig(v))).catch(() => activeSeries.expiry),
        readPaused(c.market),
      ]);
      const closes = Math.min(activeSeries.expiry, marketExpiry);
      if (closes - Math.floor(Date.now() / 1000) < BRIDGE_MARGIN_SECS[src.mode]) {
        throw new Error('The market closes before a transfer could safely finish. Buy with USDC on Stellar instead.');
      }
      if (marketPaused === null) throw new Error('The market could not be read. Try again in a moment.');
      if (marketPaused) throw new Error('Trading is paused on this market right now. Nothing was sent.');
      const bridged = toStellarUnits(amountUnits - liveFee);
      let exp = bridged;
      if (conversion) {
        const trusts = await receiveReadiness(locked, conversion.to);
        setVaultTrust(trusts.hasTrustline);
        if (!trusts.hasTrustline) throw new Error('Add the USDC trustline to your Stellar wallet first.');
        const route = await quoteStrictSend(conversion.from, conversion.to, bridged);
        if (!route || route.output < swapFloor(bridged)) throw new Error('The Stellar exchange cannot convert this at a fair price right now. Nothing was sent; try a smaller amount or again shortly.');
        exp = route.output;
      }
      // Both routes wrap the USDC into SR (the router inside its one transaction), so SR's pause
      // switch and deposit cap apply to both.
      const terms = await readSrTerms(c.sr, exp);
      const srIssue = srTermsIssue(terms, bridged);
      if (!terms || srIssue === 'unavailable') throw new Error('SR could not be read. Try again in a moment.');
      if (srIssue) throw new Error(TERMS_ISSUE_TEXT[srIssue]);
      let payout: bigint;
      let used = exp;
      if (side === 'pt') {
        const paused = await readPaused(c.router);
        if (paused === null) throw new Error('The trading router could not be read. Try again in a moment.');
        if (paused) throw new Error('The trading router is paused right now. Nothing was sent.');
        payout = toBig(await readContract(c.router, 'quote_buy_pt_with_usdc', [i128(exp)]).catch(() => 0n));
      } else {
        // Buying YT mints PT + YT inside the market, so the yield engine must be open for minting.
        const paused = await readPaused(c.yieldEngine);
        if (paused === null) throw new Error('The yield engine could not be read. Try again in a moment.');
        if (paused) throw new Error('Minting is paused right now, so YT cannot be bought. Nothing was sent.');
        payout = await solveYtFaceOnMarket(c.market, terms.previewShares);
        used = await ytUsed(c.market, exp, terms.previewShares, payout);
      }
      if (payout <= 0n) throw new Error(`The market cannot fill a ${word} buy of this size right now. Nothing was sent; try a smaller amount or again shortly.`);
      setPreview({ out: payout, issue: null, used });
      setConfirm({ recipient: locked, maxFee, sendUnits: amountUnits, arrive: exp, payout, used });
      setPhase('idle');
    } catch (e) {
      setFailed(true);
      setMessage(e instanceof Error ? e.message : 'Could not check the buy.');
      setPhase('idle');
    }
  };

  const start = async (cf: BuyConfirm) => {
    setConfirm(null);
    setFailed(false);
    if (!c) return;
    const toastId = toast.push({ kind: 'pending', title: `Buy ${word} from ${sourceName}`, message: 'Confirm in your wallet…' });
    // Every journey field is fixed BEFORE the burn, so nothing can throw once the USDC is sent.
    const sourceChain = src.source!;
    const journeyPlan: Omit<JourneyStart, 'id'> = {
      environment: env,
      sourceChainShort: sourceChain.short,
      sourceChainName: sourceChain.name,
      mode: src.mode,
      amount: formatTokenUnits(cf.sendUnits, 6, 6).replaceAll(',', ''),
      amountUnits: cf.sendUnits.toString(),
      maxFeeUnits: cf.maxFee.toString(),
      recipient: cf.recipient,
      seriesId: activeSeries.id,
      seriesName: activeSeries.name,
      vault: c.vault,
      sr: c.sr,
      usdc: c.usdc,
      maturity: activeSeries.expiry,
      quotedRateBps: 0,
      quotedPayout: cf.payout.toString(),
      quotedFor: cf.arrive.toString(),
      receiveUsdc: cctpUsdcContract(env),
      convert: conversion ?? null,
      target: side === 'pt' ? 'buyPt' : 'buyYt',
      market: c.market,
      pt: c.pt,
      yieldEngine: c.yieldEngine,
      router: c.router,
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
      const text = outcome.error instanceof Error ? outcome.error.message : 'Nothing was sent.';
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
    setMessage(side === 'pt'
      ? `Sent. Waiting for Circle, then you sign on Stellar to receive${conversion ? ', convert' : ''} and buy.`
      : `Sent. Waiting for Circle, then you sign on Stellar to receive${conversion ? ', convert' : ''}, wrap and buy.`);
    // Sent but not confirmed yet: Circle attests it once it lands; the journey waits for that.
    if (outcome.kind === 'pending') setMessage(burnPendingText(sourceChain.name));
    const j = await advanceJourney(hash);
    setPhase('idle');
    src.refreshBalance();
    void refreshProtocol();
    if (j?.stage === 'complete') {
      setMessage(side === 'pt'
        ? 'PT bought. It is in your Stellar wallet and redeems 1:1 for USDC at maturity.'
        : 'YT bought. It is in your Stellar wallet, earning the variable yield; any unspent SR was refunded.');
      toast.update(toastId, { kind: 'success', title: `${word} bought`, message: `With USDC from ${j.sourceChainName}.`, hash: j.depositHash ?? undefined });
    } else if (j?.stage === 'kept') {
      setFailed(true);
      setMessage('The series matured before the buy, so nothing was bought. Your SR stays in your Stellar wallet.');
      toast.update(toastId, { kind: 'error', title: 'Buy stopped', message: 'Your SR is safe in your Stellar wallet.' });
    } else if (j?.termsIssue) {
      setFailed(true);
      setMessage('Your USDC arrived, but the buy cannot go ahead as reviewed. Choose what to do in the card below.');
      toast.update(toastId, { kind: 'error', title: 'Buy needs your decision', message: 'Your USDC is safe in your Stellar wallet.' });
    } else {
      setFailed(true);
      setMessage(`${(j?.error ?? 'Paused.').replace(/^PRICE:/, '')} Your progress is saved: continue from the card below.`);
      toast.update(toastId, { kind: 'error', title: 'Buy paused', message: 'Continue from Markets.' });
    }
  };

  const connectSource = () => {
    setFailed(false);
    setMessage('');
    void src.connect().catch((e) => { setFailed(true); setMessage(e instanceof Error ? e.message : 'Could not connect.'); });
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
                    : overBalance ? `Insufficient USDC on ${sourceName}`
                      : needsTrustline ? 'Add the USDC trustline first'
                        : needsPt ? 'Enable PT first'
                          : issue ? (issue === 'unavailable' ? 'Could not read the market' : 'SR cannot take this amount')
                            : swapUnfair ? 'No fair conversion right now'
                              : noFill ? 'The pool cannot fill this size'
                                : `Buy ${word} from ${sourceName}`;
  const disabled = busy || closed || (stellar.isConnected && Boolean(src.address) && (
    !stellar.onCorrectNetwork || Boolean(blocked) || amountUnits <= 0n || overBalance || src.feeStatus !== 'ready' ||
    needsTrustline || needsPt || Boolean(readinessIssue) || Boolean(issue) || swapUnfair || noFill ||
    previewLoading || !preview || (Boolean(conversion) && swapOut === null)
  ));

  const out = preview && !issue && preview.out > 0n ? preview.out : null;
  const leverage = side === 'yt' && out !== null && arrive !== null && arrive > 0n ? Number(out) / Number(arrive) : 0;

  return (
    <div className="space-y-4" data-testid="market-crosschain-buy">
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
        invalid={overBalance}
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

      {/* Same divider and "You receive" box as the Stellar buy (incl. its PT fixed-return and YT
          leverage lines), so switching "Pay with" to another chain changes only where the USDC
          comes from. */}
      <div className="flex justify-center">
        <ArrowDown className="h-4 w-4 text-muted-foreground" aria-hidden />
      </div>

      <div className="rounded-lg border bg-muted/30 p-3 text-sm">
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <span>You receive ({word})</span>
          </span>
          <span className="flex items-center gap-2 font-medium tabular-nums" data-testid="crosschain-buy-out">
            {previewLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : out !== null ? `≈ ${formatTokenUnits(out, 7, 4)}` : noFill ? 'no quote' : '—'}
          </span>
        </div>
        {side === 'yt' && leverage > 0 && out !== null && arrive !== null && (
          <div className="mt-2.5 space-y-2 text-xs">
            <div className="flex items-center gap-1.5 font-medium text-emerald-500">
              <TrendingUp className="h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>≈ {leverage.toFixed(1)}× yield exposure, no liquidation risk</span>
              <InfoTooltip
                size={11}
                content={`${formatTokenUnits(out, 7, 4)} YT collects 100% of the floating yield on $${formatTokenUnits(out, 7, 4)} of underlying for ${Math.max(0, Math.ceil((activeSeries.expiry - nowSecs) / 86_400))} more days.`}
              />
            </div>
            <div className="rounded-md border border-primary/20 bg-primary/5 p-2 text-foreground">
              <div className="flex items-center justify-between font-medium">
                <span>Actual cost to your wallet:</span>
                <span className="tabular-nums font-semibold text-emerald-600 dark:text-emerald-400">
                  ≈ {formatTokenUnits(preview?.used ?? arrive, 7, 4)} USDC
                </span>
              </div>
              {preview?.used !== undefined && preview.used < arrive && (
                <p className="mt-1 text-[11px] leading-tight text-amber-600 dark:text-amber-500" data-testid="yt-depth-note">
                  The pool can only sell ≈ {formatTokenUnits(out, 7, 4)} YT right now. Only ≈ {formatTokenUnits(preview.used, 7, 4)} USDC
                  is spent; the other ≈ {formatTokenUnits(arrive - preview.used, 7, 4)} USDC stays in your Stellar wallet. Send less to avoid bridging it.
                </p>
              )}
            </div>
          </div>
        )}
        {side === 'pt' && out !== null && arrive !== null && out > arrive && (
          <p className="mt-2 text-xs text-muted-foreground">
            ≈ +{formatTokenUnits(out - arrive, 7, 4)} USDC fixed return at maturity (on the {formatTokenUnits(arrive, 7, 4)} USDC that arrives)
          </p>
        )}
        {noFill && (
          <p className="mt-2 text-xs text-muted-foreground">The pool can&apos;t fill that size right now. Try a smaller amount.</p>
        )}
      </div>

      {route && (
        <FundRoute
          route={route}
          progress={{ state: 'idle' }}
          preview={amountUnits > 0n && !overBalance && !blocked && !noFill}
        />
      )}

      <div className="space-y-1.5 well rounded-lg p-3 text-[12.5px]">
        <div className="flex justify-between" data-testid="arrives-row">
          <span className="flex items-center gap-1 text-muted-foreground">
            Spent on Stellar
            <InfoTooltip size={11} content={side === 'pt'
              ? 'The USDC that reaches your Stellar wallet after Circle’s fee (and, on testnet, the 1:1 conversion). The router wraps it into SR and buys PT in one transaction, at no less than 99% of the live quote.'
              : 'The USDC that reaches your Stellar wallet after Circle’s fee (and, on testnet, the 1:1 conversion). All of it is wrapped into SR, which then buys YT on the market; any SR the buy does not use is refunded to your wallet.'} />
          </span>
          <span>{arrive !== null && arrive > 0n ? `${formatTokenUnits(arrive, 7, 4)} USDC` : '—'}</span>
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
        {conversion && (
          <div className="flex justify-between gap-3" data-testid="conversion-row">
            <span className="flex items-center gap-1 text-muted-foreground">
              Converted on Stellar
              <InfoTooltip size={11} content="On testnet the market takes Blend's test USDC, not the USDC Circle delivers, so it is swapped 1-for-1 on the Stellar exchange first, with a 99% minimum." />
            </span>
            <span>{expected <= 0n ? '—' : swapOut === null ? '…' : `${formatTokenUnits(swapOut, 7, 4)} USDC`}</span>
          </div>
        )}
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
            {src.isSolana ? 'Send' : 'Approve + send'} on {sourceName}, then receive{conversion ? ' + convert' : ''}{side === 'pt' ? ' + buy' : ' + wrap + buy'} on Stellar
          </span>
        </div>
      </div>

      {blocked && <Notice tone="error">{blocked}</Notice>}
      {swapUnfair && <Notice tone="error">The Stellar exchange cannot convert this amount at a fair price right now. Try a smaller amount or again shortly.</Notice>}
      {issue && <Notice tone="error">{issue === 'unavailable' ? 'The market could not be read. Try again in a moment.' : TERMS_ISSUE_TEXT[issue]}</Notice>}
      {readinessIssue && !closed && <Notice tone="error">{readinessIssue}</Notice>}
      {src.feeStatus === 'error' && <Notice tone="error">{src.feeError} Buys from other chains pause until Circle&apos;s fee can be read.</Notice>}
      {needsTrustline && (
        <div className="space-y-2">
          <Notice tone="muted">Your Stellar wallet needs a USDC trustline once, so it can receive USDC from {sourceName}.</Notice>
          <Button size="sm" variant="outline" className="w-full" disabled={trustlineBusy} onClick={() => void addTrustline()}>
            {trustlineBusy && <Loader2 size={13} className="mr-1.5 animate-spin" />}
            Add USDC trustline
          </Button>
        </div>
      )}
      {needsPt && !needsTrustline && (
        <div className="space-y-2">
          <Notice tone="muted">PT is a Stellar asset: your wallet needs to enable it once before it can receive the PT you buy.</Notice>
          <Button size="sm" variant="outline" className="w-full" disabled={trustlineBusy} onClick={() => void enablePt()}>
            {trustlineBusy && <Loader2 size={13} className="mr-1.5 animate-spin" />}
            Enable PT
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
          <DialogPrimitive.Content className="app-shell fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-xl" data-testid="buy-confirm">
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
                  {conversion && <div className="flex justify-between gap-4"><span className="text-muted-foreground">Converted on Stellar</span><b>1-for-1, at least 99%</b></div>}
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Spent on Stellar</span><b>≈ {formatTokenUnits(confirm.arrive, 7, 4)} USDC</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You receive</span><b>≈ {formatTokenUnits(confirm.payout, 7, 4)} {word}</b></div>
                  {confirm.used < confirm.arrive && (
                    <div className="flex justify-between gap-4"><span className="text-muted-foreground">Stays in your Stellar wallet</span><b>≈ {formatTokenUnits(confirm.arrive - confirm.used, 7, 4)} USDC (the pool cannot fill more now)</b></div>
                  )}
                </div>
                <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
                  {side === 'pt'
                    ? 'On Stellar the router wraps the USDC and buys PT in one transaction, at no less than 99% of the live quote.'
                    : 'On Stellar all of the USDC is wrapped into SR, which then buys YT on the market; any SR the buy does not use is refunded to your wallet.'}{' '}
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
  /** What the sale pays on Stellar: USDC (PT) or SR (YT). */
  quote: bigint;
  /** USDC on Stellar: the PT sale's proceeds, or what the YT sale's SR unwraps into. */
  usdc: bigint;
  burn: bigint;
  fee: bigint;
  arrives: bigint;
  matured: boolean;
};

/**
 * Sell `amount` of PT or YT and send the proceeds as USDC to the user's own wallet on `chainId`.
 * Rendered by the trade panel in place of its Sell button when the user picks another chain.
 */
export const SellToChain = ({
  chainId,
  side,
  amount,
  disabled,
  onStarted,
}: {
  chainId: number;
  side: MarketSide;
  /** PT or YT to sell, 7-decimal. */
  amount: bigint;
  disabled: boolean;
  onStarted: () => void;
}) => {
  const stellar = useWallet();
  const toast = useToast();
  const { activeSeries } = useSeries();
  const src = useCctpSource(chainId);
  const handle: EvmHandle | null = src.address && src.evmProvider ? { address: src.address, provider: src.evmProvider, activate: src.activate } : null;
  const chain = withdrawChains().find((s) => s.chainId === chainId);
  const c = activeSeries.contracts;
  const conversion = c ? withdrawConversionFor(NETWORK_KEY, c.usdc) : undefined;
  const word = side === 'pt' ? 'PT' : 'YT';
  const [checking, setChecking] = useState(false);
  const [review, setReview] = useState<SellReview | null>(null);
  const [problem, setProblem] = useState('');

  const connect = () => {
    setProblem('');
    void src.connect().catch((e) => setProblem(e instanceof Error ? e.message : 'Could not connect.'));
  };

  /** Everything that could strand the funds is checked before the first signature. */
  const check = async () => {
    if (!stellar.address || !handle || !chain || !c?.market || !c.router || !c.pt || !c.yieldEngine || !c.sr) return;
    setChecking(true);
    setProblem('');
    try {
      if (conversion === undefined) throw new Error('This market pays a USDC that Circle cannot send from Stellar.');
      if (amount <= 0n) throw new Error(`Enter the ${word} you want to sell.`);
      const isMatured = Math.floor(Date.now() / 1000) >= activeSeries.expiry;
      if (isMatured && side === 'yt') throw new Error('This series has matured, so YT can no longer be sold. Its earned yield stays claimable.');
      const ready = await receiveReadiness(stellar.address, CCTP_USDC[NETWORK_KEY]);
      if (!ready.exists) throw new Error('Your Stellar account is not activated.');
      if (!ready.hasTrustline) {
        throw new Error(conversion
          ? 'Add a USDC (Circle) trustline to your Stellar wallet first: the USDC is converted into it before sending.'
          : 'Add a USDC trustline to your Stellar wallet first: the sale pays USDC into it before sending.');
      }
      if (conversion) {
        const paid = await receiveReadiness(stellar.address, conversion.from);
        if (!paid.hasTrustline) throw new Error('Add a trustline for the USDC this market pays out first: the sale pays into it before it is converted.');
      }
      if (ready.spendableXlm < MIN_XLM) throw new Error(`Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet for the Stellar signatures.`);
      const held = toBig(await readContract(side === 'pt' ? c.pt : c.yieldEngine, 'balance', [addr(stellar.address)]));
      if (held < amount) throw new Error(`Your Stellar wallet holds less ${word} than that.`);
      if (!isMatured) {
        // A sale goes through the market (and, for PT, the router): both must be open.
        const [marketPaused, routerPaused] = await Promise.all([
          readPaused(c.market),
          side === 'pt' ? readPaused(c.router) : Promise.resolve(false),
        ]);
        if (marketPaused === null || routerPaused === null) throw new Error('The market could not be read. Try again in a moment.');
        if (marketPaused || routerPaused) throw new Error(`Trading is paused right now. Your ${word} stays in your wallet; try again later.`);
      }
      let quote: bigint;
      let usdc: bigint;
      if (side === 'pt') {
        // Before maturity the PT is sold on the pool; after it, the journey redeems it at face.
        quote = toBig(await readContract(c.router, isMatured ? 'quote_redeem_py_for_usdc' : 'quote_sell_pt_for_usdc', [i128(amount)]).catch(() => 0n));
        if (quote <= 0n) throw new Error(isMatured ? 'Your PT cannot be redeemed right now. Try again shortly.' : 'The market cannot buy this PT right now. Try a smaller amount or again shortly.');
        usdc = quote;
      } else {
        quote = toBig(await readContract(c.market, 'quote_sell_yt', [i128(amount)]).catch(() => 0n));
        if (quote <= 0n) throw new Error('The market cannot buy this YT right now. Try a smaller amount or again shortly.');
        usdc = toBig(await readContract(c.sr, 'preview_redeem', [i128(quote)]).catch(() => 0n));
        if (usdc <= 0n) throw new Error('The lending pool has no cash to unwrap the SR right now. Try again later.');
      }
      let sendable = usdc;
      if (conversion) {
        const route = await quoteStrictSend(conversion.from, conversion.to, usdc);
        if (!route || route.output < swapFloor(usdc)) throw new Error('The Stellar exchange cannot convert this at a fair price right now. Try again shortly.');
        sendable = route.output;
      }
      const burn = burnableUnits(sendable);
      if (burn <= 0n) throw new Error('This amount is too small to send.');
      const max = await maxBurnPerMessage(NETWORK_KEY);
      if (max !== null && burn > max) throw new Error(`Circle limits one transfer to ${formatTokenUnits(max, 7, 2)} USDC. Sell a smaller amount.`);
      const { fee } = stellarBurnFee(burn, await fetchStellarSourceFeeBps(getCctpConfig(NETWORK_KEY), chain.domain));
      const arrives = (burn - fee) / 10n;
      if (arrives < MIN_CROSS_OUT_UNITS) throw new Error(TOO_SMALL_TO_SEND);
      setReview({ amount, quote, usdc, burn, fee, arrives, matured: isMatured });
    } catch (e) {
      setProblem(e instanceof Error ? e.message : 'Could not check the sale.');
    } finally {
      setChecking(false);
    }
  };

  const start = async () => {
    if (!review || !stellar.address || !handle || !chain || !c?.market || !c.router || !c.pt || !c.yieldEngine || !c.sr) return;
    setReview(null);
    const j = createWithdrawal({
      environment: NETWORK_KEY,
      recipient: stellar.address,
      seriesId: activeSeries.id,
      seriesName: activeSeries.name,
      vault: c.vault,
      vaultUsdc: c.usdc,
      receiptId: -1,
      expectedPayout: review.usdc.toString(),
      destChainId: chain.chainId,
      destChainName: chain.name,
      destShort: chain.short,
      destDomain: chain.domain,
      destRpcUrl: chain.rpcUrl,
      destExplorer: chain.explorer,
      destNativeSymbol: chain.nativeSymbol,
      destAddress: handle.address,
      convert: conversion ?? null,
      source: side === 'pt' ? 'sellPt' : 'sellYt',
      sr: c.sr,
      market: c.market,
      router: c.router,
      pt: c.pt,
      yieldEngine: c.yieldEngine,
      expiry: activeSeries.expiry,
      ptOutUnits: review.amount.toString(),
      ptQuoteUnits: review.quote.toString(),
      ptQuoteFor: review.amount.toString(),
    }, Date.now());
    withdrawStore.add(j);
    onStarted();
    const toastId = toast.push({ kind: 'pending', title: `Sell ${word} to ${chain.name}`, message: 'Confirm each step in your wallets…' });
    const done = await advanceWithdrawal(j.id, { evm: handle });
    if (done?.stage === 'complete' && done.cancelled) toast.update(toastId, { kind: 'error', title: 'Sale cancelled', message: `Your ${word} stays in your Stellar wallet.` });
    else if (done?.stage === 'complete') toast.update(toastId, { kind: 'success', title: `USDC received on ${chain.name}`, message: `Your ${word} was sold and sent.` });
    else toast.update(toastId, { kind: 'error', title: 'Sale paused', message: done?.error?.replace(/^PT_PRICE:/, '') ?? 'Continue it from the card below.' });
  };

  return (
    <div className="space-y-2" data-testid="market-crosschain-sell">
      {!src.address ? (
        <Button className="h-11 w-full gap-1.5" variant="outline" onClick={connect} disabled={disabled || checking} data-testid="connect-dest-wallet">
          <Wallet size={15} /> Connect your {chain?.name ?? ''} wallet
        </Button>
      ) : (
        <Button className="h-11 w-full" disabled={disabled || checking || amount <= 0n} onClick={() => void check()}>
          {checking ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden /> : null}
          Sell {word} to {chain?.name}
        </Button>
      )}
      {problem && <p className="text-xs text-ember-text">{problem}</p>}

      <DialogPrimitive.Root open={Boolean(review)} onOpenChange={(o) => { if (!o) setReview(null); }}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" />
          <DialogPrimitive.Content className="app-shell fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-xl" data-testid="sell-confirm">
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
                  {side === 'pt' ? (
                    <div className="flex justify-between gap-4"><span className="text-muted-foreground">{review.matured ? 'Redeemed at face on Stellar' : 'Paid on Stellar'}</span><b>≈ {formatTokenUnits(review.usdc, 7, 4)} USDC</b></div>
                  ) : (
                    <>
                      <div className="flex justify-between gap-4"><span className="text-muted-foreground">Paid on Stellar</span><b>≈ {formatTokenUnits(review.quote, 7, 4)} SR</b></div>
                      <div className="flex justify-between gap-4"><span className="text-muted-foreground">SR unwrapped</span><b>≈ {formatTokenUnits(review.usdc, 7, 4)} USDC</b></div>
                    </>
                  )}
                  {conversion && <div className="flex justify-between gap-4"><span className="text-muted-foreground">Converted on Stellar</span><b>1-for-1, at least 99%</b></div>}
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Circle fee</span><b>{formatTokenUnits(review.fee, 7, 4)} USDC</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You receive on {chain?.name}</span><b>≈ {formatTokenUnits(review.arrives, 6, 6)} USDC</b></div>
                </div>
                <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
                  You sign on Stellar to {review.matured ? 'redeem' : 'sell'}{side === 'yt' ? ', unwrap' : ''}{conversion ? ', convert' : ''}, approve and send,
                  then once on {chain?.name} to receive (it needs a little {chain?.nativeSymbol} for the network fee). Each Stellar step has a
                  floor 1% under its quote, and if the sale would pay more than 2% less than shown here, it pauses for your decision.
                  {side === 'yt' ? ' If the lending pool is short of cash, the SR it cannot pay stays as SR in your wallet.' : ''} Until it is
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
