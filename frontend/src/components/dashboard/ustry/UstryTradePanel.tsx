import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowDown, Layers, Loader2, TrendingUp, Wallet } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { InfoTooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useNav } from '@/context/NavContext';
import { useToast } from '@/context/ToastContext';
import { addr, readContract } from '@/lib/soroban';
import { capRoom, quantity, tokensFor, units } from '@/lib/ustry';
import {
  CONVERSION,
  USTRY_ISSUER,
  addConversionTrustlines,
  conversionQuote,
  executeConversion,
  missingTrustlines,
  navIsStale,
  staleNavNote,
  swapAsset,
} from '@/lib/ustry-conversion';
import {
  DEFAULT_SLIPPAGE_BPS,
  SLIPPAGE_CHOICES_BPS,
  quoteBuyYtFace,
  quoteTrade,
  slippageBound,
  solveYtFace,
  poolIsEmpty,
  splitAdvice,
  ustryToFace,
  writeTrade,
  type TradeAsset,
  type TradeKind,
} from '@/lib/ustry-market';
import AmountField from '../sections/AmountField';
import { tradeRoute } from '@/lib/ustry-route';
import { ustryBuyPtCard, ustryBuyYtCard } from '@/lib/shareCard';
import { crossOut } from '@/lib/crosschain-route';
import { assertSorobanFeeXlm } from '@/lib/horizon';
import { type PickerOption } from './AssetPicker';
import FundRoute, { type RouteProgress } from './FundRoute';
import type { UstryDashboardModel } from './useUstryDashboard';
import type { UstryMarketModel } from './useUstryMarket';
import {
  UstryCrossChainBuy,
  UstryPayPicker,
  UstrySellToChain,
  type UstryPay,
} from './UstryTradeCrossChain';
import { JourneyList } from '../sections/BridgeJourney';
import { WithdrawList } from '../sections/VaultWithdraw';
import { withdrawChains } from '@/lib/withdrawJourney';
import { ustryJourneyContracts } from '@/lib/ustryJourney';

type Mode = 'buyPt' | 'sellPt' | 'buyYt' | 'sellYt';
/** A cross-chain strip only previews the route; the journey card tracks its progress. */
const IDLE: RouteProgress = { state: 'idle' };
type Side = 'buy' | 'sell';
type Leg = 'pt' | 'yt';

/** Same two questions as the Blend trade panel: which asset, then which direction. */
const LEGS: { id: Leg; label: string; blurb: string }[] = [
  { id: 'pt', label: 'PT', blurb: 'Fixed-rate principal' },
  { id: 'yt', label: 'YT', blurb: 'Variable yield' },
];

const SIDES: { id: Side; label: string; hint: Record<Leg, string> }[] = [
  { id: 'buy', label: 'Buy', hint: { pt: 'Lock a fixed return', yt: 'Leveraged on yield' } },
  { id: 'sell', label: 'Sell', hint: { pt: 'Exit before maturity', yt: 'Take yield off the table' } },
];

const modeOf = (side: Side, leg: Leg): Mode => `${side}${leg === 'pt' ? 'Pt' : 'Yt'}` as Mode;
const KIND: Record<Mode, TradeKind> = {
  buyPt: 'buy_pt',
  sellPt: 'sell_pt',
  buyYt: 'buy_yt',
  sellYt: 'sell_yt',
};

const NAME: Record<TradeAsset, string> = { ustry: 'USTRY', usdc: 'USDC', sustry: 'sUSTRY' };
const PAY_OPTIONS: PickerOption<TradeAsset>[] = [
  { id: 'ustry', name: 'USTRY', note: 'Direct, one signature' },
  { id: 'usdc', name: 'USDC', note: 'Swapped on the Stellar DEX first' },
  { id: 'sustry', name: 'sUSTRY', note: 'Withdrawn from your receipts first' },
];
const RECEIVE_OPTIONS: PickerOption<TradeAsset>[] = [
  { id: 'ustry', name: 'USTRY', note: 'Direct, one signature' },
  { id: 'usdc', name: 'USDC', note: 'Swapped on the Stellar DEX after' },
  { id: 'sustry', name: 'sUSTRY', note: 'Deposited as receipts after' },
];
const ASSET_KEY = 'spield.ustry.tradeAsset';
const savedAsset = (): TradeAsset => {
  try {
    const v = localStorage.getItem(ASSET_KEY);
    return v === 'usdc' || v === 'sustry' || v === 'ustry' ? v : 'ustry';
  } catch {
    return 'ustry';
  }
};

const amountOf = (value: string) => {
  try {
    return quantity(value);
  } catch {
    return 0n;
  }
};
/** Token units (7 decimals) for display, like the Blend panel's `fmtTok`. */
const fmtTok = (v: bigint) =>
  (Number(v) / 1e7).toLocaleString(undefined, { maximumFractionDigits: 6 });
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
/** `amount` less a slippage allowance in basis points, rounded down. */
const minAfterSlippage = (amount: bigint, bps: bigint) => (amount * (10_000n - bps)) / 10_000n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MOVED =
  'The price moved past your slippage setting since you reviewed this quote. Nothing was traded in this step; review the new quote.';

/** What one quote produced, keyed by every input it depended on. */
type Quote = {
  key: string;
  /** buyPt: PT out. buyYt: YT face delivered. Sells: the chosen asset out. */
  out: bigint;
  /** buyYt only: the most the wallet is charged, in the pay asset (the quote plus the slippage
   *  allowance, capped at the budget). The market refunds whatever the trade does not use. */
  cost: bigint;
  /** buyYt only: the quoted cost, in the pay asset. This is what the trade is expected to charge. */
  expectedCost: bigint;
  /** buyYt only: the quoted cost in USTRY, what the yield multiplier is measured against. */
  expectedUstry: bigint;
  /** buyYt only: the YT face requested from the contract (it delivers `out` ≥ this). */
  face: bigint;
  /** USTRY entering the trade (buys) or leaving it (sells). */
  ustry: bigint;
  /** PT face the curve trades — what the large-trade guidance measures. */
  notionalFace: bigint;
  error: string;
};

