import { useEffect, useMemo, useState } from 'react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { AlertTriangle, CircleGauge, Loader2, ShieldCheck, Wallet, X, Zap } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { InfoTooltip } from '@/components/ui/tooltip';
import { useWallet } from '@/context/WalletContext';
import { useSeries } from '@/context/SeriesContext';
import { useToast } from '@/context/ToastContext';
import { formatTokenUnits, getCctpConfig } from '@/lib/cctp';
import { NETWORK_KEY } from '@/lib/config';
import { shortenAddress } from '@/lib/stellar';
import { cn } from '@/lib/utils';
import { useCctpSource } from '@/lib/useCctpSource';
import { addAssetTrustline, quoteStrictSend, receiveReadiness, type ReceiveReadiness } from '@/lib/horizon';
import { addr, i128, readContract } from '@/lib/soroban';
import {
  BRIDGE_MARGIN_SECS,
  CCTP_USDC,
  TERMS_ISSUE_TEXT,
  cctpUsdcContract,
  conversionFor,
  createJourney,
  journeyStore,
  lpPlan,
  swapFloor,
  toStellarUnits,
  type LpPlan,
  type LpTerms,
  type JourneyStart,
} from '@/lib/bridgeJourney';
import { advanceJourney, readLpTerms } from '@/lib/bridgeJourneyRunner';
import { burnableUnits, fetchStellarSourceFeeBps, stellarBurnFee } from '@/lib/stellarCctp';
import { createWithdrawal, withdrawChains, withdrawConversionFor, withdrawStore } from '@/lib/withdrawJourney';
import { advanceWithdrawal, type EvmHandle } from '@/lib/withdrawJourneyRunner';
import {
  blendLpRoute,
  crossIn,
  crossOut,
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
 * Liquidity's cross-chain halves, on the same engines as the Fixed Vault and the SR Wrapper:
 *  - `CrossChainAddLiquidity`: the USDC side of an add comes from another chain. The PT side is
 *    the PT already in the Stellar wallet, exactly as in the Stellar-only add.
 *  - `RemoveToChain`: remove liquidity and receive it as USDC on another chain. The SR side is
 *    unwrapped; the PT side is sold on the pool before maturity (or kept as PT, the user's choice)
 *    and redeemed at face after it.
 *
 * The pool mints `min(by PT, by SR)` against a stated floor and takes only the matching amount of
 * each side, so an add can never overpay: whatever is not needed to match stays in the wallet.
 */

const MIN_XLM = MIN_STELLAR_XLM;
const ONE_USDC = 10_000_000n;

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
const ceilDiv = (a: bigint, b: bigint) => (b === 0n ? 0n : (a + b - 1n) / b);

/**
 * USDC (7-decimal, on Stellar) that pairs with `pt` at the pool's ratio, from terms read for exactly
 * 1 USDC (so `sr.previewShares` is SR per USDC). Plus 0.5%, so a small move in transit still leaves
 * enough; anything over stays as USDC in the wallet.
 */
const usdcForPt = (terms: LpTerms, pt: bigint): bigint => {
  if (terms.ptReserve <= 0n || terms.sr.previewShares <= 0n) return 0n;
  const sr = ceilDiv(pt * terms.srReserve, terms.ptReserve);
  const usdc = ceilDiv(sr * ONE_USDC, terms.sr.previewShares);
  return usdc + usdc / 200n;
};

// ── Add liquidity with USDC from another chain ────────────────────────────────────────────────────

type AddConfirm = { recipient: string; maxFee: bigint; sendUnits: bigint; arrive: bigint; plan: LpPlan };

export const CrossChainAddLiquidity = ({
  chainId,
  picker,
  ptUnits,
  ptHeld,
}: {
  chainId: number;
  picker: React.ReactNode;
  /** PT the user wants to pair, 7-decimal. */
  ptUnits: bigint;
  /** PT the Stellar wallet holds now. */
  ptHeld: bigint;
}) => {
  const src = useCctpSource(chainId);
  const stellar = useWallet();
  const { activeSeries } = useSeries();
  const toast = useToast();
  const [nowSecs] = useState(() => Math.floor(Date.now() / 1000));

  const [unitTerms, setUnitTerms] = useState<LpTerms | null>(null);
  const [readiness, setReadiness] = useState<ReceiveReadiness | null>(null);
  const [readinessTick, setReadinessTick] = useState(0);
  const [vaultTrust, setVaultTrust] = useState<boolean | null>(null);
  const [phase, setPhase] = useState<'idle' | 'checking' | 'approving' | 'burning' | 'journey'>('idle');
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState<AddConfirm | null>(null);
  const [trustlineBusy, setTrustlineBusy] = useState(false);

  const env = src.environment;
  const c = activeSeries.contracts;
  const recipient = stellar.address ?? '';
  const poolUsdc = c?.usdc;
  const conversion = useMemo(() => (poolUsdc ? conversionFor(env, poolUsdc) : undefined), [env, poolUsdc]);
  const blocked = !c?.market || !c?.pt
    ? 'This series has no liquidity pool.'
    : conversion === undefined
      ? 'This pool takes a different USDC from the one Circle delivers, so bridged USDC could not be added to it.'
      : nowSecs >= activeSeries.expiry
        ? 'This series has matured, so its pool takes no new liquidity.'
        : activeSeries.expiry - nowSecs < BRIDGE_MARGIN_SECS[src.mode]
          ? 'The pool closes before a transfer could safely finish. Add with USDC on Stellar instead.'
          : null;

  // The pool's ratio and SR's rate, refreshed when the series changes.
  useEffect(() => {
    if (!c?.market || !c?.sr) return;
    let active = true;
    const load = () => void readLpTerms(c.market, c.sr, ONE_USDC).then((t) => { if (active) setUnitTerms(t); });
    load();
    const t = window.setInterval(load, 30_000);
    return () => { active = false; window.clearInterval(t); };
  }, [c?.market, c?.sr]);

  // Stellar USDC needed, then what to send so it still arrives after Circle's fee.
  const needStellar = unitTerms && ptUnits > 0n ? usdcForPt(unitTerms, ptUnits) : 0n;
  const net6 = ceilDiv(needStellar, 10n);
  const sendUnits = net6 > 0n ? net6 + src.feeFor(net6 + src.feeFor(net6).fee).fee : 0n;
  const arrive = sendUnits > 0n ? toStellarUnits(sendUnits - src.feeFor(sendUnits).fee) : 0n;
  const overBalance = src.balance !== null && sendUnits > src.balance;
  const overPt = ptUnits > ptHeld;
  const previewPlan = useMemo(() => {
    if (!unitTerms || arrive <= 0n) return null;
    // Scale SR-per-USDC to the arriving amount for the preview (the journey re-reads it exactly).
    const terms: LpTerms = { ...unitTerms, sr: { ...unitTerms.sr, previewShares: (unitTerms.sr.previewShares * arrive) / ONE_USDC } };
    const res = lpPlan(terms, arrive, ptUnits, ptHeld, nowSecs);
    return res.issue === null ? res.plan : null;
  }, [unitTerms, arrive, ptUnits, ptHeld, nowSecs]);

  const needsTrustline = readiness?.exists === true && (!readiness.hasTrustline || (Boolean(conversion) && vaultTrust === false));
  const readinessIssue = !readiness
    ? null
    : !readiness.exists
      ? 'Your Stellar account is not activated yet. Fund it with XLM first.'
      : readiness.spendableXlm < MIN_XLM
        ? `Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet for the Stellar signatures.`
        : null;
  const busy = phase !== 'idle';
  const sourceName = src.source?.name ?? 'the source chain';
  // "How your funds move": USDC on the source chain, Circle CCTP to the Stellar wallet (and the
  // testnet conversion), then the same wrap + add (with the wallet's PT) as a Stellar add. A
  // preview only: the journey card tracks the steps once it runs.
  const sourceShort = src.source?.short;
  const sourceChainName = src.source?.name;
  const sourceSolana = src.isSolana;
  const convert = Boolean(conversion);
  const route = useMemo(
    () => (sourceShort && sourceChainName
      ? crossIn(blendLpRoute('enter'), { short: sourceShort, name: sourceChainName, solana: sourceSolana }, convert)
      : null),
    [sourceShort, sourceChainName, sourceSolana, convert],
  );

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

  /** Everything that could leave the bridged USDC unpairable is checked before anything is sent. */
  const review = async () => {
    setPhase('checking');
    setFailed(false);
    setMessage('');
    try {
      if (blocked) throw new Error(blocked);
      if (ptUnits <= 0n) throw new Error('Enter the PT you want to pair.');
      if (overPt) throw new Error('Your Stellar wallet holds less PT than that.');
      const locked = await src.verifyRecipient(recipient);
      const ready = await receiveReadiness(locked, CCTP_USDC[env]);
      setReadiness(ready);
      if (!ready.exists) throw new Error('Your Stellar account is not activated yet. Fund it with XLM first.');
      if (!ready.hasTrustline) throw new Error('Add the USDC trustline to your Stellar wallet first.');
      if (ready.spendableXlm < MIN_XLM) throw new Error(`Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet.`);
      // Size from the live pool, then the live fee.
      const fresh = await readLpTerms(c!.market, c!.sr, ONE_USDC);
      if (!fresh) throw new Error('The pool could not be read. Try again in a moment.');
      const need = usdcForPt(fresh, ptUnits);
      const n6 = ceilDiv(need, 10n);
      const first = await src.prepare(n6);
      const gross = n6 + first.fee;
      const { fee: liveFee, maxFee } = await src.prepare(gross);
      const send = n6 + liveFee;
      if (src.balance !== null && send > src.balance) throw new Error(`You need ${formatTokenUnits(send, 6, 4)} USDC on ${sourceName}.`);
      const bridged = toStellarUnits(send - liveFee);
      let exp = bridged;
      if (conversion) {
        const trusts = await receiveReadiness(locked, conversion.to);
        setVaultTrust(trusts.hasTrustline);
        if (!trusts.hasTrustline) throw new Error('Add the USDC trustline to your Stellar wallet first.');
        const route = await quoteStrictSend(conversion.from, conversion.to, bridged);
        if (!route || route.output < swapFloor(bridged)) throw new Error('The Stellar exchange cannot convert this at a fair price right now. Nothing was sent; try again shortly.');
        exp = route.output;
      }
      const live = await readLpTerms(c!.market, c!.sr, exp);
      const res = lpPlan(live, exp, ptUnits, ptHeld, Math.floor(Date.now() / 1000));
      if (res.issue !== null) {
        throw new Error(res.issue === 'unavailable' ? 'The pool could not be read. Try again in a moment.' : res.issue === 'matured' ? 'The pool has closed for this maturity.' : TERMS_ISSUE_TEXT[res.issue]);
      }
      setUnitTerms(fresh);
      setConfirm({ recipient: locked, maxFee, sendUnits: send, arrive: exp, plan: res.plan });
      setPhase('idle');
    } catch (e) {
      setFailed(true);
      setMessage(e instanceof Error ? e.message : 'Could not check the add.');
      setPhase('idle');
    }
  };

  const start = async (cf: AddConfirm) => {
    setConfirm(null);
    setFailed(false);
    const toastId = toast.push({ kind: 'pending', title: `Add liquidity from ${sourceName}`, message: 'Confirm in your wallet…' });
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
      vault: c!.vault,
      sr: c!.sr,
      usdc: c!.usdc,
      maturity: activeSeries.expiry,
      quotedRateBps: 0,
      quotedPayout: cf.plan.shares.toString(),
      receiveUsdc: cctpUsdcContract(env),
      convert: conversion ?? null,
      target: 'lp',
      market: c!.market,
      pt: c!.pt,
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
      const text = outcome.error instanceof Error ? outcome.error.message : 'Nothing was sent.';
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
    setMessage(conversion
      ? 'Sent. Waiting for Circle, then you sign on Stellar to receive, convert, wrap and add.'
      : 'Sent. Waiting for Circle, then you sign on Stellar to receive, wrap and add.');
    // Sent but not confirmed yet: Circle attests it once it lands; the journey waits for that.
    if (outcome.kind === 'pending') setMessage(burnPendingText(sourceChain.name));
    const j = await advanceJourney(hash);
    setPhase('idle');
    src.refreshBalance();
    if (j?.stage === 'complete') {
      setMessage('Liquidity added. It earns the pool’s swap fees; see it under Your Liquidity.');
      toast.update(toastId, { kind: 'success', title: 'Liquidity added', message: `With USDC from ${j.sourceChainName}.`, hash: j.depositHash ?? undefined });
    } else if (j?.termsIssue) {
      setFailed(true);
      setMessage('Your USDC arrived, but the pool cannot take it as planned. Choose what to do in the card below.');
      toast.update(toastId, { kind: 'error', title: 'Add needs your decision', message: 'Your USDC is safe in your Stellar wallet.' });
    } else {
      setFailed(true);
      setMessage(`${j?.error ?? 'Paused.'} Your progress is saved: continue from the card below.`);
      toast.update(toastId, { kind: 'error', title: 'Add paused', message: 'Continue from Liquidity.' });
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
            : phase === 'journey' ? 'Bridging and adding…'
              : blocked ? 'Not available here'
                : ptUnits <= 0n ? 'Enter a PT amount'
                  : overPt ? 'Insufficient PT'
                    : overBalance ? `Insufficient USDC on ${sourceName}`
                      : needsTrustline ? 'Add the USDC trustline first'
                        : `Add liquidity from ${sourceName}`;
  const disabled = busy || closed || (stellar.isConnected && Boolean(src.address) && (
    !stellar.onCorrectNetwork || Boolean(blocked) || ptUnits <= 0n || overPt || overBalance || src.feeStatus !== 'ready' ||
    needsTrustline || Boolean(readinessIssue) || !unitTerms || sendUnits <= 0n
  ));

  return (
    <div className="space-y-4" data-testid="lp-crosschain-add">
      {/* The same "USDC required" field as the Stellar add (read-only, matched to the PT above),
          with the source chain's balance and wallet controls in place of the Stellar ones. */}
      <AmountField
        label="USDC required"
        value={sendUnits > 0n ? formatTokenUnits(sendUnits, 6, 6) : ''}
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
        invalid={overBalance}
        hint={src.address && src.balanceStatus === 'error'
          ? `Switch your wallet to ${sourceName} to read its balance.`
          : unitTerms && unitTerms.ptReserve > 0n
            ? `Matched to your PT at the pool ratio, plus Circle's fee`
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

      {/* As on Stellar, the route strip follows the field directly (no divider: an add has no
          "you receive" side). The cross-chain summary comes after it. */}
      {route && (
        <FundRoute
          route={route}
          progress={{ state: 'idle' }}
          preview={ptUnits > 0n && sendUnits > 0n && !overPt && !overBalance && !blocked}
        />
      )}

      <div className="space-y-1.5 well rounded-lg p-3 text-[12.5px]">
        <div className="flex justify-between" data-testid="lp-adds-row">
          <span className="flex items-center gap-1 text-muted-foreground">
            You add
            <InfoTooltip size={11} content="The USDC is wrapped into SR (the pool's quote side) and added with your PT. The pool takes only the matching amount of each; anything left over stays in your Stellar wallet." />
          </span>
          <span>{previewPlan ? `≈ ${formatTokenUnits(previewPlan.pt, 7, 4)} PT + ${formatTokenUnits(arrive, 7, 4)} USDC` : '—'}</span>
        </div>
        <div className="flex justify-between">
          <span className="text-muted-foreground">LP shares</span>
          <span>{previewPlan ? `≈ ${formatTokenUnits(previewPlan.shares, 7, 4)}` : '—'}</span>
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
              <InfoTooltip size={11} content="On testnet the pool's SR takes Blend's test USDC, not the USDC Circle delivers, so it is swapped 1-for-1 on the Stellar exchange first, with a 99% minimum." />
            </span>
            <span>1-for-1, at least 99%</span>
          </div>
        )}
        <div className="flex justify-between gap-3">
          <span className="text-muted-foreground">You sign</span>
          <span className="text-right">{src.isSolana ? 'Send' : 'Approve + send'} on {sourceName}, then receive{conversion ? ' + convert' : ''} + wrap + add on Stellar</span>
        </div>
      </div>

      {blocked && <Notice tone="error">{blocked}</Notice>}
      {readinessIssue && !closed && <Notice tone="error">{readinessIssue}</Notice>}
      {src.feeStatus === 'error' && <Notice tone="error">{src.feeError} Adds from other chains pause until Circle&apos;s fee can be read.</Notice>}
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
          <DialogPrimitive.Content className="app-shell fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-xl" data-testid="lp-add-confirm">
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
                  {conversion && <div className="flex justify-between gap-4"><span className="text-muted-foreground">Converted on Stellar</span><b>1-for-1, at least 99%</b></div>}
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Paired with</span><b>≈ {formatTokenUnits(confirm.plan.pt, 7, 4)} PT from your wallet</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You receive</span><b>≈ {formatTokenUnits(confirm.plan.shares, 7, 4)} LP shares</b></div>
                </div>
                <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
                  The pool takes only the matching amount of each side; anything left over stays in your Stellar wallet. Keep the PT
                  in your wallet until this finishes. If the pool closes or pauses before your USDC arrives, nothing is added: the USDC
                  waits in your Stellar wallet for your decision.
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

/**
 * The route strip for a removal to another chain: the position comes out as PT + SR, the SR is
 * withdrawn from Blend (with the PT side sold on the pool when `sellPt`, or redeemed at face once
 * `matured`), then Circle CCTP carries the USDC to `chainId` (after the testnet conversion into
 * Circle's USDC, where the pool pays another). A preview: the journey card tracks the steps.
 */
export const RemoveToChainRoute = ({
  chainId,
  sellPt,
  matured,
  preview,
}: {
  chainId: number;
  sellPt: boolean;
  matured: boolean;
  preview: boolean;
}) => {
  const { activeSeries } = useSeries();
  const chain = withdrawChains().find((s) => s.chainId === chainId);
  const short = chain?.short;
  const name = chain?.name;
  const poolUsdc = activeSeries.contracts?.usdc;
  const convert = Boolean(poolUsdc && withdrawConversionFor(NETWORK_KEY, poolUsdc));
  const route = useMemo(() => {
    if (!short || !name) return null;
    // After maturity the PT side is not sold on the pool but redeemed at face through the router.
    const stellar = blendLpRoute('exit', sellPt, matured);
    return crossOut(stellar, { short, name }, convert);
  }, [short, name, sellPt, matured, convert]);
  return route ? <FundRoute route={route} progress={{ state: 'idle' }} preview={preview} /> : null;
};

type RemoveReview = {
  shares: bigint;
  pt: bigint;
  sr: bigint;
  ptUsdc: bigint;
  srUsdc: bigint;
  burn: bigint;
  fee: bigint;
  arrives: bigint;
  matured: boolean;
};

/**
 * Remove `shares` of liquidity and send it as USDC to the user's own wallet on `chainId`. Rendered by
 * the Liquidity panel in place of its Remove button when the user picks another chain.
 */
export const RemoveToChain = ({
  chainId,
  shares,
  disabled,
  onStarted,
}: {
  chainId: number;
  shares: bigint;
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
  const [nowSecs] = useState(() => Math.floor(Date.now() / 1000));
  const matured = nowSecs >= activeSeries.expiry;
  const [ptExit, setPtExit] = useState<'usdc' | 'keep'>('usdc');
  const exit = matured ? 'usdc' : ptExit;
  const [checking, setChecking] = useState(false);
  const [review, setReview] = useState<RemoveReview | null>(null);
  const [problem, setProblem] = useState('');

  const connect = () => {
    setProblem('');
    void src.connect().catch((e) => setProblem(e instanceof Error ? e.message : 'Could not connect.'));
  };

  /** Everything that could strand the funds is checked before the first signature. */
  const check = async () => {
    if (!stellar.address || !handle || !chain || !c?.market || !c.router || !c.pt) return;
    setChecking(true);
    setProblem('');
    try {
      if (conversion === undefined) throw new Error('This pool pays a USDC that Circle cannot send from Stellar.');
      if (shares <= 0n) throw new Error('Choose how much liquidity to remove.');
      const ready = await receiveReadiness(stellar.address, CCTP_USDC[NETWORK_KEY]);
      if (!ready.exists) throw new Error('Your Stellar account is not activated.');
      // Circle's burn on Stellar spends Circle USDC: the trustline is needed on every network.
      if (!ready.hasTrustline) throw new Error(conversion
        ? 'Add a USDC (Circle) trustline to your Stellar wallet first: the USDC is converted into it before sending.'
        : 'Add a USDC (Circle) trustline to your Stellar wallet first: the USDC is sent to the other chain from it.');
      if (ready.spendableXlm < MIN_XLM) throw new Error(`Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet for the Stellar signatures.`);
      const t = (await readContract(c.market, 'lp_position', [addr(stellar.address)])) as unknown[];
      const held = toBig(t[0]);
      if (held <= 0n) throw new Error('This wallet holds no liquidity in this pool.');
      const take = shares < held ? shares : held;
      const pt = (toBig(t[1]) * take) / held;
      const sr = (toBig(t[2]) * take) / held;
      const isMatured = Math.floor(Date.now() / 1000) >= activeSeries.expiry;
      let ptUsdc = 0n;
      if (exit === 'usdc' && pt > 0n) {
        ptUsdc = toBig(await readContract(c.router, isMatured ? 'quote_redeem_py_for_usdc' : 'quote_sell_pt_for_usdc', [i128(pt)]).catch(() => 0n));
        if (ptUsdc <= 0n) throw new Error(isMatured ? 'Your PT cannot be redeemed right now. Try again shortly.' : 'The pool cannot buy the PT side right now. Choose “Keep as PT” to send only the SR side, or try again shortly.');
      }
      const srUsdc = sr > 0n ? toBig(await readContract(c.sr, 'preview_redeem', [i128(sr)])) : 0n;
      const usdc = ptUsdc + srUsdc;
      if (usdc <= 0n) throw new Error('Nothing here would be sent.');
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
      setReview({ shares: take, pt, sr, ptUsdc, srUsdc, burn, fee, arrives, matured: isMatured });
    } catch (e) {
      setProblem(e instanceof Error ? e.message : 'Could not check the removal.');
    } finally {
      setChecking(false);
    }
  };

  const start = async () => {
    if (!review || !stellar.address || !handle || !chain || !c?.market || !c.router || !c.pt) return;
    setReview(null);
    const j = createWithdrawal({
      environment: NETWORK_KEY,
      recipient: stellar.address,
      seriesId: activeSeries.id,
      seriesName: activeSeries.name,
      vault: c.vault,
      vaultUsdc: c.usdc,
      receiptId: -1,
      expectedPayout: (review.ptUsdc + review.srUsdc).toString(),
      destChainId: chain.chainId,
      destChainName: chain.name,
      destShort: chain.short,
      destDomain: chain.domain,
      destRpcUrl: chain.rpcUrl,
      destExplorer: chain.explorer,
      destNativeSymbol: chain.nativeSymbol,
      destAddress: handle.address,
      convert: conversion ?? null,
      source: 'lp',
      sr: c.sr,
      market: c.market,
      router: c.router,
      pt: c.pt,
      expiry: activeSeries.expiry,
      lpShares: review.shares.toString(),
      ptExit: review.matured ? 'usdc' : exit,
      ptQuoteUnits: review.ptUsdc.toString(),
      ptQuoteFor: review.pt.toString(),
    }, Date.now());
    withdrawStore.add(j);
    onStarted();
    const toastId = toast.push({ kind: 'pending', title: `Remove liquidity to ${chain.name}`, message: 'Confirm each step in your wallets…' });
    const done = await advanceWithdrawal(j.id, { evm: handle });
    if (done?.stage === 'complete') toast.update(toastId, { kind: 'success', title: `USDC received on ${chain.name}`, message: 'Your liquidity was removed and sent.' });
    else toast.update(toastId, { kind: 'error', title: 'Removal paused', message: done?.error?.replace(/^PT_PRICE:/, '') ?? 'Continue it from the card below.' });
  };

  return (
    <>
      {!matured && (
        <div className="space-y-1.5">
          <div className="flex items-center gap-1 text-[12px] text-muted-foreground">
            The PT side
            <InfoTooltip size={11} content="Before maturity PT is worth a little under $1. Selling it on the pool sends it with the rest; keeping it leaves the PT in your Stellar wallet, to redeem at face after maturity." />
          </div>
          <div className="grid grid-cols-2 gap-1 well rounded-lg p-1" role="radiogroup" aria-label="The PT side">
            {([['usdc', 'Sell for USDC, send it too'], ['keep', 'Keep as PT on Stellar']] as const).map(([k, label]) => (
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
      )}
      <RemoveToChainRoute chainId={chainId} sellPt={exit === 'usdc'} matured={matured} preview={!disabled && shares > 0n} />
      {!src.address ? (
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
          <DialogPrimitive.Content className="app-shell fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-xl" data-testid="lp-remove-confirm">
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
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Into</span><b>≈ {formatTokenUnits(review.pt, 7, 4)} PT + {formatTokenUnits(review.sr, 7, 4)} SR</b></div>
                  {review.ptUsdc > 0n ? (
                    <div className="flex justify-between gap-4"><span className="text-muted-foreground">{review.matured ? 'PT redeemed at face' : 'PT sold on the pool'}</span><b>≈ {formatTokenUnits(review.ptUsdc, 7, 4)} USDC</b></div>
                  ) : (
                    <div className="flex justify-between gap-4"><span className="text-muted-foreground">PT</span><b>Stays in your Stellar wallet</b></div>
                  )}
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">SR unwrapped</span><b>≈ {formatTokenUnits(review.srUsdc, 7, 4)} USDC</b></div>
                  {conversion && <div className="flex justify-between gap-4"><span className="text-muted-foreground">Converted on Stellar</span><b>1-for-1, at least 99%</b></div>}
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Circle fee</span><b>{formatTokenUnits(review.fee, 7, 4)} USDC</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You receive on {chain?.name}</span><b>≈ {formatTokenUnits(review.arrives, 6, 6)} USDC</b></div>
                </div>
                <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
                  You sign on Stellar to remove{review.ptUsdc > 0n ? (review.matured ? ', redeem the PT' : ', sell the PT') : ''}, unwrap{conversion ? ', convert' : ''},
                  approve and send, then once on {chain?.name} to receive (it needs a little {chain?.nativeSymbol} for the network fee).
                  Each Stellar step has a floor 1% under its quote. If the lending pool is short of cash, the SR it cannot pay stays as
                  SR in your wallet. Until it is sent, everything stays in your Stellar wallet.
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
    </>
  );
};
