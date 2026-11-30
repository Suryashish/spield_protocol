import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDown, Loader2, Package, Wallet } from 'lucide-react';
import type { Asset } from '@stellar/stellar-sdk';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { InfoTooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useToast } from '@/context/ToastContext';
import {
  addConversionTrustlines,
  CONVERSION,
  conversionBalance,
  conversionQuote,
  executeConversion,
  missingTrustlines,
  SLIPPAGE_LABEL,
  staleNavNote,
  swapAsset,
  USTRY_ISSUER,
  type ConversionQuote,
} from '@/lib/ustry-conversion';
import {
  capRoom,
  faceFor,
  finalizeBlockedReason,
  finalizeSignatures,
  minFaceFor,
  quantity,
  tokensFor,
  units,
} from '@/lib/ustry';
import { ustryDepositCard, ustryRedeemCard, ustrySplitCard } from '@/lib/shareCard';
import { fundRoute, swapRoute, type FundAsset } from '@/lib/ustry-route';
import { assertSorobanFeeXlm } from '@/lib/horizon';
import { crossOut as withCrossOut } from '@/lib/crosschain-route';
import { ustryJourneyContracts } from '@/lib/ustryJourney';
import { withdrawChains } from '@/lib/withdrawJourney';
import AmountField from '../sections/AmountField';
import { JourneyList } from '../sections/BridgeJourney';
import { WithdrawList } from '../sections/VaultWithdraw';
import AssetPicker, { type PickerOption } from './AssetPicker';
import FundRoute, { type RouteProgress } from './FundRoute';
import IssuerSelect from './IssuerSelect';
import { UstryChainPicker, UstryCrossChainIn, UstryCrossChainOut, type UstryChainChoice } from './UstryCrossChain';
import type { UstryDashboardModel } from './useUstryDashboard';

type Mode = 'wrap' | 'unwrap';
/** A cross-chain strip only previews the route; the journey card tracks its progress. */
const IDLE: RouteProgress = { state: 'idle' };
type Product = 'receipt' | 'ptyt';
const amountOf = (value: string) => {
  try {
    return quantity(value);
  } catch {
    return 0n;
  }
};
/** The funding asset is remembered across visits; storage may be unavailable. */
const ASSET_KEY = 'spield.ustry.fundAsset';
function savedAsset(): FundAsset {
  try {
    return localStorage.getItem(ASSET_KEY) === 'ustry' ? 'ustry' : 'usdc';
  } catch {
    return 'usdc';
  }
}
/** Exit minimum, 0.5% under the expected payout. v2 pays from the stored factor, which is never
 *  below the folded one shown here, so this only absorbs rounding and a late fold. */