/**
 * **USTRY PT/YT trading**, laid out exactly as the Blend trade panel (`SrTradePanel`): asset, then
 * direction, one amount, a "you receive" preview, slippage, one action.
 *
 * The market settles in USTRY. The asset picker lets people pay with — or be paid in — USTRY, USDC
 * or sUSTRY receipts:
 * * **USTRY** is one signature.
 * * **USDC** adds a Stellar DEX swap (a classic path payment cannot share a transaction with a
 *   contract call), through the same NAV-bounded conversion the Deposit page uses.
 * * **sUSTRY** adds a receipt withdrawal before a buy, or a receipt deposit after a sale.
 * The extra signature is said up front, and the button counts "1 of 2" while it runs.
 *
 * As on Blend, a YT buy is entered as a **budget**: the contract names the YT face (it is
 * exact-output), so the panel solves the largest face whose cost fits, holding back the slippage
 * allowance, and only converts what that costs.
 */
export default function UstryTradePanel({
  model: m,
  market,
}: {
  model: UstryDashboardModel;
  market: UstryMarketModel;
}) {
  const { navigate } = useNav();
  const { push, update } = useToast();
  const [side, setSide] = useState<Side>('buy');
  const [leg, setLeg] = useState<Leg>('pt');
  const [amount, setAmount] = useState('');
  const [asset, setAssetState] = useState<TradeAsset>(savedAsset);
  // USDC on another chain: the chain a buy is paid from, and the chain a sale's USDC is sent to
  // (null = a Stellar asset, chosen by `asset`).
  const [payChain, setPayChain] = useState<number | null>(null);
  const [receiveChain, setReceiveChain] = useState<number | null>(null);
  const [slippageBps, setSlippageBps] = useState<bigint>(DEFAULT_SLIPPAGE_BPS);
  const [result, setResult] = useState<Quote | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [progress, setProgress] = useState<RouteProgress>({ state: 'idle' });
  const doneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (doneTimer.current) clearTimeout(doneTimer.current);
    },
    [],
  );
  const [actionError, setActionError] = useState('');
  const [working, setWorking] = useState(false);

  const d = market.data;
  const mode = modeOf(side, leg);
  const buying = side === 'buy';
  const matured = m.matured;
  const factor = m.data?.state.factor ?? 0n;
  const nav = m.data?.latest ?? null;
  const usdc = swapAsset('USDC', CONVERSION.usdc[0].issuer);
  const ustry = swapAsset('USTRY', USTRY_ISSUER);

  const entered = amountOf(amount);
  const amountValid = entered > 0n;

  // Balances. USDC is the dashboard's own read of the default conversion asset.
  const usdcBal =
    m.usdcBalances.address === m.address && m.usdcBalances.primary !== null ? m.usdcBalances.primary : null;
  const assetBalances: Record<TradeAsset, bigint | null> = {
    ustry: m.address && d ? d.walletAsset : null,
    usdc: m.address ? usdcBal : null,
    sustry: m.address && m.data ? m.data.holding.receipt : null,
  };
  const payBalance = buying
    ? assetBalances[asset]
    : m.address && m.data
      ? leg === 'pt'
        ? m.data.holding.pt
        : m.data.holding.yt
      : null;
  const payToken = buying ? NAME[asset] : leg.toUpperCase();
  const getToken = buying ? leg.toUpperCase() : NAME[asset];
  const overBalance = amountValid && payBalance !== null && entered > payBalance;

  // The route strip shows this exact sequence, and the submit flow below runs it step for step.
  const route = useMemo(() => tradeRoute(side, leg, asset), [side, leg, asset]);

  // USDC on another chain (Circle CCTP), on the USTRY journey engines. Only for a series a journey
  // can act on (v2, this network, with a market); otherwise the pickers leave the chains out.
  const series = m.activeSeries;
  const crossOk = useMemo(() => {
    try {
      return !!ustryJourneyContracts(series).market;
    } catch {
      return false;
    }
  }, [series]);
  // A cross-chain buy is its own form (`UstryCrossChainBuy`); a cross-chain sale keeps this form,
  // quoted as a USDC sale on Stellar, and swaps only the action (`UstrySellToChain`).
  const crossBuy = buying && crossOk && payChain !== null;
  const crossSell = !buying && crossOk && receiveChain !== null && asset === 'usdc';
  const sellChain = crossSell ? withdrawChains().find((s) => s.chainId === receiveChain) : undefined;
  const receiveChainName = crossSell ? (sellChain?.name ?? 'another chain') : null;
  // A sale to another chain: the USDC sale on Stellar, then Circle carries the USDC there. The
  // strip previews it; the journey card below tracks it once started.
  const sellShort = sellChain?.short;
  const sellName = sellChain?.name;
  const sellRoute = useMemo(
    () =>
      sellShort !== undefined && sellName !== undefined
        ? crossOut(tradeRoute('sell', leg, 'usdc'), { short: sellShort, name: sellName }, false)
        : null,
    [sellShort, sellName, leg],
  );
  const clearProgress = () => {
    if (doneTimer.current) clearTimeout(doneTimer.current);
    setProgress({ state: 'idle' });
  };

  /** The "Pay with" chip: a Stellar asset, or USDC on another chain. */
  const onPay = (next: UstryPay) => {
    if (typeof next === 'number') {
      setPayChain(next);
      setActionError('');
      clearProgress();
    } else {
      setAsset(next);
      setPayChain(null);
      // The receive side shares the asset: a chain there only goes with USDC.
      if (next !== 'usdc') setReceiveChain(null);
    }
    setAmount('');
  };
  /** The "Receive in" chip: a Stellar asset, or USDC sent to another chain. */
  const onReceive = (next: UstryPay) => {
    if (typeof next === 'number') {
      // Quoted as a USDC sale on Stellar, then sent by Circle.
      setAsset('usdc');
      setReceiveChain(next);
    } else {
      setAsset(next);
      setReceiveChain(null);
    }
  };

  function setAsset(next: TradeAsset) {
    setAssetState(next);
    setActionError('');
    clearProgress();
    try {
      localStorage.setItem(ASSET_KEY, next);
    } catch {
      /* optional */
    }
  }
  const resetEntry = () => {
    setAmount('');
    setActionError('');
    clearProgress();
  };

  // ---------------------------------------------------------------- quoting

  /** USTRY a USDC amount buys now (NAV-checked), or the amount itself for USTRY and sUSTRY. */
  async function ustryFor(pay: bigint): Promise<bigint> {
    if (asset !== 'usdc') return pay;
    const q = await conversionQuote(m.address ?? '', m.activeSeries.id, usdc, ustry, pay, nav);
    return q.output;
  }
  /** What `ustryOut` USTRY becomes in the chosen asset. */
  async function outOf(ustryOut: bigint): Promise<bigint> {
    if (asset !== 'usdc') return ustryOut;
    const q = await conversionQuote(m.address ?? '', m.activeSeries.id, ustry, usdc, ustryOut, nav);
    return q.output;
  }
  /** Largest YT face for a USTRY budget, holding back the slippage allowance; and its max-in. */
  async function ytSize(budget: bigint) {
    const target = (budget * 10_000n) / (10_000n + slippageBps);
    const { face, cost } = await solveYtFace(target, (f) => quoteTrade(d!.market, 'buy_yt', f));
    const maxIn = face > 0n ? [budget, cost + (cost * slippageBps) / 10_000n + 1n].reduce((a, b) => (a < b ? a : b)) : 0n;
    return { face, cost, maxIn };
  }

  const quoteKey =
    d && amountValid ? `${mode}:${asset}:${entered}:${slippageBps}:${d.readAt}:${m.address ?? ''}` : null;
  const quote = result && result.key === quoteKey ? result : null;
  const quoting = !!quoteKey && !quote;

  useEffect(() => {
    if (!quoteKey || !d) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const r: Quote = {
        key: quoteKey,
        out: 0n,
        cost: 0n,
        expectedCost: 0n,
        expectedUstry: 0n,
        face: 0n,
        ustry: 0n,
        notionalFace: 0n,
        error: '',
      };
      try {
        if (mode === 'buyPt') {
          r.ustry = await ustryFor(entered);
          r.out = await quoteTrade(d.market, 'buy_pt', r.ustry);
          r.notionalFace = ustryToFace(r.ustry, factor);
        } else if (mode === 'buyYt') {
          const budget = await ustryFor(entered);
          const { face, cost, maxIn } = await ytSize(budget);
          r.ustry = maxIn;
          r.expectedUstry = cost;
          r.face = face;
          r.out = face > 0n ? await quoteBuyYtFace(d.market, face) : 0n;
          r.notionalFace = r.out;
          // Charged in the pay asset: only what the trade needs is converted.
          const inPayAsset = (ustryAmount: bigint) =>
            asset === 'usdc' && budget > 0n ? ceilDiv(entered * ustryAmount, budget) : ustryAmount;
          r.cost = inPayAsset(maxIn);
          r.expectedCost = inPayAsset(cost);
        } else {
          r.ustry = await quoteTrade(d.market, KIND[mode], entered);
          r.out = r.ustry > 0n ? await outOf(r.ustry) : 0n;
          r.notionalFace = entered;
        }
      } catch (e) {
        r.error = e instanceof Error ? e.message : 'Could not get a quote.';
      }
      if (!cancelled) setResult(r);
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // `ustryFor`, `outOf` and `ytSize` read only values already in the key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quoteKey]);

  const advice = quote ? splitAdvice(quote.notionalFace, d) : null;

  // ---------------------------------------------------------------- availability

  // The same gate the SR Wrapper puts on this `deposit` call (stale or falling NAV, entry closed,
  // custody shortfall, maturity), plus the receipt cap (a plain `deposit` mints receipts only).
  // Without it step 1 sells and step 2 reverts.
  const sustryDepositBlocked =
    !buying &&
    asset === 'sustry' &&
    (m.entryBlocked ||
      matured ||
      (!!quote && !!m.data && quote.ustry > capRoom('deposit', m.data)));
  // A YT buy mints through `deposit_split`, so the split cap bounds it (not the receipt cap). The
  // USTRY split is sized from the YT face at the series factor; the market may size it from a
  // slightly newer factor, so this can only under-block, and the chain has the final word.
  const ytCapBlocked =
    mode === 'buyYt' &&
    !!quote &&
    !!m.data &&
    tokensFor(quote.face, m.data.state.factor) > capRoom('split', m.data);
  const emptyPool = !!d && poolIsEmpty(d);
  const blocked: string | null = !d
    ? (market.error ?? null)
    : d.paused
      ? 'The market is paused for trading.'
      : emptyPool
        ? 'The pool has no liquidity yet. Trading opens once liquidity is added.'
      : !d.custodyOk
        ? 'Trading is frozen: the pool holds less than its reserves (likely an issuer clawback).'
        : mode === 'buyYt' && !d.ytEntryOpen
          ? 'YT cannot be minted right now (NAV stale, below its previous high, or the series is paused or capped). PT trades and YT sales still work.'
          : ytCapBlocked
            ? 'This much YT would pass the series PT and YT cap. Try a smaller amount. PT trades and YT sales still work.'
          : sustryDepositBlocked
            ? 'The series is not taking sUSTRY deposits right now. Choose USTRY or USDC to receive.'
            : null;

  const noFill = amountValid && !quoting && !!quote && !quote.error && quote.out <= 0n;

  // ---------------------------------------------------------------- execution

  async function ensureTrustlines(assets: ReturnType<typeof swapAsset>[]) {
    if (!m.address) return;
    const missing = await missingTrustlines(m.address, assets);
    if (!missing.length) return;
    const toast = push({ kind: 'pending', title: 'Add asset trustlines', message: 'Confirm in your wallet…' });
    try {
      const r = await addConversionTrustlines(m.address, m.activeSeries.id, missing);
      update(toast, { kind: 'success', title: 'Trustlines added', hash: r.hash, message: undefined });
    } catch (e) {
      update(toast, { kind: 'error', title: 'Trustline setup failed', message: String(e) });
      throw e;
    }
  }
  /** The wallet's USTRY, read from the token contract (current as soon as a transaction lands). */
  const ustryBalance = (wallet: string) =>
    readContract<bigint>(m.c.asset, 'balance', [addr(wallet)]);
  /**
   * The minimum-output floor for a market trade, held to what the user **reviewed**: `reviewedOut`
   * less their slippage allowance. A fresh simulation must still reach that floor before anything
   * is signed; if the price moved further since the review, nothing is sent. (Bounding on the
   * fresh simulation alone would let any move between review and click through silently.)
   */
  async function reviewedBound(kind: TradeKind, amount: bigint, reviewedOut: bigint) {
    const floor = minAfterSlippage(reviewedOut, slippageBps);
    const { expected, bound } = await slippageBound(d!.market, kind, amount, m.address ?? '', slippageBps);
    if (floor <= 0n || expected < floor) throw new Error(MOVED);
    return bound > floor ? bound : floor;
  }
  /** Waits until the wallet holds at least `minimum` more USTRY than `before`. */
  async function ustryReceived(wallet: string, before: bigint, minimum: bigint, tries = 8) {
    let received = 0n;
    for (let i = 0; i < tries; i++) {
      const after = await ustryBalance(wallet);
      received = after > before ? after - before : 0n;
      if (received >= minimum) break;
      await sleep(1000);
    }
    return received;
  }

  async function onSubmit() {
    if (!m.address || !d || !quote || quote.error || quote.out <= 0n || working) return;
    // The quote the user reviewed; later renders must not change what this run executes.
    const reviewed = quote;
    const wallet = m.address;
    const series = m.activeSeries;
    const two = asset !== 'ustry';
    // A YT buy puts the whole max-in in hand (it includes the slippage allowance) and the market
    // refunds the unused part in USTRY. Paid in sUSTRY or USDC, a third step returns that change
    // in the asset the user paid with.
    const changeBack = mode === 'buyYt' && asset !== 'ustry';
    const of = changeBack ? 3 : two ? 2 : 1;
    /** Shown after a trade that succeeded but left something for the user to know. */
    let notice = '';
    setWorking(true);
    setActionError('');
    if (doneTimer.current) clearTimeout(doneTimer.current);
    // Drives the route strip: step i of the route is in flight.
    let current = -1;
    const begin = (i: number, label: string | null) => {
      current = i;
      setStep(label);
      setProgress({ state: 'running', step: i });
    };
    try {
      await ensureTrustlines(asset === 'usdc' ? [usdc, ustry] : [ustry]);
      await assertSorobanFeeXlm(wallet);
      if (buying) {
        // Step 1 (USDC / sUSTRY): turn only what the trade needs into USTRY.
        let spend = entered;
        if (mode === 'buyYt') spend = reviewed.ustry; // the max-in, not the whole budget
        // The wallet's USTRY before anything moves: what the change-back step measures from.
        const startUstry = changeBack ? await ustryBalance(wallet) : 0n;
        if (asset === 'usdc') {
          const usdcIn = mode === 'buyYt' ? reviewed.cost : entered;
          const before = await ustryBalance(wallet);
          const fresh = await conversionQuote(wallet, series.id, usdc, ustry, usdcIn, nav);
          // The swap is held to the USTRY the user reviewed, within their slippage setting.
          const floor = minAfterSlippage(reviewed.ustry, slippageBps);
          if (fresh.output < floor)
            throw new Error('The USDC → USTRY price moved past your slippage setting. Nothing was traded; review the new quote.');
          const conv = { ...fresh, minimum: fresh.minimum > floor ? fresh.minimum : floor };
          begin(0, `1 of ${of}`);
          if (!(await m.run('Swap USDC for USTRY', () => executeConversion(wallet, conv))))
            throw new Error('The USDC swap did not go through. Nothing was traded.');
          spend = await ustryReceived(wallet, before, conv.minimum);
          if (spend < conv.minimum)
            throw new Error('The swap succeeded, but the USTRY is not visible yet. It is in your wallet: refresh, then pay with USTRY.');
        } else if (asset === 'sustry') {
          begin(0, `1 of ${of}`);
          if (!(await m.transact('Withdraw sUSTRY to USTRY', 'withdraw_receipts', spend)))
            throw new Error('The sUSTRY withdrawal did not go through. Nothing was traded.');
        }
        // The share card for the buy: the reviewed quote the trade is held to (its min-out), paid in
        // the unit the user started with. A card never fails the trade (see `m.run`).
        const paidUnit = asset === 'usdc' ? 'USDC' : 'USTRY';
        const buyShare =
          mode === 'buyPt'
            ? ustryBuyPtCard({
                paid: asset === 'usdc' ? entered : spend,
                paidUnit,
                // Pro rata to the USTRY actually in hand, as the trade's floor is.
                pt: reviewed.ustry > 0n ? (reviewed.out * spend) / reviewed.ustry : reviewed.out,
                expiry: series.expiry,
              })
            : ustryBuyYtCard({
                // The quoted charge, not the max-in: the market refunds the unused allowance.
                paid: asset === 'usdc' ? reviewed.expectedCost : reviewed.expectedUstry,
                paidUnit,
                yt: reviewed.out,
                expiry: series.expiry,
              });
        // Final step: the trade itself, sized on the USTRY actually in hand.
        begin(two ? 1 : 0, two ? `2 of ${of}` : null);
        const ok =
          mode === 'buyPt'
            ? await m.run('Buy PT with USTRY', async () => {
                // Held to the PT the user reviewed (pro rata to the USTRY actually in hand, which a
                // USDC fill can move), within their slippage setting — not to a fresh quote.
                const reviewedPt =
                  reviewed.ustry > 0n ? (reviewed.out * spend) / reviewed.ustry : reviewed.out;
                const bound = await reviewedBound('buy_pt', spend, reviewedPt);
                return writeTrade(series, wallet, 'buy_pt', spend, bound);
              }, buyShare)
            : await m.run('Buy YT with USTRY', async () => {
                // USTRY and sUSTRY put exactly the quoted max-in in hand, so the trade requests
                // exactly the face shown. A USDC fill can differ from its quote, so it re-sizes on
                // the USTRY actually received — but never below the reviewed face less slippage.
                const { face, maxIn } =
                  asset === 'usdc' ? await ytSize(spend) : { face: reviewed.face, maxIn: reviewed.ustry };
                if (face <= 0n) throw new Error('No fillable YT size for that budget — try less.');
                if (asset === 'usdc' && face < minAfterSlippage(reviewed.face, slippageBps))
                  throw new Error(MOVED);
                return writeTrade(series, wallet, 'buy_yt', face, maxIn);
              }, buyShare)
        if (!ok)
          throw new Error(
            two ? `The trade did not go through. Your ${NAME[asset]} is now USTRY in your wallet: pay with USTRY to finish.` : 'The trade did not go through.',
          );
        if (changeBack) {
          // Step 3: return the unused allowance in the asset paid with. Measured from the balance
          // before step 1 and capped at what step 1 put in hand, so no other USTRY is swept in.
          const change = await ustryReceived(wallet, startUstry, 1n, 3);
          const back = change < spend ? change : spend;
          const kept = (why: string) =>
            `YT bought. ${fmtTok(back)} USTRY of unused slippage allowance is in your wallet as USTRY: ${why}`;
          if (back > 0n && asset === 'sustry') {
            if (m.entryBlocked || matured) {
              notice = kept('the series is not taking sUSTRY deposits right now.');
            } else {
              begin(1, `3 of ${of}`);
              if (!(await m.transact('Deposit unused USTRY back into sUSTRY', 'deposit', back)))
                notice = kept('depositing it back into sUSTRY did not go through.');
            }
          } else if (back > 0n && asset === 'usdc') {
            // A swap needs a quote the DEX can fill, held to its own NAV-bounded minimum.
            let conv: Awaited<ReturnType<typeof conversionQuote>> | null = null;
            try {
              conv = await conversionQuote(wallet, series.id, ustry, usdc, back, nav);
            } catch {
              conv = null;
            }
            if (!conv || conv.output <= 0n) {
              notice = kept('it is too small to swap back to USDC right now.');
            } else {
              begin(1, `3 of ${of}`);
              const swap = conv;
              if (!(await m.run('Swap unused USTRY back to USDC', () => executeConversion(wallet, swap))))
                notice = kept('swapping it back to USDC did not go through.');
            }
          }
        }
      } else {
        // Step 1: sell PT/YT for USTRY.
        const before = await ustryBalance(wallet);
        begin(0, two ? `1 of ${of}` : null);
        const sold = await m.run(`Sell ${leg.toUpperCase()} for USTRY`, async () => {
          // Held to the USTRY the user reviewed, within their slippage setting.
          const bound = await reviewedBound(KIND[mode], entered, reviewed.ustry);
          return writeTrade(series, wallet, KIND[mode], entered, bound);
        });
        if (!sold) throw new Error('The sale did not go through.');
        if (two) {
          // Step 2: turn the USTRY received into the chosen asset.
          const received = await ustryReceived(wallet, before, 1n);
          if (received <= 0n)
            throw new Error('The sale succeeded, but the USTRY is not visible yet. It is in your wallet.');
          begin(1, `2 of ${of}`);
          const ok =
            asset === 'sustry'
              ? await m.transact('Deposit USTRY into sUSTRY', 'deposit', received)
              : await m.run('Swap USTRY for USDC', async () => {
                  const fresh = await conversionQuote(wallet, series.id, ustry, usdc, received, nav);
                  // Held to the USDC the user reviewed (pro rata to the USTRY the sale paid),
                  // within their slippage setting.
                  const expected = reviewed.ustry > 0n ? (reviewed.out * received) / reviewed.ustry : 0n;
                  const floor = minAfterSlippage(expected, slippageBps);
                  if (fresh.output < floor)
                    throw new Error('The USTRY → USDC price moved past your slippage setting.');
                  return executeConversion(wallet, {
                    ...fresh,
                    minimum: fresh.minimum > floor ? fresh.minimum : floor,
                  });
                });
          if (!ok)
            throw new Error(`The sale succeeded and paid USTRY, but the ${asset === 'sustry' ? 'sUSTRY deposit' : 'USDC swap'} did not. The USTRY is in your wallet.`);
        }
      }
      setAmount('');
      if (notice) setActionError(notice);
      setProgress({ state: 'done' });
      doneTimer.current = setTimeout(() => setProgress({ state: 'idle' }), 4500);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'The trade could not finish.');
      setProgress(current >= 0 ? { state: 'failed', step: current } : { state: 'idle' });
    } finally {
      setStep(null);
      setWorking(false);
      void m.refresh();
    }
  }

  // ---------------------------------------------------------------- view

  const busy = working || m.busy;
  const days = d ? Math.max(0, Math.ceil((d.expiry - m.clock / 1000) / 86400)) : 0;
  const leverage =
    mode === 'buyYt' && quote && quote.out > 0n && quote.expectedUstry > 0n && factor > 0n
      ? Number(quote.out) / Number(ustryToFace(quote.expectedUstry, factor))
      : 0;
  const receiveDisplay = !amountValid
    ? '—'
    : quote?.error
      ? 'no quote'
      : quote && quote.out > 0n
        ? fmtTok(quote.out)
        : 'no quote';
  // A sale's "Minimum received", computed exactly as the sale enforces it (see `reviewedBound` and
  // the USTRY -> USDC swap in `onSubmit`): the market leg is held to the reviewed USTRY less the
  // slippage setting; a USDC payout is then held to the reviewed USDC, pro rata to that USTRY, less
  // the slippage setting again; sUSTRY is a deposit of the USTRY received, with no further floor.
  // Cross-chain sales are their own flow with their own review.
  const minUstry = !buying && quote && quote.ustry > 0n ? minAfterSlippage(quote.ustry, slippageBps) : 0n;
  const minReceived: { amount: bigint; token: string; note?: string } | null =
    buying || crossSell || !quote || quote.error || quote.out <= 0n || minUstry <= 0n
      ? null
      : asset === 'usdc'
        ? {
            amount: minAfterSlippage((quote.out * minUstry) / quote.ustry, slippageBps),
            token: 'USDC',
            note: `Held as ${fmtTok(minUstry)} USTRY on the sale, then swapped to USDC on the Stellar exchange in a second signature, with the same slippage setting.`,
          }
        : asset === 'sustry'
          ? {
              amount: minUstry,
              token: 'USTRY',
              note: 'Then deposited into sUSTRY in a second signature.',
            }
          : { amount: minUstry, token: 'USTRY' };
  const fixedReturn =
    mode === 'buyPt' && quote && quote.out > 0n && factor > 0n
      ? quote.out - ustryToFace(quote.ustry, factor)
      : 0n;
  const guidance = crossBuy
    ? `Paying with USDC on another chain: you send it from that chain, Circle brings it to your own Stellar wallet, then you sign on Stellar to receive it, swap it for USTRY on the Stellar DEX (bounded by the NAV) and buy ${leg.toUpperCase()}. If the price moves more than 2% against you on the way, nothing is bought until you decide.`
    : crossSell
      ? `Receiving on ${receiveChainName}: you sign on Stellar to sell ${leg.toUpperCase()} for USTRY, swap it for USDC on the Stellar DEX and send it, Circle carries the USDC across, then you sign once on ${receiveChainName} to receive it.`
      : asset === 'ustry'
      ? 'One signature, straight from USTRY — the market settles in USTRY directly.'
      : asset === 'usdc'
        ? buying
          ? leg === 'yt'
            ? 'Up to three signatures: swap USDC for USTRY on the Stellar DEX, trade, then swap the unused slippage allowance back to USDC. A DEX swap cannot share a transaction with a contract call.'
            : 'Two signatures: swap USDC for USTRY on the Stellar DEX, then trade. A DEX swap cannot share a transaction with a contract call.'
          : 'Two signatures: trade for USTRY, then swap it for USDC on the Stellar DEX.'
        : buying
          ? leg === 'yt'
            ? 'Up to three signatures: withdraw sUSTRY to USTRY, trade, then deposit the unused slippage allowance back as sUSTRY.'
            : 'Two signatures: withdraw sUSTRY to USTRY, then trade.'
          : 'Two signatures: trade for USTRY, then deposit it as sUSTRY.';

  // The trade field's token chip: a Stellar asset, or USDC on another chain.
  const payPicker = (
    <UstryPayPicker
      value={payChain !== null && crossOk ? payChain : asset}
      onChange={onPay}
      options={PAY_OPTIONS}
      balances={assetBalances}
      disabled={busy}
      chains={crossOk}
    />
  );

  return (
    <Card className="flex h-full flex-col" data-tour="ustry-trade-panel">
      <CardHeader>
        <CardTitle className="flex items-center justify-between">
          <span className="flex items-center gap-2">
            <Layers className="h-4 w-4" aria-hidden />
            Trade — PT / YT
          </span>
          <InfoTooltip title="Trade Guidance" content={guidance} />
        </CardTitle>
        <CardDescription>
          {d ? (
            <>
              {(Number(d.impliedApy) / 1e10).toFixed(2)}% implied APY · PT price $
              {(Number(d.ptPrice) / 1e12).toFixed(4)} per $1 face ·{' '}
              {matured ? 'matured' : `${days}d to expiry`}
            </>
          ) : market.error ? (
            'Market unavailable'
          ) : (
            'Loading market…'
          )}
        </CardDescription>
      </CardHeader>

      <CardContent className="flex flex-1 flex-col gap-4">
        <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted/50 p-1" role="tablist" aria-label="Asset">
          {LEGS.map((a) => {
            const active = leg === a.id;
            return (
              <button
                key={a.id}
                type="button"
                role="tab"
                aria-selected={active}
                disabled={matured}
                onClick={() => {
                  setLeg(a.id);
                  resetEntry();
                }}
                className={cn(
                  'rounded-md px-3 py-2 transition',
                  active ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
                  matured && 'cursor-not-allowed opacity-40 hover:text-muted-foreground',
                )}
              >
                <span className="block text-sm font-semibold">{a.label}</span>
                <span className="block text-[10px] opacity-70">{a.blurb}</span>
              </button>
            );
          })}
        </div>

        <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted/50 p-1" role="tablist" aria-label="Direction">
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
                <span className="block text-xs font-medium">
                  {sd.label} {leg.toUpperCase()}
                </span>
                <span className="block text-[10px] opacity-70">{sd.hint[leg]}</span>
              </button>
            );
          })}
        </div>

        {matured && (
          <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden />
              <span>
                This series has matured, so the market is closed. Your PT is not stuck. Once the
                series is finalized it redeems for its <strong>USTRY</strong>, with no slippage and no
                liquidity needed. Redeem on Deposit finalizes the series first when that is still
                waiting.
              </span>
            </div>
            <Button size="sm" className="w-full" onClick={() => navigate('deposit')}>
              Redeem PT in Deposit
            </Button>
          </div>
        )}

        {/* Paying with USDC on another chain is its own form: the amount is on that chain, and the
            buy happens on Stellar once Circle has delivered it. */}
        {crossBuy && payChain !== null ? (
          <UstryCrossChainBuy
            chainId={payChain}
            side={leg}
            picker={payPicker}
            series={series}
            factor={factor}
            nowMs={m.clock}
            onSettled={() => void m.refresh()}
            onRecorded={m.record}
          />
        ) : (<>
        <AmountField
          label={mode === 'buyYt' ? `You spend (${NAME[asset]} max budget)` : `You pay (${payToken})`}
          value={amount}
          onChange={(v) => {
            setAmount(v);
            setActionError('');
            clearProgress();
          }}
          balance={payBalance !== null ? fmtTok(payBalance) : undefined}
          onMax={payBalance !== null && payBalance > 0n ? () => setAmount(units(payBalance)) : undefined}
          tokenControl={buying ? payPicker : undefined}
          token={buying ? undefined : payToken}
          invalid={overBalance}
        />

        <div className="flex justify-center">
          <ArrowDown className="h-4 w-4 text-muted-foreground" aria-hidden />
        </div>

        <div className="rounded-lg border bg-muted/30 p-3 text-sm">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-muted-foreground">
              {/* On a sale the picker beside the figure names the asset. */}
              <span>{buying ? `You receive (${getToken})` : 'You receive'}</span>
              {mode === 'sellYt' && (
                <InfoTooltip
                  content="Selling credits the yield you have already earned rather than paying it out — it stays claimable on Yield, and the sale cannot strand it."
                  size={12}
                />
              )}
            </span>
            <span className="flex items-center gap-2">
              <span className="font-medium tabular-nums">
                {quoting ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : receiveDisplay}
              </span>
              {/* One choice, like the pay side: a Stellar asset, or USDC sent to another chain. */}
              {!buying && (
                <UstryPayPicker
                  direction="receive"
                  value={crossSell && receiveChain !== null ? receiveChain : asset}
                  onChange={onReceive}
                  options={RECEIVE_OPTIONS}
                  balances={assetBalances}
                  disabled={busy}
                  chains={crossOk}
                />
              )}
            </span>
          </div>

          {mode === 'buyYt' && quote && leverage > 0 && (
            <div className="mt-2.5 space-y-2 text-xs">
              <div className="flex items-center gap-1.5 font-medium text-emerald-500">
                <TrendingUp className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span>{leverage.toFixed(1)}× notional yield multiplier (0 liquidation risk)</span>
              </div>
              <p className="leading-normal text-muted-foreground">
                Receiving <strong className="text-foreground">{fmtTok(quote.out)} YT</strong>: collects
                100% of the NAV growth on <strong className="text-foreground">${fmtTok(quote.out)}</strong>{' '}
                of USTRY face for {days} days.
              </p>
              <div className="rounded-md border border-primary/20 bg-primary/5 p-2 text-foreground">
                <div className="flex items-center justify-between font-medium">
                  <span>Expected cost:</span>
                  <span className="font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                    {fmtTok(quote.expectedCost)} {NAME[asset]}
                  </span>
                </div>
                <div className="mt-0.5 flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>Up to (with your {Number(slippageBps) / 100}% allowance):</span>
                  <span className="tabular-nums">
                    {fmtTok(quote.cost)} {NAME[asset]}
                  </span>
                </div>
                <p className="mt-1 text-[11px] leading-tight text-muted-foreground">
                  You are charged the expected cost; the unused part is refunded.{' '}
                  {asset === 'sustry'
                    ? 'It is deposited back as sUSTRY in one more signature.'
                    : asset === 'usdc'
                      ? 'It is swapped back to USDC in one more signature.'
                      : 'It comes back as USTRY in the same transaction.'}
                  {quote.expectedCost * 100n < entered * 90n &&
                    ` The pool can currently fill only this much of your ${fmtTok(entered)} ${NAME[asset]} budget; the rest stays in your wallet.`}
                </p>
              </div>
            </div>
          )}

          {mode === 'buyPt' && fixedReturn > 0n && amountValid && (
            <p className="mt-2 text-xs text-muted-foreground">
              ${fmtTok(fixedReturn)} of fixed return at the series&apos; high-water NAV, locked in now
              and paid in USTRY at maturity.
            </p>
          )}

          {minReceived && amountValid && !quoting && (
            <div data-testid="sell-minimum-received" className="mt-2 border-t border-border/60 pt-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-muted-foreground">
                  Minimum received
                  <InfoTooltip
                    size={11}
                    content={`The least this sale can pay. It is the quoted amount less your ${Number(slippageBps) / 100}% slippage setting, and the sale is held to it: if the price moves further before you sign, nothing is sent and you see the new quote.`}
                  />
                </span>
                <span className="font-medium tabular-nums text-foreground">
                  {fmtTok(minReceived.amount)} {minReceived.token}
                </span>
              </div>
              {minReceived.note && (
                <p className="mt-1 text-[11px] leading-tight text-muted-foreground">{minReceived.note}</p>
              )}
            </div>
          )}

          {quote?.error && amountValid && <p className="mt-2 text-xs text-ember-text">{quote.error}</p>}

          {crossSell && amountValid && quote && !quote.error && quote.out > 0n && (
            <p className="mt-2 text-xs text-muted-foreground">
              Paid on Stellar, then sent to your {receiveChainName} wallet by Circle, less its fee. You
              see the exact amount before you confirm.
            </p>
          )}

          {!buying && asset === 'usdc' && amountValid && !!nav && navIsStale(nav, m.c.maxAge, m.clock / 1000) && (
            <p data-testid="ustry-stale-nav-note" className="mt-2 text-xs leading-relaxed text-muted-foreground">
              {staleNavNote(Math.max(0, Math.floor(m.clock / 1000 - Number(nav.timestamp))))}
            </p>
          )}

          {noFill && !emptyPool && (
            <p className="mt-2 text-xs text-muted-foreground">
              The pool cannot fill that size right now. Try a smaller amount — this is a liquidity
              limit, not a problem with your position.
            </p>
          )}
        </div>

        {/* A sale to another chain shows its whole route, bridge leg included, as a preview: the
            journey card below tracks that one's steps. */}
        {crossSell ? (
          sellRoute && (
            <FundRoute
              route={sellRoute}
              progress={IDLE}
              preview={amountValid && !overBalance && !!quote && !quote.error && quote.out > 0n}
            />
          )
        ) : (
          <FundRoute
            route={route}
            progress={progress}
            preview={amountValid && !!quote && !quote.error && quote.out > 0n}
          />
        )}

        {overBalance && (
          <p className="text-xs text-destructive">That is more {payToken} than this wallet holds.</p>
        )}

        {advice && (
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-xs leading-relaxed">
            <div className="mb-1 flex items-center gap-2 font-medium text-foreground">
              <TrendingUp className="h-3.5 w-3.5 text-amber-500" aria-hidden />
              Large trade — splitting it would get a better price
            </div>
            {advice.pctOfPool <= 20 ? (
              <p className="text-muted-foreground">
                This is <strong className="text-foreground">{advice.pctOfPool.toFixed(1)}%</strong> of the
                pool. Doing it in <strong className="text-foreground">{advice.slices} smaller trades</strong>{' '}
                should gain roughly{' '}
                <strong className="text-foreground">{(advice.estimatedGainBps / 100).toFixed(2)}%</strong>,
                because a single large fill is priced at the rate it leaves behind rather than the
                average rate along the way. More than about five pieces adds very little.
              </p>
            ) : (
              // The 2.15 bps-per-1% rule was measured up to 20% of the pool; past that it would
              // extrapolate into numbers that mean nothing, so say what is true instead.
              <p className="text-muted-foreground">
                This is more than <strong className="text-foreground">20%</strong> of the pool, so one
                fill moves the price a long way. Split it into smaller trades, or trade less until
                the pool is deeper — the quote above already includes the full price impact.
              </p>
            )}
          </div>
        )}

        {/* A sale to another chain has its own fixed guard (a floor at most 1% under each quote,
            a pause at 2% worse than reviewed), stated in its confirm dialog. */}
        {!crossSell && (
        <div className="flex flex-col gap-2 text-xs sm:flex-row sm:items-center sm:justify-between sm:gap-3">
          <div className="flex items-center gap-1.5 text-muted-foreground">
            <span>Max slippage</span>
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

        {blocked && amountValid && <p className="text-xs leading-relaxed text-ember-text">{blocked}</p>}
        {actionError && <p className="text-xs leading-relaxed text-destructive">{actionError}</p>}

        <div className="mt-auto space-y-2">
          {!m.address ? (
            <Button className="w-full" onClick={m.openWalletPicker} disabled={m.connecting}>
              <Wallet className="mr-2 h-4 w-4" aria-hidden />
              Connect wallet
            </Button>
          ) : !m.onCorrectNetwork ? (
            <Button className="w-full" disabled variant="secondary">
              Switch your wallet network
            </Button>
          ) : crossSell && receiveChain !== null ? (
            // Selling to another chain: the review, the confirm dialog and the journey live there.
            <UstrySellToChain
              chainId={receiveChain}
              side={leg}
              amount={amountValid && !overBalance ? entered : 0n}
              series={series}
              disabled={
                busy ||
                !d ||
                !amountValid ||
                quoting ||
                noFill ||
                !!quote?.error ||
                overBalance ||
                matured ||
                !!blocked
              }
              onStarted={() => {
                setAmount('');
                setActionError('');
              }}
              onSettled={() => void m.refresh()}
            />
          ) : (
            <Button
              className="w-full"
              onClick={() => void onSubmit()}
              disabled={
                busy ||
                !d ||
                !amountValid ||
                quoting ||
                noFill ||
                !!quote?.error ||
                overBalance ||
                matured ||
                !!blocked
              }
            >
              {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden /> : null}
              {busy && step
                ? `Signature ${step}…`
                : mode === 'buyYt' && quote && quote.out > 0n
                  ? `Buy ${fmtTok(quote.out)} YT for ${fmtTok(quote.expectedCost)} ${NAME[asset]}`
                  : `${buying ? 'Buy' : 'Sell'} ${leg.toUpperCase()}`}
            </Button>
          )}
        </div>
        </>)}

        {/* Buys paid from, and sales sent to, other chains: in progress, paused, or just finished. */}
        <JourneyList target={['ustryBuyPt', 'ustryBuyYt']} />
        <WithdrawList source={['ustrySellPt', 'ustrySellYt']} />
      </CardContent>
    </Card>
  );
}
