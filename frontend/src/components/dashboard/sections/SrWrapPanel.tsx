import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Loader2, Wallet, Package } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { InfoTooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import AmountField from './AmountField';
import FundRoute, { type RouteProgress } from '../ustry/FundRoute';
import { PayFromPicker, type PayFrom } from './VaultCrossChain';
import { ReceiveOnPicker, WithdrawList, type ReceiveOn } from './VaultWithdraw';
import { CrossChainWrap, UnwrapToChain } from './SrCrossChain';
import { JourneyList } from './BridgeJourney';
import { useWallet } from '@/context/WalletContext';
import { useSeries } from '@/context/SeriesContext';
import { useTxAction } from '@/lib/useTxAction';
import { fromBaseUnits, toBaseUnits, formatAmount } from '@/lib/soroban';
import { wrapCard } from '@/lib/shareCard';
import { NETWORK_KEY, SR_DEPLOYED } from '@/lib/config';
import { crossOut, srWrapRoute } from '@/lib/crosschain-route';
import { withdrawChains, withdrawConversionFor } from '@/lib/withdrawJourney';
import {
  getExchangeRate,
  getPortfolio,
  getMaxRedeemable,
  srToUsdc,
  usdcToSr,
  wrapUsdc,
  unwrapSr,
  unwrapSrPartial,
  fromScalar12,
  type SrPortfolio,
} from '@/lib/srstack';

const fmtTok = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 6 });

/**
 * **The SR wrapper, on its own.**
 *
 * Every PT/YT trade already wraps for you inside a single transaction, so nobody *has* to come
 * here. This section exists because holding SR is a legitimate position in its own right, not just
 * an intermediate step:
 *
 * * it is a **yield-bearing dollar** — one token whose redemption value rises with Blend's supply
 *   rate, with no maturity, no curve and no counterparty to trade against;
 * * it is the unit the PT/SR pool and the yield engine actually speak, so an LP or a market maker
 *   wants it directly;
 * * and it exits whenever you like — `redeem` has no expiry gate and stays open even while the
 *   protocol is paused.
 *
 * The one thing this panel must never let a user get wrong: **1 SR ≠ 1 USDC**. SR is a *share*.
 * Its value is `balance × exchange_rate / 1e12`, and that rate only ever climbs — which is exactly
 * where the yield shows up. So every SR figure here is shown with its USDC value beside it, and the
 * live rate is displayed rather than hidden.
 */
