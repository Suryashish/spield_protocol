import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  Loader2,
  Wallet,
  AlertTriangle,
  ShieldCheck,
  TrendingUp,
  Layers,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { InfoTooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import AmountField from './AmountField';
import FundRoute, { type RouteProgress } from '../ustry/FundRoute';
import { CrossChainBuy, MarketPayPicker, SellToChain, type MarketPay } from './MarketCrossChain';
import { WithdrawList, type ReceiveOn } from './VaultWithdraw';
import { JourneyList } from './BridgeJourney';
import { withdrawChains, withdrawConversionFor } from '@/lib/withdrawJourney';
import { blendTradeRoute } from '@/lib/blend-route';
import { crossOut } from '@/lib/crosschain-route';
import { useSeries } from '@/context/SeriesContext';
import { useWallet } from '@/context/WalletContext';
import { useNav } from '@/context/NavContext';
import { useTxAction } from '@/lib/useTxAction';
import { fromBaseUnits, toBaseUnits } from '@/lib/soroban';
import { buyPtCard, buyYtCard } from '@/lib/shareCard';
import { setupSrPtTrustline } from '@/lib/horizon';
import { NETWORK_KEY, SR_CONTRACTS, SR_DEPLOYED } from '@/lib/config';
import {
  getExchangeRate,
  getMarketStats,
  getPortfolio,
  ROUTER_AVAILABLE,
  quoteBuyPtWithUsdc,
  quoteSellPtForUsdc,
  quoteBuyYtFromUsdc,
  quoteSellYtForUsdc,
  solveYtFaceForUsdc,
  solveYtFaceForSr,
  quoteBuyPt,
  quoteBuyYt,
  srToUsdc,
  ytLeverage,
  buyPtWithSr,
  buyYtWithSr,
  quoteSellPt,
  quoteSellYt,
  sellPtForSr,
  sellYtForSr,
  buyPtWithUsdc,
  sellPtForUsdc,
  splitAdvice,
  SLIPPAGE_CHOICES_BPS,
  DEFAULT_SLIPPAGE_BPS,
  type SplitAdvice,
  buyYtFromUsdc,
  sellYtToUsdc,
  sellMinimum,
  type SellMinimum,
  type SellRoute,
  daysToExpiry,
  isMatured,
  type SrMarketStats,
  type SrPortfolio,
} from '@/lib/srstack';

type Mode = 'buyPt' | 'sellPt' | 'buyYt' | 'sellYt';
type Side = 'buy' | 'sell';
type Asset = 'pt' | 'yt';

/**
 * The picker is two questions, not four buttons: **which asset**, then **which direction**.
 *
 * It began as a flat list — "Earn fixed", "Long yield", "Sell PT", "Sell YT" — four items in a
 * three-column grid, so it wrapped 3+1 and looked broken. The naming was inconsistent too: two
 * entries described a *strategy* and two a *transaction*, which left no way to see that they were
 * the same two assets in opposite directions.
 *
 * Asset first is the right order because **PT and YT are different products**, not two settings of
 * one. Choosing between a fixed-rate bond and a leveraged yield claim is the real decision; buying
 * or selling is what you then do about it. Leading with buy/sell asked the smaller question first.
 *
 * The strategy language is not lost — it lives in the direction row's sub-label, which is where it
 * belongs, because the reason to buy PT is not the reason to sell it.
 */
const ASSETS: { id: Asset; label: string }[] = [
  { id: 'pt', label: 'PT' },
  { id: 'yt', label: 'YT' },
];

const SIDES: { id: Side; label: string; hint: Record<Asset, string> }[] = [
  { id: 'buy', label: 'Buy', hint: { pt: 'Lock a fixed return', yt: 'Leveraged on yield' } },
  { id: 'sell', label: 'Sell', hint: { pt: 'Exit before maturity', yt: 'Take yield off the table' } },
];

/**
 * The cash side of a trade: what a BUY is paid with, and what a SALE pays out in.
 *
 * USDC goes through the router (wrap or unwrap included). SR goes straight to the market: one
 * signature either way, no Blend supply or withdrawal, and a buy never touches the deposit cap.
 *
 * USDC can also live on another chain (Circle CCTP, `MarketCrossChain.tsx`): a buy can be paid
 * from it (the "Pay with" chip lists those chains after the two Stellar assets), and a USDC sale
 * can be received on it (the "Receive in" chip lists those chains after USDC and SR). Both run as resumable journeys.
 */
type CashAsset = 'usdc' | 'sr';

const modeOf = (side: Side, asset: Asset): Mode =>
  `${side}${asset === 'pt' ? 'Pt' : 'Yt'}` as Mode;

const fmtTok = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 6 });

