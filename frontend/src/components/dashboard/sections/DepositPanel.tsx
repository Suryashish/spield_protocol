import { useMemo, useState, useEffect, useRef } from 'react';
import { ArrowDown, Loader2, Wallet, AlertTriangle, ShieldCheck, Lock, ArrowRight, TrendingUp } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { InfoTooltip } from '@/components/ui/tooltip';
import AmountField from './AmountField';
import FundRoute, { type RouteProgress } from '../ustry/FundRoute';
import { PayFromPicker, type PayFrom } from './VaultCrossChain';
import { ReceiveOnPicker, WithdrawList, type ReceiveOn } from './VaultWithdraw';
import { CrossChainMint, RedeemPyToChain } from './DepositCrossChain';
import { JourneyList } from './BridgeJourney';
import { useWallet } from '@/context/WalletContext';
import { useProtocol } from '@/context/ProtocolContext';
import { useSeries } from '@/context/SeriesContext';
import { useNav } from '@/context/NavContext';
import { useTxAction } from '@/lib/useTxAction';
import { buildMintSteps, redeemPt } from '@/lib/v2adapters';
import { fromBaseUnits, toBaseUnits, formatAmount } from '@/lib/soroban';
import { mintCard, redeemParCard } from '@/lib/shareCard';
import { setupSrPtTrustline } from '@/lib/horizon';
import { NETWORK, NETWORK_KEY, VAULT_DEPLOYED, MARKET_DEPLOYED, MIN_MINT_BASE_UNITS } from '@/lib/config';
import { crossOut, mintRoute } from '@/lib/crosschain-route';
import { withdrawChains, withdrawConversionFor } from '@/lib/withdrawJourney';

/**
 * Deposit panel — the protocol's primary action.
 *
 * Deposit USDC → it is wrapped into SR, supplied to Blend, and split into equal amounts of
 * PT (the fixed-rate bond) and YT (the variable yield claim) to the user, opening
 * a new position. 1 USDC → 1 PT + 1 YT.
 *
 * ## Why redemption lives here too
 *
 * Minting and redeeming are **the same operation in opposite directions**, and both settle at par
 * with no curve — which is what distinguishes this page from Markets, where price is everything.
 * Pairing them under one selector says that out loud.
 *
 * It also removes a real duplication. Until 2026-08-26 the identical call
 * (`router.redeem_py_for_usdc`) was reachable from three places: a "Redeem" tab on the Markets
 * panel, and both a "Redeem PT" and a "Combine & Redeem" button on the positions list. Three
 * buttons, one contract function — `combineAndRedeem` was a literal alias of `redeemPt`. A user had
 * to choose between options that did the same thing.
 *
 * ## The one distinction that is real
 *
 * The engine decides what to burn based on expiry, so the *same call* means two things:
 *
 * * **before maturity** — burns PT **and** YT (a recombine), needs both legs, pays face;
 * * **at or after maturity** — burns PT alone, because a matured YT carries no principal claim and
 *   demanding it would strand anyone who had sold theirs.
 *
 * That is worth surfacing rather than hiding, because it changes what the user must hold. The panel
 * labels and caps itself accordingly below.
 */
