import { useEffect, useMemo, useState } from 'react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { Select as SelectPrimitive } from 'radix-ui';
import { AlertTriangle, ArrowDown, Check, ChevronDown, Loader2, ShieldCheck, Wallet, X, Zap, CircleGauge } from 'lucide-react';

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
import { addAssetTrustline, quoteStrictSend, receiveReadiness, type ReceiveReadiness } from '@/lib/horizon';
import {
  CCTP_USDC,
  TERMS_ISSUE_TEXT,
  cctpUsdcContract,
  conversionFor,
  createJourney,
  journeyStore,
  maturityOptions,
  swapFloor,
  termsIssue,
  toStellarUnits,
  type JourneyStart,
  type VaultTerms,
} from '@/lib/bridgeJourney';
import { advanceJourney, readVaultTerms } from '@/lib/bridgeJourneyRunner';
import {
  MIN_STELLAR_XLM,
  arrivalLabel,
  burnFailedAfterSendText,
  burnPendingText,
  crossIn,
  standardWait,
  trackedBurn,
  vaultRoute,
} from '@/lib/crosschain-route';
import AmountField from './AmountField';
import FundRoute from '../ustry/FundRoute';
import { NetworkIcon } from './networkIcons';

/**
 * **Deposit into the Fixed-Rate Vault with USDC from another chain.**
 *
 * To the user this is just "pay with USDC on Base": they choose the chain and amount, sign on that
 * chain, then sign twice on Stellar (receive, deposit). Underneath, Circle CCTP moves the USDC to
 * their own Stellar wallet and the journey runner (`bridgeJourneyRunner.ts`) carries it on into the
 * vault, resuming from wherever it stopped. If the terms change on the way, it stops with the USDC
 * safe in their wallet.
 */

/** XLM the Stellar wallet should keep spendable for the receive and deposit fees. */
export const MIN_JOURNEY_XLM = MIN_STELLAR_XLM;

export type PayFrom = 'stellar' | number;