/**
 * **Spield v2 trading — denominated in USDC end to end.**
 *
 * The contracts speak SR. Users do not, and should not have to: the SR hop is real, but it is
 * plumbing, and a panel that made people wrap first was a panel that asked them to learn the
 * protocol's internals before they could use it. Everything here routes through `srrouter`, which
 * does USDC → SR → PT/YT (and back) in **one signature**, holds nothing, and refunds the change.
 *
 * Wrapping is still a first-class thing you can do — it lives in its own section, for the users who
 * genuinely want to hold SR itself. This panel is for the ones who just want a position.
 *
 * ## Four things this panel has to get right
 *
 * * **YT is priced exact-output, but people budget in dollars.** The contract must name the YT face
 *   (the payment is derived on chain from a live index, and a wallet signs simulation-time amounts
 *   — see `srstack.buyYtFromUsdc`). So the input here is USDC and we invert the quote client-side
 *   via `solveYtFaceForUsdc`. The user never sees the mismatch.
 * * **YT takes two signatures, and the panel says so up front.** A Blend supply plus a curve trade
 *   exceeds one Soroban transaction against Blend's pool — measured, not assumed. Surfacing that
 *   before the first prompt is the difference between "as expected" and "why is it asking again".
 * * **Only PT needs a trustline.** Buying YT delivers no PT, so we do not make long-yield buyers
 *   trust an asset they will never hold.
 * * **At maturity the market closes**, and this panel has nothing left to offer. It carried a
 *   "Redeem" tab until 2026-08-26, but that called `router.redeem_py_for_usdc` — the identical
 *   function the Deposit panel's Redeem mode calls, and the same one the positions list offered
 *   twice more. Redemption settles at **par**, which makes it the opposite of everything else here;
 *   it belongs beside minting, not beside pricing. So the tab is gone and a matured user is pointed
 *   at Deposit rather than left on a page where every control is disabled.
 * * **Selling YT credits yield without paying it.** The claim survives the sale. Said out loud,
 *   because a balance going to zero looks like a loss otherwise.
 */
