import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Dialog as DialogPrimitive, Select as SelectPrimitive } from 'radix-ui';
import { AlertTriangle, Check, CheckCircle2, ChevronDown, Circle, ExternalLink, Loader2, Route, Wallet, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { SelectContent } from '@/components/ui/select';
import { InfoTooltip } from '@/components/ui/tooltip';
import { useWallet } from '@/context/WalletContext';
import { useToast } from '@/context/ToastContext';
import { formatTokenUnits, getCctpConfig } from '@/lib/cctp';
import { NETWORK, NETWORK_KEY } from '@/lib/config';
import { shortenAddress } from '@/lib/stellar';
import { cn } from '@/lib/utils';
import { useCctpSource } from '@/lib/useCctpSource';
import { CCTP_USDC, swapFloor } from '@/lib/bridgeJourney';
import { quoteStrictSend, receiveReadiness } from '@/lib/horizon';
import { redeemRemaining } from '@/lib/v2adapters';
import { burnableUnits, fetchStellarSourceFeeBps, stellarBurnFee } from '@/lib/stellarCctp';
import {
  createWithdrawal,
  cancelBeforeExit,
  isUstrySource,
  isWithdrawOpen,
  keepPtAndContinue,
  closeUstryBeforeSend,
  type WithdrawSource,
  pastPointOfNoReturn,
  useWithdrawals,
  withdrawConversionFor,
  withdrawChains,
  withdrawStore,
  type WithdrawJourney,
} from '@/lib/withdrawJourney';
import { advanceWithdrawal, isWithdrawRunning, keepUstryInWalletChecked, subscribeWithdrawRunning, type EvmHandle } from '@/lib/withdrawJourneyRunner';
import { NetworkIcon } from './networkIcons';
import { MIN_CROSS_OUT_UNITS, MIN_STELLAR_XLM, TOO_SMALL_TO_SEND } from '@/lib/crosschain-route';

/**
 * Redeem a fixed-rate receipt to another chain: the "Receive on" picker beside Redeem, the
 * confirmation, and the progress cards that carry each withdrawal to its end (and resume it).
 *
 * EVM chains only. Solana is not offered: receiving on Solana needs a different program call and a
 * pre-created token account, neither documented for Stellar-sourced transfers.
 */

/** XLM the Stellar wallet should keep spendable for the redeem, approve and send fees. */
const MIN_WITHDRAW_XLM = MIN_STELLAR_XLM;

export type ReceiveOn = 'stellar' | number;

const chainOf = (chainId: number) => withdrawChains().find((s) => s.chainId === chainId);

/** A connected EVM wallet on `chainId`, ready for the final mint — or null. */
const useEvmHandle = (chainId: number | null) => {
  const src = useCctpSource(chainId);
  const handle: EvmHandle | null = src.address && src.evmProvider
    ? { address: src.address, provider: src.evmProvider, activate: src.activate }
    : null;
  return { src, handle };
};

export const ReceiveOnPicker = ({
  value,
  onChange,
  disabled,
}: {
  value: ReceiveOn;
  onChange: (next: ReceiveOn) => void;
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
        className="token-chip h-8 cursor-pointer gap-1.5 pr-2 pl-1.5 text-xs transition-colors outline-none hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-60 data-[state=open]:border-brand/50"
      >
        <NetworkIcon chainSymbol={current?.short ?? 'SRB'} size={16} />
        <span>{current ? current.name : 'Stellar'}</span>
        <ChevronDown size={12} className="text-subtle" />
      </SelectPrimitive.Trigger>
      <SelectContent position="popper" align="end" sideOffset={6} className="max-h-80 w-64">
        {[{ id: 'stellar', name: 'Stellar', short: 'SRB', note: 'Into your Stellar wallet' },
          ...chains.map((s) => ({ id: String(s.chainId), name: s.name, short: s.short, note: 'Sent there for you by Circle' })),
        ].map((o) => (
          <SelectPrimitive.Item
            key={o.id}
            value={o.id}
            className="relative flex cursor-pointer items-center gap-2.5 rounded-lg py-2 pr-8 pl-2 outline-hidden select-none data-highlighted:bg-accent"
          >
            <NetworkIcon chainSymbol={o.short} size={22} />
            <span className="min-w-0 flex-1">
              <SelectPrimitive.ItemText>
                <span className="text-[13px] font-medium">USDC on {o.name}</span>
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

type Review = { owed: bigint; burn: bigint; arrives: bigint; fee: bigint };

/**
 * The cross-chain half of a receipt row: connect the destination wallet, review, confirm, start.
 * Rendered only when the user picked another chain in "Receive on".
 */
export const RedeemToChain = ({
  chainId,
  receipt,
  vault,
  vaultUsdc,
  seriesId,
  seriesName,
  disabled,
}: {
  chainId: number;
  /** `collected`: USDC already banked for this receipt; the next redeem pays it out too. */
  receipt: { receiptId: number; collected: bigint };
  vault: string;
  vaultUsdc: string;
  seriesId: string;
  seriesName: string;
  disabled: boolean;
}) => {
  const stellar = useWallet();
  const toast = useToast();
  const { src, handle } = useEvmHandle(chainId);
  const chain = chainOf(chainId);
  const [checking, setChecking] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const [problem, setProblem] = useState('');
  const conversion = withdrawConversionFor(NETWORK_KEY, vaultUsdc);

  const connect = () => {
    setProblem('');
    void src.connect().catch((e) => setProblem(e instanceof Error ? e.message : 'Could not connect.'));
  };

  /** Everything that could strand the USDC is checked before the first signature. */
  const check = async () => {
    if (!stellar.address || !handle || !chain) return;
    setChecking(true);
    setProblem('');
    try {
      if (conversion === undefined) throw new Error('This vault pays a USDC that Circle cannot send from Stellar.');
      // What the next redeem pays: the uncollected remainder plus anything already banked for it.
      const owed = BigInt(await redeemRemaining(receipt.receiptId)) + receipt.collected;
      if (owed <= 0n) throw new Error('This receipt has nothing left to redeem.');
      const ready = await receiveReadiness(stellar.address, CCTP_USDC[NETWORK_KEY]);
      if (!ready.exists) throw new Error('Your Stellar account is not activated.');
      // Circle's burn on Stellar spends Circle USDC: the trustline is needed on every network.
      if (!ready.hasTrustline) throw new Error(conversion
        ? 'Add a USDC (Circle) trustline to your Stellar wallet first: the vault’s USDC is converted into it before sending.'
        : 'Add a USDC (Circle) trustline to your Stellar wallet first: the USDC is sent to the other chain from it.');
      if (ready.spendableXlm < MIN_WITHDRAW_XLM) throw new Error(`Keep at least ${MIN_WITHDRAW_XLM} spendable XLM in your Stellar wallet for the Stellar signatures.`);
      let sendable = owed;
      if (conversion) {
        const route = await quoteStrictSend(conversion.from, conversion.to, owed);
        if (!route || route.output < swapFloor(owed)) throw new Error('The Stellar exchange cannot convert this at a fair price right now. Try again shortly.');
        sendable = route.output;
      }
      const burn = burnableUnits(sendable);
      if (burn <= 0n) throw new Error('This amount is too small to send.');
      const { fee } = stellarBurnFee(burn, await fetchStellarSourceFeeBps(getCctpConfig(NETWORK_KEY), chain.domain));
      const arrives = (burn - fee) / 10n;
      if (arrives < MIN_CROSS_OUT_UNITS) throw new Error(TOO_SMALL_TO_SEND);
      setReview({ owed, burn, fee, arrives });
    } catch (e) {
      setProblem(e instanceof Error ? e.message : 'Could not check the withdrawal.');
    } finally {
      setChecking(false);
    }
  };

  const start = async () => {
    if (!review || !stellar.address || !handle || !chain) return;
    setReview(null);
    const j = createWithdrawal({
      environment: NETWORK_KEY,
      recipient: stellar.address,
      seriesId,
      seriesName,
      vault,
      vaultUsdc,
      receiptId: receipt.receiptId,
      expectedPayout: review.owed.toString(),
      destChainId: chain.chainId,
      destChainName: chain.name,
      destShort: chain.short,
      destDomain: chain.domain,
      destRpcUrl: chain.rpcUrl,
      destExplorer: chain.explorer,
      destNativeSymbol: chain.nativeSymbol,
      destAddress: handle.address,
      convert: conversion ?? null,
    }, Date.now());
    withdrawStore.add(j);
    const toastId = toast.push({ kind: 'pending', title: `Redeem to ${chain.name}`, message: 'Confirm each step in your wallets…' });
    const done = await advanceWithdrawal(j.id, { evm: handle });
    if (done?.stage === 'complete') {
      toast.update(toastId, { kind: 'success', title: `USDC received on ${chain.name}`, message: 'Your receipt was redeemed and sent.' });
    } else {
      toast.update(toastId, { kind: 'error', title: 'Withdrawal paused', message: done?.error ?? 'Continue it from the card above your receipts.' });
    }
  };

  const busy = checking || disabled;
  return (
    <>
      {!src.address ? (
        <Button size="sm" variant="outline" className="h-8 gap-1.5 text-xs" onClick={connect} disabled={busy} data-testid="connect-dest-wallet">
          <Wallet size={13} /> Connect {chain?.name ?? ''}
        </Button>
      ) : (
        <Button size="sm" className="h-8 gap-1.5 text-xs font-semibold" disabled={busy || !stellar.address} onClick={() => void check()}>
          {checking ? <Loader2 size={13} className="animate-spin" /> : null}
          Redeem to {chain?.name}
        </Button>
      )}
      {problem && <p className="basis-full text-xs text-ember-text">{problem}</p>}

      <DialogPrimitive.Root open={Boolean(review)} onOpenChange={(o) => { if (!o) setReview(null); }}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" />
          <DialogPrimitive.Content className="app-shell fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-xl" data-testid="withdraw-confirm">
            <div className="flex items-start justify-between gap-3">
              <div>
                <DialogPrimitive.Title className="text-base font-semibold">Redeem to {chain?.name}</DialogPrimitive.Title>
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
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Receipt #{receipt.receiptId} pays</span><b>{formatTokenUnits(review.owed, 7, 4)} USDC</b></div>
                  {conversion && <div className="flex justify-between gap-4"><span className="text-muted-foreground">Converted on Stellar</span><b>1-for-1, at least 99%</b></div>}
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">Circle fee</span><b>{formatTokenUnits(review.fee, 7, 4)} USDC</b></div>
                  <div className="flex justify-between gap-4"><span className="text-muted-foreground">You receive on {chain?.name}</span><b>≈ {formatTokenUnits(review.arrives, 6, 6)} USDC</b></div>
                </div>
                <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
                  You sign on Stellar to redeem{conversion ? ', convert' : ''}, approve and send, then once on {chain?.name} to receive
                  (it needs a little {chain?.nativeSymbol} for the network fee). Until it is sent, the USDC stays in your Stellar wallet;
                  a fraction of a cent below 0.000001 USDC cannot be sent and stays there too.
                </p>
                <div className="mt-4 flex gap-2">
                  <Button variant="outline" className="flex-1" onClick={() => setReview(null)}>Cancel</Button>
                  <Button className="flex-1" onClick={() => void start()}>Confirm & redeem</Button>
                </div>
              </>
            )}
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </>
  );
};

// ── Progress cards ───────────────────────────────────────────────────────────────────────────────

type StepState = 'done' | 'active' | 'waiting' | 'pending' | 'failed';
const ORDER = ['removing', 'exitingPt', 'redeeming', 'swapping', 'converting', 'approving', 'burning', 'attesting', 'receiving', 'complete'] as const;

const StepIcon = ({ state }: { state: StepState }) =>
  state === 'done' ? <CheckCircle2 size={15} className="text-brand-text" />
    : state === 'active' ? <Loader2 size={15} className="animate-spin text-brand-text" />
      : state === 'failed' ? <AlertTriangle size={15} className="text-ember-text" />
        : state === 'waiting' ? <Circle size={15} className="fill-brand/20 text-brand-text" />
          : <Circle size={15} className="text-subtle" />;

export const WithdrawCard = ({ journey: j }: { journey: WithdrawJourney }) => {
  const stellar = useWallet();
  const running = useSyncExternalStore(subscribeWithdrawRunning, () => isWithdrawRunning(j.id), () => false);
  const { src, handle } = useEvmHandle(j.destChainId);
  const open = isWithdrawOpen(j);
  const stellarStage = ['removing', 'exitingPt', 'redeeming', 'swapping', 'converting', 'approving', 'burning'].includes(j.stage);
  const needsStellar = open && stellarStage && stellar.address !== j.recipient;
  const needsEvm = open && j.stage === 'receiving' && !handle;

  // Redeem (after maturity) or sell / combine (before it), as the runner decides: by when the PT
  // exit actually ran, or by now while it has not run yet. A journey started before maturity that
  // exits after it redeems, so its card must say so.
  const [nowMs, setNowMs] = useState(() => Date.now());
  const exitPending = open && !j.ptExitStartedAt && j.expiry != null;
  useEffect(() => {
    if (!exitPending) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, [exitPending]);
  const lpMatured = (j.expiry ?? 0) * 1000 <= (j.ptExitStartedAt ?? nowMs);
  const amt7 = (u: string | null | undefined) => formatTokenUnits(BigInt(u ?? '0'), 7, 4);
  const ustry = isUstrySource(j.source);
  const swapStep = { key: 'swapping' as const, label: 'Swap the USTRY for USDC', sub: 'On the Stellar exchange, checked against the NAV · you sign on Stellar' };
  const steps: { key: WithdrawJourney['stage']; label: string; sub: string }[] = [
    ...(j.source === 'ustryUnwrap'
      ? [{ key: 'redeeming' as const, label: `Unwrap ${amt7(j.srShares)} sUSTRY into USTRY`, sub: 'One for one · you sign on Stellar' }, swapStep]
      : j.source === 'ustryCombine'
        ? [{ key: 'exitingPt' as const, label: lpMatured ? `Redeem ${amt7(j.ptOutUnits)} PT for USTRY` : `Combine ${amt7(j.ptOutUnits)} PT + YT into USTRY`, sub: 'At the series · you sign on Stellar' }, swapStep]
      : j.source === 'ustrySellPt'
        ? [{ key: 'exitingPt' as const, label: lpMatured ? `Redeem ${amt7(j.ptOutUnits)} PT for USTRY` : `Sell ${amt7(j.ptOutUnits)} PT for USTRY`, sub: 'At least 99% of the quote · you sign on Stellar' }, swapStep]
      : j.source === 'ustrySellYt'
        ? [{ key: 'exitingPt' as const, label: `Sell ${amt7(j.ptOutUnits)} YT for USTRY`, sub: 'At least 99% of the quote · you sign on Stellar' }, swapStep]
      : j.source === 'ustryLpRemove'
        ? [
            { key: 'removing' as const, label: `Remove ${amt7(j.lpShares)} LP shares`, sub: 'Into PT + USTRY · you sign on Stellar' },
            ...(j.ptExit === 'usdc'
              ? [{ key: 'exitingPt' as const, label: lpMatured ? 'Redeem the PT for USTRY' : 'Sell the PT for USTRY', sub: 'At least 99% of the quote · you sign on Stellar' }]
              : []),
            swapStep,
          ]
      : []),
    ...(ustry ? [] : j.source === 'lp'
      ? [
          { key: 'removing' as const, label: `Remove ${formatTokenUnits(BigInt(j.lpShares ?? '0'), 7, 4)} LP shares`, sub: 'Into PT + SR · you sign on Stellar' },
          ...(j.ptExit === 'usdc'
            ? [{ key: 'exitingPt' as const, label: lpMatured ? 'Redeem the PT at face' : 'Sell the PT for USDC', sub: 'At least 99% of the quote · you sign on Stellar' }]
            : []),
          { key: 'redeeming' as const, label: 'Unwrap the SR into USDC', sub: 'You sign on Stellar' },
        ]
      : j.source === 'redeemPy'
        ? [{ key: 'exitingPt' as const, label: lpMatured ? `Redeem ${amt7(j.ptOutUnits)} PT at face` : `Combine ${amt7(j.ptOutUnits)} PT + YT at face`, sub: 'One router call · you sign on Stellar' }]
      : j.source === 'sellPt'
        ? [{ key: 'exitingPt' as const, label: lpMatured ? `Redeem ${amt7(j.ptOutUnits)} PT at face` : `Sell ${amt7(j.ptOutUnits)} PT for USDC`, sub: 'At least 99% of the quote · you sign on Stellar' }]
      : j.source === 'sellYt'
        ? [
            { key: 'exitingPt' as const, label: `Sell ${amt7(j.ptOutUnits)} YT for SR`, sub: 'At least 99% of the quote · you sign on Stellar' },
            { key: 'redeeming' as const, label: 'Unwrap the SR into USDC', sub: 'You sign on Stellar' },
          ]
      : j.source === 'sr'
        ? [{ key: 'redeeming' as const, label: `Unwrap ${formatTokenUnits(BigInt(j.srShares ?? '0'), 7, 4)} SR`, sub: 'You sign on Stellar' }]
        : [{ key: 'redeeming' as const, label: `Redeem receipt #${j.receiptId}`, sub: 'You sign on Stellar' }]),
    ...(j.convert ? [{ key: 'converting' as const, label: 'Convert to Circle’s USDC', sub: 'On the Stellar exchange, at least 99% · you sign' }] : []),
    { key: 'burning', label: `Send from Stellar to ${j.destChainName}`, sub: 'Approve + send · you sign on Stellar' },
    { key: 'attesting', label: 'Circle confirms the transfer', sub: 'Usually under a minute' },
    { key: 'receiving', label: `Receive on ${j.destChainName}`, sub: `You sign · pays a little ${j.destNativeSymbol} in fees` },
  ];
  const at = (k: WithdrawJourney['stage']) => ORDER.indexOf((k === 'approving' ? 'burning' : k) as (typeof ORDER)[number]);
  const cur = at(j.stage);
  const stateOf = (k: WithdrawJourney['stage']): StepState => {
    const i = at(k);
    if (!open || i < cur) return 'done';
    if (i > cur) return 'pending';
    if (j.error) return 'failed';
    return running ? 'active' : 'waiting';
  };

  const go = (acceptPtPrice = false) => void advanceWithdrawal(j.id, { evm: handle, acceptPtPrice });
  // A PT sale paused on a worse price carries a marker; the text after it is what the user reads.
  const ptPricePause = open && j.stage === 'exitingPt' && (j.error ?? '').startsWith('PT_PRICE:');
  // USTRY: liquidity's PT side cannot leave right now (not final, market closed, ...): keep it.
  const ptKeepPause = open && j.stage === 'exitingPt' && (j.error ?? '').startsWith('PT_KEEP:');
  // USTRY: the swap into USDC cannot go now; the USTRY can be kept on Stellar instead.
  const swapPause = open && j.stage === 'swapping' && (j.error ?? '').startsWith('USTRY_SWAP:');
  // USTRY: nothing (or too much) left to send before the burn: the journey can be closed.
  const closePause = open && (j.stage === 'approving' || j.stage === 'burning') && (j.error ?? '').startsWith('USTRY_CLOSE:');
  const marker = ['PT_PRICE:', 'PT_KEEP:', 'USTRY_SWAP:', 'USTRY_CLOSE:'].find((p) => (j.error ?? '').startsWith(p));
  const errorText = marker ? j.error!.slice(marker.length) : j.error;
  // A USTRY exit paused before its first step started can be cancelled (nothing has moved).
  const ustryCancellable = open && ustry && !!j.error && !marker && !j.ustryUnits && (
    (j.source === 'ustryUnwrap' && j.stage === 'redeeming' && !j.actionStartedAt) ||
    (j.source === 'ustryLpRemove' && j.stage === 'removing' && !j.removeStartedAt) ||
    (j.source !== 'ustryUnwrap' && j.source !== 'ustryLpRemove' && j.stage === 'exitingPt' && !j.ptExitStartedAt)
  );
  const stellarExplorer = (h: string) => `${NETWORK.explorer}/tx/${h}`;

  return (
    <div className="well space-y-3 rounded-lg p-3.5" data-testid="withdraw-journey">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-sm font-medium">
            {j.source === 'ustryUnwrap' ? `sUSTRY · ${j.seriesName}`
              : j.source === 'ustryCombine' ? `PT${lpMatured ? '' : ' + YT'} · ${j.seriesName}`
              : j.source === 'ustrySellPt' ? `PT · ${j.seriesName}`
              : j.source === 'ustrySellYt' ? `YT · ${j.seriesName}`
              : j.source === 'ustryLpRemove' ? `Liquidity · ${j.seriesName}`
              : j.source === 'sr' ? 'SR'
              : j.source === 'lp' ? `Liquidity · ${j.seriesName}`
              : j.source === 'redeemPy' ? `PT${lpMatured ? '' : ' + YT'} · ${j.seriesName}`
              : j.source === 'sellPt' ? `PT · ${j.seriesName}`
              : j.source === 'sellYt' ? `YT · ${j.seriesName}`
              : `Receipt #${j.receiptId} · ${j.seriesName}`} → {j.destChainName}
          </div>
          <div className="text-[11px] text-muted-foreground">
            {j.source && j.source !== 'receipt' && j.source !== 'sr' ? '≈ ' : ''}{formatTokenUnits(BigInt(j.expectedPayout), 7, 4)} USDC{j.source === 'lp' && j.ptExit === 'keep' ? ' (SR side; PT stays on Stellar)' : j.source === 'ustryLpRemove' && j.ptExit === 'keep' ? ' (USTRY side; PT stays on Stellar)' : ''} · to {shortenAddress(j.destAddress, 6, 4)}
          </div>
        </div>
        {!open && (
          <button type="button" className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground" title="Remove from this list" onClick={() => withdrawStore.remove(j.id)}>
            <X size={14} />
          </button>
        )}
      </div>
      <ol className="space-y-2">
        {steps.map((s) => {
          const st = stateOf(s.key);
          return (
            <li key={s.key} className="flex items-start gap-2.5">
              <span className="mt-0.5 shrink-0"><StepIcon state={st} /></span>
              <span className={cn('min-w-0 leading-tight', st === 'pending' && 'opacity-55')}>
                <span className="block text-[12.5px]">{s.label}</span>
                <span className="block text-[11px] text-muted-foreground">{s.sub}</span>
              </span>
            </li>
          );
        })}
      </ol>
      {!open && j.cancelled && (
        <p className="rounded-md border border-border bg-muted/30 p-2 text-xs text-muted-foreground">
          {ustry
            ? `Cancelled before anything moved. Your ${j.source === 'ustryUnwrap' ? 'sUSTRY' : j.source === 'ustryLpRemove' ? 'liquidity' : j.source === 'ustrySellYt' ? 'YT' : j.source === 'ustryCombine' ? 'PT and YT' : 'PT'} stays in your Stellar wallet.`
            : `Cancelled before anything was sold. Your ${j.source === 'sellYt' ? 'YT' : 'PT'} stays in your Stellar wallet.`}
        </p>
      )}
      {!open && j.closedUnsent && (
        <p className="rounded-md border border-border bg-muted/30 p-2 text-xs text-muted-foreground">
          Closed before sending. Whatever is left of it stays in your Stellar wallet.
        </p>
      )}
      {!open && j.keptUstry && (
        <p className="rounded-md border border-border bg-muted/30 p-2 text-xs text-muted-foreground">
          Stopped before the swap. Your {formatTokenUnits(BigInt(j.ustryUnits ?? '0'), 7, 4)} USTRY stays in your Stellar wallet.
        </p>
      )}
      {!open && j.mintedUnits && (
        <p className="rounded-md border border-brand/25 bg-brand/10 p-2 text-xs text-brand-text">
          {formatTokenUnits(BigInt(j.mintedUnits), 6, 4)} USDC received on {j.destChainName}.
        </p>
      )}
      {errorText && open && <p className="rounded-md border border-ember/20 bg-ember/5 p-2 text-xs text-ember-text">{errorText}</p>}
      {ptPricePause && !running && !needsStellar && (
        <div className="flex gap-1.5">
          <Button size="sm" variant="outline" className="flex-1" onClick={() => go(true)}>Sell at the new price</Button>
          {j.source === 'lp' || j.source === 'ustryLpRemove' ? (
            <Button size="sm" variant="outline" className="flex-1" onClick={() => { keepPtAndContinue(j.id); go(); }}>Keep the PT</Button>
          ) : (
            <Button size="sm" variant="outline" className="flex-1" onClick={() => cancelBeforeExit(j.id)}>Cancel, keep my {j.source === 'sellYt' || j.source === 'ustrySellYt' ? 'YT' : 'PT'}</Button>
          )}
        </div>
      )}
      {ptKeepPause && !running && !needsStellar && (
        <Button size="sm" variant="outline" className="w-full" onClick={() => { keepPtAndContinue(j.id); go(); }}>Keep the PT, send the USTRY side</Button>
      )}
      {swapPause && !running && !needsStellar && (
        <Button size="sm" variant="outline" className="w-full" onClick={() => void keepUstryInWalletChecked(j.id)}>Keep the USTRY on Stellar</Button>
      )}
      {closePause && !running && !needsStellar && (
        <Button size="sm" variant="outline" className="w-full" onClick={() => closeUstryBeforeSend(j.id)}>Close, keep what is left on Stellar</Button>
      )}
      {ustryCancellable && !running && !needsStellar && (
        <Button size="sm" variant="ghost" className="w-full" onClick={() => cancelBeforeExit(j.id)}>Cancel, nothing has moved</Button>
      )}
      {open && pastPointOfNoReturn(j) && j.stage !== 'complete' && (
        <p className="text-[11px] text-muted-foreground">The USDC has left Stellar and can only be minted to {shortenAddress(j.destAddress, 6, 4)} on {j.destChainName}.</p>
      )}
      {open && (
        needsStellar ? (
          <Button size="sm" variant="outline" className="w-full gap-1.5" onClick={stellar.openWalletPicker}>
            <Wallet size={13} /> Connect {shortenAddress(j.recipient, 4, 4)} to continue
          </Button>
        ) : needsEvm ? (
          <Button size="sm" variant="outline" className="w-full gap-1.5" onClick={() => void src.connect().catch(() => undefined)}>
            <Wallet size={13} /> Connect your {j.destChainName} wallet to receive
          </Button>
        ) : (
          <Button size="sm" className="w-full" disabled={running} onClick={() => go()}>
            {running ? <Loader2 size={13} className="mr-1.5 animate-spin" /> : null}
            {running ? 'Working…' : j.stage === 'receiving' ? `Receive on ${j.destChainName}` : j.stage === 'attesting' ? 'Check with Circle' : 'Continue'}
          </Button>
        )
      )}
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
        {j.removeHash && <a className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground" target="_blank" rel="noreferrer" href={stellarExplorer(j.removeHash)}>Remove <ExternalLink size={10} /></a>}
        {j.ptExitHash && <a className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground" target="_blank" rel="noreferrer" href={stellarExplorer(j.ptExitHash)}>PT <ExternalLink size={10} /></a>}
        {j.redeemHash && <a className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground" target="_blank" rel="noreferrer" href={stellarExplorer(j.redeemHash)}>{j.source === 'receipt' || !j.source ? 'Redeem' : 'Unwrap'} <ExternalLink size={10} /></a>}
        {j.swapHash && <a className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground" target="_blank" rel="noreferrer" href={stellarExplorer(j.swapHash)}>Swap <ExternalLink size={10} /></a>}
        {j.burnHash && <a className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground" target="_blank" rel="noreferrer" href={stellarExplorer(j.burnHash)}>Send <ExternalLink size={10} /></a>}
        {j.receiveHash && <a className="inline-flex items-center gap-1 text-brand-text hover:text-foreground" target="_blank" rel="noreferrer" href={`${j.destExplorer}${j.receiveHash}`}>Receive <ExternalLink size={10} /></a>}
      </div>
    </div>
  );
};

/** Withdrawals to other chains on this network: in progress, paused, or recently finished. */
const W_TITLE: Record<WithdrawSource, string> = {
  receipt: 'Withdrawals to other chains',
  sr: 'Unwraps to other chains',
  lp: 'Liquidity sent to other chains',
  redeemPy: 'Redemptions sent to other chains',
  sellPt: 'Sales sent to other chains',
  sellYt: 'Sales sent to other chains',
  ustryUnwrap: 'Unwraps to other chains',
  ustryCombine: 'Redemptions sent to other chains',
  ustrySellPt: 'Sales sent to other chains',
  ustrySellYt: 'Sales sent to other chains',
  ustryLpRemove: 'Liquidity sent to other chains',
};
const W_WHAT: Record<WithdrawSource, string> = {
  receipt: 'redeems a receipt',
  sr: 'unwraps SR',
  lp: 'removes liquidity, turns it into USDC',
  redeemPy: 'redeems PT (+ YT) at face',
  sellPt: 'sells on the market',
  sellYt: 'sells on the market',
  ustryUnwrap: 'unwraps sUSTRY, swaps the USTRY for USDC',
  ustryCombine: 'redeems PT (+ YT) for USTRY, swaps it for USDC',
  ustrySellPt: 'sells PT for USTRY, swaps it for USDC',
  ustrySellYt: 'sells YT for USTRY, swaps it for USDC',
  ustryLpRemove: 'removes liquidity, swaps the USTRY for USDC',
};

/** Withdrawals for one source, or several (Markets lists PT and YT sales together). */
export const WithdrawList = ({ source = 'receipt' }: { source?: WithdrawSource | WithdrawSource[] }) => {
  const sources = Array.isArray(source) ? source : [source];
  const first = sources[0];
  const list = useWithdrawals(NETWORK_KEY).filter((j) => sources.includes(j.source ?? 'receipt'));
  // Re-render when the dashboard regains focus, so a paused card shows fresh state when you return.
  const [, tick] = useState(0);
  useEffect(() => {
    const f = () => tick((n) => n + 1);
    window.addEventListener('focus', f);
    return () => window.removeEventListener('focus', f);
  }, []);
  if (list.length === 0) return null;
  return (
    <div className="space-y-2" data-testid="withdraw-list">
      <div className="flex items-center gap-1.5 text-[12.5px] font-medium">
        <Route size={14} className="text-brand-text" /> {W_TITLE[first]}
        <InfoTooltip content={`Each one ${W_WHAT[first]} and sends the USDC to your wallet on another chain through Circle. If you leave mid-way, it resumes from where it stopped.`} />
      </div>
      {list.map((j) => <WithdrawCard key={j.id} journey={j} />)}
    </div>
  );
};
