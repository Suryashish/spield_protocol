import { useEffect, useMemo, useState } from 'react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { AlertTriangle, ArrowDown, CircleGauge, Loader2, ShieldCheck, Wallet, X, Zap } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { InfoTooltip } from '@/components/ui/tooltip';
import { useWallet } from '@/context/WalletContext';
import { useSeries } from '@/context/SeriesContext';
import { useProtocol } from '@/context/ProtocolContext';
import { useToast } from '@/context/ToastContext';
import { formatTokenUnits, getCctpConfig, parseUsdcUnits } from '@/lib/cctp';
import { MIN_MINT_BASE_UNITS, NETWORK_KEY } from '@/lib/config';
import { shortenAddress } from '@/lib/stellar';
import { cn } from '@/lib/utils';
import { useCctpSource } from '@/lib/useCctpSource';
import { addAssetTrustline, quoteStrictSend, receiveReadiness, setupSrPtTrustline, type ReceiveReadiness } from '@/lib/horizon';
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
  type SrTerms,
  type StellarAsset,
  type JourneyStart,
} from '@/lib/bridgeJourney';
import { advanceJourney, readSrTerms } from '@/lib/bridgeJourneyRunner';
import { burnableUnits, fetchStellarSourceFeeBps, maxBurnPerMessage, stellarBurnFee } from '@/lib/stellarCctp';
import { createWithdrawal, withdrawChains, withdrawConversionFor, withdrawStore } from '@/lib/withdrawJourney';
import { advanceWithdrawal, type EvmHandle } from '@/lib/withdrawJourneyRunner';
import {
  crossIn,
  mintRoute,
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
 * The Deposit page's cross-chain halves, on the same engines as the Fixed Vault, the SR Wrapper and
 * Liquidity:
 *  - `CrossChainMint`: pay with USDC on another chain; it is received on Stellar (converted on
 *    testnet), wrapped into SR, and split into equal PT + YT at par (`mint_py`).
 *  - `RedeemPyToChain`: redeem PT (after maturity) or combine PT + YT (before it) at face through the
 *    router, and receive the USDC on another chain.
 *
 * A mint has no price to protect (it is at par), so beyond the bridge itself the checks are the
 * series' maturity, SR's pause switch and deposit cap, the yield engine's pause switch, and the PT
 * trustline the mint delivers into.
 */

const MIN_XLM = MIN_STELLAR_XLM;
/** `py_index` is a 12-decimal scalar (SR → face). */
const INDEX_SCALE = 1_000_000_000_000n;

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

/** `CODE:ISSUER` → a classic asset, or null when malformed. */
const parseAsset = (s: string | undefined): StellarAsset | null => {
  if (!s) return null;
  const [code, issuer] = s.split(':');
  return code && issuer ? { code, issuer } : null;
};

/** PT (= YT) face `mint_py` gives for `sr` at `index`: `sr × index / 1e12`, rounded down. */
const faceFor = (sr: bigint, index: bigint): bigint => (sr * index) / INDEX_SCALE;

// ── Mint PT + YT with USDC from another chain ─────────────────────────────────────────────────────

type MintConfirm = { recipient: string; maxFee: bigint; expected: bigint; shares: bigint; face: bigint };

export const CrossChainMint = ({ chainId, picker }: { chainId: number; picker: React.ReactNode }) => {
  const src = useCctpSource(chainId);
  const stellar = useWallet();
  const { activeSeries } = useSeries();
  const protocol = useProtocol();
  const toast = useToast();
  const [nowSecs] = useState(() => Math.floor(Date.now() / 1000));

  const [amount, setAmount] = useState('');
  const [terms, setTerms] = useState<SrTerms | null>(null);
  const [termsLoading, setTermsLoading] = useState(false);
  const [engine, setEngine] = useState<{ paused: boolean | null; index: bigint | null } | null>(null);
  const [readiness, setReadiness] = useState<ReceiveReadiness | null>(null);
  const [readinessTick, setReadinessTick] = useState(0);
  const [vaultTrust, setVaultTrust] = useState<boolean | null>(null);
  const [ptTrust, setPtTrust] = useState<boolean | null>(null);
  const [swapOut, setSwapOut] = useState<bigint | null>(null);
  const [phase, setPhase] = useState<'idle' | 'checking' | 'approving' | 'burning' | 'journey'>('idle');
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState<MintConfirm | null>(null);
  const [trustlineBusy, setTrustlineBusy] = useState(false);
  const [ptBusy, setPtBusy] = useState(false);

  const env = src.environment;
  const c = activeSeries.contracts;
  const srUsdc = c?.usdc;
  const sr = c?.sr;
  const yieldEngine = c?.yieldEngine;
  const ptAssetStr = c?.ptAsset;
  const recipient = stellar.address ?? '';
  const amountUnits = useMemo(() => parseUsdcUnits(amount), [amount]);
  const { fee } = src.feeFor(amountUnits);
  const expected = toStellarUnits(amountUnits > fee ? amountUnits - fee : 0n);
  const conversion = useMemo(() => (srUsdc ? conversionFor(env, srUsdc) : undefined), [env, srUsdc]);
  const ptAsset = useMemo(() => parseAsset(ptAssetStr), [ptAssetStr]);
  const blocked = !c?.sr || !c?.yieldEngine || !c?.pt || !ptAsset
    ? 'This series cannot mint PT + YT here.'
    : conversion === undefined
      ? 'This series takes a different USDC from the one Circle delivers, so bridged USDC could not be minted into it.'
      : nowSecs >= activeSeries.expiry
        ? 'This series has matured, so minting is closed.'
        : activeSeries.expiry - nowSecs < BRIDGE_MARGIN_SECS[src.mode]
          ? 'This series matures before a transfer could safely finish. Deposit with USDC on Stellar instead.'
          : null;
  // What reaches SR: after Circle's fee and, on testnet, the 1:1 conversion.
  const wrapEstimate = conversion ? swapOut : expected;
  const swapUnfair = Boolean(conversion) && swapOut !== null && expected > 0n && swapOut < swapFloor(expected);
  const belowMinimum = wrapEstimate !== null && wrapEstimate > 0n && wrapEstimate < MIN_MINT_BASE_UNITS;
  const issue = terms && amountUnits > 0n ? srTermsIssue(terms, toStellarUnits(amountUnits)) : null;
  const enginePaused = engine?.paused === true;
  const overBalance = src.balance !== null && amountUnits > src.balance;
  const needsTrustline = readiness?.exists === true && (!readiness.hasTrustline || (Boolean(conversion) && vaultTrust === false));
  const needsPt = readiness?.exists === true && ptTrust === false;
  const readinessIssue = !readiness
    ? null
    : !readiness.exists
      ? 'Your Stellar account is not activated yet. Fund it with XLM first.'
      : readiness.spendableXlm < MIN_XLM
        ? `Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet for the Stellar signatures.`
        : null;
  // Straight from SR's own preview and the yield engine's index: mint_py gives SR × index of each.
  const sharesEstimate = terms && wrapEstimate !== null && wrapEstimate > 0n ? terms.previewShares : null;
  const faceEstimate = sharesEstimate !== null
    ? engine?.index ? faceFor(sharesEstimate, engine.index) : wrapEstimate
    : null;
  const busy = phase !== 'idle';
  const sourceName = src.source?.name ?? 'the source chain';
  // "How your funds move": USDC on the source chain, Circle CCTP to the Stellar wallet (and the
  // testnet conversion), then the same wrap + mint as a Stellar deposit. A preview only: the
  // journey card tracks the steps once it runs.
  const sourceShort = src.source?.short;
  const sourceChainName = src.source?.name;
  const sourceSolana = src.isSolana;
  const convert = Boolean(conversion);
  const route = useMemo(
    () => (sourceShort && sourceChainName
      ? crossIn(mintRoute('enter'), { short: sourceShort, name: sourceChainName, solana: sourceSolana }, convert)
      : null),
    [sourceShort, sourceChainName, sourceSolana, convert],
  );

  // The yield engine's pause switch and index, refreshed while the panel is open.
  useEffect(() => {
    if (!yieldEngine) {
      queueMicrotask(() => setEngine(null));
      return;
    }
    let active = true;
    const load = () => {
      void Promise.all([
        readContract(yieldEngine, 'is_paused', []).then((v) => v === true).catch(() => null),
        readContract(yieldEngine, 'py_index', []).then(toBig).catch(() => null),
      ]).then(([paused, index]) => { if (active) setEngine({ paused, index: index !== null && index > 0n ? index : null }); });
    };
    load();
    const t = window.setInterval(load, 30_000);
    return () => { active = false; window.clearInterval(t); };
  }, [yieldEngine]);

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
    if (!sr || wrapEstimate === null || wrapEstimate <= 0n) {
      queueMicrotask(() => { setTerms(null); setTermsLoading(false); });
      return;
    }
    let active = true;
    queueMicrotask(() => { if (active) setTermsLoading(true); });
    const t = window.setTimeout(() => {
      void readSrTerms(sr, wrapEstimate).then((next) => {
        if (!active) return;
        setTerms(next);
        setTermsLoading(false);
      });
    }, 300);
    return () => { active = false; window.clearTimeout(t); };
  }, [sr, wrapEstimate]);

  useEffect(() => {
    if (!recipient) {
      queueMicrotask(() => { setReadiness(null); setPtTrust(null); });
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
    if (ptAsset) {
      void receiveReadiness(recipient, ptAsset)
        .then((r) => { if (active) setPtTrust(r.exists ? r.hasTrustline : null); })
        .catch(() => { if (active) setPtTrust(null); });
    }
    return () => { active = false; };
  }, [recipient, env, readinessTick, conversion, ptAsset]);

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

  // PT is a classic asset: the mint can only deliver it to a wallet that trusts it.
  const enablePt = async () => {
    setPtBusy(true);
    try {
      await setupSrPtTrustline(recipient);
      setFailed(false);
      setMessage('PT enabled. Your wallet can now receive it.');
      void protocol.refresh();
    } catch (e) {
      setFailed(true);
      setMessage(e instanceof Error ? e.message : 'PT could not be enabled.');
    } finally {
      setPtBusy(false);
      setReadinessTick((n) => n + 1);
    }
  };

  /** Everything that could leave the bridged USDC unmintable is checked before anything is sent. */
  const review = async () => {
    setPhase('checking');
    setFailed(false);
    setMessage('');
    try {
      if (blocked) throw new Error(blocked);
      if (amountUnits <= 0n) throw new Error('Enter an amount.');
      if (overBalance) throw new Error(`You hold less USDC than that on ${sourceName}.`);
      if (activeSeries.expiry - Math.floor(Date.now() / 1000) < BRIDGE_MARGIN_SECS[src.mode]) {
        throw new Error('This series matures before a transfer could safely finish. Deposit with USDC on Stellar instead.');
      }
      const locked = await src.verifyRecipient(recipient);
      const { fee: liveFee, maxFee } = await src.prepare(amountUnits);
      if (amountUnits <= liveFee) throw new Error('This amount does not cover Circle’s fee.');
      const ready = await receiveReadiness(locked, CCTP_USDC[env]);
      setReadiness(ready);
      if (!ready.exists) throw new Error('Your Stellar account is not activated yet. Fund it with XLM first.');
      if (!ready.hasTrustline) throw new Error('Add the USDC trustline to your Stellar wallet first.');
      if (ready.spendableXlm < MIN_XLM) throw new Error(`Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet.`);
      const ptReady = await receiveReadiness(locked, ptAsset!);
      setPtTrust(ptReady.hasTrustline);
      if (!ptReady.hasTrustline) throw new Error('Enable PT in your Stellar wallet first, so it can receive the PT this mints.');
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
      if (exp < MIN_MINT_BASE_UNITS) throw new Error('This amount is too small to mint.');
      const live = await readSrTerms(c!.sr, exp);
      const problem = srTermsIssue(live, toStellarUnits(amountUnits));
      if (problem || !live) throw new Error(TERMS_ISSUE_TEXT[problem ?? 'unavailable']);
      if (live.previewShares <= 0n) throw new Error('This amount is too small to mint.');
      const [paused, index] = await Promise.all([
        readContract(c!.yieldEngine, 'is_paused', []).then((v) => v === true).catch(() => null),
        readContract(c!.yieldEngine, 'py_index', []).then(toBig).catch(() => null),
      ]);
      if (paused === null) throw new Error('The yield engine could not be read. Try again in a moment.');
      if (paused) throw new Error('Minting is paused right now. Nothing was sent.');
      const face = index !== null && index > 0n ? faceFor(live.previewShares, index) : exp;
      if (face <= 0n) throw new Error('This amount is too small to mint.');
      setTerms(live);
      setEngine({ paused, index: index !== null && index > 0n ? index : null });
      setConfirm({ recipient: locked, maxFee, expected: exp, shares: live.previewShares, face });
      setPhase('idle');
    } catch (e) {
      setFailed(true);
      setMessage(e instanceof Error ? e.message : 'Could not check the deposit.');
      setPhase('idle');
    }
  };

  const start = async (cf: MintConfirm) => {
    setConfirm(null);
    setFailed(false);
    const toastId = toast.push({ kind: 'pending', title: `Deposit from ${sourceName}`, message: 'Confirm in your wallet…' });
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
      quotedPayout: cf.face.toString(),
      quotedFor: cf.expected.toString(),
      receiveUsdc: cctpUsdcContract(env),
      convert: conversion ?? null,
      target: 'mint',
      market: c!.market,
      pt: c!.pt,
      yieldEngine: c!.yieldEngine,
      router: c!.router,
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
    setAmount('');
    setPhase('journey');
    setMessage(conversion
      ? 'Sent. Waiting for Circle, then you sign on Stellar to receive, convert, wrap and mint.'
      : 'Sent. Waiting for Circle, then you sign on Stellar to receive, wrap and mint.');
    // Sent but not confirmed yet: Circle attests it once it lands; the journey waits for that.
    if (outcome.kind === 'pending') setMessage(burnPendingText(sourceChain.name));
    const j = await advanceJourney(hash);
    setPhase('idle');
    src.refreshBalance();
    void protocol.refresh();
    if (j?.stage === 'complete') {
      const out = j.outUnits ? `${formatTokenUnits(BigInt(j.outUnits), 7, 4)} ` : '';
      setMessage(`Minted ${out}PT + ${out}YT. They are in your Stellar wallet.`);
      toast.update(toastId, { kind: 'success', title: 'PT + YT minted', message: `With USDC from ${j.sourceChainName}.`, hash: j.depositHash ?? undefined });
    } else if (j?.stage === 'kept') {
      setFailed(true);
      setMessage('The series matured before the mint, so nothing was minted. Your USDC was wrapped into SR and is in your Stellar wallet, still earning.');
      toast.update(toastId, { kind: 'error', title: 'Kept as SR', message: 'The series matured before the mint.' });
    } else if (j?.termsIssue) {
      setFailed(true);
      setMessage('Your USDC arrived, but it cannot be minted right now. Choose what to do in the card below.');
      toast.update(toastId, { kind: 'error', title: 'Deposit needs your decision', message: 'Your USDC is safe in your Stellar wallet.' });
    } else {
      setFailed(true);
      setMessage(`${j?.error ?? 'Paused.'} Your progress is saved: continue from the card below.`);
      toast.update(toastId, { kind: 'error', title: 'Deposit paused', message: 'Continue from Deposit.' });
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
            : phase === 'journey' ? 'Bridging and minting…'
              : blocked ? 'Not available here'
                : amountUnits <= 0n ? 'Enter an amount'
                  : overBalance ? `Insufficient USDC on ${sourceName}`
                    : needsTrustline ? 'Add the USDC trustline first'
                      : needsPt ? 'Enable PT first'
                        : belowMinimum ? 'Amount too small'
                          : issue ? 'SR cannot take this amount'
                            : enginePaused ? 'Minting paused'
                              : swapUnfair ? 'No fair conversion right now'
                                : `Deposit from ${sourceName}`;
  const disabled = busy || closed || (stellar.isConnected && Boolean(src.address) && (
    !stellar.onCorrectNetwork || Boolean(blocked) || amountUnits <= 0n || overBalance || src.feeStatus !== 'ready' ||
    needsTrustline || needsPt || Boolean(readinessIssue) || Boolean(issue) || belowMinimum || enginePaused ||
    termsLoading || !terms || swapUnfair || (Boolean(conversion) && swapOut === null)
  ));

  return (
    <div className="space-y-4" data-testid="deposit-crosschain-mint">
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

      {/* Same divider and PT / YT receive fields as the Stellar deposit, so switching "Pay with"
          to another chain changes only where the USDC comes from. */}
      <div className="flex items-center gap-3 py-0.5">
        <span className="rule-soft flex-1" aria-hidden="true" />
        <span className="grid size-7 shrink-0 place-items-center rounded-full border border-border bg-card text-subtle shadow-float-sm">
          <ArrowDown size={12} />
        </span>
        <span className="rule-soft flex-1" aria-hidden="true" />
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        {(['PT', 'YT'] as const).map((t) => (
          <div key={t} data-testid={`mint-receive-${t.toLowerCase()}`}>
            <AmountField
              label="You receive"
              token={t}
              value={termsLoading ? '…' : faceEstimate !== null ? `≈ ${formatTokenUnits(faceEstimate, 7, 4)}` : ''}
            />
          </div>
        ))}
      </div>

      {route && (
        <FundRoute
          route={route}
          progress={{ state: 'idle' }}
          preview={amountUnits > 0n && !overBalance && !blocked}
        />
      )}

      <div className="space-y-1.5 well rounded-lg p-3 text-[12.5px]">
        <div className="flex justify-between" data-testid="minted-row">
          <span className="flex items-center gap-1 text-muted-foreground">
            Minted at par from
            <InfoTooltip size={11} content="The USDC that reaches Stellar after Circle's fee (and, on testnet, the 1:1 conversion). All of it is wrapped into SR and split into equal PT + YT at par: about 1 PT + 1 YT per USDC." />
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
          <span className="text-right">{src.isSolana ? 'Send' : 'Approve + send'} on {sourceName}, then receive{conversion ? ' + convert' : ''} + wrap + mint on Stellar</span>
        </div>
      </div>

      {blocked && <Notice tone="error">{blocked}</Notice>}
      {swapUnfair && <Notice tone="error">The Stellar exchange cannot convert this amount at a fair price right now. Try a smaller amount or again shortly.</Notice>}
      {belowMinimum && <Notice tone="error">This amount is too small to mint.</Notice>}
      {issue && <Notice tone="error">{TERMS_ISSUE_TEXT[issue]}</Notice>}
      {enginePaused && <Notice tone="error">Minting is paused right now. Deposits from other chains wait until it reopens.</Notice>}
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
      {needsPt && (
        <div className="space-y-2" data-testid="mint-enable-pt">
          <Notice tone="muted">PT is an ordinary Stellar asset, so your wallet has to trust it before the mint can deliver it. It is free and takes one signature; YT needs nothing.</Notice>
          <Button size="sm" variant="outline" className="w-full" disabled={ptBusy} onClick={() => void enablePt()}>
            {ptBusy ? <Loader2 size={13} className="mr-1.5 animate-spin" /> : <ShieldCheck size={13} className="mr-1.5" />}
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
          <DialogPrimitive.Content className="app-shell fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-xl" data-testid="mint-confirm">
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
                  {conversion && <div className="flex justify-between gap-4"><span className="text-muted-foreground">Converted on Stellar</span><b>1-for-1, at least 99%</b></div>}
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Wrapped into SR</span><b>≈ {formatTokenUnits(confirm.expected, 7, 4)} USDC → {formatTokenUnits(confirm.shares, 7, 4)} SR</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You receive</span><b>≈ {formatTokenUnits(confirm.face, 7, 4)} PT + {formatTokenUnits(confirm.face, 7, 4)} YT</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Matures</span><b>{new Date(activeSeries.expiry * 1000).toLocaleDateString()}</b></div>
                </div>
                <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
                  You sign on Stellar to receive{conversion ? ', convert' : ''}, wrap and mint. If SR or minting pauses, or SR fills
                  its cap, before your USDC arrives, nothing is wrapped: the USDC waits in your Stellar wallet for your decision. If
                  the series matures between the wrap and the mint, the SR stays in your wallet, still earning.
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

// ── Redeem / Combine to another chain ─────────────────────────────────────────────────────────────

type RedeemReview = { amount: bigint; matured: boolean; usdc: bigint; burn: bigint; fee: bigint; arrives: bigint };

/**
 * Redeem `amount` of PT (after maturity) or combine `amount` of PT + YT (before it) at face, and send
 * the USDC to the user's own wallet on `chainId`. Rendered by the Deposit panel in place of its
 * Redeem / Combine button when the user picks another chain in "Receive on".
 */
export const RedeemPyToChain = ({
  chainId,
  amount,
  matured,
  disabled,
  onStarted,
}: {
  chainId: number;
  /** PT to redeem (and, before maturity, YT to burn with it), 7-decimal. */
  amount: bigint;
  matured: boolean;
  disabled: boolean;
  onStarted: () => void;
}) => {
  const stellar = useWallet();
  const toast = useToast();
  const protocol = useProtocol();
  const { activeSeries } = useSeries();
  const src = useCctpSource(chainId);
  const handle: EvmHandle | null = src.address && src.evmProvider ? { address: src.address, provider: src.evmProvider, activate: src.activate } : null;
  const chain = withdrawChains().find((s) => s.chainId === chainId);
  const c = activeSeries.contracts;
  const conversion = c ? withdrawConversionFor(NETWORK_KEY, c.usdc) : undefined;
  const [checking, setChecking] = useState(false);
  const [review, setReview] = useState<RedeemReview | null>(null);
  const [problem, setProblem] = useState('');
  const verb = matured ? 'Redeem' : 'Combine';

  const connect = () => {
    setProblem('');
    void src.connect().catch((e) => setProblem(e instanceof Error ? e.message : 'Could not connect.'));
  };

  /** Everything that could strand the funds is checked before the first signature. */
  const check = async () => {
    if (!stellar.address || !handle || !chain || !c?.router || !c.pt || !c.yieldEngine) return;
    setChecking(true);
    setProblem('');
    try {
      if (conversion === undefined) throw new Error('This series pays a USDC that Circle cannot send from Stellar.');
      if (amount <= 0n) throw new Error('Enter an amount to redeem.');
      const ready = await receiveReadiness(stellar.address, CCTP_USDC[NETWORK_KEY]);
      if (!ready.exists) throw new Error('Your Stellar account is not activated.');
      // Circle's USDC is what is burned (and, on mainnet, also what the redemption pays).
      if (!ready.hasTrustline) {
        throw new Error(conversion
          ? 'Add a USDC (Circle) trustline to your Stellar wallet first: the USDC is converted into it before sending.'
          : 'Add the USDC trustline to your Stellar wallet first: the redemption pays USDC into it before sending.');
      }
      if (ready.spendableXlm < MIN_XLM) throw new Error(`Keep at least ${MIN_XLM} spendable XLM in your Stellar wallet for the Stellar signatures.`);
      if (conversion) {
        // The redemption pays the series' USDC first: the wallet must be able to hold it.
        const paysIn = await receiveReadiness(stellar.address, conversion.from);
        if (!paysIn.hasTrustline) throw new Error('Add the series’ USDC trustline to your Stellar wallet first: the redemption pays into it before converting.');
      }
      const isMatured = Math.floor(Date.now() / 1000) >= activeSeries.expiry;
      // What the wallet holds now: PT, and (before maturity) the YT burned with it.
      const [ptHeld, ytHeld] = await Promise.all([
        readContract(c.pt, 'balance', [addr(stellar.address)]).then(toBig),
        isMatured ? Promise.resolve(null) : readContract(c.yieldEngine, 'balance', [addr(stellar.address)]).then(toBig),
      ]);
      if (ptHeld < amount) throw new Error('Your Stellar wallet holds less PT than that.');
      if (ytHeld !== null && ytHeld < amount) throw new Error('Before maturity this burns equal PT and YT, and your wallet holds less YT than that.');
      const usdc = toBig(await readContract(c.router, 'quote_redeem_py_for_usdc', [i128(amount)]).catch(() => 0n));
      if (usdc <= 0n) throw new Error('Your PT cannot be redeemed right now. Try again shortly.');
      let sendable = usdc;
      if (conversion) {
        const route = await quoteStrictSend(conversion.from, conversion.to, usdc);
        if (!route || route.output < swapFloor(usdc)) throw new Error('The Stellar exchange cannot convert this at a fair price right now. Try again shortly.');
        sendable = route.output;
      }
      const burn = burnableUnits(sendable);
      if (burn <= 0n) throw new Error('This amount is too small to send.');
      const max = await maxBurnPerMessage(NETWORK_KEY);
      if (max !== null && burn > max) throw new Error(`Circle limits one transfer to ${formatTokenUnits(max, 7, 2)} USDC. Redeem a smaller amount, or to Stellar.`);
      const { fee } = stellarBurnFee(burn, await fetchStellarSourceFeeBps(getCctpConfig(NETWORK_KEY), chain.domain));
      const arrives = (burn - fee) / 10n;
      if (arrives < MIN_CROSS_OUT_UNITS) throw new Error(TOO_SMALL_TO_SEND);
      setReview({ amount, matured: isMatured, usdc, burn, fee, arrives });
    } catch (e) {
      setProblem(e instanceof Error ? e.message : 'Could not check the redemption.');
    } finally {
      setChecking(false);
    }
  };

  const start = async () => {
    if (!review || !stellar.address || !handle || !chain || !c?.router || !c.pt || !c.yieldEngine) return;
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
      source: 'redeemPy',
      sr: c.sr,
      market: c.market,
      router: c.router,
      pt: c.pt,
      yieldEngine: c.yieldEngine,
      expiry: activeSeries.expiry,
      ptOutUnits: review.amount.toString(),
    }, Date.now());
    withdrawStore.add(j);
    onStarted();
    const title = review.matured ? 'Redeem' : 'Combine';
    const toastId = toast.push({ kind: 'pending', title: `${title} to ${chain.name}`, message: 'Confirm each step in your wallets…' });
    const done = await advanceWithdrawal(j.id, { evm: handle });
    void protocol.refresh();
    if (done?.stage === 'complete') toast.update(toastId, { kind: 'success', title: `USDC received on ${chain.name}`, message: review.matured ? 'Your PT was redeemed at face and sent.' : 'Your PT + YT were combined at face and sent.' });
    else toast.update(toastId, { kind: 'error', title: `${title} paused`, message: done?.error?.replace(/^PT_PRICE:/, '') ?? 'Continue it from the card below.' });
  };

  return (
    <>
      {!src.address ? (
        <Button className="h-11 w-full gap-1.5" variant="outline" onClick={connect} disabled={disabled || checking} data-testid="connect-dest-wallet">
          <Wallet size={15} /> Connect your {chain?.name ?? ''} wallet
        </Button>
      ) : (
        <Button className="h-11 w-full" disabled={disabled || checking || amount <= 0n} onClick={() => void check()}>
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
      {problem && <p className="text-xs text-ember-text">{problem}</p>}

      <DialogPrimitive.Root open={Boolean(review)} onOpenChange={(o) => { if (!o) setReview(null); }}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" />
          <DialogPrimitive.Content className="app-shell fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-xl" data-testid="redeem-confirm">
            <div className="flex items-start justify-between gap-3">
              <div>
                <DialogPrimitive.Title className="text-base font-semibold">{(review ? review.matured : matured) ? 'Redeem' : 'Combine'} to {chain?.name}</DialogPrimitive.Title>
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
                  <div className="flex justify-between gap-4">
                    <span className="text-muted-foreground">You burn</span>
                    <b>{review.matured
                      ? `${formatTokenUnits(review.amount, 7, 4)} PT`
                      : `${formatTokenUnits(review.amount, 7, 4)} PT + ${formatTokenUnits(review.amount, 7, 4)} YT`}</b>
                  </div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Paid out on Stellar</span><b>≈ {formatTokenUnits(review.usdc, 7, 4)} USDC</b></div>
                  {conversion && <div className="flex justify-between gap-4"><span className="text-muted-foreground">Converted on Stellar</span><b>1-for-1, at least 99%</b></div>}
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Circle fee</span><b>{formatTokenUnits(review.fee, 7, 4)} USDC</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You receive on {chain?.name}</span><b>≈ {formatTokenUnits(review.arrives, 6, 6)} USDC</b></div>
                </div>
                <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
                  You sign on Stellar to {review.matured ? 'redeem the PT' : 'combine the PT + YT'} at face{conversion ? ', convert' : ''},
                  approve and send, then once on {chain?.name} to receive (it needs a little {chain?.nativeSymbol} for the network fee).
                  The redemption has a floor 1% under its quote. Until it is sent, the USDC stays in your Stellar wallet.
                </p>
                <div className="mt-4 flex gap-2">
                  <Button variant="outline" className="flex-1" onClick={() => setReview(null)}>Cancel</Button>
                  <Button className="flex-1" onClick={() => void start()}>Confirm & {review.matured ? 'redeem' : 'combine'}</Button>
                </div>
              </>
            )}
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </>
  );
};