/** The Deposit field's token chip, turned into a "pay with USDC on…" chain picker. */
export const PayFromPicker = ({
  value,
  onChange,
  disabled,
}: {
  value: PayFrom;
  onChange: (next: PayFrom) => void;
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
        className="token-chip cursor-pointer gap-1.5 pr-2.5 pl-2 transition-colors duration-200 outline-none hover:border-line-strong focus-visible:border-brand/55 focus-visible:ring-3 focus-visible:ring-brand/15 disabled:cursor-not-allowed disabled:opacity-60 data-[state=open]:border-brand/50"
      >
        <NetworkIcon chainSymbol={current?.short ?? 'SRB'} size={18} />
        <span>USDC</span>
        <ChevronDown size={13} className="text-subtle" />
      </SelectPrimitive.Trigger>
      <SelectContent position="popper" align="end" sideOffset={6} className="max-h-80 w-64">
        {[{ id: 'stellar', name: 'Stellar', short: 'SRB', note: 'In your Stellar wallet' },
          ...sources.map((s) => ({ id: String(s.chainId), name: s.name, short: s.short, note: 'Bridged in for you by Circle' })),
        ].map((o) => (
          <SelectPrimitive.Item
            key={o.id}
            value={o.id}
            className="relative flex cursor-pointer items-center gap-2.5 rounded-lg py-2 pr-8 pl-2 outline-hidden select-none data-highlighted:bg-accent"
          >
            <NetworkIcon chainSymbol={o.short} size={22} />
            <span className="min-w-0 flex-1">
              <SelectPrimitive.ItemText>
                <span className="text-[13px] font-medium">USDC · {o.name}</span>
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

const Notice = ({ tone, children }: { tone: 'error' | 'muted'; children: React.ReactNode }) => (
  <div className={cn(
    'flex items-start gap-2 rounded-lg border p-2.5 text-xs',
    tone === 'error' ? 'border-ember/30 bg-ember/10 text-ember-text' : 'border-border bg-muted/30 text-muted-foreground',
  )}>
    {tone === 'error' ? <AlertTriangle size={14} className="mt-0.5 shrink-0" /> : <ShieldCheck size={14} className="mt-0.5 shrink-0" />}
    <span>{children}</span>
  </div>
);

type Confirm = { recipient: string; fee: bigint; maxFee: bigint; rateBps: number; payout: bigint; expected: bigint };

export const CrossChainVaultDeposit = ({ chainId, picker }: { chainId: number; picker: React.ReactNode }) => {
  const src = useCctpSource(chainId);
  const stellar = useWallet();
  const { activeSeries, isCurrentEnded } = useSeries();
  const { paused } = useProtocol();
  const toast = useToast();

  const [amount, setAmount] = useState('');
  const [terms, setTerms] = useState<VaultTerms | null>(null);
  const [termsLoading, setTermsLoading] = useState(false);
  const [readiness, setReadiness] = useState<ReceiveReadiness | null>(null);
  const [readinessTick, setReadinessTick] = useState(0);
  const [nowSecs, setNowSecs] = useState(() => Math.floor(Date.now() / 1000));
  const [phase, setPhase] = useState<'idle' | 'checking' | 'approving' | 'burning' | 'journey'>('idle');
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [trustlineBusy, setTrustlineBusy] = useState(false);
  // Testnet: the vault takes a different USDC, so the bridged USDC is converted on the Stellar exchange.
  const [vaultTrust, setVaultTrust] = useState<boolean | null>(null);
  const [swapOut, setSwapOut] = useState<bigint | null>(null);

  const env = src.environment;
  const recipient = stellar.address ?? '';
  const amountUnits = useMemo(() => parseUsdcUnits(amount), [amount]);
  const { fee } = src.feeFor(amountUnits);
  const expected = toStellarUnits(amountUnits > fee ? amountUnits - fee : 0n);
  const busy = phase !== 'idle';

  const vault = activeSeries.contracts;
  const vaultUsdc = vault?.usdc;
  const conversion = useMemo(() => (vaultUsdc ? conversionFor(env, vaultUsdc) : undefined), [env, vaultUsdc]);
  // `blocked` is null when the series can take this deposit. Only a series missing from the options
  // (no vault at all) gets the fallback: `?? ` here would also have replaced a legitimate null.
  const option = maturityOptions([activeSeries], env, cctpUsdcContract(env), src.mode, nowSecs)[0];
  const blocked = option ? option.blocked : 'This series has no Fixed-Rate Vault';
  const issue = terms && amountUnits > 0n ? termsIssue(terms, toStellarUnits(amountUnits), terms.rateBps, nowSecs) : null;
  const overBalance = src.balance !== null && amountUnits > src.balance;
  const needsTrustline = readiness?.exists === true && (!readiness.hasTrustline || (Boolean(conversion) && vaultTrust === false));
  // What reaches the vault: the bridged USDC itself, or what the exchange converts it into.
  const depositEstimate = conversion ? swapOut : expected;
  const swapUnfair = Boolean(conversion) && swapOut !== null && expected > 0n && swapOut < swapFloor(expected);
  const readinessIssue = !readiness
    ? null
    : !readiness.exists
      ? 'Your Stellar account is not activated yet. Fund it with XLM first.'
      : readiness.spendableXlm < MIN_JOURNEY_XLM
        ? `Keep at least ${MIN_JOURNEY_XLM} spendable XLM in your Stellar wallet for the Stellar signatures.`
        : null;
  const payout = terms && depositEstimate !== null && depositEstimate > 0n ? depositEstimate + terms.coupon : null;

  // The whole path, from USDC on the source chain to the receipt (with the testnet conversion hop).
  const source = src.source;
  const isSolana = src.isSolana;
  const converts = Boolean(conversion);
  const route = useMemo(
    () => (source ? crossIn(vaultRoute('enter'), { short: source.short, name: source.name, solana: isSolana }, converts) : null),
    [source, isSolana, converts],
  );

  useEffect(() => {
    const t = window.setInterval(() => setNowSecs(Math.floor(Date.now() / 1000)), 60_000);
    return () => window.clearInterval(t);
  }, []);

  // Live exchange quote for converting what arrives (testnet only).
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

  // Live vault quote for what is expected to reach the vault.
  useEffect(() => {
    if (!vault?.vault || depositEstimate === null || depositEstimate <= 0n) {
      queueMicrotask(() => { setTerms(null); setTermsLoading(false); });
      return;
    }
    let active = true;
    queueMicrotask(() => { if (active) setTermsLoading(true); });
    const t = window.setTimeout(() => {
      void readVaultTerms(vault.vault, vault.sr, depositEstimate).then((next) => {
        if (!active) return;
        setTerms(next);
        setTermsLoading(false);
      });
    }, 300);
    return () => { active = false; window.clearTimeout(t); };
  }, [vault?.vault, vault?.sr, depositEstimate]);

  // Can the Stellar wallet receive Circle's USDC and pay for the next two steps?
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
      // One trustline per USDC the journey touches: Circle's (received) and, when converting, the vault's.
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

  /** Everything that would leave bridged USDC undepositable is checked before anything is sent. */
  const review = async () => {
    setPhase('checking');
    setFailed(false);
    setMessage('');
    try {
      if (blocked) throw new Error(`${activeSeries.name}: ${blocked.toLowerCase()}.`);
      const locked = await src.verifyRecipient(recipient);
      const { fee: liveFee, maxFee } = await src.prepare(amountUnits);
      const ready = await receiveReadiness(locked, CCTP_USDC[env]);
      setReadiness(ready);
      if (!ready.exists) throw new Error('Your Stellar account is not activated yet. Fund it with XLM first.');
      if (!ready.hasTrustline) throw new Error('Add the USDC trustline to your Stellar wallet first.');
      if (ready.spendableXlm < MIN_JOURNEY_XLM) throw new Error(`Keep at least ${MIN_JOURNEY_XLM} spendable XLM in your Stellar wallet.`);
      const bridged = toStellarUnits(amountUnits - liveFee);
      let exp = bridged;
      if (conversion) {
        const trusts = await receiveReadiness(locked, conversion.to);
        setVaultTrust(trusts.hasTrustline);
        if (!trusts.hasTrustline) throw new Error('Add the USDC trustline to your Stellar wallet first.');
        const route = await quoteStrictSend(conversion.from, conversion.to, bridged);
        if (!route || route.output < swapFloor(bridged)) {
          throw new Error('The Stellar exchange cannot convert this at a fair price right now. Nothing was sent; try a smaller amount or again shortly.');
        }
        exp = route.output;
      }
      const live = await readVaultTerms(vault!.vault, vault!.sr, exp);
      const problem = termsIssue(live, toStellarUnits(amountUnits), live?.rateBps ?? 0, Math.floor(Date.now() / 1000));
      if (problem || !live) throw new Error(TERMS_ISSUE_TEXT[problem ?? 'unavailable']);
      setTerms(live);
      setConfirm({ recipient: locked, fee: liveFee, maxFee, rateBps: live.rateBps, payout: exp + live.coupon, expected: exp });
      setPhase('idle');
    } catch (e) {
      setFailed(true);
      setMessage(e instanceof Error ? e.message : 'Could not check the deposit.');
      setPhase('idle');
    }
  };

  const start = async (c: Confirm) => {
    setConfirm(null);
    setFailed(false);
    const sourceChain = src.source!;
    const toastId = toast.push({ kind: 'pending', title: `Deposit from ${sourceChain.name}`, message: 'Confirm in your wallet…' });
    // Every journey field is fixed BEFORE the burn, so nothing can throw once the USDC is sent.
    const journeyPlan: Omit<JourneyStart, 'id'> = {
      environment: env,
      sourceChainShort: sourceChain.short,
      sourceChainName: sourceChain.name,
      mode: src.mode,
      amount,
      amountUnits: amountUnits.toString(),
      maxFeeUnits: c.maxFee.toString(),
      recipient: c.recipient,
      seriesId: activeSeries.id,
      seriesName: activeSeries.name,
      vault: vault!.vault,
      sr: vault!.sr,
      usdc: vault!.usdc,
      maturity: activeSeries.expiry,
      quotedRateBps: c.rateBps,
      quotedPayout: c.payout.toString(),
      receiveUsdc: cctpUsdcContract(env),
      convert: conversion ?? null,
    };
    const outcome = await trackedBurn(
      (onSubmitted) => src.burn({
        amountUnits,
        recipient: c.recipient,
        maxFee: c.maxFee,
        onStatus: (status, text) => { setPhase(status); setMessage(text); },
        onSubmitted,
      }),
      // The USDC is on its way from here: the journey is saved first, so it can always resume.
      (id) => {
        journeyStore.add(createJourney({ ...journeyPlan, id }, Date.now()));
        setAmount('');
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
      toast.update(toastId, { kind: 'error', title: 'Deposit not started', message: text });
      return;
    }
    if (outcome.kind === 'failedAfterSend') {
      setPhase('idle');
      setFailed(true);
      const text = burnFailedAfterSendText(sourceChain.name, outcome.error);
      setMessage(text);
      toast.update(toastId, { kind: 'error', title: 'Deposit needs a check', message: text });
      return;
    }
    const hash = outcome.hash;
    setPhase('journey');
    setMessage(outcome.kind === 'pending'
      ? burnPendingText(sourceChain.name)
      : conversion
        ? 'Sent. Waiting for Circle, then you sign on Stellar to receive, convert and deposit.'
        : 'Sent. Waiting for Circle, then you sign twice on Stellar: receive, then deposit.');
    const j = await advanceJourney(hash);
    setPhase('idle');
    src.refreshBalance();
    if (j?.stage === 'complete') {
      setMessage(`Deposited into ${j.seriesName} at a fixed ${(j.quotedRateBps / 100).toFixed(2)}%. Your receipt is in Receipts.`);
      toast.update(toastId, { kind: 'success', title: 'Fixed rate locked', message: `Deposited from ${j.sourceChainName}.`, hash: j.depositHash ?? undefined });
    } else if (j?.termsIssue) {
      setFailed(true);
      setMessage('Your USDC arrived, but the terms changed. Choose what to do in the card below.');
      toast.update(toastId, { kind: 'error', title: 'Deposit needs your decision', message: 'Your USDC is safe in your Stellar wallet.' });
    } else {
      setFailed(true);
      setMessage(`${j?.error ?? 'Paused.'} Your progress is saved: continue from the card below.`);
      toast.update(toastId, { kind: 'error', title: 'Deposit paused', message: 'Continue from the Fixed Vault.' });
    }
  };

  const sourceName = src.source?.name ?? 'the source chain';
  // A closed product never asks for a wallet: it says so first, and the button stays disabled.
  const closed = !busy && (isCurrentEnded || Boolean(blocked));
  const cta = closed
    ? 'Not available for this maturity'
    : !stellar.isConnected
    ? 'Connect Stellar wallet'
    : !src.address
      ? `Connect ${sourceName} wallet`
      : phase === 'checking'
        ? 'Checking…'
        : phase === 'approving'
          ? 'Approving USDC…'
          : phase === 'burning'
            ? `Sending from ${sourceName}…`
            : phase === 'journey'
              ? 'Bridging and depositing…'
              : isCurrentEnded || blocked
                ? 'Not available for this maturity'
                : paused
                  ? 'Protocol paused'
                  : amountUnits <= 0n
                    ? 'Enter an amount'
                    : overBalance
                      ? `Insufficient USDC on ${sourceName}`
                      : needsTrustline
                        ? 'Add the USDC trustline first'
                        : issue
                          ? 'The vault cannot take this amount'
                          : swapUnfair
                            ? 'No fair conversion right now'
                          : `Deposit from ${sourceName}`;

  const disabled = busy || closed || (stellar.isConnected && Boolean(src.address) && (
    !stellar.onCorrectNetwork || isCurrentEnded || Boolean(blocked) || paused || amountUnits <= 0n || overBalance ||
    src.feeStatus !== 'ready' || needsTrustline || Boolean(readinessIssue) || Boolean(issue) || termsLoading || !terms ||
    swapUnfair || (Boolean(conversion) && swapOut === null)
  ));

  const connectSource = () => {
    setFailed(false);
    setMessage('');
    void src.connect().catch((e) => { setFailed(true); setMessage(e instanceof Error ? e.message : 'Could not connect.'); });
  };

  const onClick = () => {
    if (closed) return;
    if (!stellar.isConnected) return stellar.openWalletPicker();
    if (!src.address) return connectSource();
    void review();
  };

  return (
    <div className="space-y-4" data-testid="vault-crosschain">
      <AmountField
        label="Deposit"
        value={amount}
        onChange={setAmount}
        disabled={busy}
        tokenControl={
          <span className="flex shrink-0 items-center gap-1.5">
            {/* The other chain's wallet, one click away, right where its USDC is chosen. */}
            {!src.address && !closed && (
              <button
                type="button"
                onClick={connectSource}
                disabled={busy}
                aria-label={`Connect ${sourceName} wallet`}
                title={`Connect your ${sourceName} wallet`}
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
        balance={!src.address
          ? undefined
          : src.balance !== null
            ? `${formatTokenUnits(src.balance, 6, 2)} USDC on ${sourceName}`
            : src.balanceStatus === 'loading' ? '…' : `— on ${sourceName}`}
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
            {src.balanceStatus === 'error' && (
              <button type="button" className="font-medium text-brand-text hover:underline" onClick={() => void src.activate()}>Switch network</button>
            )}
            <button type="button" className="hover:text-foreground" onClick={src.disconnect}>Disconnect</button>
          </span>
        </div>
      ) : null}

      <div className="flex items-center gap-3 py-0.5">
        <span className="rule-soft flex-1" aria-hidden="true" />
        <span className="grid size-7 shrink-0 place-items-center rounded-full border border-border bg-card text-subtle shadow-float-sm">
          <ArrowDown size={12} />
        </span>
        <span className="rule-soft flex-1" aria-hidden="true" />
      </div>

      <AmountField
        label="Fixed payout at maturity"
        token="USDC"
        value={payout !== null ? formatTokenUnits(payout, 7, 4) : ''}
        loading={termsLoading}
        hint={payout !== null && terms ? `+ ${formatTokenUnits(terms.coupon, 7, 4)} fixed coupon` : undefined}
        hintTone="brand"
      />

      {/* How the funds move, end to end. A preview only: once sent, the journey card below tracks
          each step. Not when this series cannot take bridged USDC at all. */}
      {route && !blocked && !isCurrentEnded && (
        <FundRoute
          route={route}
          progress={{ state: 'idle' }}
          preview={amountUnits > 0n && !overBalance && !issue && !swapUnfair}
        />
      )}

      <div className="space-y-1.5 well rounded-lg p-3 text-[12.5px]">
        <div className="flex justify-between" data-testid="deposited-row">
          <span className="flex items-center gap-1 text-muted-foreground">
            Deposited into vault
            <InfoTooltip size={11} content="What reaches the vault after Circle's fee (and, on testnet, the 1:1 conversion). The fixed coupon is earned on this amount." />
          </span>
          <span>{depositEstimate !== null && depositEstimate > 0n ? `${formatTokenUnits(depositEstimate, 7, 4)} USDC` : '—'}</span>
        </div>
        <div className="flex justify-between">
          <span className="text-muted-foreground">Locked APR</span>
          <span>{terms ? `${(terms.rateBps / 100).toFixed(2)}%` : '—'}</span>
        </div>
        <div className="flex justify-between">
          <span className="text-muted-foreground">Matures</span>
          <span>{new Date(activeSeries.expiry * 1000).toLocaleDateString(undefined, { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' })}</span>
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
                <button
                  key={m}
                  type="button"
                  disabled={busy}
                  aria-pressed={src.mode === m}
                  onClick={() => src.setMode(m)}
                  className={cn('flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px]', src.mode === m ? 'border-brand/50 bg-brand/10 text-brand-text' : 'border-border text-muted-foreground')}
                >
                  {m === 'fast' ? <Zap size={11} /> : <CircleGauge size={11} />}
                  {m === 'fast' ? 'Seconds' : standardWait(src.source?.short)}
                </button>
              ))}
            </span>
          ) : (
            <span>{arrivalLabel(src.source?.short, src.mode)}</span>
          )}
        </div>
        {conversion && (
          <div className="flex justify-between gap-3" data-testid="conversion-row">
            <span className="flex items-center gap-1 text-muted-foreground">
              Converted on Stellar
              <InfoTooltip size={11} content="On testnet the vault takes Blend's test USDC, not the USDC Circle delivers, so it is swapped 1-for-1 on the Stellar exchange first. The swap is sent with a 99% minimum: a worse price fails instead of costing you." />
            </span>
            <span className="text-right">
              {expected <= 0n ? '—' : swapOut === null ? '…' : `${formatTokenUnits(swapOut, 7, 4)} USDC`}
            </span>
          </div>
        )}
        <div className="flex justify-between gap-3">
          <span className="text-muted-foreground">You sign</span>
          <span className="text-right">
            {src.isSolana ? 'Send' : 'Approve + send'} on {sourceName}, then receive{conversion ? ' + convert' : ''} + deposit on Stellar
          </span>
        </div>
      </div>

      {swapUnfair && (
        <Notice tone="error">
          The Stellar exchange cannot convert this amount at a fair price right now. Try a smaller amount or again shortly.
        </Notice>
      )}

      {/* A matured series already has its banner at the top of the vault panel. */}
      {blocked && !(blocked === 'Matured' && isCurrentEnded) && (
        <Notice tone="error">
          {blocked === 'Takes a different USDC than the bridge delivers'
            ? `${activeSeries.name} takes a different USDC from the one Circle delivers on this network, so USDC from ${sourceName} could not be deposited into it.`
            : blocked === 'Matured'
              ? `${activeSeries.name} has matured.`
              : blocked === 'Matures before the transfer can safely finish'
                ? `${activeSeries.name} matures before a transfer from ${sourceName} could safely finish. Choose a later maturity.`
                : `${activeSeries.name} has no Fixed-Rate Vault to deposit into.`}
        </Notice>
      )}
      {issue && <Notice tone="error">{TERMS_ISSUE_TEXT[issue]}</Notice>}
      {readinessIssue && !closed && <Notice tone="error">{readinessIssue}</Notice>}
      {src.feeStatus === 'error' && <Notice tone="error">{src.feeError} Deposits from other chains pause until Circle&apos;s fee can be read.</Notice>}
      {needsTrustline && (
        <div className="space-y-2">
          <Notice tone="muted">Your Stellar wallet needs a USDC trustline once, so it can receive USDC from {sourceName}.</Notice>
          <Button size="sm" variant="outline" className="w-full" disabled={trustlineBusy} onClick={() => void addTrustline()}>
            {trustlineBusy && <Loader2 size={13} className="mr-1.5 animate-spin" />}
            Add USDC trustline
          </Button>
        </div>
      )}
      {message && <Notice tone={failed ? 'error' : 'muted'}>{message}</Notice>}

      <Button onClick={onClick} disabled={disabled} className="h-11 w-full text-[14px] font-medium">
        {busy ? <Loader2 size={15} className="animate-spin" /> : <Wallet size={15} />}
        {cta}
      </Button>

      <DialogPrimitive.Root open={Boolean(confirm)} onOpenChange={(open) => { if (!open) setConfirm(null); }}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" />
          <DialogPrimitive.Content className="app-shell fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-xl" data-testid="crosschain-confirm">
            <div className="flex items-start justify-between gap-3">
              <div>
                <DialogPrimitive.Title className="text-base font-semibold">Deposit from {sourceName}</DialogPrimitive.Title>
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
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You send</span><b>{amount} USDC on {sourceName}</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Circle fee (max)</span><b>{formatTokenUnits(confirm.maxFee, 6, 6)} USDC</b></div>
                  {conversion && (
                    <div className="flex justify-between gap-4"><span className="text-muted-foreground">Converted on Stellar</span><b>1-for-1, at least 99%</b></div>
                  )}
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Deposited</span><b>≈ {formatTokenUnits(confirm.expected, 7, 4)} USDC</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Fixed rate</span><b>{(confirm.rateBps / 100).toFixed(2)}% APR</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Payout at maturity</span><b>≈ {formatTokenUnits(confirm.payout, 7, 4)} USDC</b></div>
                </div>
                <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
                  If the rate drops or the vault fills up before your USDC arrives, nothing is deposited: the USDC waits in your Stellar wallet for your decision.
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
