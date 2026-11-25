import { useEffect, useMemo, useState } from 'react';
import { Loader2, Lock, ShieldCheck, Sprout, Clock, CheckCircle2, Share2 } from 'lucide-react';

import { cn } from '@/lib/utils';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { InfoTooltip } from '@/components/ui/tooltip';
import { useWallet } from '@/context/WalletContext';
import { useProtocol } from '@/context/ProtocolContext';
import { useShareCard } from '@/context/ShareCardContext';
import { useTxAction } from '@/lib/useTxAction';
import { type Receipt } from '@/lib/vault';
import { harvest, redeem, redeemRemaining } from '@/lib/v2adapters';
import { formatUsd } from '@/lib/soroban';
import { vaultLockCard, vaultRedeemCard } from '@/lib/shareCard';
import { NETWORK_KEY, VAULT_DEPLOYED } from '@/lib/config';
import { useSeries } from '@/context/SeriesContext';
import { openWithdrawalFor, useWithdrawals, withdrawChains, withdrawConversionFor } from '@/lib/withdrawJourney';
import { crossOut, vaultRoute } from '@/lib/crosschain-route';
import FundRoute, { type RouteProgress } from '../ustry/FundRoute';
import { RedeemToChain, ReceiveOnPicker, WithdrawList, type ReceiveOn } from './VaultWithdraw';

const bpsToPct = (bps: number) => (bps / 100).toFixed(2);

const fmtDate = (unix: number): string =>
  // UTC, so it matches the series picker's maturity date in every time zone.
  new Date(unix * 1000).toLocaleDateString(undefined, {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });

/** Human-friendly "time until maturity" relative to `now` (both unix seconds). */
const fmtRelative = (maturity: number, now: number): string => {
  const secs = maturity - now;
  if (secs <= 0) return 'matured';
  const days = Math.floor(secs / 86_400);
  if (days >= 1) return `in ${days} day${days === 1 ? '' : 's'}`;
  const hours = Math.floor(secs / 3_600);
  if (hours >= 1) return `in ${hours} hour${hours === 1 ? '' : 's'}`;
  const mins = Math.max(1, Math.floor(secs / 60));
  return `in ${mins} min${mins === 1 ? '' : 's'}`;
};

const nowSecs = () => Math.floor(Date.now() / 1000);

/**
 * A clock that re-renders the panel each second so `matured` flips live and the relative
 * "in N days/hours" countdown stays fresh — without this, a position that matures while the
 * user watches would stay disabled until some other refresh re-rendered the tree.
 */
const useNowSecs = (): number => {
  const [now, setNow] = useState(nowSecs);
  useEffect(() => {
    const t = setInterval(() => setNow(nowSecs()), 1_000);
    return () => clearInterval(t);
  }, []);
  return now;
};