const SrTradePanel = () => {
  const { address, isConnected, openWalletPicker, connecting, onCorrectNetwork } = useWallet();
  const { navigate } = useNav();
  const { run, busy } = useTxAction();

  const [side, setSide] = useState<Side>('buy');
  const [asset, setAsset] = useState<Asset>('pt');
  const [cashAsset, setCashAsset] = useState<CashAsset>('usdc');
  // USDC on another chain: the chain a buy is paid from (null = the Stellar wallet), and the chain
  // a USDC sale is received on.
  const [payChain, setPayChain] = useState<number | null>(null);
  const [receiveOn, setReceiveOn] = useState<ReceiveOn>('stellar');
  const [amount, setAmount] = useState('');
  /** The "how your funds move" strip: which signature is in flight, or how the last trade ended. */
  const [progress, setProgress] = useState<RouteProgress>({ state: 'idle' });
  const doneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (doneTimer.current) clearTimeout(doneTimer.current);
    },
    [],
  );
  const [stats, setStats] = useState<SrMarketStats | null>(null);
  const [portfolio, setPortfolio] = useState<SrPortfolio | null>(null);
  const [rate, setRate] = useState<bigint>(10n ** 12n);
  // `rate` starts at par as a placeholder. Every SR -> USDC figure waits for the real one, or it
  // would be off by the whole accrued yield (~7% on testnet) for the first moment after load.
  const [rateReady, setRateReady] = useState(false);
  const [slippageBps, setSlippageBps] = useState<bigint>(DEFAULT_SLIPPAGE_BPS);
  // ECO-01: null for almost every trade — it only speaks up when splitting would actually pay.
  const [advice, setAdvice] = useState<SplitAdvice | null>(null);
  const [quote, setQuote] = useState<bigint | null>(null);
  /** A sale's "Minimum received": the floor the transaction will enforce, keyed by its inputs. */
  const [minimum, setMinimum] = useState<(SellMinimum & { key: string }) | null>(null);
  /** For the YT buy: the face the solver landed on for the user's USDC budget. */
  const [ytFace, setYtFace] = useState<bigint>(0n);
  /**
   * "1 of 2" / "2 of 2" while a YT buy runs. YT is the one flow that needs two signatures (see
   * `srstack.buyYtFromUsdc`), and going quiet between two wallet prompts reads as a hang.
   */
  const [ytStep, setYtStep] = useState<string | null>(null);
  const [quoting, setQuoting] = useState(false);

  const refresh = useCallback(async () => {
    try {
      if (!SR_DEPLOYED) return;
      const [s, r] = await Promise.all([getMarketStats(), getExchangeRate()]);
      setStats(s);
      setRate(r);
      setRateReady(true);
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

  // The series' own expiry as well as the market's: if the market read fails, a matured series
  // must still show as closed rather than live until the chain refuses.
  const { isCurrentEnded, activeSeries } = useSeries();
  const matured = isMatured(stats) || isCurrentEnded;

  const mode: Mode = modeOf(side, asset);

  // Switching either dimension invalidates the amount and its quote — they are denominated in
  // whatever the previous selection was.
  const resetEntry = () => {
    setAmount('');
    setQuote(null);
    setYtFace(0n);
    // A new route: the last trade's finished or failed strip no longer describes it.
    if (doneTimer.current) clearTimeout(doneTimer.current);
    setProgress({ state: 'idle' });
  };

  // One "Pay with" choice: USDC or SR in the Stellar wallet, or USDC on another chain (always USDC).
  const onPay = (next: MarketPay) => {
    if (typeof next === 'number') {
      setCashAsset('usdc');
      setPayChain(next);
    } else {
      setCashAsset(next);
      setPayChain(null);
    }
    resetEntry();
  };

  const parsed = Number(amount);
  const amountValid = amount !== '' && !Number.isNaN(parsed) && parsed > 0;

  const buying = side === 'buy';
  const cashToken = cashAsset === 'sr' ? 'SR' : 'USDC';
  // SR on the pay side (a buy) or on the receive side (a sale).
  const paySr = buying && cashAsset === 'sr';
  const receiveSr = !buying && cashAsset === 'sr';
  // Cross-chain: a buy paid with USDC from another chain, or a USDC sale received on another chain.
  // A cross-chain buy is its own form (`CrossChainBuy`); a cross-chain sale keeps this form and
  // swaps only the action button (`SellToChain`).
  const crossBuy = buying && payChain !== null;
  const crossSell = !buying && cashAsset === 'usdc' && receiveOn !== 'stellar';
  const receiveChain = typeof receiveOn === 'number' ? withdrawChains().find((s) => s.chainId === receiveOn) : undefined;
  const receiveChainName = typeof receiveOn === 'number' ? (receiveChain?.name ?? 'another chain') : null;
  // The route strip. A sale to another chain is the same Stellar route, then Circle CCTP to that
  // chain (with the testnet conversion into Circle's USDC first, where the market pays another).
  const sellToShort = crossSell ? receiveChain?.short : undefined;
  const sellToName = crossSell ? receiveChain?.name : undefined;
  const seriesUsdc = activeSeries.contracts?.usdc;
  const sellConvert = Boolean(seriesUsdc && withdrawConversionFor(NETWORK_KEY, seriesUsdc));
  const route = useMemo(() => {
    const stellar = blendTradeRoute(side, asset, cashAsset);
    return sellToShort && sellToName
      ? crossOut(stellar, { short: sellToShort, name: sellToName }, sellConvert)
      : stellar;
  }, [side, asset, cashAsset, sellToShort, sellToName, sellConvert]);
  const payToken = buying ? cashToken : mode === 'sellYt' ? 'YT' : 'PT';
  const getToken = mode === 'buyPt' ? 'PT' : mode === 'buyYt' ? 'YT' : cashToken;

  const payBalance =
    payToken === 'USDC'
      ? (portfolio?.usdc ?? 0n)
      : payToken === 'SR'
        ? (portfolio?.sr ?? 0n)
        : payToken === 'PT'
          ? (portfolio?.pt ?? 0n)
          : (portfolio?.yt ?? 0n);
  const payBalanceHuman = fromBaseUnits(payBalance);
  const overBalance = amountValid && parsed > payBalanceHuman;

  // Only PT delivery needs the trustline.
  const deliversPt = mode === 'buyPt';
  const needsTrustline =
    deliversPt && isConnected && onCorrectNetwork && portfolio?.hasPtTrustline === false;

  // Live quote, debounced.
  useEffect(() => {
    let cancelled = false;
    // No `setQuote(null)` here: writing state synchronously from an effect cascades a render, and
    // it is unnecessary — every consumer below already gates on `amountValid`, so a stale quote is
    // never displayed while the field is empty.
    if (!amountValid) return;
    const timer = setTimeout(async () => {
      // The spinner is raised inside the debounce rather than before it, so it tracks real network
      // work instead of flickering on every keystroke.
      setQuoting(true);
      const units = toBaseUnits(amount);
      let q = 0n;
      let face = 0n;
      if (mode === 'buyPt') q = paySr ? await quoteBuyPt(units) : await quoteBuyPtWithUsdc(units);
      else if (mode === 'sellPt') q = receiveSr ? await quoteSellPt(units) : await quoteSellPtForUsdc(units);
      else if (mode === 'buyYt') {
        // Invert: the user gave a budget, the contract needs a face. `q` is the COST, in the
        // pay asset — USDC through the router, SR straight off the market.
        face = paySr ? await solveYtFaceForSr(units) : await solveYtFaceForUsdc(units);
        q = face > 0n ? (paySr ? await quoteBuyYt(face) : await quoteBuyYtFromUsdc(face)) : 0n;
      } else if (mode === 'sellYt') q = receiveSr ? await quoteSellYt(units) : await quoteSellYtForUsdc(units);
      if (!cancelled) {
        setQuote(q);
        setYtFace(face);
        setQuoting(false);
      }
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      setQuoting(false);
    };
  }, [amount, amountValid, mode, paySr, receiveSr]);

  // A sale's "Minimum received", sized by the same `sellMinimum` the transaction uses, so the floor
  // on screen is the floor signed. Cross-chain sales are their own flow with their own review.
  const sellRoute: SellRoute | null =
    mode === 'sellPt'
      ? receiveSr
        ? 'sellPtForSr'
        : 'sellPtForUsdc'
      : mode === 'sellYt'
        ? receiveSr
          ? 'sellYtForSr'
          : 'sellYtToUsdc'
        : null;
  const minimumKey =
    sellRoute && amountValid && !crossSell ? `${sellRoute}:${amount}:${slippageBps}:${address ?? ''}` : null;
  useEffect(() => {
    if (!minimumKey || !sellRoute) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const m = await sellMinimum(sellRoute, address ?? null, toBaseUnits(amount), slippageBps);
        if (!cancelled) setMinimum(m ? { ...m, key: minimumKey } : null);
      } catch {
        if (!cancelled) setMinimum(null);
      }
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // `stats` refreshes with the market, so the minimum is re-sized against the latest pool too.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [minimumKey, stats]);
  const shownMinimum = minimum && minimum.key === minimumKey ? minimum : null;

  // ECO-01 — is this trade big enough that splitting it would beat one shot?
  //
  // Measure the notional the CURVE actually sees, not whatever is in the input box. For a YT buy
  // the box holds a USDC *budget* while the trade is priced on the YT face — and the two differ by
  // the leverage factor, which is 100x+ on a short-dated series. Feeding the budget in made a
  // 0.02 USDC trade report as "38% of the pool".
  useEffect(() => {
    if (!amountValid) {
      setAdvice(null);
      return;
    }
    // An SR amount is converted to its USDC worth, the unit `splitAdvice` measures in.
    const notional =
      mode === 'buyYt' ? ytFace : paySr ? srToUsdc(toBaseUnits(amount), rate) : toBaseUnits(amount);
    if (notional <= 0n) {
      setAdvice(null);
      return;
    }
    let cancelled = false;
    void splitAdvice(notional).then((a) => {
      if (!cancelled) setAdvice(a);
    });
    return () => {
      cancelled = true;
    };
  }, [amount, amountValid, mode, ytFace, paySr, rate]);

  const onSubmit = async () => {
    if (!address || !amountValid) return;
    const units = toBaseUnits(amount);
    const label = {
      buyPt: `Buying PT with ${payToken}`,
      sellPt: `Selling PT for ${getToken}`,
      buyYt: `Buying YT with ${payToken}`,
      sellYt: `Selling YT for ${getToken}`,
    }[mode];

    // The share card speaks USDC, so an SR payment is shown at its USDC worth.
    const inUsdc = (v: bigint) => (paySr ? srToUsdc(v, rate) : v);

    // Only a buy gets a share card: it is the investment. A sale is an exit. For YT the quote is
    // the COST and `ytFace` the size, the reverse of PT, where the quote is what arrives.
    const card =
      stats && quote !== null && quote > 0n && (!paySr || rateReady)
        ? mode === 'buyPt'
          ? buyPtCard({ paid: inUsdc(units), pt: quote, expiry: stats.expiry })
          : mode === 'buyYt' && ytFace > 0n
            ? buyYtCard({ paid: inUsdc(quote), yt: ytFace, expiry: stats.expiry })
            : undefined
        : undefined;

    // Drives the route strip: `current` is the signature in flight.
    if (doneTimer.current) clearTimeout(doneTimer.current);
    let current = 0;
    const begin = (i: number) => {
      current = i;
      setProgress({ state: 'running', step: i });
    };
    begin(0);

    const ok = await run(label, async () => {
      switch (mode) {
        case 'buyPt':
          return paySr
            ? buyPtWithSr(address, units, slippageBps)
            : buyPtWithUsdc(address, amount, slippageBps);
        case 'sellPt':
          // Held to the "Minimum received" on screen when it was sized for exactly these inputs.
          return receiveSr
            ? sellPtForSr(address, units, slippageBps, shownMinimum?.minOut)
            : sellPtForUsdc(address, units, slippageBps, shownMinimum?.minOut);
        case 'buyYt':
          if (ytFace <= 0n) throw new Error('No fillable size at that budget — try less.');
          if (paySr) return buyYtWithSr(address, ytFace);
          // When the wallet already holds enough SR the wrap is skipped and only the buy runs;
          // the strip then goes straight to the buy hop, with the SR already in hand.
          return buyYtFromUsdc(address, ytFace, (step, of) => {
            begin(step === 'wrap' ? 0 : 1);
            setYtStep(of > 1 ? `${step === 'wrap' ? 1 : 2} of ${of}` : null);
          });
        case 'sellYt':
          // Into SR it is one transaction: just the sale, no unwrap leg.
          if (receiveSr) return sellYtForSr(address, units, slippageBps, shownMinimum?.minOut);
          // Two transactions — see `srstack.sellYtToUsdc`. Same shape as the buy.
          return sellYtToUsdc(
            address,
            units,
            (step, of) => {
              begin(step === 'sell' ? 0 : 1);
              setYtStep(`${step === 'sell' ? 1 : 2} of ${of}`);
            },
            slippageBps,
            shownMinimum?.minOut,
          );
      }
    }, card);
    if (ok) {
      setProgress({ state: 'done' });
      doneTimer.current = setTimeout(() => setProgress({ state: 'idle' }), 4500);
    } else {
      setProgress({ state: 'failed', step: current });
    }
    setAmount('');
    setYtStep(null);
    void refresh();
  };

  const onTrustline = async () => {
    if (!address || !SR_CONTRACTS) return;
    await run('Adding the PT trustline', async () => {
      const res = await setupSrPtTrustline(address);
      return res ?? { hash: '' };
    });
    void refresh();
  };

  if (!SR_DEPLOYED) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Spield v2</CardTitle>
          <CardDescription>Not available on this network.</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">
            The v2 (SR) contracts are deployed on testnet only. Switch your wallet to testnet to try
            them.
          </p>
        </CardContent>
      </Card>
    );
  }

  if (!ROUTER_AVAILABLE) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Spield v2 — Trade</CardTitle>
          <CardDescription>The one-transaction router is not deployed here yet.</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">
            You can still trade by wrapping USDC into SR first — see the SR Wrapper section — and
            using the market directly. The router only removes signatures; it is not required.
          </p>
        </CardContent>
      </Card>
    );
  }

  const quoteHuman = quote !== null ? fromBaseUnits(quote) : null;
  const ytFaceHuman = fromBaseUnits(ytFace);
  // Leverage is face over the USDC worth of the cost, whichever asset paid it.
  const leverage =
    mode === 'buyYt' && quote && quote > 0n
      ? paySr
        ? rateReady
          ? ytLeverage(ytFace, quote, rate)
          : 0
        : Number(ytFace) / Number(quote)
      : 0;
  // What the PT buy actually spent, in USDC — the basis of its fixed return.
  const paidUsdcHuman = amountValid
    ? paySr
      ? fromBaseUnits(srToUsdc(toBaseUnits(amount), rate))
      : parsed
    : 0;

  // What the "you receive" box shows. For a YT buy the quote is the *cost*, not the output.
  const receiveDisplay = !amountValid
    ? '—'
    : mode === 'buyYt'
      ? ytFace > 0n
        ? fmtTok(ytFaceHuman)
        : 'no quote'
      : quoteHuman !== null && quoteHuman > 0
        ? fmtTok(quoteHuman)
        : 'no quote';

  const noFill =
    amountValid && !quoting && (mode === 'buyYt' ? ytFace === 0n : quote === null || quote === 0n);

  // The pay side's token chip: USDC or SR on Stellar, or USDC on another chain.
  const payPicker = (
    <MarketPayPicker
      value={payChain ?? cashAsset}
      onChange={onPay}
      balances={{ usdc: portfolio?.usdc ?? null, sr: portfolio?.sr ?? null }}
      disabled={busy || matured}
    />
  );

  return (
    <Card className="flex h-full flex-col">
      <CardHeader>
        <CardTitle className="flex items-center justify-between">
          <span className="flex items-center gap-2">
            <Layers className="h-4 w-4" aria-hidden />
            Trade — PT / YT
          </span>
          <InfoTooltip
            title="Trading PT and YT"
            content={
              <span className="block space-y-1.5">
                <span className="block">
                  PT is fixed-rate principal: buy it to lock a fixed return, sell it to exit before
                  maturity. YT is the variable yield: buy it for leveraged exposure to the rate, sell
                  it to take yield off the table.
                </span>
                <span className="block">
                  {crossBuy
                    ? `Paying with USDC on another chain: you send it from that chain, Circle brings it to your own Stellar wallet, then you sign on Stellar to receive it and buy${asset === 'yt' ? ' (wrap, then buy)' : ''}. If the price moves more than 2% against you on the way, nothing is bought until you decide.`
                    : crossSell
                    ? `Receiving on ${receiveChainName}: you sign on Stellar to sell${asset === 'yt' ? ' and unwrap' : ''} and send, Circle carries the USDC across, then you sign once on ${receiveChainName} to receive it.`
                    : paySr
                    ? 'Paying with SR: one signature, straight to the market. No wrap and no Blend deposit is involved.'
                    : receiveSr
                      ? 'Receiving SR: one signature, straight from the market. No Blend withdrawal is involved; unwrap later in the SR Wrapper if you want USDC.'
                      : asset === 'pt'
                      ? 'One signature, straight from USDC: the SR wrap happens inside the transaction.'
                      : side === 'buy'
                        ? 'Two signatures: wrap, then buy. A Blend deposit and a curve trade do not fit in one transaction; if you already hold SR, it is just one.'
                        : 'Two signatures: sell, then unwrap. A curve trade and a Blend withdrawal do not fit in one transaction.'}
                </span>
              </span>
            }
          />
        </CardTitle>
      </CardHeader>

      <CardContent className="flex flex-1 flex-col gap-4">

        {/* ── Asset ─────────────────────────────────────────────────────────────────────────
            The primary question, because PT and YT are different products — a fixed-rate bond and
            a leveraged claim on the variable rate. Which one you want is the real decision; what
            you then do about it is the smaller one below. */}
        <div
          className="grid grid-cols-2 gap-1 rounded-lg bg-muted/50 p-1"
          role="tablist"
          aria-label="Asset"
        >
          {ASSETS.map((a) => {
            const active = asset === a.id;
            return (
              <button
                key={a.id}
                type="button"
                role="tab"
                aria-selected={active}
                disabled={matured}
                onClick={() => {
                  setAsset(a.id);
                  resetEntry();
                }}
                className={cn(
                  'rounded-md px-3 py-2 transition',
                  active
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground',
                  matured && 'cursor-not-allowed opacity-40 hover:text-muted-foreground',
                )}
              >
                <span className="block text-sm font-semibold">{a.label}</span>
              </button>
            );
          })}
        </div>

        {/* ── Direction ─────────────────────────────────────────────────────────────────────
            Same two options whichever asset is selected — which is the point: one pair, traded
            both ways. Colour-coded because direction is the thing you want to be certain of at a
            glance, and the sub-label gives the *reason*, which differs per asset. */}
        <div
          className="grid grid-cols-2 gap-1 rounded-lg bg-muted/50 p-1"
          role="tablist"
          aria-label="Direction"
        >
          {SIDES.map((sd) => {
            const active = side === sd.id;
            return (
              <button
                key={sd.id}
                type="button"
                role="tab"
                aria-selected={active}
                disabled={matured}
                onClick={() => {
                  setSide(sd.id);
                  resetEntry();
                }}
                className={cn(
                  'rounded-md px-2 py-1.5 text-left transition',
                  active
                    ? sd.id === 'buy'
                      ? 'bg-background text-emerald-500 shadow-sm'
                      : 'bg-background text-amber-500 shadow-sm'
                    : 'text-muted-foreground hover:text-foreground',
                  matured && 'cursor-not-allowed opacity-40 hover:text-muted-foreground',
                )}
              >
                <span className="block text-xs font-medium" title={sd.hint[asset]}>
                  {sd.label} {asset.toUpperCase()}
                </span>
              </button>
            );
          })}
        </div>

        {/* Maturity is the one state this panel cannot serve at all: the market refuses to trade
            past expiry, and redemption moved to Deposit (it settles at par, which is the opposite of
            everything here). Point the way out rather than leaving a page of disabled tabs. */}
        {matured && (
          <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden />
              <span>
                The market is closed: this series has matured. Your PT now redeems at{' '}
                <strong>par</strong>.
              </span>
            </div>
            <Button size="sm" className="w-full" onClick={() => navigate('deposit')}>
              Redeem at par in Deposit
            </Button>
          </div>
        )}

        {/* Paying with USDC on another chain is its own form: the amount is on that chain, and the
            buy happens on Stellar once Circle has delivered it. */}
        {crossBuy && payChain !== null ? (
          <CrossChainBuy chainId={payChain} side={asset} picker={payPicker} />
        ) : (<>
        <AmountField
          label={mode === 'buyYt' ? `You spend (${payToken} max budget)` : `You pay (${payToken})`}
          value={amount}
          onChange={setAmount}
          balance={String(payBalanceHuman)}
          onMax={() => setAmount(String(payBalanceHuman))}
          token={payToken}
          tokenControl={buying ? payPicker : undefined}
        />

        <div className="flex justify-center">
          <ArrowDown className="h-4 w-4 text-muted-foreground" aria-hidden />
        </div>

        {/* Output preview */}
        <div className="rounded-lg border bg-muted/30 p-3 text-sm">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-muted-foreground">
              <span>You receive{buying ? ` (${getToken})` : ''}</span>
              {mode === 'sellYt' && (
                <InfoTooltip
                  content="Selling credits the yield you have already earned rather than paying it out — it stays claimable in the Yield card, and the sale cannot strand it."
                  size={12}
                />
              )}
            </span>
            <span className="flex items-center gap-2 font-medium tabular-nums">
              {quoting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              ) : (
                receiveDisplay
              )}
              {/* On a sale the payout asset is the user's choice, picked right where it lands. */}
              {/* One choice, like the pay side: USDC or SR on Stellar, or USDC sent to another chain. */}
              {!buying && (
                <MarketPayPicker
                  direction="receive"
                  value={receiveOn !== 'stellar' && cashAsset === 'usdc' ? receiveOn : cashAsset}
                  onChange={(next) => {
                    if (typeof next === 'number') {
                      setCashAsset('usdc');
                      setReceiveOn(next);
                    } else {
                      setCashAsset(next);
                      setReceiveOn('stellar');
                    }
                    resetEntry();
                  }}
                  balances={{ usdc: portfolio?.usdc ?? null, sr: portfolio?.sr ?? null }}
                  disabled={busy || matured}
                />
              )}
            </span>
          </div>

          {receiveSr && rateReady && quote !== null && quote > 0n && amountValid && (
            <p className="mt-2 text-xs text-muted-foreground">
              ≈ {fmtTok(fromBaseUnits(srToUsdc(quote, rate)))} USDC at the current SR rate.
            </p>
          )}

          {!buying && !crossSell && amountValid && !quoting && quote !== null && quote > 0n && (
            <div
              data-testid="sell-minimum-received"
              className="mt-2 border-t border-border/60 pt-2 text-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-muted-foreground">
                  Minimum received
                  <InfoTooltip
                    size={11}
                    content={`The least this sale can pay. It is the expected amount less your ${Number(slippageBps) / 100}% slippage setting, and the transaction is held to it: if the price moves further before it executes, it reverts and nothing is sold.`}
                  />
                </span>
                <span className="font-medium tabular-nums text-foreground">
                  {shownMinimum
                    ? shownMinimum.unit === 'SR' && sellRoute === 'sellYtToUsdc'
                      ? rateReady
                        ? `≈ ${fmtTok(fromBaseUnits(srToUsdc(shownMinimum.minOut, rate)))} USDC`
                        : '…'
                      : `${fmtTok(fromBaseUnits(shownMinimum.minOut))} ${shownMinimum.unit}`
                    : '…'}
                </span>
              </div>
              {shownMinimum && sellRoute === 'sellYtToUsdc' && (
                <p className="mt-1 text-[11px] leading-tight text-muted-foreground">
                  Held as {fmtTok(fromBaseUnits(shownMinimum.minOut))} SR on the sale, then unwrapped to
                  USDC at the SR rate in a second signature.
                </p>
              )}
              {shownMinimum && !shownMinimum.simulated && (
                <p className="mt-1 text-[11px] leading-tight text-muted-foreground">
                  {address
                    ? 'Estimated from the pool price; it is re-checked against the live pool when you sign.'
                    : 'Estimated from the pool price. Connect a wallet for the exact figure.'}
                </p>
              )}
            </div>
          )}

          {crossSell && amountValid && quoteHuman !== null && quoteHuman > 0 && (
            <p className="mt-2 text-xs text-muted-foreground">
              Paid on Stellar, then sent to your {receiveChainName} wallet by Circle, less its fee. You
              see the exact amount before you confirm.
            </p>
          )}

          {mode === 'buyYt' && leverage > 0 && (
            <div className="mt-2.5 space-y-2 text-xs">
              <div className="flex items-center gap-1.5 font-medium text-emerald-500">
                <TrendingUp className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span>{leverage.toFixed(1)}× yield exposure, no liquidation risk</span>
                <InfoTooltip
                  size={11}
                  content={`${fmtTok(ytFaceHuman)} YT collects 100% of the floating yield on $${fmtTok(ytFaceHuman)} of underlying for ${stats ? daysToExpiry(stats) : 15} more days.`}
                />
              </div>
              <div className="rounded-md border border-primary/20 bg-primary/5 p-2 text-foreground">
                <div className="flex items-center justify-between font-medium">
                  <span>Actual cost to your wallet:</span>
                  <span className="tabular-nums font-semibold text-emerald-600 dark:text-emerald-400">
                    {fmtTok(quoteHuman ?? 0)} {payToken}
                  </span>
                </div>
                {paySr && rateReady && quote !== null && quote > 0n && (
                  <p className="mt-1 text-[11px] text-muted-foreground leading-tight">
                    ≈ {fmtTok(fromBaseUnits(srToUsdc(quote, rate)))} USDC at the current SR rate.
                  </p>
                )}
                {parsed > (quoteHuman ?? 0) && (
                  <p className="mt-1 text-[11px] text-muted-foreground leading-tight">
                    The pool can fill {fmtTok(quoteHuman ?? 0)} of your {parsed} {payToken} budget right now;
                    the rest stays in your wallet.
                  </p>
                )}
              </div>
            </div>
          )}

          {mode === 'buyPt' && quoteHuman !== null && quoteHuman > 0 && amountValid && (!paySr || rateReady) && (
            <p className="mt-2 text-xs text-muted-foreground">
              +{fmtTok(quoteHuman - paidUsdcHuman)} USDC fixed return at maturity
              {paySr && ` (your ${parsed} SR is worth ≈ ${fmtTok(paidUsdcHuman)} USDC today)`}
            </p>
          )}




          {noFill && (
            <p className="mt-2 text-xs text-muted-foreground">
              The pool can&apos;t fill that size right now. Try a smaller amount.
            </p>
          )}
        </div>

        {/* How the funds actually move: through Blend (USDC) or straight to the market (SR), and
            how many wallet signatures that takes. Animates while previewing, tracks the trade. */}
        {/* Not on a matured series: the market is closed, so there is no route to show. A sale to
            another chain shows its whole route, Circle CCTP included, as a preview: its journey card
            below tracks the steps once it runs. */}
        {!matured && (!crossSell || Boolean(sellToShort)) && (
          <FundRoute
            route={route}
            progress={progress}
            preview={amountValid && !quoting && !noFill && quote !== null && quote > 0n}
          />
        )}

        {overBalance && (
          <p className="text-xs text-destructive">That is more {payToken} than this wallet holds.</p>
        )}

        {/* ── ECO-01: large-trade guidance ─────────────────────────────────────────────────────
            The curve prices a trade at its post-trade proportion, so one big fill is charged
            conservatively and a split one converges on the fair integral. `splitAdvice` returns
            null for almost everything; it speaks up only when the measured gain clears 0.1%. */}
        {advice && (
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-xs leading-relaxed">
            <div className="mb-1 flex items-center gap-2 font-medium text-foreground">
              <TrendingUp className="h-3.5 w-3.5 text-amber-500" aria-hidden />
              Large trade: splitting it gets a better price
              <InfoTooltip
                size={11}
                content="A single large fill is priced at the rate it leaves behind rather than the average rate along the way. More than about five pieces adds very little."
              />
            </div>
            <p className="text-muted-foreground">
              It is <strong className="text-foreground">{advice.pctOfPool.toFixed(1)}%</strong> of the
              pool. <strong className="text-foreground">{advice.slices} smaller trades</strong> should
              gain about{' '}
              <strong className="text-foreground">
                {(advice.estimatedGainBps / 100).toFixed(2)}%
              </strong>
              .
            </p>
          </div>
        )}

        {/* ── Slippage: the user's only protection between simulation and execution ───────────────
            A sale to another chain has its own fixed guard (1% floor per step, pause at 2% worse
            than reviewed), stated in its confirm dialog, so this choice would not apply to it. */}
        {!crossSell && (
        <div className="flex flex-col gap-2 text-xs sm:flex-row sm:items-center sm:justify-between sm:gap-3">
          <div className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
            <span className="whitespace-nowrap">Max slippage</span>
            <InfoTooltip
              content="The transaction will automatically revert rather than executing if the execution price drifts beyond this threshold."
              size={11}
            />
          </div>
          <div className="flex flex-wrap gap-1">
            {SLIPPAGE_CHOICES_BPS.map((bps) => (
              <button
                key={String(bps)}
                type="button"
                onClick={() => setSlippageBps(bps)}
                className={
                  bps === slippageBps
                    ? 'rounded-md border border-brand/60 bg-brand/10 px-2 py-1 font-medium text-brand-text tabular-nums'
                    : 'rounded-md border border-border px-2 py-1 text-muted-foreground tabular-nums hover:border-brand/40'
                }
              >
                {Number(bps) / 100}%
              </button>
            ))}
          </div>
        </div>
        )}

        {/* Actions */}
        <div className="mt-auto space-y-2">
          {!isConnected ? (
            <Button className="w-full" onClick={openWalletPicker} disabled={connecting}>
              <Wallet className="mr-2 h-4 w-4" aria-hidden />
              Connect wallet
            </Button>

          ) : !onCorrectNetwork ? (
            <Button className="w-full" disabled variant="secondary">
              Switch your wallet network
            </Button>
          ) : crossSell && typeof receiveOn === 'number' ? (
            // Selling to another chain: the review, the confirm dialog and the journey live there.
            <SellToChain
              chainId={receiveOn}
              side={asset}
              amount={amountValid && !overBalance ? toBaseUnits(amount) : 0n}
              disabled={busy || !amountValid || quoting || noFill || overBalance || matured}
              onStarted={() => {
                setAmount('');
                setQuote(null);
                void refresh();
              }}
            />
          ) : needsTrustline ? (
            <Button className="w-full" onClick={onTrustline} disabled={busy}>
              <ShieldCheck className="mr-2 h-4 w-4" aria-hidden />
              Add the PT trustline first
            </Button>
          ) : (
            <Button
              className="w-full"
              onClick={onSubmit}
              disabled={
                busy ||
                !amountValid ||
                quoting ||
                noFill ||
                overBalance ||
                matured
              }
            >
              {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden /> : null}
              {busy && ytStep
                ? `Signature ${ytStep}…`
                : mode === 'buyYt' && quoteHuman !== null && quoteHuman > 0
                  ? `Buy ${fmtTok(ytFaceHuman)} YT for ${fmtTok(quoteHuman)} ${payToken}`
                  : side === 'buy'
                    ? `Buy ${asset.toUpperCase()} with ${payToken}`
                    : `Sell ${asset.toUpperCase()} for ${getToken}`}
            </Button>
          )}
        </div>
        </>)}

        {/* Buys paid from, and sales sent to, other chains: in progress, paused, or just finished. */}
        <JourneyList target={['buyPt', 'buyYt']} />
        <WithdrawList source={['sellPt', 'sellYt']} />
      </CardContent>
    </Card>
  );
};

export default SrTradePanel;