const SrWrapPanel = () => {
  const { address, isConnected, openWalletPicker, connecting, onCorrectNetwork } = useWallet();
  const { run, busy } = useTxAction();
  const { activeSeries } = useSeries();

  const [mode, setMode] = useState<'wrap' | 'unwrap'>('wrap');
  const [amount, setAmount] = useState('');
  // Wrap: where the USDC comes from. Unwrap: where the USDC goes. Stellar unless the user picks a chain.
  const [payFrom, setPayFrom] = useState<PayFrom>('stellar');
  const [receiveOn, setReceiveOn] = useState<ReceiveOn>('stellar');
  const [rate, setRate] = useState<bigint>(10n ** 12n);
  const [portfolio, setPortfolio] = useState<SrPortfolio | null>(null);
  /**
   * The venue's exit capacity in SR shares, or null when unconstrained (`tofix.md` #20).
   *
   * Worth showing even though it is usually null: when it is not, the alternative is a withdrawal
   * that reverts with no explanation and no hint at the amount that would have worked.
   */
  const [maxRedeemable, setMaxRedeemable] = useState<bigint | null>(null);
  /** The "how your funds move" strip: the wrap/unwrap in flight, or how the last one ended. */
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
  // A new amount, direction or destination is a new route: the last one's outcome no longer applies.
  const onAmount = (next: string) => {
    setAmount(next);
    if (progress.state === 'done' || progress.state === 'failed') resetProgress();
  };

  // The route: USDC supplied to Blend for SR, SR withdrawn to USDC, or (unwrap to another chain)
  // on through Circle CCTP, after a Stellar DEX conversion where SR pays Blend's test USDC.
  const dest = mode === 'unwrap' && typeof receiveOn === 'number'
    ? withdrawChains().find((c) => c.chainId === receiveOn)
    : undefined;
  const destShort = dest?.short ?? null;
  const destName = dest?.name ?? null;
  const convertOut = Boolean(withdrawConversionFor(NETWORK_KEY, activeSeries.contracts?.usdc ?? ''));
  const route = useMemo(
    () =>
      mode === 'wrap'
        ? srWrapRoute('enter')
        : destShort && destName
          ? crossOut(srWrapRoute('exit'), { short: destShort, name: destName }, convertOut)
          : srWrapRoute('exit'),
    [mode, destShort, destName, convertOut],
  );
  const crossUnwrap = mode === 'unwrap' && receiveOn !== 'stellar';

  const refresh = useCallback(async () => {
    try {
      if (!SR_DEPLOYED) return;
      const [r, cap] = await Promise.all([getExchangeRate(), getMaxRedeemable()]);
      setRate(r);
      setMaxRedeemable(cap);
      if (address) setPortfolio(await getPortfolio(address));
    } catch {
      // A failed network read keeps the last values on screen instead of an unhandled rejection
      // (the dashboard's network banner reports the outage); the next poll retries.
    }
  }, [address]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 15_000);
    return () => clearInterval(t);
  }, [refresh]);

  const parsed = Number(amount);
  const amountValid = amount !== '' && !Number.isNaN(parsed) && parsed > 0;

  const inBalance = mode === 'wrap' ? (portfolio?.usdc ?? 0n) : (portfolio?.sr ?? 0n);
  const inBalanceHuman = fromBaseUnits(inBalance);
  const overBalance = amountValid && parsed > inBalanceHuman;

  const preview = amountValid
    ? mode === 'wrap'
      ? usdcToSr(toBaseUnits(amount), rate)
      : srToUsdc(toBaseUnits(amount), rate)
    : 0n;

  // True when this withdrawal is larger than the venue can currently pay.
  const units = amountValid ? toBaseUnits(amount) : 0n;
  const crunched = mode === 'unwrap' && maxRedeemable !== null && units > maxRedeemable;

  const onSubmit = async () => {
    if (!address || !amountValid) return;
    if (doneTimer.current) clearTimeout(doneTimer.current);
    setProgress({ state: 'running', step: 0 });
    const ok = await run(
      mode === 'wrap'
        ? 'Wrapping USDC into SR'
        : crunched
          ? 'Withdrawing what the pool can pay'
          : 'Unwrapping SR into USDC',
      () =>
        mode === 'wrap'
          ? wrapUsdc(address, amount)
          : // All-or-nothing would revert here and leave the user with nothing. Take what is there.
            crunched
            ? unwrapSrPartial(address, units)
            : unwrapSr(address, units),
      // On this page a wrap is the whole point: USDC left in SR to earn. (The wraps the app does
      // as the first step of a deposit or a trade go through other panels and offer nothing.)
      mode === 'wrap' ? wrapCard({ usdc: units }) : undefined,
    );
    if (ok) {
      setProgress({ state: 'done' });
      doneTimer.current = setTimeout(() => setProgress({ state: 'idle' }), 4500);
    } else {
      setProgress({ state: 'failed', step: 0 });
    }
    setAmount('');
    void refresh();
  };

  if (!SR_DEPLOYED) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>SR Wrapper</CardTitle>
          <CardDescription>Not available on this network.</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">
            The v2 (SR) contracts are deployed on testnet only.
          </p>
        </CardContent>
      </Card>
    );
  }

  const rateNum = fromScalar12(rate);
  const srValueUsdc = portfolio ? srToUsdc(portfolio.sr, rate) : 0n;

  return (
    <Card className="flex h-full flex-col">
      <CardHeader>
        <CardTitle className="flex items-center justify-between">
          <span className="flex items-center gap-2">
            <Package className="h-4 w-4" aria-hidden />
            SR Wrapper
          </span>
          <InfoTooltip
            title="SR, the yield-bearing dollar"
            content="SR is a share, not a receipt: your balance stays flat while its USDC rate only ever rises. You do not need it to trade PT or YT, which wrap for you in one transaction; come here to hold SR itself. Unwrapping has no maturity gate and stays open even if deposits are paused."
          />
        </CardTitle>
        <CardDescription>1 SR = {rateNum.toFixed(6)} USDC</CardDescription>
      </CardHeader>

      <CardContent className="flex flex-1 flex-col gap-4">

        <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted/50 p-1">
          {(['wrap', 'unwrap'] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => {
                setMode(m);
                setAmount('');
                resetProgress();
              }}
              className={cn(
                'rounded-md px-2 py-1.5 text-xs font-medium transition',
                mode === m
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <span className="block capitalize">{m}</span>
            </button>
          ))}
        </div>

        {mode === 'wrap' && payFrom !== 'stellar' ? (
          <CrossChainWrap
            chainId={payFrom}
            picker={<PayFromPicker value={payFrom} onChange={(next) => { setPayFrom(next); setAmount(''); resetProgress(); }} disabled={busy} />}
          />
        ) : (<>
        <AmountField
          label={`You pay (${mode === 'wrap' ? 'USDC' : 'SR'})`}
          value={amount}
          onChange={onAmount}
          balance={String(inBalanceHuman)}
          onMax={() => onAmount(String(inBalanceHuman))}
          token={mode === 'wrap' ? undefined : 'SR'}
          tokenControl={mode === 'wrap'
            ? <PayFromPicker value={payFrom} onChange={(next) => { setPayFrom(next); setAmount(''); resetProgress(); }} disabled={busy} />
            : undefined}
        />

        <div className="flex justify-center">
          <ArrowDown className="h-4 w-4 text-muted-foreground" aria-hidden />
        </div>

        <div className="rounded-lg border bg-muted/30 p-3 text-sm">
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">
              You receive ({mode === 'wrap' ? 'SR' : 'USDC'})
            </span>
            <span className="flex items-center gap-2 font-medium tabular-nums">
              {amountValid ? fmtTok(fromBaseUnits(preview)) : '—'}
              {/* Unwrap: the USDC can land on Stellar or on the user's wallet on another chain. */}
              {mode === 'unwrap' && (
                <ReceiveOnPicker value={receiveOn} onChange={(next) => { setReceiveOn(next); resetProgress(); }} disabled={busy} />
              )}
            </span>
          </div>
          {crunched && (
            <p className="mt-2 text-xs text-amber-500">
              The lending pool can&apos;t pay all of that right now. This withdraws about{' '}
              {fmtTok(fromBaseUnits(srToUsdc(maxRedeemable ?? 0n, rate)))} USDC; the rest stays in
              your position, claimable as liquidity returns.
            </p>
          )}
        </div>

        {/* How the funds move, and in how many signatures. Tracks a wrap or unwrap on Stellar; to
            another chain it is a preview, and the withdrawal card below tracks each step. */}
        <FundRoute
          route={route}
          progress={crossUnwrap ? { state: 'idle' } : progress}
          preview={amountValid && !overBalance}
        />

        {overBalance && (
          <p className="text-xs text-destructive">
            That is more {mode === 'wrap' ? 'USDC' : 'SR'} than this wallet holds.
          </p>
        )}

        {portfolio && portfolio.sr > 0n && (
          <div className="flex items-center justify-between rounded-md border px-3 py-2 text-xs">
            <span className="text-muted-foreground">Your SR</span>
            <span className="tabular-nums">
              {fmtTok(fromBaseUnits(portfolio.sr))} SR
              <span className="ml-2 text-muted-foreground">
                ≈ {formatAmount(srValueUsdc)} USDC
              </span>
            </span>
          </div>
        )}

        <div className="mt-auto">
          {!isConnected ? (
            <Button className="w-full" onClick={openWalletPicker} disabled={connecting}>
              <Wallet className="mr-2 h-4 w-4" aria-hidden />
              Connect wallet
            </Button>
          ) : !onCorrectNetwork ? (
            <Button className="w-full" disabled variant="secondary">
              Switch your wallet network
            </Button>
          ) : mode === 'unwrap' && receiveOn !== 'stellar' ? (
            <UnwrapToChain
              chainId={receiveOn}
              shares={amountValid && !overBalance ? units : 0n}
              maxRedeemable={maxRedeemable}
              disabled={busy || !amountValid || overBalance}
              onStarted={() => setAmount('')}
            />
          ) : (
            <Button
              className="w-full"
              onClick={onSubmit}
              disabled={busy || !amountValid || overBalance}
            >
              {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden /> : null}
              {mode === 'wrap' ? 'Wrap into SR' : crunched ? 'Withdraw what is available' : 'Unwrap to USDC'}
            </Button>
          )}
        </div>
        </>)}

        {/* Wraps from, and unwraps to, other chains: in progress, paused, or just finished. */}
        <JourneyList target="sr" />
        <WithdrawList source="sr" />
      </CardContent>
    </Card>
  );
};

export default SrWrapPanel;