const ReceiptRow = ({
  receipt,
  now,
  address,
}: {
  receipt: Receipt;
  now: number;
  address: string | null;
}) => {
  const { run, busy } = useTxAction();
  const { share } = useShareCard();
  const { activeSeries } = useSeries();
  // Where the payout goes: the Stellar wallet (as before), or the user's wallet on another chain.
  const [receiveOn, setReceiveOn] = useState<ReceiveOn>('stellar');
  const vault = activeSeries.contracts?.vault ?? '';
  // A withdrawal already working on this receipt owns it: no second redeem may start.
  const inFlight = openWithdrawalFor(useWithdrawals(NETWORK_KEY), receipt.receiptId, vault);
  const matured = now >= receipt.maturity;
  const coupon = receipt.payout - receipt.principal;

  // Optimistic redeem lifecycle so the row visibly transitions instead of abruptly vanishing
  // when the post-redeem refresh drops it: idle → redeeming (during the tx) → redeemed (on
  // success, until refresh removes the row). On failure we fall back to idle and the toast
  // (from useTxAction) carries the error.
  //
  // `partial` is the fourth outcome, and the one that needs explaining to a user. A redeem is
  // resumable: if the lending venue is short on cash it collects what it can, banks the progress
  // against the receipt, and returns WITHOUT paying out. The transaction succeeded, the money is
  // safe and reserved — but less arrived than expected, and without this the user would have no
  // idea why.
  const [phase, setPhase] = useState<'idle' | 'redeeming' | 'redeemed' | 'partial'>('idle');
  const [stillOwed, setStillOwed] = useState<bigint>(0n);
  // The last Stellar redeem was refused or failed: the route strip shows where it stopped.
  const [redeemFailed, setRedeemFailed] = useState(false);

  // A receipt can arrive already part-collected, from a previous session.
  const carriedOver = receipt.collected > 0n ? receipt.payout - receipt.collected : 0n;
  const outstanding = stillOwed > 0n ? stillOwed : carriedOver;
  const isPartial = phase === 'partial' || (phase === 'idle' && carriedOver > 0n);
  const collectedSoFar = receipt.payout - outstanding;

  // "How your funds move" for this receipt's redeem: into the Stellar wallet, or on through Circle
  // to the chain picked in "Receive on" (after a Stellar DEX conversion where the vault pays a
  // different USDC from Circle's, testnet only).
  const dest = typeof receiveOn === 'number' ? withdrawChains().find((c) => c.chainId === receiveOn) : undefined;
  const destShort = dest?.short ?? null;
  const destName = dest?.name ?? null;
  const convertOut = Boolean(withdrawConversionFor(NETWORK_KEY, activeSeries.contracts?.usdc ?? ''));
  const route = useMemo(
    () =>
      destShort && destName
        ? crossOut(vaultRoute('exit'), { short: destShort, name: destName }, convertOut)
        : vaultRoute('exit'),
    [destShort, destName, convertOut],
  );
  // A Stellar redeem is one signature, tracked here; a redeem to another chain is tracked by its
  // withdrawal card above the receipts, so its strip stays a preview.
  const progress: RouteProgress =
    receiveOn !== 'stellar'
      ? { state: 'idle' }
      : phase === 'redeeming'
        ? { state: 'running', step: 0 }
        : phase === 'redeemed'
          ? { state: 'done' }
          : redeemFailed
            ? { state: 'failed', step: 0 }
            : { state: 'idle' };
  // Only where a redeem can happen: a matured receipt with no withdrawal already working on it.
  const showRoute = matured && !inFlight && (phase !== 'redeemed' || receiveOn === 'stellar');

  const handleRedeem = async () => {
    if (!address) return;
    setRedeemFailed(false);
    setPhase('redeeming');
    // The transaction succeeding is not the receipt being paid — ask the contract rather than
    // assuming. The same answer decides the share card: only a payout that actually finished gets
    // one, because "paid in full" on a part-collected receipt would be false.
    let remaining = 0n;
    const ok = await run(
      'Redeem',
      () => redeem(address, receipt.receiptId),
      async () => {
        remaining = await redeemRemaining(receipt.receiptId);
        return remaining > 0n ? null : vaultRedeemCard(receipt);
      },
    );
    if (!ok) {
      setPhase('idle');
      setRedeemFailed(true);
      return;
    }
    setStillOwed(remaining);
    setPhase(remaining > 0n ? 'partial' : 'redeemed');
  };

  const redeemTitle = !address
    ? 'Connect your wallet to redeem'
    : !matured
      ? `Matures ${fmtRelative(receipt.maturity, now)} · ${fmtDate(receipt.maturity)}`
      : isPartial
        ? 'Collect the rest of this payout'
        : 'Redeem this matured receipt for its full fixed payout';

  return (
    <div
      className={cn(
        'space-y-3 well rounded-lg p-3 transition-opacity',
        phase === 'redeemed' && 'opacity-50',
        isPartial && 'ring-1 ring-amber-500/40',
      )}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3">
          <div className="grid size-9 shrink-0 place-items-center rounded-lg bg-brand/10 text-brand-text">
            <Lock size={16} />
          </div>
          <div className="space-y-0.5">
            <div className="num text-[13.5px] font-medium">
              {formatUsd(receipt.payout)}{' '}
              <span className="text-xs font-medium text-muted-foreground">at maturity</span>
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
              <span>#{receipt.receiptId}</span>
              <span>{formatUsd(receipt.principal)} principal</span>
              <span className="text-brand-text">+{formatUsd(coupon)} coupon</span>
              <span>{bpsToPct(receipt.rateBps)}% fixed</span>
            </div>
            {isPartial && (
              <p className="mt-1.5 max-w-prose text-xs leading-relaxed text-amber-600 dark:text-amber-500">
                <span className="font-medium">Partly withdrawn.</span> We could only collect{' '}
                {formatUsd(collectedSoFar)} of {formatUsd(receipt.payout)} right now — the lending pool
                is short on available cash. The rest is safe and reserved for you. Redeem again later
                to collect the remaining {formatUsd(outstanding)}.
              </p>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {matured && !inFlight && phase !== 'redeemed' && (
            <ReceiveOnPicker value={receiveOn} onChange={(next) => { setReceiveOn(next); setRedeemFailed(false); }} disabled={busy || phase === 'redeeming'} />
          )}
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <Clock size={12} />
            {inFlight
              ? 'Withdrawal in progress'
              : phase === 'redeemed'
              ? 'Redeemed'
              : isPartial
                ? 'Partly withdrawn'
                : matured
                  ? 'Matured'
                  : fmtRelative(receipt.maturity, now)}
          </span>
          {/* The toast offers the card once, at the moment of the deposit. This is the way back to
              it for as long as the position is open. */}
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => share(vaultLockCard(receipt))}
            title="Share this position"
            aria-label="Share this position"
          >
            <Share2 size={14} />
          </Button>
          {matured && !inFlight && receiveOn !== 'stellar' && phase !== 'redeemed' ? (
            <RedeemToChain
              chainId={receiveOn}
              receipt={receipt}
              vault={vault}
              vaultUsdc={activeSeries.contracts?.usdc ?? ''}
              seriesId={activeSeries.id}
              seriesName={activeSeries.name}
              disabled={busy || !address || phase === 'redeeming'}
            />
          ) : (
          <Button
            size="sm"
            disabled={busy || !matured || !address || phase === 'redeeming' || phase === 'redeemed' || Boolean(inFlight)}
            onClick={handleRedeem}
            className="h-8 gap-1.5 text-xs font-semibold"
            title={redeemTitle}
          >
            {phase === 'redeeming' ? (
              <Loader2 size={13} className="animate-spin" />
            ) : phase === 'redeemed' ? (
              <CheckCircle2 size={13} />
            ) : (
              <ShieldCheck size={13} />
            )}
            {phase === 'redeeming'
              ? 'Redeeming…'
              : phase === 'redeemed'
                ? 'Redeemed'
                : isPartial
                  ? 'Collect rest'
                  : 'Redeem'}
          </Button>
          )}
        </div>
      </div>
      {showRoute && (
        <FundRoute
          route={route}
          progress={progress}
          preview={Boolean(address) && (phase === 'idle' || phase === 'partial')}
        />
      )}
    </div>
  );
};

/**
 * Receipts panel — the wallet's open fixed-rate positions in the vault, plus a
 * permissionless Harvest action that turns the vault's accrued YT yield into fresh
 * PT capacity (anyone can call it to keep the vault healthy).
 */
const ReceiptsPanel = () => {
  const { isConnected, address } = useWallet();
  const { receipts, receiptsKnown, vaultStats } = useProtocol();
  const { run, busy } = useTxAction();
  const now = useNowSecs();

  // Harvest realizes the vault's accrued YT yield into fresh PT capacity. The vault can only
  // have yield to harvest if it actually holds YT — so when its YT inventory is zero there is
  // definitively nothing to harvest, and we disable the button instead of letting it no-op.
  const hasYieldToHarvest = !!vaultStats && vaultStats.ytInventory > 0n;
  const harvestDisabled = busy || !address || !hasYieldToHarvest;
  const harvestTitle = !address
    ? 'Connect your wallet to harvest'
    : !hasYieldToHarvest
      ? 'No vault yield to harvest yet'
      : "Reinvest the vault's accrued YT yield into PT capacity";

  // Surface the actionable positions first (matured), then those maturing soonest. Aggregate
  // totals give an at-a-glance summary of capital locked and what it redeems for.
  const sorted = useMemo(
    () => [...receipts].sort((a, b) => a.maturity - b.maturity),
    [receipts],
  );
  const totals = useMemo(
    () =>
      receipts.reduce(
        (acc, r) => ({
          principal: acc.principal + r.principal,
          payout: acc.payout + r.payout,
        }),
        { principal: 0n, payout: 0n },
      ),
    [receipts],
  );

  return (
    <Card className="flex h-full flex-col rounded-xl">
      <CardHeader className="flex flex-row items-start justify-between">
        <div>
          <div className="flex items-center gap-2">
            <CardTitle>Your fixed-rate receipts</CardTitle>
            <InfoTooltip
              title="Fixed-Rate Receipts"
              content="Each receipt redeems for its exact locked payout once the vault matures, subject to the protocol's risks. Backed 1:1 by PT held in the vault contract, with the coupon funded by real Blend yield. Harvest reinvests the vault's accrued yield into new capacity; anyone can run it."
            />
          </div>
          {isConnected && receipts.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs tabular-nums">
              <span className="text-muted-foreground">
                {formatUsd(totals.principal)} locked
              </span>
              <span className="font-medium text-foreground">
                {formatUsd(totals.payout)} at maturity
              </span>
            </div>
          )}
        </div>
        {VAULT_DEPLOYED && (
          <Button
            variant="outline"
            size="sm"
            disabled={harvestDisabled}
            onClick={() => address && run('Harvest', () => harvest(address))}
            className="h-8 gap-1.5 text-xs font-semibold"
            title={harvestTitle}
          >
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Sprout size={13} />}
            Harvest
          </Button>
        )}
      </CardHeader>
      <CardContent className="flex flex-1 flex-col space-y-2">
        {/* Withdrawals to other chains: in progress, paused, or just finished. */}
        <WithdrawList />
        {!VAULT_DEPLOYED ? (
          <p className="flex flex-1 items-center justify-center py-6 text-center text-sm text-muted-foreground">
            The Fixed-Rate Vault isn&apos;t deployed yet.
          </p>
        ) : !isConnected ? (
          <p className="flex flex-1 items-center justify-center py-6 text-center text-sm text-muted-foreground">
            Connect your wallet
          </p>
        ) : receipts.length === 0 && !receiptsKnown ? (
          // The first read hasn't answered yet (slow or throttled RPC): never claim "no receipts".
          <p className="flex flex-1 items-center justify-center py-6 text-center text-sm text-muted-foreground" data-testid="receipts-loading">
            Loading your receipts…
          </p>
        ) : receipts.length === 0 ? (
          <p className="flex flex-1 items-center justify-center py-6 text-center text-sm text-muted-foreground">
            No receipts yet
          </p>
        ) : (
          sorted.map((r) => (
            <ReceiptRow key={r.receiptId} receipt={r} now={now} address={address} />
          ))
        )}
      </CardContent>
    </Card>
  );
};

export default ReceiptsPanel;
