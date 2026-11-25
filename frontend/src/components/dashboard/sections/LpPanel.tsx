import { useMemo, useRef, useState, useEffect, type CSSProperties } from 'react';
import { Loader2, Wallet, AlertTriangle, Droplets, Plus, Minus } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { InfoTooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import AmountField from './AmountField';
import FundRoute, { type RouteProgress } from '../ustry/FundRoute';
import { PayFromPicker, type PayFrom } from './VaultCrossChain';
import { ReceiveOnPicker, WithdrawList, type ReceiveOn } from './VaultWithdraw';
import { CrossChainAddLiquidity, RemoveToChain, RemoveToChainRoute } from './LpCrossChain';
import { JourneyList } from './BridgeJourney';
import { useWallet } from '@/context/WalletContext';
import { useProtocol } from '@/context/ProtocolContext';
import { useSeries } from '@/context/SeriesContext';
import { useTxAction } from '@/lib/useTxAction';
import { buildAddLiquiditySteps, removeLiquidity } from '@/lib/v2adapters';
import { setupSrPtTrustline } from '@/lib/horizon';
import { fromBaseUnits, toBaseUnits, formatAmount, formatUsd } from '@/lib/soroban';
import { addLiquidityCard } from '@/lib/shareCard';
import { NETWORK, MARKET_DEPLOYED } from '@/lib/config';
import { blendLpRoute } from '@/lib/crosschain-route';
import type { FundRoute as Route } from '@/lib/ustry-route';

type Mode = 'add' | 'remove';

/** Add on Stellar: USDC wrapped into SR, then added with the wallet's PT (two signatures). */
const ADD_ROUTE: Route = blendLpRoute('enter');
/** Remove on Stellar: one call, and the position comes back to the wallet as PT + SR (no USDC). */
const REMOVE_ROUTE: Route = {
  nodes: [
    { kind: 'lp', label: 'LP' },
    { kind: 'sr', label: 'PT + SR' },
  ],
  edges: [{ kind: 'market', label: 'Remove', short: 'Remove', doing: 'Removing your liquidity as PT + SR' }],
};

/**
 * Liquidity panel — add or remove PT/USDC liquidity to earn the swap fee.
 *
 * **Add**: the pool requires a balanced deposit (matching its current PT:USDC ratio), so we mirror
 * the PT amount into the USDC side at the live ratio. **Remove**: burn LP shares back to a
 * proportional slice of both reserves. An "IL if you exit now vs at maturity" note turns the curve's
 * main selling point into UX: hold to maturity and PT marches to par along the curve, ~no IL.
 */
const LpPanel = () => {
  const { address, isConnected, openWalletPicker, connecting, onCorrectNetwork } = useWallet();
  const { balances, marketStats: m, lpPosition, trustlines, trustlinesKnown, maturity } = useProtocol();
  const { isCurrentEnded, activeSeries } = useSeries();
  const { run, runSteps, busy } = useTxAction();

  const matured = isCurrentEnded || (maturity !== null && (Date.now() / 1000) >= maturity);

  const [mode, setMode] = useState<Mode>(() => matured ? 'remove' : 'add');
  const [ptAmount, setPtAmount] = useState('');
  const [removePct, setRemovePct] = useState(100);
  // Where the USDC side comes from (add) and where the proceeds go (remove): Stellar, or the
  // user's own wallet on another chain through Circle CCTP.
  const [payFrom, setPayFrom] = useState<PayFrom>('stellar');
  const [receiveOn, setReceiveOn] = useState<ReceiveOn>('stellar');
  const crossAdd = mode === 'add' && payFrom !== 'stellar';
  const crossRemove = mode === 'remove' && receiveOn !== 'stellar';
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

  useEffect(() => {
    if (matured) setMode('remove');
  }, [matured]);

  // Current pool ratio (USDC per PT). Used to mirror the add-liquidity USDC side.
  const ratio = useMemo(() => {
    if (!m || m.ptReserve === 0n) return 1; // empty pool → 1:1 (first LP sets the price)
    return fromBaseUnits(m.usdcReserve) / fromBaseUnits(m.ptReserve);
  }, [m]);

  const ptParsed = Number(ptAmount);
  const ptValid = ptAmount !== '' && !Number.isNaN(ptParsed) && ptParsed > 0;
  const usdcNeeded = ptValid ? ptParsed * ratio : 0;

  const ptBalHuman = fromBaseUnits(balances.pt);
  const usdcBalHuman = fromBaseUnits(balances.usdc);
  const overPt = ptValid && ptParsed > ptBalHuman;
  const overUsdc = ptValid && usdcNeeded > usdcBalHuman;

  // Only once the trustline read has answered: a read still in flight is not a missing trustline.
  const needsTrustlines = isConnected && onCorrectNetwork && trustlinesKnown && !trustlines.ready;

  const sharesHuman = lpPosition ? fromBaseUnits(lpPosition.shares) : 0;
  const hasShares = sharesHuman > 0;
  const removeShares = hasShares ? (sharesHuman * removePct) / 100 : 0;
  // Exact units for the cross-chain removal (no float round trip): all of it at 100%.
  const removeUnits = lpPosition && hasShares ? (lpPosition.shares * BigInt(removePct)) / 100n : 0n;
  const ptUnits = ptValid ? toBaseUnits(ptAmount) : 0n;
  // What a removal pays: PT + SR on Stellar (the SR leg valued in USDC). To another chain, all of
  // it goes as USDC the way the route will make it: the SR unwrapped, plus the PT side redeemed at
  // face after maturity or sold at about the pool price before it.
  const removePt = lpPosition ? (lpPosition.ptClaim * BigInt(removePct)) / 100n : 0n;
  const removeSrUsdc = lpPosition ? (lpPosition.usdcClaim * BigInt(removePct)) / 100n : 0n;
  const removePtUsdc = matured ? removePt : m && m.ptPrice > 0n ? (removePt * m.ptPrice) / 1_000_000_000_000n : null;
  const removeSendEstimate = removePtUsdc !== null ? removePtUsdc + removeSrUsdc : null;

  const cta = useMemo(() => {
    if (!MARKET_DEPLOYED) return 'Market not deployed';
    if (!isConnected) return 'Connect Wallet';
    if (!onCorrectNetwork) return `Switch to ${NETWORK.name}`;
    if (needsTrustlines) return 'Enable PT';
    if (mode === 'add') {
      if (matured) return 'Series Matured (Pool Closed)';
      if (!ptValid) return 'Enter an amount';
      if (overPt) return 'Insufficient PT';
      if (overUsdc) return 'Insufficient USDC';
      return 'Add Liquidity';
    }
    if (!hasShares) return 'No liquidity to remove';
    return 'Remove Liquidity';
  }, [isConnected, onCorrectNetwork, needsTrustlines, mode, matured, ptValid, overPt, overUsdc, hasShares]);

  const disabled =
    !MARKET_DEPLOYED ||
    busy ||
    connecting ||
    (isConnected &&
      !needsTrustlines &&
      (!onCorrectNetwork ||
        (mode === 'add' ? matured || !ptValid || overPt || overUsdc : !hasShares || removePct <= 0)));

  const handleClick = async () => {
    if (!isConnected || !address) {
      openWalletPicker();
      return;
    }
    if (needsTrustlines) {
      // Only PT needs a trustline — YT is a contract, not a classic asset. The LP receives PT
      // directly, so this gate is real here even though it is not on a YT purchase.
      await run('Enable PT', async () => {
        const res = await setupSrPtTrustline(address);
        return res ?? { hash: '' };
      });
      return;
    }
    if (doneTimer.current) clearTimeout(doneTimer.current);
    if (mode === 'add') {
      const steps = await buildAddLiquiditySteps(address, ptAmount, String(usdcNeeded));
      if (!steps) return;
      // The strip follows the signatures: wrap is signature 0 and the add 1. When the wallet
      // already holds enough SR the wrap is skipped, so the one step left is the add.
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
        'Add liquidity',
        tracked,
        // Adding liquidity is an investment and gets a card. Removing it is an exit and does not.
        addLiquidityCard({
          pt: toBaseUnits(ptAmount),
          usdc: toBaseUnits(String(usdcNeeded)),
          maturity,
        }),
      );
      endProgress(ok, current);
      if (ok) setPtAmount('');
    } else {
      setProgress({ state: 'running', step: 0 });
      const ok = await run('Remove liquidity', () =>
        removeLiquidity(address, String(removeShares)),
      );
      endProgress(ok, 0);
      if (ok) setRemovePct(100);
    }
  };

  const setMaxPt = () => setPtAmount(ptBalHuman > 0 ? String(ptBalHuman) : '');
  const onPayFrom = (next: PayFrom) => {
    setPayFrom(next);
    resetProgress();
  };
  const onReceiveOn = (next: ReceiveOn) => {
    setReceiveOn(next);
    resetProgress();
  };
  // A removal to another chain draws its strip inside `RemoveToChain`, under its PT-side choice.
  // Until that control is shown (no wallet, wrong network, PT not enabled), the panel draws it
  // with the default choice (sell the PT side and send it too).
  const removeToChainShown = crossRemove && isConnected && onCorrectNetwork && !needsTrustlines;

  return (
    <Card className="h-full rounded-xl">
      <CardHeader>
        <CardTitle className="flex items-center justify-between">
          <span className="flex items-center gap-2">
            <Droplets size={16} className="text-usdc-text" />
            Provide Liquidity
          </span>
          <InfoTooltip
            title="AMM Liquidity"
            content="Supply PT and USDC in the current pool ratio to earn an 80% share of the swap fee on every trade. Hold to maturity for minimal impermanent loss. The USDC side is matched to the pool ratio for you."
          />
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {matured && (
          <div className="rounded-xl border border-ember/30 bg-ember/8 p-3 text-xs text-foreground flex items-start gap-2.5">
            <AlertTriangle size={15} className="mt-0.5 shrink-0 text-ember-text" />
            <div>
              <p className="font-semibold text-ember-text">{activeSeries.name} pool has matured</p>
              <p className="mt-0.5 text-ink-muted leading-relaxed">
                Trading has ended. Withdraw your LP shares under Remove.
              </p>
            </div>
          </div>
        )}

        {/* Mode toggle */}
        <div className="grid grid-cols-2 gap-1 well rounded-lg p-1">
          <button
            type="button"
            onClick={() => {
              setMode('add');
              resetProgress();
            }}
            className={cn(
              'flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-all',
              mode === 'add'
                ? 'border border-border bg-card text-foreground shadow-float-sm'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <Plus size={13} /> Add
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('remove');
              resetProgress();
            }}
            className={cn(
              'flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-all',
              mode === 'remove'
                ? 'border border-border bg-card text-foreground shadow-float-sm'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <Minus size={13} /> Remove
          </button>
        </div>

        {mode === 'add' ? (
          <>
            {/* PT input */}
            <AmountField
              label="PT amount"
              token="PT"
              value={ptAmount}
              onChange={setPtAmount}
              disabled={!MARKET_DEPLOYED}
              balance={`${isConnected ? formatAmount(balances.pt) : '0.00'} PT`}
              onMax={isConnected ? setMaxPt : undefined}
              invalid={overPt}
            />

            {/* USDC mirrored at the pool ratio: from Stellar, or from another chain. */}
            {crossAdd ? (
              <CrossChainAddLiquidity
                chainId={payFrom as number}
                ptUnits={matured || overPt ? 0n : ptUnits}
                ptHeld={balances.pt}
                picker={<PayFromPicker value={payFrom} onChange={onPayFrom} disabled={busy} />}
              />
            ) : (
              <AmountField
                label="USDC required"
                value={ptValid ? usdcNeeded.toLocaleString(undefined, { maximumFractionDigits: 6 }) : ''}
                balance={`${isConnected ? formatAmount(balances.usdc) : '0.00'} USDC`}
                hint={`Pool ratio ${ratio.toFixed(4)} USDC / PT`}
                invalid={overUsdc}
                tokenControl={MARKET_DEPLOYED && !matured
                  ? <PayFromPicker value={payFrom} onChange={onPayFrom} disabled={busy} />
                  : undefined}
                token={MARKET_DEPLOYED && !matured ? undefined : 'USDC'}
              />
            )}

            {/* How the funds move, and how many signatures that takes. Animates while previewing,
                tracks the add as it runs. Not once the pool has closed. From another chain, the
                cross-chain form above draws its own. */}
            {!crossAdd && MARKET_DEPLOYED && !matured && (
              <FundRoute
                route={ADD_ROUTE}
                progress={progress}
                preview={ptValid && !overPt && !overUsdc}
              />
            )}
          </>
        ) : (
          <>
            {/* Remove: percentage. Same shell as the amount fields above, so
                the two modes of this panel are the same control in two guises
                — the share you are withdrawing IS the figure. */}
            <div className="field-shell space-y-3">
              <div className="flex items-center justify-between gap-3">
                <span className="eyebrow">Amount to remove</span>
                <span className="mono text-[11px] text-muted-foreground">
                  {hasShares ? 'of your position' : 'no position'}
                </span>
              </div>
              <div className="field-figure num">{removePct}%</div>
              <input
                type="range"
                aria-label="Amount to remove"
                min={0}
                max={100}
                step={1}
                value={removePct}
                onChange={(e) => setRemovePct(Number(e.target.value))}
                disabled={!hasShares}
                className="range-brand w-full"
                style={{ '--pct': `${removePct}%` } as CSSProperties}
              />
              <div className="flex justify-between gap-1">
                {[25, 50, 75, 100].map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setRemovePct(p)}
                    disabled={!hasShares}
                    className={cn(
                      'flex-1 rounded-lg border py-1.5 text-[12px] font-medium transition-colors duration-200',
                      removePct === p
                        ? 'border-brand/40 bg-brand/10 text-brand-text'
                        : 'border-border bg-card text-muted-foreground shadow-float-sm hover:border-line-strong hover:text-foreground',
                    )}
                  >
                    {p}%
                  </button>
                ))}
              </div>
            </div>
            {hasShares && (
              <div className="space-y-1.5 well rounded-lg p-3">
                <div className="flex items-center justify-between gap-2 text-[12.5px]">
                  <span className="flex items-center gap-1 text-muted-foreground">
                    {crossRemove ? 'USDC sent (est.)' : 'You receive (est.)'}
                    {crossRemove && (
                      <InfoTooltip
                        size={11}
                        content={matured
                          ? 'The SR side unwrapped to USDC plus the PT side redeemed at face, before Circle’s fee. The review shows the exact amount.'
                          : 'The SR side unwrapped to USDC plus the PT side sold on the pool at about the current price, before Circle’s fee. Keeping the PT instead sends only the SR side. The review shows the exact amount.'}
                      />
                    )}
                  </span>
                  <span className="flex items-center gap-2 text-foreground">
                    {crossRemove
                      ? removeSendEstimate !== null ? `≈ ${formatAmount(removeSendEstimate)} USDC` : '—'
                      : <>
                          {formatAmount(removePt)} PT + SR (≈ {formatUsd(removeSrUsdc)})
                        </>}
                    {/* Remove: keep it on Stellar, or receive it as USDC on another chain. */}
                    <ReceiveOnPicker value={receiveOn} onChange={onReceiveOn} disabled={busy} />
                  </span>
                </div>
              </div>
            )}

            {/* How the funds move. On Stellar the position comes back as PT + SR in one signature;
                to another chain, see `removeToChainShown`. */}
            {MARKET_DEPLOYED && (crossRemove ? (
              !removeToChainShown && typeof receiveOn === 'number' && (
                <RemoveToChainRoute chainId={receiveOn} sellPt matured={matured} preview={hasShares && removePct > 0} />
              )
            ) : (
              <FundRoute route={REMOVE_ROUTE} progress={progress} preview={hasShares && removePct > 0} />
            ))}
          </>
        )}

        {!onCorrectNetwork && isConnected && (
          <div className="flex items-start gap-2 rounded-lg border border-ember/30 bg-ember/10 p-2.5 text-xs text-ember-text">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <span>Your wallet is on the wrong network. Switch Freighter to {NETWORK.name}.</span>
          </div>
        )}

        {crossAdd ? null : removeToChainShown ? (
          <RemoveToChain
            chainId={receiveOn as number}
            shares={removeUnits}
            disabled={busy || !hasShares || removePct <= 0}
            onStarted={() => setRemovePct(100)}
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
            ) : null}
            {cta}
          </Button>
        )}

        <JourneyList target="lp" />
        <WithdrawList source="lp" />
      </CardContent>
    </Card>
  );
};

export default LpPanel;