const EXIT_MIN_BPS = 9950n;
/** SR Wrapper: what Wrap can deliver, and what Unwrap can spend. */
const WRAP_TO: PickerOption<'sustry' | 'ustry'>[] = [
  { id: 'sustry', name: 'sUSTRY', note: 'Receipt, one per USTRY' },
  { id: 'ustry', name: 'USTRY', note: 'Bought with USDC on the Stellar DEX' },
];
const UNWRAP_FROM: PickerOption<'sustry' | 'ustry'>[] = [
  { id: 'sustry', name: 'sUSTRY', note: 'Withdraw your receipts' },
  { id: 'ustry', name: 'USTRY', note: 'Sold for USDC on the Stellar DEX' },
];
/** How long the finished route stays lit before returning to its preview. */
const DONE_HOLD_MS = 4500;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export default function UstryReceiptWrapper({
  model: m,
  product = 'receipt',
  compact = false,
}: {
  model: UstryDashboardModel;
  product?: Product;
  /** Keep the card to its controls and figures; the explanations live in the info button.
   *  The Deposit page turns this on. */
  compact?: boolean;
}) {
  const { push, update } = useToast();
  // A matured series takes no deposits (the contract refuses them), so open on the exit, as
  // Blend's DepositPanel does for an ended series.
  const [mode, setMode] = useState<Mode>(() => (m.matured ? 'unwrap' : 'wrap'));
  const [asset, setAssetState] = useState<FundAsset>(savedAsset);
  // SR Wrapper only: what Wrap delivers (sUSTRY receipts, or USTRY itself bought with USDC) and
  // what Unwrap spends (sUSTRY receipts, or USTRY sold for USDC).
  const [wrapTo, setWrapTo] = useState<'sustry' | 'ustry'>('sustry');
  const [unwrapFrom, setUnwrapFrom] = useState<'sustry' | 'ustry'>('sustry');
  const [issuer, setIssuer] = useState(CONVERSION.usdc[0].issuer);
  // USDC on another chain (Circle CCTP): pay from it on entry, receive on it on exit.
  const [payFrom, setPayFrom] = useState<'stellar' | number>('stellar');
  const [receiveOn, setReceiveOn] = useState<'stellar' | number>('stellar');
  const [amount, setAmount] = useState('');
  const [usdcBalance, setUsdcBalance] = useState<bigint | null>(null);
  const [ustryBalance, setUstryBalance] = useState<bigint | null>(null);
  // How many of the USDC + USTRY trustlines the wallet still lacks (null: unknown).
  const [missingLines, setMissingLines] = useState<number | null>(null);
  const [quote, setQuote] = useState<ConversionQuote | null>(null);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [quoting, setQuoting] = useState(false);
  const [phase, setPhase] = useState('');
  const [progress, setProgress] = useState<RouteProgress>({ state: 'idle' });
  const [now, setNow] = useState(() => Date.now());
  const generation = useRef(0);
  const doneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const usdc = swapAsset('USDC', issuer);
  const ustry = swapAsset('USTRY', USTRY_ISSUER);
  const viaUsdc = asset === 'usdc';
  const entering = mode === 'wrap';
  // A plain USDC ↔ USTRY DEX swap (SR Wrapper only): USDC → USTRY on Wrap, USTRY → USDC on Unwrap.
  // No series call, so none of the series' deposit rules apply.
  //
  // USTRY ↔ USTRY is not a conversion, so "receive USTRY" (Wrap) and "pay with USTRY" (Unwrap)
  // only take effect while the other side is USDC. The effective choices below are what the
  // pickers show, the route draws and submit runs — so a stale choice left by the other tab (the
  // two tabs share `asset`) can never produce an impossible pair.
  const wrapTarget = viaUsdc ? wrapTo : 'sustry';
  const unwrapSource = viaUsdc ? unwrapFrom : 'sustry';
  const swapOnly = product === 'receipt' && (entering ? wrapTarget === 'ustry' : unwrapSource === 'ustry');
  // Cross-chain is offered only for a series the journeys support (v2, this network, Circle's USDC
  // as the conversion USDC); anything else (Series 1, a network without a USTRY series) leaves the
  // plain Stellar choices. Entry also closes at maturity; an exit never needs a plain USTRY sale.
  const series = m.activeSeries;
  const crossChain = useMemo(() => {
    try {
      ustryJourneyContracts(series);
      return true;
    } catch {
      return false;
    }
  }, [series]);
  const crossInOffered = crossChain && !m.matured;
  const crossIn = entering && crossInOffered && payFrom !== 'stellar';
  const crossOut = !entering && crossChain && receiveOn !== 'stellar' && viaUsdc && unwrapSource === 'sustry';
  const route = useMemo(
    () =>
      swapOnly
        ? swapRoute(entering ? 'buy' : 'sell')
        : fundRoute(product, entering ? 'enter' : 'exit', asset, m.matured),
    [swapOnly, product, entering, asset, m.matured],
  );
  // Receiving on another chain: the same exit into USDC, then Circle carries it to that chain. The
  // strip previews it; the journey card below tracks it once started.
  const outChain = crossOut ? withdrawChains().find((s) => s.chainId === receiveOn) : undefined;
  const outShort = outChain?.short;
  const outName = outChain?.name;
  const matured = m.matured;
  const outRoute = useMemo(
    () =>
      outShort !== undefined && outName !== undefined
        ? withCrossOut(fundRoute(product, 'exit', 'usdc', matured), { short: outShort, name: outName }, false)
        : null,
    [outShort, outName, product, matured],
  );
  const entered = amountOf(amount);
  const factor = m.data?.state.factor ?? 0n;
  // Every USDC quote is checked against this NAV observation (freshness and price) before it can
  // be shown or executed. The direct USTRY route never needs it.
  const navPrice = m.data?.latest.price;
  const navTime = m.data?.latest.timestamp;
  const nav = useMemo(
    () =>
      navPrice !== undefined && navTime !== undefined
        ? { price: navPrice, timestamp: navTime }
        : null,
    [navPrice, navTime],
  );
  // USTRY an exit pays out: PT face at the series factor, or receipts one for one.
  const expectedPayout = product === 'ptyt' ? tokensFor(entered, factor) : entered;
  const exitMinimum = (expectedPayout * EXIT_MIN_BPS) / 10000n;
  const quoteInput = !viaUsdc ? 0n : entering ? entered : expectedPayout;
  const expired = viaUsdc && !!quote && now >= quote.expires;
  const quoteReady =
    !!quote &&
    quote.wallet === m.address &&
    quote.seriesId === m.activeSeries.id &&
    quote.amount === quoteInput &&
    !expired;
  // On entry, the USTRY the series receives: the quoted swap output, or the amount itself.
  const depositTokens = entering ? (viaUsdc ? (quoteReady ? quote.output : 0n) : entered) : 0n;
  const estimatedFace = product === 'ptyt' ? faceFor(depositTokens, factor) : 0n;
  const minimumFace =
    product !== 'ptyt' || !entering
      ? 0n
      : viaUsdc
        ? quoteReady
          ? (faceFor(quote.minimum, factor) * 9950n) / 10000n
          : 0n
        : minFaceFor(entered, factor);
  const position =
    product === 'receipt'
      ? (m.data?.holding.receipt ?? null)
      : m.data
        ? m.matured
          ? m.data.holding.pt
          : m.data.holding.pt < m.data.holding.yt
            ? m.data.holding.pt
            : m.data.holding.yt
        : null;
  const available = entering ? (viaUsdc ? usdcBalance : ustryBalance) : swapOnly ? ustryBalance : position;
  const overBalance = available !== null && entered > available;
  const capExceeded =
    entering &&
    !swapOnly &&
    !!m.data &&
    depositTokens > 0n &&
    depositTokens > capRoom(product === 'ptyt' ? 'split' : 'deposit', m.data);
  const faceTooSmall = product === 'ptyt' && entering && depositTokens > 0n && minimumFace <= 0n;
  // Matured but not finalized: the contract still burns YT with PT until the series is final. A
  // holder with at least as much YT as the PT being redeemed can redeem the pair right away, as
  // before maturity. Otherwise the one action here syncs if needed, finalizes, then redeems.
  const ytCoversExit = !!m.data && entered > 0n && m.data.holding.yt >= entered;
  const awaitFinal = product === 'ptyt' && !entering && m.awaitingFinalization && !ytCoversExit;
  const canFinalize = !!m.data?.finalizable;
  const exitSignatures = awaitFinal && m.data ? finalizeSignatures(m.data, m.graceEnd) + 1 + (viaUsdc ? 1 : 0) : 0;
  const positionLabel = product === 'ptyt' ? (m.matured ? 'PT' : 'PT + YT') : 'sUSTRY';
  const assetLabel = viaUsdc ? 'USDC' : 'USTRY';

  const refreshBalance = useCallback(async () => {
    if (!m.address) {
      setUsdcBalance(null);
      setUstryBalance(null);
      setMissingLines(null);
      return;
    }
    const usdcAsset = swapAsset('USDC', issuer);
    const ustryAsset = swapAsset('USTRY', USTRY_ISSUER);
    const [usdcResult, ustryResult, missing] = await Promise.allSettled([
      conversionBalance(m.address, usdcAsset),
      conversionBalance(m.address, ustryAsset),
      missingTrustlines(m.address, [usdcAsset, ustryAsset]),
    ]);
    setUsdcBalance(usdcResult.status === 'fulfilled' ? usdcResult.value : null);
    setUstryBalance(ustryResult.status === 'fulfilled' ? ustryResult.value : null);
    setMissingLines(missing.status === 'fulfilled' ? missing.value.length : null);
  }, [m.address, issuer]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void refreshBalance();
    });
    return () => {
      active = false;
    };
  }, [refreshBalance]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(
    () => () => {
      if (doneTimer.current) clearTimeout(doneTimer.current);
    },
    [],
  );
  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      generation.current++;
      setQuote(null);
      setError('');
      setQuoting(false);
    });
    return () => {
      active = false;
    };
  }, [m.address, m.activeSeries.id]);

  useEffect(() => {
    if (quoteInput <= 0n || busy) return;
    const generationRef = generation;
    const refresh = async () => {
      const request = ++generation.current;
      setQuoting(true);
      try {
        const result = await conversionQuote(
          m.address ?? '',
          m.activeSeries.id,
          entering ? swapAsset('USDC', issuer) : swapAsset('USTRY', USTRY_ISSUER),
          entering ? swapAsset('USTRY', USTRY_ISSUER) : swapAsset('USDC', issuer),
          quoteInput,
          nav,
        );
        if (request === generation.current) {
          setQuote(result);
          setError('');
        }
      } catch (cause) {
        if (request === generation.current) {
          setQuote(null);
          setError(cause instanceof Error ? cause.message : 'Could not get a quote.');
        }
      } finally {
        if (request === generation.current) setQuoting(false);
      }
    };
    const timer = setTimeout(() => void refresh(), 400);
    const interval = setInterval(() => void refresh(), 10_000);
    return () => {
      clearTimeout(timer);
      clearInterval(interval);
      generationRef.current++;
    };
  }, [quoteInput, entering, issuer, m.address, m.activeSeries.id, busy, nav]);

  function reset(
    next: {
      mode?: Mode;
      asset?: FundAsset;
      issuer?: string;
      amount?: string;
    } = {},
  ) {
    generation.current++;
    if (doneTimer.current) clearTimeout(doneTimer.current);
    setQuote(null);
    setError('');
    setActionError('');
    setQuoting(false);
    setProgress({ state: 'idle' });
    if (next.mode) setMode(next.mode);
    if (next.issuer) setIssuer(next.issuer);
    if (next.amount !== undefined) setAmount(next.amount);
    if (next.asset) {
      setAssetState(next.asset);
      try {
        localStorage.setItem(ASSET_KEY, next.asset);
      } catch {
        /* optional */
      }
    }
  }

  // SR Wrapper pickers. Choosing USTRY on one side of a swap-only pair moves the other side to
  // USDC (and back), so the panel never offers USTRY → USTRY.
  function pickPay(next: FundAsset) {
    if (next === 'ustry' && wrapTo === 'ustry') setWrapTo('sustry');
    reset({ asset: next });
  }
  function pickWrapTo(next: 'sustry' | 'ustry') {
    setWrapTo(next);
    reset(next === 'ustry' ? { asset: 'usdc' } : {});
  }
  function pickUnwrapFrom(next: 'sustry' | 'ustry') {
    setUnwrapFrom(next);
    // A plain USTRY sale stays on Stellar: it is not a cross-chain exit.
    if (next === 'ustry') setReceiveOn('stellar');
    reset(next === 'ustry' ? { asset: 'usdc', amount: '' } : { amount: '' });
  }
  function pickReceive(next: FundAsset) {
    if (next === 'ustry' && unwrapFrom === 'ustry') setUnwrapFrom('sustry');
    reset({ asset: next });
  }
  // The pay / receive chips with USDC on other chains: a chain id picks the cross-chain flow.
  function pickPayChoice(next: UstryChainChoice) {
    if (typeof next === 'number') {
      setPayFrom(next);
      reset({ amount: '' });
    } else {
      setPayFrom('stellar');
      pickPay(next);
    }
  }
  function pickReceiveChoice(next: UstryChainChoice) {
    if (typeof next === 'number') {
      setReceiveOn(next);
      // The cross-chain exit unwraps sUSTRY; a USTRY amount typed for a sale is not one.
      const fromUstry = product === 'receipt' && unwrapFrom === 'ustry';
      if (fromUstry) setUnwrapFrom('sustry');
      reset(fromUstry ? { asset: 'usdc', amount: '' } : { asset: 'usdc' });
    } else {
      setReceiveOn('stellar');
      pickReceive(next);
    }
  }

  async function ensureTrustlines(assets: Asset[]) {
    if (!m.address) return;
    const missing = await missingTrustlines(m.address, assets);
    if (!missing.length) return;
    setPhase('Add required asset trustlines');
    const toast = push({
      kind: 'pending',
      title: 'Add asset trustlines',
      message: 'Confirm in your wallet…',
    });
    try {
      const result = await addConversionTrustlines(m.address, m.activeSeries.id, missing);
      update(toast, {
        kind: 'success',
        title: 'Trustlines added',
        hash: result.hash,
        message: undefined,
      });
    } catch (cause) {
      update(toast, {
        kind: 'error',
        title: 'Trustline setup failed',
        message: String(cause),
      });
      throw cause;
    }
  }

  /** Faucet hint's action: add the trustlines up front, so the faucet can pay this wallet and
   *  the deposit itself needs one wallet confirmation fewer. */
  async function setupTrustlines() {
    setBusy(true);
    setActionError('');
    try {
      await ensureTrustlines([usdc, ustry]);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : 'Trustline setup failed.');
    } finally {
      await refreshBalance();
      setBusy(false);
      setPhase('');
    }
  }

  async function convert(q: ConversionQuote) {
    if (!m.address) throw new Error('Connect your wallet.');
    setPhase(`Swap ${q.source.code} for ${q.destination.code}`);
    const toast = push({
      kind: 'pending',
      title: 'Swap assets',
      message: 'Confirm in your wallet…',
    });
    try {
      const result = await executeConversion(m.address, q);
      update(toast, {
        kind: 'success',
        title: 'Swap confirmed',
        hash: result.hash,
        message: undefined,
      });
      await m.onConverted(result.hash);
    } catch (cause) {
      update(toast, {
        kind: 'error',
        title: 'Swap failed',
        message: String(cause),
      });
      throw cause;
    }
  }

  /** Waits for Horizon to show at least `minimum` more USTRY than `before`. A Soroban payout or
   *  a DEX fill can land a ledger ahead of the account view the next step reads. */
  async function receivedUstry(address: string, before: bigint, minimum: bigint) {
    let received = 0n;
    for (let attempt = 0; attempt < 6; attempt++) {
      const after = await conversionBalance(address, ustry);
      received = after > before ? after - before : 0n;
      if (received >= minimum) break;
      await sleep(1000);
    }
    return received;
  }

  async function submit() {
    if (
      !m.address ||
      (viaUsdc && !quoteReady) ||
      entered <= 0n ||
      busy ||
      quoting ||
      overBalance ||
      capExceeded ||
      faceTooSmall ||
      (awaitFinal && !canFinalize) ||
      (product === 'ptyt' && factor <= 0n)
    )
      return;
    const address = m.address;
    if (doneTimer.current) clearTimeout(doneTimer.current);
    setBusy(true);
    setActionError('');
    setProgress({ state: 'idle' });
    let step = -1;
    const begin = (i: number) => {
      step = i;
      setProgress({ state: 'running', step: i });
    };
    try {
      await ensureTrustlines(viaUsdc ? [usdc, ustry] : [ustry]);
      // A plain swap is classic and costs next to nothing; every other route ends in a Soroban call.
      if (!swapOnly) await assertSorobanFeeXlm(address);
      if (swapOnly) {
        // One DEX swap and nothing else: USDC → USTRY (Wrap) or USTRY → USDC (Unwrap).
        // (A swap always pays or receives USDC, so a reviewed quote is required above.)
        if (!quote) throw new Error('Waiting for a live quote. Try again in a moment.');
        const fresh = entering
          ? await conversionQuote(address, m.activeSeries.id, usdc, ustry, entered, nav)
          : await conversionQuote(address, m.activeSeries.id, ustry, usdc, entered, nav);
        if (fresh.output < quote.minimum)
          throw new Error('The new quote is below your reviewed minimum. Review the new quote before swapping.');
        begin(0);
        await convert({ ...fresh, minimum: fresh.minimum > quote.minimum ? fresh.minimum : quote.minimum });
      } else if (entering) {
        if (m.entryBlocked) throw new Error('USTRY deposits are currently unavailable.');
        const snapshot = m.data;
        const capKind = product === 'ptyt' ? 'split' : 'deposit';
        let tokens = entered;
        if (viaUsdc) {
          if (!quote) return;
          const before = await conversionBalance(address, ustry);
          // A new quote accounts for time spent adding trustlines and signing in the wallet.
          const fresh = await conversionQuote(
            address,
            m.activeSeries.id,
            usdc,
            ustry,
            entered,
            nav,
          );
          if (fresh.output < quote.minimum)
            throw new Error(
              'The new USTRY estimate is below your reviewed minimum. Review the new quote before swapping.',
            );
          if (!snapshot || fresh.output > capRoom(capKind, snapshot))
            throw new Error('The latest quote exceeds this series’ USTRY deposit cap.');
          begin(0);
          await convert({
            ...fresh,
            minimum: fresh.minimum > quote.minimum ? fresh.minimum : quote.minimum,
          });
          tokens = await receivedUstry(address, before, fresh.minimum);
          if (tokens < fresh.minimum)
            throw new Error(
              'The swap succeeded, but the USTRY is not visible yet. It is in your wallet: refresh, then pay with USTRY to finish without swapping again.',
            );
        } else if (!snapshot || entered > capRoom(capKind, snapshot)) {
          throw new Error('This amount exceeds this series’ USTRY deposit cap.');
        }
        begin(viaUsdc ? 1 : 0);
        setPhase(product === 'ptyt' ? 'Mint PT + YT' : 'Deposit into sUSTRY');
        // The card shows what left the wallet: the USDC typed in when a swap came first, else the
        // USTRY deposited. `tokens` is the exact USTRY the series receives.
        const paidUnit = viaUsdc ? 'USDC' : 'USTRY';
        const minted =
          product === 'ptyt'
            ? await m.transact(
                `Deposit ${assetLabel} and mint PT + YT`,
                'deposit_split',
                tokens,
                minimumFace || 1n,
                // PT and YT are the face the reviewed preview showed, at the NAV factor it used.
                () => {
                  const face = faceFor(tokens, factor);
                  return ustrySplitCard({
                    amount: viaUsdc ? entered : tokens,
                    paidUnit,
                    pt: face,
                    yt: face,
                    maturity: m.activeSeries.expiry,
                  });
                },
              )
            : await m.transact(
                `Deposit ${assetLabel} into sUSTRY`,
                'deposit',
                tokens,
                0n,
                // sUSTRY receipts mint one for one against the USTRY deposited.
                () => ustryDepositCard({ amount: viaUsdc ? entered : tokens, paidUnit, receipts: tokens }),
              );
        if (!minted)
          throw new Error(
            viaUsdc
              ? `The USDC swap succeeded, but the ${product === 'ptyt' ? 'PT + YT mint' : 'sUSTRY deposit'} did not. The USTRY is in your wallet: pay with USTRY to finish without swapping again.`
              : `The ${product === 'ptyt' ? 'PT + YT mint' : 'sUSTRY deposit'} did not go through. Your USTRY is still in your wallet.`,
          );
      } else {
        const before = await conversionBalance(address, ustry);
        begin(0);
        if (awaitFinal) {
          // Reads the latest NAV in first when the series is behind, then finalizes. Both happen
          // inside `finalize`, so a finalize after the grace period never drops unfolded yield.
          setPhase('Finalize series');
          if (!(await m.finalize()))
            throw new Error('The series was not finalized, so nothing was redeemed. Your PT is still in your wallet.');
        }
        setPhase(
          product === 'ptyt' ? (m.matured ? 'Redeem PT' : 'Combine PT + YT') : 'Withdraw sUSTRY',
        );
        const withdrawn =
          product === 'ptyt'
            ? await m.transact(
                `${m.matured ? 'Redeem PT' : 'Combine PT + YT'} for ${assetLabel}`,
                'redeem',
                entered,
                exitMinimum || 1n,
                // Only the matured redemption is a payout worth sharing; a combine is an undo.
                m.matured
                  ? async () => {
                      // The USTRY the wallet actually gained, once Horizon shows it; otherwise the
                      // reviewed payout (the contract enforces at least `exitMinimum`).
                      let paid = expectedPayout;
                      try {
                        const gained = (await conversionBalance(address, ustry)) - before;
                        if (gained >= exitMinimum && gained > 0n) paid = gained;
                      } catch {
                        /* keep the reviewed payout */
                      }
                      return ustryRedeemCard({ pt: entered, ustry: paid });
                    }
                  : undefined,
              )
            : await m.transact(`Withdraw sUSTRY to ${assetLabel}`, 'withdraw_receipts', entered);
        if (!withdrawn)
          throw new Error(
            product === 'ptyt'
              ? `The ${m.matured ? 'redemption' : 'combine'} did not go through. Your ${positionLabel} is still in your wallet.`
              : 'The sUSTRY withdrawal did not go through. Your receipts are still in your wallet.',
          );
        if (viaUsdc) {
          const received = await receivedUstry(
            address,
            before,
            product === 'ptyt' ? exitMinimum : entered,
          );
          if (received <= 0n)
            throw new Error(
              'The withdrawal succeeded, but the USTRY is not visible yet. It is in your wallet; sell it on Markets after balances refresh.',
            );
          begin(1);
          const fresh = await conversionQuote(
            address,
            m.activeSeries.id,
            ustry,
            usdc,
            received,
            nav,
          );
          if (quote && fresh.output < quote.minimum)
            throw new Error(
              'The withdrawal succeeded, but the USDC quote is now below your reviewed minimum. Your USTRY is in your wallet; review a new rate on Markets.',
            );
          await convert({
            ...fresh,
            minimum: quote && quote.minimum > fresh.minimum ? quote.minimum : fresh.minimum,
          });
        }
      }
      setProgress({ state: 'done' });
      doneTimer.current = setTimeout(() => setProgress({ state: 'idle' }), DONE_HOLD_MS);
      setAmount('');
      setQuote(null);
      await refreshBalance();
    } catch (cause) {
      setQuote(null);
      setProgress(step >= 0 ? { state: 'failed', step } : { state: 'idle' });
      setActionError(cause instanceof Error ? cause.message : 'The transaction could not finish.');
      await refreshBalance();
    } finally {
      setBusy(false);
      setPhase('');
    }
  }

  const disabled = busy || quoting || m.busy || !m.onCorrectNetwork || m.loading;
  // Deposit's primary action is DepositPanel's tall button; the wrapper keeps SrWrapPanel's default.
  const buttonClass = product === 'ptyt' ? 'h-11 w-full text-[14px] font-medium' : 'w-full';
  const verb =
    product === 'ptyt'
      ? entering
        ? 'Deposit'
        : m.matured
          ? 'Redeem'
          : 'Combine'
      : entering
        ? 'Wrap'
        : 'Unwrap';
  const exitBlocked = product === 'ptyt' && !entering && m.unsafe;
  const label = busy
    ? phase || 'Working…'
    : quoting
      ? 'Updating quote…'
      : !m.onCorrectNetwork
        ? 'Switch wallet network'
        : m.frozen && !swapOnly
          ? 'Frozen: custody shortfall'
          : entering && !swapOnly && m.entryBlocked
            ? 'Deposits unavailable'
            : exitBlocked
              ? m.data?.cannotSettle
                ? 'Locked: series cannot settle'
                : 'Waiting for valid NAV'
              : awaitFinal && !canFinalize
                ? 'Awaiting finalization'
                : entered <= 0n
                ? 'Enter an amount'
                : viaUsdc && !quoteReady
                  ? 'Waiting for live quote'
                  : awaitFinal
                    ? `Finalize and redeem (${exitSignatures} signatures)`
                    : swapOnly
                    ? entering
                      ? 'Buy USTRY with USDC'
                      : 'Sell USTRY for USDC'
                    : entering
                    ? `${verb} ${assetLabel}`
                    : `${verb} to ${assetLabel}`;
  // A failed USDC leg has a one-click way out when the direct route would work instead.
  // (Not for a plain swap: its direct alternative would be USTRY → USTRY.)
  const offerDirect =
    viaUsdc && !swapOnly && !crossOut && !busy && !!error && (!entering || (ustryBalance ?? 0n) > 0n);
  const receiveValue = entering
    ? product === 'ptyt'
      ? estimatedFace > 0n
        ? units(estimatedFace)
        : ''
      : depositTokens > 0n
        ? units(depositTokens)
        : ''
    : viaUsdc
      ? quoteReady
        ? units(quote.output)
        : ''
      : expectedPayout > 0n
        ? units(expectedPayout)
        : '';
  const minimumText = swapOnly
    ? quoteReady
      ? `${units(quote.minimum)} ${entering ? 'USTRY' : 'USDC'}`
      : '—'
    : entering
    ? product === 'ptyt'
      ? minimumFace > 0n
        ? `${units(minimumFace)} PT + ${units(minimumFace)} YT`
        : '—'
      : depositTokens > 0n
        ? `${units(viaUsdc && quoteReady ? quote.minimum : entered)} sUSTRY`
        : '—'
    : viaUsdc
      ? quoteReady
        ? `${units(quote.minimum)} USDC`
        : '—'
      : entered > 0n
        ? `${units(product === 'ptyt' ? exitMinimum : entered)} USTRY`
        : '—';

  return (
    <Card className="h-full rounded-xl" data-testid={product === 'receipt' ? 'ustry-wrapper' : 'ustry-deposit'}>
      <CardHeader>
        <CardTitle className="flex items-center justify-between">
          {product === 'ptyt' ? (
            <span>{verb}</span>
          ) : (
            <span className="flex items-center gap-2">
              <Package className="h-4 w-4" aria-hidden />
              sUSTRY Wrapper
            </span>
          )}
          <InfoTooltip
            title={product === 'ptyt' ? (compact ? verb : 'Deposit & Mint') : 'sUSTRY Receipt'}
            content={
              compact && swapOnly ? (
                <span className="block space-y-1.5">
                  <span className="block">
                    {entering
                      ? 'Buy USTRY with USDC on the Stellar DEX. No sUSTRY is minted and the series is not involved.'
                      : 'Sell USTRY for USDC on the Stellar DEX. The series is not involved.'}
                  </span>
                  <span className="block">
                    One wallet confirmation. Output is an estimate until confirmed.{' '}
                    {CONVERSION.feeAssetLabel === 'XLM' ? 'XLM' : 'Test XLM'} is needed for fees.
                  </span>
                </span>
              ) : compact ? (
                <span className="block space-y-1.5">
                  {entering ? (
                    <>
                      <span className="block">
                        {product === 'ptyt'
                          ? 'Pay with USDC or USTRY to mint equal PT and YT. PT is your principal in USD face, paid out in USTRY; it is not a dollar guarantee if NAV falls. YT earns the yield when NAV rises above its previous high.'
                          : 'Wrap USDC or USTRY into sUSTRY, an unsplit USTRY receipt: one sUSTRY holds one USTRY, so exiting it never needs a live NAV. To hold USTRY itself instead, pick USTRY under You receive.'}
                      </span>
                      <span className="block">
                        USTRY goes in directly with one wallet confirmation. USDC is first swapped
                        for USTRY on the Stellar DEX, so it takes two; if the second fails, the
                        USTRY stays in your wallet and you can pay with it to finish.
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="block">
                        {product === 'receipt'
                          ? 'Unwrap sUSTRY for its USTRY, one for one. To sell USTRY you already hold for USDC, pick USTRY under Pay with.'
                          : m.matured
                            ? 'Burn PT for its USTRY allocation.'
                            : 'Burn equal PT and YT to exit before maturity.'}{' '}
                        Receive USTRY directly with one wallet confirmation, or USDC through a
                        Stellar DEX swap with two.
                      </span>
                      {product === 'ptyt' && (
                        <span className="block">Earned yield stays claimable on the Yield page.</span>
                      )}
                    </>
                  )}
                  <span className="block">
                    Amounts are estimates until confirmed.{' '}
                    {CONVERSION.feeAssetLabel === 'XLM' ? 'XLM' : 'Test XLM'} is needed for fees.
                  </span>
                </span>
              ) : product === 'ptyt' ? (
                'Pay with USDC (swapped for USTRY on the Stellar DEX first) or with USTRY directly. The USTRY is split into equal PT (USD face, principal) and YT (yield above the NAV high). Combining burns equal PT + YT and pays USTRY, which you can keep or have sold for USDC.'
              ) : (
                'sUSTRY is an unsplit USTRY receipt. It holds the USTRY itself, so exiting it never needs a live NAV observation. Enter and exit with USDC or USTRY, or skip the receipt and buy or sell USTRY itself for USDC on the Stellar DEX.'
              )
            }
          />
        </CardTitle>
        <CardDescription className={cn(compact && 'sr-only')}>
          {product === 'ptyt'
            ? entering
              ? 'Supply USDC or USTRY to mint a principal token (PT) + a yield token (YT)'
              : m.matured
                ? 'Burn PT for its USTRY allocation, paid in USTRY or USDC'
                : 'Burn PT + YT together to exit, paid in USTRY or USDC'
            : 'Wrap USDC or USTRY into sUSTRY, or buy USTRY with USDC. Unwrap sUSTRY to USTRY or USDC, or sell USTRY for USDC.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted/50 p-1" aria-label="Direction">
          {(['wrap', 'unwrap'] as const).map((next) => (
            <button
              key={next}
              type="button"
              aria-pressed={mode === next}
              disabled={busy}
              onClick={() => {
                // Keep the stored choice in line with what the tab will show (see `wrapTarget`).
                if (!viaUsdc) {
                  setWrapTo('sustry');
                  setUnwrapFrom('sustry');
                  setReceiveOn('stellar');
                }
                reset({ mode: next, amount: '' });
              }}
              className={cn(
                'rounded-md px-2 py-1.5 text-xs font-medium transition',
                mode === next
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <span className="block">
                {product === 'ptyt'
                  ? next === 'wrap'
                    ? 'Deposit'
                    : m.matured
                      ? 'Redeem'
                      : 'Combine'
                  : next === 'wrap'
                    ? 'Wrap'
                    : 'Unwrap'}
              </span>
              <span className={cn('block text-[10px] opacity-70', compact && 'hidden')}>
                {product === 'ptyt'
                  ? next === 'wrap'
                    ? 'USDC / USTRY → PT + YT'
                    : `${m.matured ? 'PT' : 'PT + YT'} → USDC / USTRY`
                  : next === 'wrap'
                    ? 'USDC / USTRY → sUSTRY / USTRY'
                    : 'sUSTRY / USTRY → USDC / USTRY'}
              </span>
            </button>
          ))}
        </div>
        {/* Only a choice when the network offers more than one USDC; today both offer one. */}
        {viaUsdc && !crossIn && !crossOut && CONVERSION.usdc.length > 1 && (
          <IssuerSelect
            label="USDC issuer"
            value={issuer}
            disabled={busy}
            onChange={(value) => reset({ issuer: value })}
          >
            {CONVERSION.usdc.map((u) => (
              <option key={u.issuer} value={u.issuer}>
                {u.label}
              </option>
            ))}
          </IssuerSelect>
        )}
        {crossIn ? (
          <UstryCrossChainIn
            chainId={payFrom as number}
            product={product}
            compact={compact}
            picker={
              <UstryChainPicker
                label="Pay with"
                direction="in"
                crossChain={crossInOffered}
                value={payFrom as number}
                disabled={busy}
                balances={{ usdc: usdcBalance, ustry: ustryBalance }}
                onChange={pickPayChoice}
              />
            }
            onSettled={() => {
              void m.refresh();
              void refreshBalance();
            }}
            onRecorded={m.record}
          />
        ) : (
          <>
        <AmountField
          label="You pay"
          token={entering ? assetLabel : positionLabel}
          tokenControl={
            entering ? (
              <UstryChainPicker
                label="Pay with"
                direction="in"
                crossChain={crossInOffered}
                value={asset}
                disabled={busy}
                balances={{ usdc: usdcBalance, ustry: ustryBalance }}
                onChange={pickPayChoice}
              />
            ) : product === 'receipt' ? (
              <AssetPicker<'sustry' | 'ustry'>
                label="Pay with"
                value={unwrapSource}
                disabled={busy}
                balances={{ sustry: m.data?.holding.receipt ?? null, ustry: ustryBalance }}
                options={UNWRAP_FROM}
                onChange={pickUnwrapFrom}
              />
            ) : undefined
          }
          value={amount}
          onChange={(value) => reset({ amount: value })}
          disabled={busy}
          balance={available === null ? '—' : units(available)}
          onMax={
            available !== null && available > 0n
              ? () => reset({ amount: units(available) })
              : undefined
          }
          invalid={overBalance || (amount !== '' && entered === 0n)}
        />
        <div className="flex items-center gap-3 py-0.5">
          <span className="rule-soft flex-1" aria-hidden="true" />
          <span className="grid size-7 shrink-0 place-items-center rounded-full border border-border bg-card text-subtle shadow-float-sm">
            <ArrowDown size={12} />
          </span>
          <span className="rule-soft flex-1" aria-hidden="true" />
        </div>
        {product === 'ptyt' && entering ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <AmountField
              label="You receive"
              token="PT"
              value={receiveValue}
              hint={compact ? undefined : 'USD face; redemption value can vary'}
              hintTone="brand"
              loading={quoting}
            />
            <AmountField
              label="You receive"
              token="YT"
              value={receiveValue}
              hint={compact ? undefined : 'Variable yield'}
              hintTone="ember"
              loading={quoting}
            />
          </div>
        ) : (
          <AmountField
            label="You receive"
            token={entering ? 'sUSTRY' : assetLabel}
            tokenControl={
              entering ? (
                <AssetPicker<'sustry' | 'ustry'>
                  label="Receive in"
                  value={wrapTarget}
                  disabled={busy}
                  balances={{ sustry: m.data?.holding.receipt ?? null, ustry: ustryBalance }}
                  options={WRAP_TO}
                  onChange={pickWrapTo}
                />
              ) : (
                <UstryChainPicker
                  label="Receive in"
                  direction="out"
                  crossChain={crossChain && unwrapSource === 'sustry'}
                  value={crossOut ? (receiveOn as number) : asset}
                  disabled={busy}
                  onChange={pickReceiveChoice}
                />
              )
            }
            value={receiveValue}
            hint={
              compact
                ? undefined
                : swapOnly
                ? quoting
                  ? 'Updating live quote…'
                  : 'Stellar DEX quote; no receipt, output can change until confirmed'
                : viaUsdc
                ? quoting
                  ? 'Updating live quote…'
                  : 'Live exchange quote; output can change until confirmed'
                : entering
                  ? 'One sUSTRY per USTRY, no swap'
                  : product === 'ptyt'
                    ? 'Paid by the series, no swap'
                    : 'One USTRY per sUSTRY, no swap'
            }
            hintTone="brand"
            loading={viaUsdc && quoting}
          />
        )}
        {crossOut ? (
          outRoute && (
            <FundRoute route={outRoute} progress={IDLE} preview={entered > 0n && !overBalance && quoteReady} />
          )
        ) : (
          <FundRoute
            route={route}
            progress={progress}
            preview={entered > 0n && (!viaUsdc || quoteReady)}
          />
        )}
        <div className="well space-y-1.5 rounded-lg p-3 text-[12.5px]">
          <div className="flex justify-between gap-2">
            <span className="text-muted-foreground">
              {crossOut ? 'Minimum swapped into USDC' : 'Minimum you receive'}
            </span>
            <span className="num text-right">{minimumText}</span>
          </div>
          {product === 'ptyt' && (
            <div className="flex justify-between gap-2">
              <span className="text-muted-foreground">USTRY NAV</span>
              <span className="num">
                {m.data ? `$${units(m.data.latest.price, 8)} / USTRY` : '—'}
              </span>
            </div>
          )}
          {viaUsdc ? (
            <>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">Swap slippage limit</span>
                <span>{SLIPPAGE_LABEL}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">Quote</span>
                <span>
                  {quoting
                    ? 'Updating…'
                    : quote
                      ? expired
                        ? 'Refreshing…'
                        : `${Math.ceil((quote.expires - now) / 1000)}s remaining`
                      : entered > 0n
                        ? 'Waiting for live quote'
                        : 'Enter an amount'}
                </span>
              </div>
            </>
          ) : compact ? null : (
            <div className="flex justify-between gap-2">
              <span className="text-muted-foreground">Swap</span>
              <span>None · straight to the series</span>
            </div>
          )}
        </div>
        {viaUsdc &&
          CONVERSION.network === 'testnet' &&
          entering &&
          !!m.address &&
          usdcBalance === 0n &&
          issuer === CONVERSION.usdc[0].issuer && (
            <div className="well space-y-2.5 rounded-lg p-3 text-[12.5px] leading-relaxed">
              <p>
                No {CONVERSION.usdc[0].short} in this wallet. Sandbox USTRY trades against
                Circle&apos;s test USDC, which{' '}
                <a
                  href="https://faucet.circle.com"
                  target="_blank"
                  rel="noreferrer"
                  className="font-medium text-brand-text underline"
                >
                  Circle&apos;s faucet
                </a>{' '}
                sends on Stellar Testnet.
                {missingLines ? ' Add the trustlines first so the faucet can pay this wallet.' : ''}
              </p>
              {!!missingLines && (
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full"
                  disabled={disabled}
                  onClick={() => void setupTrustlines()}
                >
                  {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Add USDC + USTRY trustlines
                </Button>
              )}
            </div>
          )}
        {!viaUsdc && entering && !!m.address && ustryBalance === 0n && (
          <div className="well flex flex-col gap-2 rounded-lg p-3 text-[12.5px] leading-relaxed sm:flex-row sm:items-center sm:justify-between">
            <p>
              No USTRY in this wallet yet. Pay with USDC, or buy USTRY on{' '}
              <Link to="/markets" className="underline">
                Markets
              </Link>
              .
            </p>
            <Button
              variant="outline"
              size="sm"
              className="shrink-0"
              disabled={busy}
              onClick={() => reset({ asset: 'usdc' })}
            >
              Pay with USDC
            </Button>
          </div>
        )}
        {awaitFinal && (
          <div
            role="status"
            data-testid="ustry-exit-awaiting-finalization"
            className="well space-y-1 rounded-lg border border-ember/25 p-3 text-[12.5px] leading-relaxed"
          >
            <p className="font-medium text-foreground">Awaiting finalization</p>
            <p className="text-muted-foreground">
              PT redeems once the series is finalized. One action does it all
              {m.data && finalizeSignatures(m.data, m.graceEnd) > 1 ? ': read the latest NAV, finalize the series, then redeem' : ': finalize the series, then redeem'}
              . That is {exitSignatures} wallet signature{exitSignatures === 1 ? '' : 's'}
              {viaUsdc ? ', including the USDC swap' : ''}.
            </p>
            {!canFinalize && <p className="text-ember-text">{finalizeBlockedReason(m.graceEnd)}</p>}
            {crossOut && (
              <p className="text-ember-text">
                Sending to another chain needs the series finalized first: use Finalize on this page, or
                pick Stellar under Receive in to finalize and redeem in one action.
              </p>
            )}
          </div>
        )}
        {crossOut && (
          <p data-testid="ustry-crosschain-out-note" className="text-xs leading-relaxed text-muted-foreground">
            The USDC is sent to your own wallet on another chain through Circle, less Circle&apos;s fee.
            You see the exact amounts before you confirm.
          </p>
        )}
        {viaUsdc && !entering && quoteReady && quote?.navStaleSecs !== undefined && (
          <p
            role="status"
            data-testid="ustry-stale-nav-note"
            className="text-xs leading-relaxed text-muted-foreground"
          >
            {staleNavNote(quote.navStaleSecs)}
          </p>
        )}
        {capExceeded && (
          <p className="text-xs text-danger-text">
            This amount exceeds the series&apos; USTRY deposit cap.
          </p>
        )}
        {faceTooSmall && (
          <p className="text-xs text-danger-text">
            The PT and YT output is too small. Increase the amount.
          </p>
        )}
        {overBalance && (
          <p className="text-xs text-danger-text">
            Insufficient {entering ? assetLabel : swapOnly ? 'USTRY' : positionLabel} balance.
          </p>
        )}
        {error && (
          <div
            role="alert"
            className="space-y-2 rounded-lg border border-danger/25 bg-danger/8 p-3 text-xs text-danger-text"
          >
            <p>{error}</p>
            {offerDirect && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 border-danger/30 text-xs text-danger-text hover:bg-danger/10"
                onClick={() => reset({ asset: 'ustry' })}
              >
                {entering ? 'Pay with USTRY instead' : 'Receive USTRY instead, no swap'}
              </Button>
            )}
          </div>
        )}
        {actionError && (
          <p
            role="alert"
            className="rounded-lg border border-danger/25 bg-danger/8 p-3 text-xs text-danger-text"
          >
            {actionError}
          </p>
        )}
        {!m.address ? (
          <Button className={buttonClass} onClick={m.openWalletPicker}>
            <Wallet className="mr-2 h-4 w-4" aria-hidden />
            Connect Wallet
          </Button>
        ) : crossOut ? (
          <UstryCrossChainOut
            chainId={receiveOn as number}
            product={product}
            amount={entered > 0n && !overBalance ? entered : 0n}
            matured={m.matured}
            disabled={
              busy ||
              m.busy ||
              !m.onCorrectNetwork ||
              m.loading ||
              entered <= 0n ||
              overBalance ||
              m.frozen ||
              exitBlocked ||
              awaitFinal ||
              (product === 'ptyt' && factor <= 0n)
            }
            onStarted={() => reset({ amount: '' })}
            onSettled={() => {
              void m.refresh();
              void refreshBalance();
            }}
          />
        ) : (
          <Button
            className={buttonClass}
            disabled={
              disabled ||
              entered <= 0n ||
              (viaUsdc && !quoteReady) ||
              overBalance ||
              capExceeded ||
              faceTooSmall ||
              (m.frozen && !swapOnly) ||
              (entering && !swapOnly && m.entryBlocked) ||
              exitBlocked ||
              (awaitFinal && !canFinalize) ||
              (product === 'ptyt' && factor <= 0n)
            }
            onClick={() => void submit()}
          >
            {(busy || quoting) && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {label}
          </Button>
        )}
        <p className={cn('text-xs leading-relaxed text-muted-foreground', compact && 'hidden')}>
          {crossOut
            ? `On Stellar you sign the ${product === 'ptyt' ? (m.matured ? 'redemption' : 'combine') : 'unwrap'}, the DEX swap into USDC, and the approve and send; then once on the other chain to receive.`
            : swapOnly
            ? 'One wallet confirmation: the Stellar DEX swap. The series is not involved.'
            : viaUsdc
            ? `Two wallet confirmations: the DEX swap and the series ${entering ? 'deposit' : 'payout'}. If the second one fails, the USTRY stays in your wallet${entering ? ' and you can pay with USTRY to finish without swapping again' : ''}.`
            : 'One wallet confirmation, straight to the series.'}{' '}
          {CONVERSION.feeAssetLabel === 'XLM' ? 'XLM' : 'Test XLM'} is needed for fees.
        </p>
          </>
        )}
        {/* Deposits from, and exits to, other chains: in progress, paused, or just finished. */}
        <JourneyList target={product === 'ptyt' ? 'ustryMint' : 'ustryWrap'} />
        <WithdrawList source={product === 'ptyt' ? 'ustryCombine' : 'ustryUnwrap'} />
      </CardContent>
    </Card>
  );
}