type Mode = 'deposit' | 'redeem';
const DepositPanel = () => {
  const { address, isConnected, openWalletPicker, connecting, onCorrectNetwork } = useWallet();
  const { balances, paused, trustlines, trustlinesKnown, maturity, lastUpdated } = useProtocol();
  const { isCurrentEnded, activeSeries } = useSeries();
  const { navigate } = useNav();
  const { run, runSteps, busy } = useTxAction();
  const [mode, setMode] = useState<Mode>(() => isCurrentEnded ? 'redeem' : 'deposit');
  const [amount, setAmount] = useState('');
  // Where the deposit's USDC comes from, and where a redemption's USDC goes: Stellar, or the
  // user's own wallet on another chain through Circle CCTP.
  const [payFrom, setPayFrom] = useState<PayFrom>('stellar');
  const [receiveOn, setReceiveOn] = useState<ReceiveOn>('stellar');
  /** The "how your funds move" strip: which signature is in flight, or how the last one ended. */
  const [progress, setProgress] = useState<RouteProgress>({ state: 'idle' });
  const doneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (doneTimer.current) clearTimeout(doneTimer.current);
    },
    [],
  );
  // A new route (mode, source or destination): the last run's finished or failed strip no longer
  // describes it.
  const resetProgress = () => {
    if (doneTimer.current) clearTimeout(doneTimer.current);
    setProgress({ state: 'idle' });
  };
  const endProgress = (ok: boolean, step: number) => {
    if (ok) {
      setProgress({ state: 'done' });
      doneTimer.current = setTimeout(() => setProgress({ state: 'idle' }), 4500);
    } else {
      setProgress({ state: 'failed', step });
    }
  };

  const usdcBalance = fromBaseUnits(balances.usdc);
  const parsed = Number(amount);
  const entered = amount !== '' && !Number.isNaN(parsed) && parsed > 0;

  const matured = (maturity !== null && lastUpdated !== null && lastUpdated / 1000 >= maturity) || isCurrentEnded;

  useEffect(() => {
    if (matured) {
      setMode('redeem');
    }
  }, [matured]);
  // A pre-maturity redeem burns BOTH legs, so it is capped by whichever the wallet has less of.
  // After maturity only PT is burned, so PT alone is the cap.
  const redeemCapUnits = matured
    ? balances.pt
    : balances.pt < balances.yt
      ? balances.pt
      : balances.yt;
  const redeemCap = fromBaseUnits(redeemCapUnits);

  // Below SR's minimum, Blend credits 0 shares and the deposit refuses with
  // `InvalidAmount`. Catch it here so the user reads why instead of a failed tx.
  // Redemption has no such floor — it burns tokens that already exist.
  const belowMinimum =
    mode === 'deposit' && entered && toBaseUnits(amount) < MIN_MINT_BASE_UNITS;
  const amountValid = entered && !belowMinimum;
  const overBalance =
    amountValid && (mode === 'deposit' ? parsed > usdcBalance : parsed > redeemCap);

  // A connected wallet must trust PT before the engine can mint to it. YT needs no trustline —
  // it is a hook-bearing contract rather than a classic asset, which is what lets it settle
  // interest on transfer at all.
  // Only once the trustline read has answered: a read still in flight is not a missing trustline.
  const needsTrustlines = isConnected && onCorrectNetwork && trustlinesKnown && !trustlines.ready;

  // Cross-chain: a deposit paid from another chain (only while minting is open), or a redemption
  // received on another chain. Both replace the Stellar-only controls they stand in for.
  const crossMint = mode === 'deposit' && !matured && payFrom !== 'stellar';
  const crossRedeem = mode === 'redeem' && receiveOn !== 'stellar';
  // Exact units for the cross-chain redemption, capped as above (PT after maturity, else PT and YT).
  const redeemUnits = mode === 'redeem' && amountValid && !overBalance ? toBaseUnits(amount) : 0n;
  const redeemUnitsCapped = redeemUnits > redeemCapUnits ? 0n : redeemUnits;

  // "How your funds move". Mint: USDC wrapped into SR, then split into PT + YT (two signatures).
  // Redeem/combine: one router call that burns PT (+ YT) and withdraws the USDC from Blend; to
  // another chain, Circle CCTP then carries it there (after the testnet conversion into Circle's
  // USDC, where the series pays another). A deposit from another chain draws its own strip.
  const redeemTo = crossRedeem ? withdrawChains().find((s) => s.chainId === receiveOn) : undefined;
  const redeemToShort = redeemTo?.short;
  const redeemToName = redeemTo?.name;
  const seriesUsdc = activeSeries.contracts?.usdc;
  const redeemConvert = Boolean(seriesUsdc && withdrawConversionFor(NETWORK_KEY, seriesUsdc));
  const route = useMemo(() => {
    if (mode === 'deposit') return mintRoute('enter');
    const exit = mintRoute('exit', matured);
    return redeemToShort && redeemToName
      ? crossOut(exit, { short: redeemToShort, name: redeemToName }, redeemConvert)
      : exit;
  }, [mode, matured, redeemToShort, redeemToName, redeemConvert]);
  // Minting is closed once the series matures; a redemption to a chain this network cannot send to
  // has no route to draw.
  const showRoute = mode === 'deposit' ? !matured : !crossRedeem || Boolean(redeemTo);

  const cta = useMemo(() => {
    if (!isConnected) return 'Connect Wallet';
    if (!onCorrectNetwork) return `Switch to ${NETWORK.name}`;
    // Redemption is an EXIT. It is deliberately not gated on the trustline (the wallet already
    // holds PT, so it necessarily has one) nor on the pause (an exit must stay open while paused).
    if (mode === 'redeem') {
      if (!amountValid) return 'Enter an amount';
      if (overBalance) return matured ? 'Insufficient PT' : 'Insufficient PT + YT';
      return matured ? 'Redeem at par' : 'Combine PT + YT';
    }
    if (mode === 'deposit') {
      if (matured) return 'Series Matured (Minting Closed)';
      if (needsTrustlines) return 'Enable PT';
      if (paused) return 'Protocol Paused';
      if (belowMinimum) return 'Amount too small';
      if (!amountValid) return 'Enter an amount';
      if (overBalance) return 'Insufficient USDC';
      return 'Deposit & Mint';
    }
    return 'Deposit & Mint';
  }, [
    mode,
    matured,
    isConnected,
    onCorrectNetwork,
    needsTrustlines,
    paused,
    amountValid,
    belowMinimum,
    overBalance,
  ]);

  const disabled =
    busy ||
    connecting ||
    (isConnected &&
      (mode === 'redeem'
        ? // No pause gate: exits stay open.
          !onCorrectNetwork || !amountValid || overBalance
        : matured || !needsTrustlines && (!onCorrectNetwork || paused || !amountValid || overBalance)));

  const handleClick = async () => {
    if (!isConnected || !address) {
      openWalletPicker();
      return;
    }
    if (mode === 'redeem') {
      // One transaction either way — the engine reads expiry and burns one leg or two.
      if (doneTimer.current) clearTimeout(doneTimer.current);
      setProgress({ state: 'running', step: 0 });
      const ok = await run(
        matured ? 'Redeem at par' : 'Combining PT + YT',
        () => redeemPt(address, 0, amount),
        // Redeeming at maturity is the payout. Combining early is only an exit.
        matured ? redeemParCard({ pt: toBaseUnits(amount) }) : undefined,
      );
      endProgress(ok, 0);
      if (ok) setAmount('');
      return;
    }
    if (needsTrustlines) {
      // One tx adds the missing PT/YT trustlines; `run` refreshes state after.
      await run('Enable PT', async () => {
        const res = await setupSrPtTrustline(address);
        return res ?? { hash: '' };
      });
      return;
    }
    // Two transactions (wrap, then split) — see `v2adapters.buildMintSteps`. `runSteps` puts both
    // under one toast with real progress, instead of a single spinner spanning two wallet prompts.
    const steps = await buildMintSteps(address, amount);
    if (!steps) return;
    // The strip follows the signatures: wrap is signature 0 and the split 1. When the wallet
    // already holds enough SR the wrap is skipped, so the one step left is the split.
    if (doneTimer.current) clearTimeout(doneTimer.current);
    const offset = 2 - steps.length;
    let current = offset;
    setProgress({ state: 'running', step: current });
    const tracked = steps.map((st, i) => ({
      ...st,
      fn: () => {
        current = i + offset;
        setProgress({ state: 'running', step: current });
        return st.fn();
      },
    }));
    const ok = await runSteps(
      'Deposit',
      tracked,
      mintCard({ usdc: toBaseUnits(amount), maturity }),
    );
    endProgress(ok, current);
    if (ok) setAmount('');
  };

  const setMax = () => {
    const max = mode === 'deposit' ? usdcBalance : redeemCap;
    setAmount(max > 0 ? String(max) : '');
  };

  return (
    <Card className="h-full rounded-xl">
      <CardHeader>
        <CardTitle className="flex items-center justify-between">
          <span>{mode === 'deposit' ? 'Deposit' : matured ? 'Redeem' : 'Combine'}</span>
          <InfoTooltip
            title={mode === 'deposit' ? 'Deposit & Mint' : matured ? 'Redeem at Par' : 'Combine & Exit'}
            content={
              mode === 'deposit'
                ? 'Supply USDC at par (1:1) to mint equal PT and YT from the Blend USDC pool. PT is a fixed-rate bond that redeems 1:1 for USDC at maturity; YT earns the variable yield, claimable any time. No curve, no spread.'
                : matured
                  ? 'Burn PT for its face value in USDC: par, no curve, no slippage. YT is no longer needed.'
                  : 'Before maturity this burns equal PT and YT and returns their face value in USDC: par, no curve, no spread.'
            }
          />
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Mode selector.
            Minting and redeeming are the same operation in opposite directions, and both settle at
            par. Pairing them here is what let the duplicate "Redeem" tab come off the Markets panel
            and both action buttons come off the positions list. */}
        <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted/50 p-1">
          {(['deposit', 'redeem'] as const).map((m) => (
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
              <span className="block">
                {m === 'deposit'
                  ? matured
                    ? 'Deposit (Closed)'
                    : 'Deposit'
                  : matured
                    ? 'Redeem'
                    : 'Combine'}
              </span>
            </button>
          ))}
        </div>

        {/* Notice if deposit selected while matured */}
        {mode === 'deposit' && matured && (
          <div className="rounded-xl border border-ember/30 bg-ember/8 p-3 text-xs text-foreground flex items-start gap-2.5">
            <AlertTriangle size={15} className="mt-0.5 shrink-0 text-ember-text" />
            <div>
              <p className="font-semibold text-ember-text">Minting is closed for {activeSeries.name}</p>
              <p className="mt-0.5 text-ink-muted leading-relaxed">
                Use <strong className="text-foreground">Redeem</strong> to get PT back at par, or pick a
                live series at the top.
              </p>
            </div>
          </div>
        )}

        {crossMint ? (
          // Pay with USDC on another chain: bridged in by Circle, then wrapped and minted on Stellar.
          <CrossChainMint
            chainId={payFrom as number}
            picker={<PayFromPicker value={payFrom} onChange={(next) => { setPayFrom(next); setAmount(''); resetProgress(); }} disabled={busy} />}
          />
        ) : (<>
        {/* Pay */}
        {mode === 'deposit' ? (
          <AmountField
            label="Deposit"
            token={matured ? 'USDC' : undefined}
            tokenControl={matured
              ? undefined
              : <PayFromPicker value={payFrom} onChange={(next) => { setPayFrom(next); setAmount(''); resetProgress(); }} disabled={busy} />}
            value={amount}
            onChange={setAmount}
            balance={`${isConnected ? formatAmount(balances.usdc) : '0.00'} USDC`}
            onMax={isConnected ? setMax : undefined}
            invalid={overBalance}
          />
        ) : (
          <AmountField
            label={matured ? 'You burn' : 'You burn (equal PT + YT)'}
            token={matured ? 'PT' : 'PT + YT'}
            value={amount}
            onChange={setAmount}
            balance={`${isConnected ? formatAmount(redeemCapUnits) : '0.00'} available`}
            onMax={isConnected ? setMax : undefined}
            invalid={overBalance}
          />
        )}

        <div className="flex items-center gap-3 py-0.5">
          <span className="rule-soft flex-1" aria-hidden="true" />
          <span className="grid size-7 shrink-0 place-items-center rounded-full border border-border bg-card text-subtle shadow-float-sm">
            <ArrowDown size={12} />
          </span>
          <span className="rule-soft flex-1" aria-hidden="true" />
        </div>

        {/* Receive */}
        {mode === 'deposit' ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <AmountField
              label="You receive"
              token="PT"
              value={amountValid ? parsed.toLocaleString() : ''}
            />
            <AmountField label="You receive" token="YT" value={amountValid ? parsed.toLocaleString() : ''} />
          </div>
        ) : (
          <AmountField
            label="You receive (USDC)"
            value={amountValid ? parsed.toLocaleString() : ''}
            // Redeem: into the Stellar wallet, or sent to the user's wallet on another chain.
            tokenControl={<ReceiveOnPicker value={receiveOn} onChange={(next) => { setReceiveOn(next); resetProgress(); }} disabled={busy} />}
            hint={crossRedeem ? "Before Circle's fee: the exact amount is shown before you confirm" : undefined}
          />
        )}

        {/* How the funds move, and how many signatures that takes. Animates while previewing,
            tracks a Stellar mint or redemption as it runs; a redemption to another chain is a
            preview, its journey card below tracks the steps. */}
        {showRoute && (
          <FundRoute route={route} progress={progress} preview={amountValid && !overBalance} />
        )}

        {/* Summary: only what the fields above do not already say. */}
        <div className="space-y-1.5 well rounded-lg p-3">
          {mode === 'deposit' ? (
            <div className="flex justify-between text-[12.5px]">
              <span className="text-muted-foreground">Yield source</span>
              <span className="text-foreground">Blend (USDC pool)</span>
            </div>
          ) : (
            <div className="flex justify-between text-[12.5px]">
              <span className="text-muted-foreground">Price</span>
              <span className="text-foreground">Face value, no curve</span>
            </div>
          )}
        </div>
        </>)}

        {/* The one thing about this call a user cannot guess: before maturity the same button needs
            BOTH legs. Say it rather than letting them find out from a reverted transaction. */}
        {mode === 'redeem' && !matured && (
          <p className="text-xs text-muted-foreground">
            Needs equal PT and YT. Only have PT?{' '}
            <button
              type="button"
              onClick={() => navigate('markets')}
              className="font-medium text-brand-text underline underline-offset-2"
            >
              Sell it on Markets
            </button>
            .
          </p>
        )}

        {!onCorrectNetwork && isConnected && (
          <div className="flex items-start gap-2 rounded-lg border border-ember/30 bg-ember/10 p-2.5 text-xs text-ember-text">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <span>Your wallet is on the wrong network. Switch Freighter to {NETWORK.name}.</span>
          </div>
        )}

        {needsTrustlines && !crossMint && (
          <div className="space-y-2 rounded-xl border border-brand/25 bg-primary/[0.07] p-4 text-xs">
            <div className="flex items-center gap-2 font-semibold text-foreground">
              <ShieldCheck size={15} className="shrink-0 text-brand-text" />
              One-time setup
              <InfoTooltip
                size={12}
                content="PT is an ordinary Stellar asset, so your wallet has to trust it before it can receive it. YT needs nothing: it is a contract, not a classic asset."
              />
            </div>
            <p className="text-muted-foreground leading-relaxed">
              Enable PT so your wallet can receive it. It is free, takes one signature, and no USDC
              moves.
            </p>
          </div>
        )}

        {crossMint ? null : crossRedeem && isConnected && onCorrectNetwork ? (
          <RedeemPyToChain
            chainId={receiveOn as number}
            amount={redeemUnitsCapped}
            matured={matured}
            disabled={busy || !amountValid || overBalance || redeemUnitsCapped <= 0n}
            onStarted={() => setAmount('')}
          />
        ) : (
          <Button
            onClick={handleClick}
            disabled={disabled}
            className="h-11 w-full text-[14px] font-medium"
          >
            {busy || connecting ? (
              <Loader2 size={15} className="animate-spin" />
            ) : !isConnected ? (
              <Wallet size={15} />
            ) : needsTrustlines ? (
              <ShieldCheck size={15} />
            ) : null}
            {cta}
          </Button>
        )}

        {/* Cross-link: this is the raw PT/YT door. Point users wanting a fixed return to the
            Fixed Vault, which does this same mint under the hood and hands back a fixed payout. */}
        {VAULT_DEPLOYED && (
          <button
            type="button"
            onClick={() => navigate('vault')}
            className="flex w-full items-center justify-between gap-3 well rounded-lg px-3 py-2.5 text-left text-[12.5px] leading-relaxed transition-colors duration-200 hover:border-brand/40"
          >
            <span className="flex min-w-0 items-start gap-2 text-muted-foreground">
              <Lock size={13} className="mt-px shrink-0 text-brand-text" />
              <span>
                Prefer a <span className="font-medium text-foreground">fixed rate</span>?
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1 font-medium text-brand-text">
              Fixed Vault <ArrowRight size={13} />
            </span>
          </button>
        )}

        {/* Cross-link to Markets.
            This used to read "already hold PT? trade it", which only covered the exit. The commoner
            reason to go to Markets is the *entry*: this page splits at par (1 USDC -> 1 PT + 1 YT,
            no curve), while Markets buys PT at a discount — and that discount IS the fixed return.
            A user who does not know the difference will pick whichever page they landed on. */}
        {MARKET_DEPLOYED && (
          <button
            type="button"
            onClick={() => navigate('markets')}
            className="flex w-full items-center justify-between gap-3 well rounded-lg px-3 py-2.5 text-left text-[12.5px] leading-relaxed transition-colors duration-200 hover:border-brand/40"
          >
            <span className="flex min-w-0 items-start gap-2 text-muted-foreground">
              <TrendingUp size={13} className="mt-px shrink-0 text-brand-text" />
              <span>
                <span className="font-medium text-foreground">Buy PT below par</span>, or sell either
                leg?
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1 font-medium text-brand-text">
              Markets <ArrowRight size={13} />
            </span>
          </button>
        )}

        {/* Deposits from, and redemptions to, other chains: in progress, paused, or just finished. */}
        <JourneyList target="mint" />
        <WithdrawList source="redeemPy" />
      </CardContent>
    </Card>
  );
};

export default DepositPanel;
