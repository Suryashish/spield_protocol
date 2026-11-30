import { useCallback, useEffect, useRef, useState } from 'react';
import { useSeries } from '@/context/SeriesContext';
import { useWallet } from '@/context/WalletContext';
import { useToast } from '@/context/ToastContext';
import { addr, i128, writeContract } from '@/lib/soroban';
import { CONVERSION, conversionBalance, swapAsset } from '@/lib/ustry-conversion';
import { assertRecipient } from '@/lib/ustry-transfer';
import {
  readUstry,
  ustryContracts,
  writeUstry,
  syncIfBehind,
  finalizeUstry,
  entitlement,
  ustryErrorFormatter,
  type UstrySnapshot,
} from '@/lib/ustry';
import { isShareCard, type ShareCard } from '@/lib/shareCard';
import { resolveShare, type ShareOffer } from '@/lib/useTxAction';
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : 'Could not complete the request.';
/**
 * One confirmed action, kept on this device. `card` is the share card the success toast offered,
 * stored whole so the Activity page can offer the same image later. USTRY has no event indexer
 * the way the Blend feed does, so the card cannot be rebuilt from chain; it is kept instead.
 */
export type UstryActivityItem = { hash: string; label: string; time: number; card?: ShareCard };
type Activity = UstryActivityItem;
export function useUstryDashboard() {
  const { activeSeries } = useSeries();
  const { address, onCorrectNetwork, openWalletPicker, connecting } = useWallet();
  const { push, update } = useToast();
  const c = ustryContracts(activeSeries);
  const [data, setData] = useState<UstrySnapshot | null>(null);
  // `primary` is the network's default USDC; `secondary` is the second testnet USDC asset, and
  // stays null on mainnet where only Circle USDC is offered.
  const [usdcBalances, setUsdcBalances] = useState<{
    address: string | null;
    primary: bigint | null;
    secondary: bigint | null;
  }>({
    address: null,
    primary: null,
    secondary: null,
  });
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [clock, setClock] = useState(() => Date.now());
  const [activity, setActivity] = useState<Activity[]>(() => {
    try {
      const saved = JSON.parse(
        localStorage.getItem(`spield.ustry.activity.${activeSeries.id}.${address ?? 'none'}`) ??
          '[]',
      );
      return Array.isArray(saved)
        ? saved
            .filter(
              (a) =>
                typeof a?.hash === 'string' &&
                /^[a-f0-9]{64}$/.test(a.hash) &&
                typeof a.label === 'string' &&
                typeof a.time === 'number',
            )
            // A card that does not parse is dropped, not the row: the row is still history.
            .map((a) => (a.card === undefined || isShareCard(a.card) ? a : { ...a, card: undefined }))
            .slice(0, 20)
        : [];
    } catch {
      return [];
    }
  });
  const request = useRef(0);
  const balanceRequest = useRef(0);
  const mounted = useRef(true);
  const activityKey = `spield.ustry.activity.${activeSeries.id}.${address ?? 'none'}`;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const refreshUsdc = useCallback(async () => {
    const id = ++balanceRequest.current;
    if (!address) {
      setUsdcBalances({ address: null, primary: null, secondary: null });
      return;
    }
    const [primary, secondary] = await Promise.allSettled(
      CONVERSION.usdc.slice(0, 2).map((u) => conversionBalance(address, swapAsset('USDC', u.issuer))),
    );
    if (mounted.current && id === balanceRequest.current)
      setUsdcBalances({
        address,
        primary: primary?.status === 'fulfilled' ? primary.value : null,
        secondary: secondary?.status === 'fulfilled' ? secondary.value : null,
      });
  }, [address]);
  const refresh = useCallback(async () => {
    const id = ++request.current;
    setLoading(true);
    void refreshUsdc();
    try {
      const next = await readUstry(activeSeries, address);
      if (mounted.current && id === request.current) {
        setData(next);
        setError(null);
      }
    } catch (e) {
      if (mounted.current && id === request.current) setError(errorText(e));
    } finally {
      if (mounted.current && id === request.current) setLoading(false);
    }
  }, [activeSeries, address, refreshUsdc]);
  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void refresh();
    });
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, 30_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [refresh]);
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const matured = clock / 1000 >= activeSeries.expiry;
  // v2 only: matured but nobody has finalized yet. PT-only holders cannot redeem until someone
  // does, and finalizing is permissionless, so the app offers it wherever people look for an exit.
  const awaitingFinalization = matured && data?.version === 2 && !data.state.finalized;
  // The earliest the series can finalize without a post-expiry NAV print: expiry + grace.
  const graceEnd = c.version === 2 && c.grace !== undefined ? activeSeries.expiry + c.grace : null;
  const stale =
    !!data &&
    (Number(data.latest.timestamp) > clock / 1000 + 30 ||
      clock / 1000 - Number(data.latest.timestamp) > c.maxAge);
  const priceUnsafe = !data || !!error || !!data.syncError || (stale && !data.state.finalized);
  // Clawback policy A (fail-closed): when custody is below receipts + backing, the contract
  // refuses every USTRY payout and new entry until the shortfall is restored. PT/YT transfers
  // move no USTRY and stay open.
  const shortfall = data ? data.state.receipts + data.state.backing - data.custody : 0n;
  const frozen = shortfall > 0n;
  // `unsafe` gates exits (combine, claim, YT transfer). Series 1 reverts those on a stale NAV;
  // v2 never does, so only a failed read can block them there.
  const unsafe = data?.exitsNeedNav === false ? !data || !!error : priceUnsafe;
  // v2 asks the contract (`status().entry_open`); Series 1 keeps its client-side rule.
  const entryBlocked =
    data?.version === 2
      ? !!error || !data.entryOpen || matured || frozen
      : frozen ||
        priceUnsafe ||
        matured ||
        !!data?.paused ||
        (!!data && data.latest.price < data.state.high_water);
  const claimable = data ? entitlement(data.holding, data.state) : 0n;
  const walletReady = !!address && onCorrectNetwork;
  const record = (item: Activity) => {
    if (!mounted.current) return;
    setActivity((old) => {
      const next = [item, ...old].slice(0, 20);
      try {
        localStorage.setItem(activityKey, JSON.stringify(next));
      } catch {
        /* optional */
      }
      return next;
    });
  };
  /**
   * Runs a signed action with toasts, the activity log and a refresh. `share` is the card the
   * success toast offers and the Activity row keeps: a card, or a function of the confirmed
   * result for cards whose figures are only known once it lands. Resolving it can never fail
   * the action (see `resolveShare`).
   */
  async function run(
    label: string,
    fn: () => Promise<{ hash: string }>,
    share?: ShareOffer | ((result: { hash: string }) => ShareCard | null | Promise<ShareCard | null>),
  ) {
    if (!walletReady || busy) return false;
    setBusy(true);
    const id = push({ kind: 'pending', title: label, message: 'Confirm in your wallet…' });
    try {
      const result = await fn();
      const card = await resolveShare(
        typeof share === 'function' ? () => share(result) : share,
      );
      record({ hash: result.hash, label, time: Date.now(), card });
      update(id, {
        kind: 'success',
        title: label + ' confirmed',
        hash: result.hash,
        message: undefined,
        share: card,
      });
      if (mounted.current) {
        await refresh();
      }
      return true;
    } catch (e) {
      update(id, { kind: 'error', title: label + ' failed', message: errorText(e) });
      return false;
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  async function transact(
    label: string,
    method: string,
    amount?: bigint,
    minimum = 0n,
    share?: Parameters<typeof run>[2],
  ) {
    if (!address) return false;
    return run(label, () => writeUstry(activeSeries, address, method, amount, minimum), share);
  }
  async function transfer(
    token: 'receipt' | 'pt' | 'yt',
    recipient: string,
    amount: bigint,
    /** The user's explicit yes to a contract address that is not one of this series' own. */
    confirmedContract = false,
  ) {
    if (!address) return false;
    return run('Transfer ' + token, async () => {
      // Refuse the series' own contracts and unconfirmed contract addresses, even if a caller
      // skipped the form's checks: tokens sent there are lost for good.
      assertRecipient(recipient, c, address, confirmedContract);
      // A YT transfer settles both sides on the series' stored state. Fold any published NAV
      // first, or the yield the sender already earned moves to the recipient. Skipped when the
      // fold would not change the factor, so it never costs a second signature for nothing.
      if (token === 'yt') await syncIfBehind(activeSeries, address);
      return writeContract(
        address,
        c[token],
        'transfer',
        [addr(address), addr(recipient), i128(amount)],
        ustryErrorFormatter(c),
      );
    });
  }
  async function finalize() {
    if (!address) return false;
    // Folds the feed first when the series is behind, so a grace-period finalize never drops
    // unfolded yield (USTRY-ISSUES.md #1).
    return run('Finalize USTRY series', () => finalizeUstry(activeSeries, address));
  }
  async function onConverted(hash: string, card?: ShareCard) {
    record({ hash, label: 'USDC / USTRY conversion', time: Date.now(), card });
    await refresh();
  }
  return {
    activeSeries,
    c,
    address,
    onCorrectNetwork,
    openWalletPicker,
    connecting,
    data,
    usdcBalances,
    error,
    loading,
    busy,
    clock,
    matured,
    awaitingFinalization,
    graceEnd,
    stale,
    unsafe,
    frozen,
    shortfall,
    entryBlocked,
    claimable,
    activity,
    refresh,
    /** Runs any signed action with the dashboard's toasts, activity log and refresh. */
    run,
    /**
     * Adds a confirmed action to the activity log, with its share card. For flows that run their
     * own toasts (the cross-chain journeys) and so do not go through `run`.
     */
    record,
    transact,
    transfer,
    finalize,
    onConverted,
  };
}
export type UstryDashboardModel = ReturnType<typeof useUstryDashboard>;
