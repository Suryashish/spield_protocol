import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Loader2, Wallet, AlertTriangle, ShieldCheck, Lock, Coins, ArrowRight } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { InfoTooltip } from '@/components/ui/tooltip';
import AmountField from './AmountField';
import FundRoute, { type RouteProgress } from '../ustry/FundRoute';
import { useWallet } from '@/context/WalletContext';
import { useProtocol } from '@/context/ProtocolContext';
import { useSeries } from '@/context/SeriesContext';
import { useNav } from '@/context/NavContext';
import { useTxAction } from '@/lib/useTxAction';
import { type Quote } from '@/lib/vault';
import { deposit, quote } from '@/lib/v2adapters';
import { fromBaseUnits, formatAmount } from '@/lib/soroban';
import { vaultLockCard } from '@/lib/shareCard';
import { NETWORK, VAULT_DEPLOYED } from '@/lib/config';
import { CrossChainVaultDeposit, PayFromPicker, type PayFrom } from './VaultCrossChain';
import { JourneyList } from './BridgeJourney';
import { vaultRoute } from '@/lib/crosschain-route';

/** USDC → Fixed Vault → receipt: one signature (the vault does its own Blend and market work). */
const DEPOSIT_ROUTE = vaultRoute('enter');

const bpsToPct = (bps: number) => (bps / 100).toFixed(2);

const fmtMaturity = (unix: number): string =>
  // UTC, so it matches the series picker's maturity date in every time zone.
  new Date(unix * 1000).toLocaleDateString(undefined, {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });

/**
 * Fixed-Rate Vault panel — the flagship "lock X% fixed" deposit flow.
 *
 * The user deposits USDC and receives a receipt for a *known* payout at maturity
 * (principal + a fixed coupon). The quote is read live from the vault's `quote` view
 * so the headline number is exactly what the contract will lock in. PT/YT never appear
 * — the vault holds them under the hood and backs the payout 1:1 with its PT inventory.
 */
