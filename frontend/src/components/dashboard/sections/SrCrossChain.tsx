import { useEffect, useMemo, useState } from 'react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { AlertTriangle, ArrowDown, CircleGauge, Loader2, ShieldCheck, Wallet, X, Zap } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { InfoTooltip } from '@/components/ui/tooltip';
import { useWallet } from '@/context/WalletContext';
import { useSeries } from '@/context/SeriesContext';
import { useToast } from '@/context/ToastContext';
import { formatTokenUnits, getCctpConfig, parseUsdcUnits } from '@/lib/cctp';
import { NETWORK_KEY } from '@/lib/config';
import { shortenAddress } from '@/lib/stellar';
import { cn } from '@/lib/utils';
import { useCctpSource } from '@/lib/useCctpSource';
import { addAssetTrustline, quoteStrictSend, receiveReadiness, type ReceiveReadiness } from '@/lib/horizon';
import { readContract, i128 } from '@/lib/soroban';
import {
  CCTP_USDC,
  TERMS_ISSUE_TEXT,
  cctpUsdcContract,
  conversionFor,
  createJourney,
  journeyStore,
  srTermsIssue,
  swapFloor,
  toStellarUnits,
  type SrTerms,
  type JourneyStart,
} from '@/lib/bridgeJourney';
import { advanceJourney, readSrTerms } from '@/lib/bridgeJourneyRunner';
import { burnableUnits, fetchStellarSourceFeeBps, stellarBurnFee } from '@/lib/stellarCctp';
import { createWithdrawal, withdrawChains, withdrawConversionFor, withdrawStore } from '@/lib/withdrawJourney';
import { advanceWithdrawal, type EvmHandle } from '@/lib/withdrawJourneyRunner';
import {
  crossIn,
  srWrapRoute,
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
import FundRoute from '../ustry/FundRoute';
import { NetworkIcon } from './networkIcons';

/**
 * The SR Wrapper's cross-chain halves, built on the same engines as the Fixed Vault's:
 *  - `CrossChainWrap`: pay with USDC on another chain, end up holding SR;
 *  - `UnwrapToChain`: unwrap SR and receive the USDC on another chain.
 *
 * A wrap has no maturity, rate or coupon to protect, so the only checks beyond the bridge itself are
 * SR's pause switch and its deposit cap. An unwrap uses `redeem_partial`, which never reverts on a
 * lending-pool cash crunch: it pays what it can and leaves the rest as SR.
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

// ── Wrap with USDC from another chain ─────────────────────────────────────────────────────────────

type WrapConfirm = { recipient: string; maxFee: bigint; expected: bigint; shares: bigint };

export const CrossChainWrap = ({ chainId, picker }: { chainId: number; picker: React.ReactNode }) => {
  const src = useCctpSource(chainId);
  const stellar = useWallet();
  const { activeSeries } = useSeries();
  const toast = useToast();

  const [amount, setAmount] = useState('');
  const [terms, setTerms] = useState<SrTerms | null>(null);
  const [termsLoading, setTermsLoading] = useState(false);
  const [readiness, setReadiness] = useState<ReceiveReadiness | null>(null);
  const [readinessTick, setReadinessTick] = useState(0);
  const [vaultTrust, setVaultTrust] = useState<boolean | null>(null);
  const [swapOut, setSwapOut] = useState<bigint | null>(null);
  const [phase, setPhase] = useState<'idle' | 'checking' | 'approving' | 'burning' | 'journey'>('idle');
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState<WrapConfirm | null>(null);
  const [trustlineBusy, setTrustlineBusy] = useState(false);

  const env = src.environment;
  const c = activeSeries.contracts;
  const srUsdc = c?.usdc;
  const recipient = stellar.address ?? '';
  const amountUnits = useMemo(() => parseUsdcUnits(amount), [amount]);
  const { fee } = src.feeFor(amountUnits);
  const expected = toStellarUnits(amountUnits > fee ? amountUnits - fee : 0n);
  const conversion = useMemo(() => (srUsdc ? conversionFor(env, srUsdc) : undefined), [env, srUsdc]);
  const blocked = !c?.sr ? 'This series has no SR wrapper.' : conversion === undefined ? 'SR here takes a different USDC from the one Circle delivers, so bridged USDC could not be wrapped into it.' : null;
  const wrapEstimate = conversion ? swapOut : expected;
  const swapUnfair = Boolean(conversion) && swapOut !== null && expected > 0n && swapOut < swapFloor(expected);
  const issue = terms && amountUnits > 0n ? srTermsIssue(terms, toStellarUnits(amountUnits)) : null;
  const overBalance = src.balance !== null && amountUnits > src.balance;
  const needsTrustline = readiness?.exists === true && (!readiness.hasTrustline || (Boolean(conversion) && vaultTrust === false));
  const readinessIssue = !readiness
    ? null
    : !readiness.exists
      ? 'Your Stellar account is not activated yet. Fund it with XLM first.'
      : readiness.spendableXlm < MIN_XLM
        ? `Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet for the Stellar signatures.`
        : null;
  // Straight from the SR contract's own preview, never from a rate the page may not have loaded yet.
  const sharesEstimate = terms && wrapEstimate !== null && wrapEstimate > 0n ? terms.previewShares : null;
  const busy = phase !== 'idle';
  const sourceName = src.source?.name ?? 'the source chain';

  // The whole path, from USDC on the source chain to SR (with the testnet conversion hop).
  const source = src.source;
  const isSolana = src.isSolana;
  const converts = Boolean(conversion);
  const route = useMemo(
    () => (source ? crossIn(srWrapRoute('enter'), { short: source.short, name: source.name, solana: isSolana }, converts) : null),
    [source, isSolana, converts],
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

  useEffect(() => {
    if (!c?.sr || wrapEstimate === null || wrapEstimate <= 0n) {
      queueMicrotask(() => { setTerms(null); setTermsLoading(false); });
      return;
    }
    let active = true;
    queueMicrotask(() => { if (active) setTermsLoading(true); });
    const t = window.setTimeout(() => {
      void readSrTerms(c.sr, wrapEstimate).then((next) => {
        if (!active) return;
        setTerms(next);
        setTermsLoading(false);
      });
    }, 300);
    return () => { active = false; window.clearTimeout(t); };
  }, [c?.sr, wrapEstimate]);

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

  /** Everything that could leave bridged USDC unwrappable is checked before anything is sent. */
  const review = async () => {
    setPhase('checking');
    setFailed(false);
    setMessage('');
    try {
      if (blocked) throw new Error(blocked);
      const locked = await src.verifyRecipient(recipient);
      const { fee: liveFee, maxFee } = await src.prepare(amountUnits);
      const ready = await receiveReadiness(locked, CCTP_USDC[env]);
      setReadiness(ready);
      if (!ready.exists) throw new Error('Your Stellar account is not activated yet. Fund it with XLM first.');
      if (!ready.hasTrustline) throw new Error('Add the USDC trustline to your Stellar wallet first.');
      if (ready.spendableXlm < MIN_XLM) throw new Error(`Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet.`);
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
      const live = await readSrTerms(c!.sr, exp);
      const problem = srTermsIssue(live, toStellarUnits(amountUnits));
      if (problem || !live) throw new Error(TERMS_ISSUE_TEXT[problem ?? 'unavailable']);
      setTerms(live);
      setConfirm({ recipient: locked, maxFee, expected: exp, shares: live.previewShares });
      setPhase('idle');
    } catch (e) {
      setFailed(true);
      setMessage(e instanceof Error ? e.message : 'Could not check the wrap.');
      setPhase('idle');
    }
  };

  const start = async (cf: WrapConfirm) => {
    setConfirm(null);
    setFailed(false);
    const toastId = toast.push({ kind: 'pending', title: `Wrap from ${sourceName}`, message: 'Confirm in your wallet…' });
    // Every journey field is fixed BEFORE the burn, so nothing can throw once the USDC is sent.
    const sourceChain = src.source!;
    const journeyPlan: Omit<JourneyStart, 'id'> = {
      environment: env,
      sourceChainShort: sourceChain.short,
      sourceChainName: sourceChain.name,
      mode: src.mode,
      amount,
      amountUnits: amountUnits.toString(),
      maxFeeUnits: cf.maxFee.toString(),
      recipient: cf.recipient,
      seriesId: activeSeries.id,
      seriesName: activeSeries.name,
      vault: c!.vault,
      sr: c!.sr,
      usdc: c!.usdc,
      maturity: activeSeries.expiry,
      quotedRateBps: 0,
      quotedPayout: cf.shares.toString(),
      receiveUsdc: cctpUsdcContract(env),
      convert: conversion ?? null,
      target: 'sr',
    };
    const outcome = await trackedBurn(
      (onSubmitted) => src.burn({ amountUnits, recipient: cf.recipient, maxFee: cf.maxFee, onStatus: (status, text) => { setPhase(status); setMessage(text); }, onSubmitted }),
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
      toast.update(toastId, { kind: 'error', title: 'Wrap not started', message: text });
      return;
    }
    if (outcome.kind === 'failedAfterSend') {
      setPhase('idle');
      setFailed(true);
      const text = burnFailedAfterSendText(sourceChain.name, outcome.error);
      setMessage(text);
      toast.update(toastId, { kind: 'error', title: 'Wrap needs a check', message: text });
      return;
    }
    const hash = outcome.hash;
    setAmount('');
    setPhase('journey');
    setMessage(conversion
      ? 'Sent. Waiting for Circle, then you sign on Stellar to receive, convert and wrap.'
      : 'Sent. Waiting for Circle, then you sign twice on Stellar: receive, then wrap.');
    // Sent but not confirmed yet: Circle attests it once it lands; the journey waits for that.
    if (outcome.kind === 'pending') setMessage(burnPendingText(sourceChain.name));
    const j = await advanceJourney(hash);
    setPhase('idle');
    src.refreshBalance();
    if (j?.stage === 'complete') {
      setMessage('Wrapped into SR. It is in your Stellar wallet, earning the Blend rate.');
      toast.update(toastId, { kind: 'success', title: 'Wrapped into SR', message: `Wrapped from ${j.sourceChainName}.`, hash: j.depositHash ?? undefined });
    } else if (j?.termsIssue) {
      setFailed(true);
      setMessage('Your USDC arrived, but SR cannot take it right now. Choose what to do in the card below.');
      toast.update(toastId, { kind: 'error', title: 'Wrap needs your decision', message: 'Your USDC is safe in your Stellar wallet.' });
    } else {
      setFailed(true);
      setMessage(`${j?.error ?? 'Paused.'} Your progress is saved: continue from the card below.`);
      toast.update(toastId, { kind: 'error', title: 'Wrap paused', message: 'Continue from the SR Wrapper.' });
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
            : phase === 'journey' ? 'Bridging and wrapping…'
              : blocked ? 'Not available here'
                : amountUnits <= 0n ? 'Enter an amount'
                  : overBalance ? `Insufficient USDC on ${sourceName}`
                    : needsTrustline ? 'Add the USDC trustline first'
                      : issue ? 'SR cannot take this amount'
                        : swapUnfair ? 'No fair conversion right now'
                          : `Wrap from ${sourceName}`;
  const disabled = busy || closed || (stellar.isConnected && Boolean(src.address) && (
    !stellar.onCorrectNetwork || Boolean(blocked) || amountUnits <= 0n || overBalance || src.feeStatus !== 'ready' ||
    needsTrustline || Boolean(readinessIssue) || Boolean(issue) || termsLoading || !terms || swapUnfair ||
    (Boolean(conversion) && swapOut === null)
  ));

  return (
    <div className="space-y-4" data-testid="sr-crosschain-wrap">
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

      {/* Same divider and "You receive" box as the Stellar wrap, so switching "Pay with" to another
          chain changes only where the USDC comes from. */}
      <div className="flex justify-center">
        <ArrowDown className="h-4 w-4 text-muted-foreground" aria-hidden />
      </div>

      <div className="rounded-lg border bg-muted/30 p-3 text-sm">
        <div className="flex items-center justify-between">
          <span className="text-muted-foreground">You receive (SR)</span>
          <span className="flex items-center gap-2 font-medium tabular-nums">
            {termsLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : sharesEstimate !== null ? `≈ ${formatTokenUnits(sharesEstimate, 7, 4)}` : '—'}
          </span>
        </div>
      </div>

      {/* How the funds move, end to end. A preview only: once sent, the journey card below tracks
          each step. Not when SR here cannot take bridged USDC at all. */}
      {route && !blocked && (
        <FundRoute
          route={route}
          progress={{ state: 'idle' }}
          preview={amountUnits > 0n && !overBalance && !issue && !swapUnfair}
        />
      )}

      <div className="space-y-1.5 well rounded-lg p-3 text-[12.5px]">
        <div className="flex justify-between" data-testid="wrapped-row">
          <span className="flex items-center gap-1 text-muted-foreground">
            Wrapped into SR
            <InfoTooltip size={11} content="The USDC that reaches SR after Circle's fee (and, on testnet, the 1:1 conversion)." />
          </span>
          <span>{wrapEstimate !== null && wrapEstimate > 0n ? `${formatTokenUnits(wrapEstimate, 7, 4)} USDC` : '—'}</span>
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
              <InfoTooltip size={11} content="On testnet SR takes Blend's test USDC, not the USDC Circle delivers, so it is swapped 1-for-1 on the Stellar exchange first, with a 99% minimum." />
            </span>
            <span>{expected <= 0n ? '—' : swapOut === null ? '…' : `${formatTokenUnits(swapOut, 7, 4)} USDC`}</span>
          </div>
        )}
        <div className="flex justify-between gap-3">
          <span className="text-muted-foreground">You sign</span>
          <span className="text-right">{src.isSolana ? 'Send' : 'Approve + send'} on {sourceName}, then receive{conversion ? ' + convert' : ''} + wrap on Stellar</span>
        </div>
      </div>

      {blocked && <Notice tone="error">{blocked}</Notice>}
      {swapUnfair && <Notice tone="error">The Stellar exchange cannot convert this amount at a fair price right now. Try a smaller amount or again shortly.</Notice>}
      {issue && <Notice tone="error">{TERMS_ISSUE_TEXT[issue]}</Notice>}
      {readinessIssue && !closed && <Notice tone="error">{readinessIssue}</Notice>}
      {src.feeStatus === 'error' && <Notice tone="error">{src.feeError} Wraps from other chains pause until Circle&apos;s fee can be read.</Notice>}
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

      <DialogPrimitive.Root open={Boolean(confirm)} onOpenChange={(o) => { if (!o) setConfirm(null); }}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" />
          <DialogPrimitive.Content className="app-shell fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-xl" data-testid="wrap-confirm">
            <div className="flex items-start justify-between gap-3">
              <div>
                <DialogPrimitive.Title className="text-base font-semibold">Wrap from {sourceName}</DialogPrimitive.Title>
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
                  {conversion && <div className="flex justify-between gap-4"><span className="text-muted-foreground">Converted on Stellar</span><b>1-for-1, at least 99%</b></div>}
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Wrapped</span><b>≈ {formatTokenUnits(confirm.expected, 7, 4)} USDC</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You receive</span><b>≈ {formatTokenUnits(confirm.shares, 7, 4)} SR</b></div>
                </div>
                <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
                  If SR pauses deposits or fills its cap before your USDC arrives, nothing is wrapped: the USDC waits in your Stellar wallet for your decision.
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

// ── Unwrap SR to another chain ────────────────────────────────────────────────────────────────────

type UnwrapReview = { shares: bigint; usdc: bigint; burn: bigint; fee: bigint; arrives: bigint; partial: boolean };

/**
 * Unwrap `shares` of SR and send the USDC to the user's own wallet on `chainId`. Rendered by the SR
 * Wrapper in place of its Unwrap button when the user picks another chain in "Receive on".
 */
export const UnwrapToChain = ({
  chainId,
  shares,
  maxRedeemable,
  disabled,
  onStarted,
}: {
  chainId: number;
  shares: bigint;
  /** The pool's exit capacity in SR shares, or null when unconstrained. */
  maxRedeemable: bigint | null;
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
  const [checking, setChecking] = useState(false);
  const [review, setReview] = useState<UnwrapReview | null>(null);
  const [problem, setProblem] = useState('');

  const connect = () => {
    setProblem('');
    void src.connect().catch((e) => setProblem(e instanceof Error ? e.message : 'Could not connect.'));
  };

  /** Everything that could strand the USDC is checked before the first signature. */
  const check = async () => {
    if (!stellar.address || !handle || !chain || !c) return;
    setChecking(true);
    setProblem('');
    try {
      if (conversion === undefined) throw new Error('SR here pays a USDC that Circle cannot send from Stellar.');
      if (shares <= 0n) throw new Error('Enter an amount of SR to unwrap.');
      const ready = await receiveReadiness(stellar.address, CCTP_USDC[NETWORK_KEY]);
      if (!ready.exists) throw new Error('Your Stellar account is not activated.');
      // Circle's burn on Stellar spends Circle USDC: the trustline is needed on every network.
      if (!ready.hasTrustline) throw new Error(conversion
        ? 'Add a USDC (Circle) trustline to your Stellar wallet first: the USDC is converted into it before sending.'
        : 'Add a USDC (Circle) trustline to your Stellar wallet first: the USDC is sent to the other chain from it.');
      if (ready.spendableXlm < MIN_XLM) throw new Error(`Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet for the Stellar signatures.`);
      // What the unwrap pays: capped by the pool's exit capacity right now (the rest stays SR).
      const partial = maxRedeemable !== null && shares > maxRedeemable;
      const payable = partial ? maxRedeemable! : shares;
      const usdc = toBig(await readContract(c.sr, 'preview_redeem', [i128(payable)]));
      if (usdc <= 0n) throw new Error('The lending pool has no cash to pay an unwrap right now. Try again later.');
      let sendable = usdc;
      if (conversion) {
        const route = await quoteStrictSend(conversion.from, conversion.to, usdc);
        if (!route || route.output < swapFloor(usdc)) throw new Error('The Stellar exchange cannot convert this at a fair price right now. Try again shortly.');
        sendable = route.output;
      }
      const burn = burnableUnits(sendable);
      if (burn <= 0n) throw new Error('This amount is too small to send.');
      const { fee } = stellarBurnFee(burn, await fetchStellarSourceFeeBps(getCctpConfig(NETWORK_KEY), chain.domain));
      const arrives = (burn - fee) / 10n;
      if (arrives < MIN_CROSS_OUT_UNITS) throw new Error(TOO_SMALL_TO_SEND);
      setReview({ shares, usdc, burn, fee, arrives, partial });
    } catch (e) {
      setProblem(e instanceof Error ? e.message : 'Could not check the unwrap.');
    } finally {
      setChecking(false);
    }
  };

  const start = async () => {
    if (!review || !stellar.address || !handle || !chain || !c) return;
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
      source: 'sr',
      sr: c.sr,
      srShares: review.shares.toString(),
    }, Date.now());
    withdrawStore.add(j);
    onStarted();
    const toastId = toast.push({ kind: 'pending', title: `Unwrap to ${chain.name}`, message: 'Confirm each step in your wallets…' });
    const done = await advanceWithdrawal(j.id, { evm: handle });
    if (done?.stage === 'complete') toast.update(toastId, { kind: 'success', title: `USDC received on ${chain.name}`, message: 'Your SR was unwrapped and sent.' });
    else toast.update(toastId, { kind: 'error', title: 'Unwrap paused', message: done?.error ?? 'Continue it from the card below.' });
  };

  return (
    <>
      {!src.address ? (
        <Button className="w-full gap-1.5" variant="outline" onClick={connect} disabled={disabled || checking} data-testid="connect-dest-wallet">
          <Wallet size={15} /> Connect your {chain?.name ?? ''} wallet
        </Button>
      ) : (
        <Button className="w-full" disabled={disabled || checking || shares <= 0n} onClick={() => void check()}>
          {checking ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden /> : null}
          Unwrap to {chain?.name}
        </Button>
      )}
      {problem && <p className="mt-2 text-xs text-ember-text">{problem}</p>}

      <DialogPrimitive.Root open={Boolean(review)} onOpenChange={(o) => { if (!o) setReview(null); }}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" />
          <DialogPrimitive.Content className="app-shell fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-xl" data-testid="unwrap-confirm">
            <div className="flex items-start justify-between gap-3">
              <div>
                <DialogPrimitive.Title className="text-base font-semibold">Unwrap to {chain?.name}</DialogPrimitive.Title>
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
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You unwrap</span><b>{formatTokenUnits(review.shares, 7, 4)} SR</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Paid out on Stellar</span><b>≈ {formatTokenUnits(review.usdc, 7, 4)} USDC</b></div>
                  {conversion && <div className="flex justify-between gap-4"><span className="text-muted-foreground">Converted on Stellar</span><b>1-for-1, at least 99%</b></div>}
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Circle fee</span><b>{formatTokenUnits(review.fee, 7, 4)} USDC</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You receive on {chain?.name}</span><b>≈ {formatTokenUnits(review.arrives, 6, 6)} USDC</b></div>
                </div>
                {review.partial && (
                  <p className="mt-2 text-[11px] text-amber-600 dark:text-amber-500">The lending pool can only pay part of this right now; the rest stays as SR in your wallet.</p>
                )}
                <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
                  You sign on Stellar to unwrap{conversion ? ', convert' : ''}, approve and send, then once on {chain?.name} to receive
                  (it needs a little {chain?.nativeSymbol} for the network fee). Until it is sent, the USDC stays in your Stellar wallet.
                </p>
                <div className="mt-4 flex gap-2">
                  <Button variant="outline" className="flex-1" onClick={() => setReview(null)}>Cancel</Button>
                  <Button className="flex-1" onClick={() => void start()}>Confirm & unwrap</Button>
                </div>
              </>
            )}
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </>
  );
};