const VaultPanel = () => {
  const { address, isConnected, openWalletPicker, connecting, onCorrectNetwork } = useWallet();
  const { balances, paused, vaultStats } = useProtocol();
  const { isCurrentEnded, activeSeries } = useSeries();
  const { navigate } = useNav();
  const { run, busy } = useTxAction();
  const [amount, setAmount] = useState('');
  const [liveQuote, setLiveQuote] = useState<Quote | null>(null);
  const [quoting, setQuoting] = useState(false);
  // Where the USDC comes from: the Stellar wallet, or another chain (bridged in by Circle CCTP).
  const [payFrom, setPayFrom] = useState<PayFrom>('stellar');
  /** The "how your funds move" strip: the deposit in flight, or how the last one ended. */
  const [progress, setProgress] = useState<RouteProgress>({ state: 'idle' });
  const doneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (doneTimer.current) clearTimeout(doneTimer.current);
    },
    [],
  );
  const resetProgress = () => {
    if (doneTimer.current) clearTimeout(doneTimer.current);
    setProgress({ state: 'idle' });
  };

  const matured = isCurrentEnded || (vaultStats?.maturity !== undefined && (Date.now() / 1000) >= vaultStats.maturity);

  const usdcBalance = fromBaseUnits(balances.usdc);
  const parsed = Number(amount);
  const amountValid = amount !== '' && !Number.isNaN(parsed) && parsed > 0;
  const overBalance = amountValid && parsed > usdcBalance;

  // The vault's spare PT capacity caps how much coupon it can currently back. A deposit
  // whose payout exceeds capacity will be refused on-chain (InsufficientCapacity); we
  // surface that ahead of time so the user isn't surprised.
  const capacity = vaultStats?.couponCapacity ?? 0n;
  const overCapacity =
    !!liveQuote && amountValid && liveQuote.payout - toBigSafe(amount) > capacity;

  // A vault with NO spare PT cannot back a coupon of any size, so every deposit reverts with
  // InsufficientCapacity. That is the state a freshly deployed, unseeded vault is in — `deposit`
  // is a pure config write, `seed` is the only step that spends USDC, and it defaults to zero.
  // Without this the panel quotes a rate it cannot honour and the user only finds out after typing
  // an amount and reading a capacity error meant for oversized deposits.
  const noCapacity = VAULT_DEPLOYED && !!vaultStats && capacity <= 0n;

  const rateBps = liveQuote?.rateBps ?? vaultStats?.rateBps ?? 0;

  // The vault mints PT + YT to the user under the hood, so — exactly like the raw Deposit door —
  // the wallet must trust PT + YT first or the mint panics on-chain. Detect it up front and turn
  // (v1 turned the CTA into a one-time trustline step here. v2's vault hands you a receipt and keeps
  // the PT itself, so there is nothing to trust and nothing to gate.)

  // Re-quote (debounced) whenever the amount changes and the vault is live. All setState calls
  // happen inside the timeout callback (never synchronously in the effect body) so we don't
  // trigger cascading renders on commit.
  useEffect(() => {
    let cancelled = false;
    const live = VAULT_DEPLOYED && amountValid;
    const t = setTimeout(async () => {
      if (cancelled) return;
      if (!live) {
        setLiveQuote(null);
        setQuoting(false);
        return;
      }
      setQuoting(true);
      const q = await quote(amount);
      if (!cancelled) {
        setLiveQuote(q);
        setQuoting(false);
      }
    }, live ? 300 : 0);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [amount, amountValid]);

  const cta = useMemo(() => {
    if (!VAULT_DEPLOYED) return 'Vault not deployed';
    if (!isConnected) return 'Connect Wallet';
    if (!onCorrectNetwork) return `Switch to ${NETWORK.name}`;
    if (matured) return 'Vault Matured (Deposits Closed)';
    if (paused) return 'Protocol Paused';
    if (noCapacity) return 'Not accepting deposits';
    if (!amountValid) return 'Enter an amount';
    if (overBalance) return 'Insufficient USDC';
    if (overCapacity) return 'Exceeds vault capacity';
    return 'Lock Fixed Rate';
  }, [isConnected, onCorrectNetwork, matured, paused, noCapacity, amountValid, overBalance, overCapacity]);

  // The trustline step needs no amount, so it stays enabled regardless of amount/capacity;
  // every other deposit precondition only applies once trustlines are in place.
  const disabled =
    !VAULT_DEPLOYED ||
    busy ||
    connecting ||
    noCapacity ||
    // A disconnected user can still connect on a matured vault; the deposit itself stays closed.
    (isConnected && (matured || !onCorrectNetwork || paused || !amountValid || overBalance || overCapacity));

  const handleClick = async () => {
    if (!isConnected || !address) {
      openWalletPicker();
      return;
    }
    if (doneTimer.current) clearTimeout(doneTimer.current);
    setProgress({ state: 'running', step: 0 });
    const ok = await run(
      'Lock fixed rate',
      () => deposit(address, amount),
      // The live quote is what the contract is about to lock in, so it is what the card states.
      liveQuote && vaultStats
        ? vaultLockCard({
            principal: toBigSafe(amount),
            payout: liveQuote.payout,
            rateBps: liveQuote.rateBps,
            maturity: vaultStats.maturity,
          })
        : undefined,
    );
    if (ok) {
      setAmount('');
      setProgress({ state: 'done' });
      doneTimer.current = setTimeout(() => setProgress({ state: 'idle' }), 4500);
    } else {
      setProgress({ state: 'failed', step: 0 });
    }
  };

  // A new amount describes a new deposit: the last one's finished or failed strip no longer applies.
  const onAmount = (next: string) => {
    setAmount(next);
    if (progress.state === 'done' || progress.state === 'failed') resetProgress();
  };

  const setMax = () => onAmount(usdcBalance > 0 ? String(usdcBalance) : '');

  const picker = <PayFromPicker value={payFrom} onChange={(next) => { setPayFrom(next); setAmount(''); resetProgress(); }} disabled={busy} />;

  const payout = liveQuote?.payout ?? 0n;
  const coupon = liveQuote?.coupon ?? 0n;

  return (
    <Card className="h-full rounded-xl">
      <CardHeader>
        <CardTitle className="flex items-center justify-between">
          <span className="flex items-center gap-2">
            <Lock size={16} className="text-brand-text" />
            Fixed-Rate Vault
          </span>
          <InfoTooltip
            title="Fixed-Rate Vault"
            content="Deposit USDC and lock a fixed rate until maturity, backed 1:1 by PT. Your payout is your principal plus a fixed coupon, redeemable from your receipts once the vault matures. No setup needed: the vault holds the principal tokens itself, so your wallet needs no trustlines."
          />
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {matured && (
          <div className="rounded-xl border border-ember/30 bg-ember/8 p-3 text-xs text-foreground flex items-start gap-2.5">
            <AlertTriangle size={15} className="mt-0.5 shrink-0 text-ember-text" />
            <div>
              <p className="font-semibold text-ember-text">{activeSeries.name} vault has matured</p>
              <p className="mt-0.5 text-ink-muted leading-relaxed">
                Deposits are closed. Redeem open receipts in full from your receipts.
              </p>
            </div>
          </div>
        )}
        {payFrom === 'stellar' ? (<>
        {/* Deposit: USDC */}
        <AmountField
          label="Deposit"
          token="USDC"
          tokenControl={picker}
          value={amount}
          onChange={onAmount}
          disabled={!VAULT_DEPLOYED}
          balance={`${isConnected ? formatAmount(balances.usdc) : '0.00'} USDC`}
          onMax={isConnected ? setMax : undefined}
          invalid={overBalance || overCapacity}
        />

        <div className="flex items-center gap-3 py-0.5">
          <span className="rule-soft flex-1" aria-hidden="true" />
          <span className="grid size-7 shrink-0 place-items-center rounded-full border border-border bg-card text-subtle shadow-float-sm">
            <ArrowDown size={12} />
          </span>
          <span className="rule-soft flex-1" aria-hidden="true" />
        </div>

        {/* Receive at maturity — the same field, read-only, so the deposit and
            the payout read as two halves of one instrument. */}
        <AmountField
          label="Fixed payout at maturity"
          token="USDC"
          value={amountValid && liveQuote ? formatAmount(payout) : ''}
          loading={quoting}
          hint={amountValid && liveQuote ? `+ ${formatAmount(coupon)} fixed coupon` : undefined}
          hintTone="brand"
        />

        {/* How the funds move: USDC into the vault for a receipt, in one signature. Not on a
            closed vault (matured, not deployed, or with no capacity): there is no route to take. */}
        {VAULT_DEPLOYED && !matured && !noCapacity && (
          <FundRoute
            route={DEPOSIT_ROUTE}
            progress={progress}
            preview={amountValid && !overBalance && !overCapacity && !quoting && liveQuote !== null}
          />
        )}

        {/* Summary — just the two facts the hero payout box doesn't already state.
            The coupon/total payout are shown above; vault-wide stats (APR, maturity,
            capacity) live in the summary strip at the top of the page. */}
        <div className="space-y-1.5 well rounded-lg p-3">
          <div className="flex justify-between text-[12.5px]">
            <span className="text-muted-foreground">Locked APR</span>
            <span className="text-foreground">
              {amountValid && liveQuote ? `${bpsToPct(rateBps)}%` : '—'}
            </span>
          </div>
          <div className="flex justify-between text-[12.5px]">
            <span className="text-muted-foreground">Matures</span>
            <span className="text-foreground">
              {vaultStats ? fmtMaturity(vaultStats.maturity) : '—'}
            </span>
          </div>
        </div>

        {!VAULT_DEPLOYED && (
          <div className="flex items-start gap-2 well rounded-lg p-2.5 text-xs text-muted-foreground">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <span>The Fixed-Rate Vault isn&apos;t deployed on this network yet.</span>
          </div>
        )}

        {noCapacity && (
          <div className="flex items-start gap-2 rounded-lg border border-ember/30 bg-ember/10 p-2.5 text-xs text-ember-text">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <span>Not accepting deposits yet: the vault has no spare capacity to back a coupon.</span>
          </div>
        )}

        {overCapacity && (
          <div className="flex items-start gap-2 rounded-lg border border-ember/30 bg-ember/10 p-2.5 text-xs text-ember-text">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <span>The vault can&apos;t back this much coupon right now. Try a smaller amount.</span>
          </div>
        )}

        {!onCorrectNetwork && isConnected && (
          <div className="flex items-start gap-2 rounded-lg border border-ember/30 bg-ember/10 p-2.5 text-xs text-ember-text">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <span>Your wallet is on the wrong network. Switch Freighter to {NETWORK.name}.</span>
          </div>
        )}


        <Button
          onClick={handleClick}
          disabled={disabled}
          className="h-11 w-full text-[14px] font-medium"
        >
          {busy || connecting ? (
            <Loader2 size={15} className="animate-spin" />
          ) : !isConnected ? (
            <Wallet size={15} />
          ) : (
            <ShieldCheck size={15} />
          )}
          {cta}
        </Button>

        </>) : (
          <CrossChainVaultDeposit chainId={payFrom} picker={picker} />
        )}

        {/* Deposits from other chains: in progress, waiting for a decision, or just finished. */}
        <JourneyList />

        {/* Cross-link: the vault hides PT/YT and gives a fixed payout. Point advanced users who
            want the raw tokens + variable yield (claim/redeem/trade themselves) to the Deposit door.
            Both call the same wrapper.mint under the hood — they're two doors to one protocol. */}
        <button
          type="button"
          onClick={() => navigate('deposit')}
          className="flex w-full items-center justify-between gap-3 well rounded-lg px-3 py-2.5 text-left text-[12.5px] leading-relaxed transition-colors duration-200 hover:border-brand/40"
        >
          <span className="flex min-w-0 items-start gap-2 text-muted-foreground">
            <Coins size={13} className="mt-px shrink-0 text-ember-text" />
            <span>
              Prefer <span className="font-medium text-foreground">PT + YT</span> and variable yield?
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1 font-medium text-brand-text">
            Deposit <ArrowRight size={13} />
          </span>
        </button>
      </CardContent>
    </Card>
  );
};

/** Parse a human USDC string to base units (7 decimals) without importing the writer. */
function toBigSafe(amount: string): bigint {
  const [whole, fracRaw = ''] = amount.replace('-', '').split('.');
  const frac = (fracRaw + '0000000').slice(0, 7);
  return BigInt(whole || '0') * 10_000_000n + BigInt(frac || '0');
}

export default VaultPanel;
