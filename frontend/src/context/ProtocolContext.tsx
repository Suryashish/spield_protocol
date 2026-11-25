import { getActiveSeriesId } from '@/lib/config';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';

import { useWallet } from '@/context/WalletContext';
import { useSeries } from '@/context/SeriesContext';
// ─────────────────────────────────────────────────────────────────────────────────────────────────
// SOURCED FROM v2 (the SR stack), 2026-08-25.
//
// Every read below used to come from `lib/{spield,vault,market,horizon}` — the v1 contracts. It now
// comes from `lib/v2adapters`, which reads the SR stack and returns the *same shapes*.
//
// That indirection is the whole migration. Twenty-odd components — every chart, stat tile, panel
// and feed — consume this context rather than talking to a contract, so swapping what fills it
// moves all of them at once and leaves their logic untouched. The types below are still v1's
// because they are the interface, not the implementation; where the two models genuinely differ
// (positions, trustlines, SR-vs-USDC units) `v2adapters` documents the mapping at each function.
//
// The v1 modules stay in the tree: `lib/spield.ts` and friends still address the live mainnet
// deployment, which exists and can be read even though nothing here points at it any more.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
import {
  getLpPosition,
  getMarketStats,
  getMaturity,
  getOwnerPositions,
  getOwnerReceipts,
  getPaused,
  getSolvency,
  getTrustlines,
  getVaultStats,
  getWalletBalances,
} from '@/lib/v2adapters';
import type { PositionValue, Solvency } from '@/lib/spield';
import type { Receipt, VaultStats } from '@/lib/vault';
import type { LpPosition, MarketStats } from '@/lib/market';
import type { TrustlineStatus } from '@/lib/horizon';

type Balances = { usdc: bigint; pt: bigint; yt: bigint };

type ProtocolContextValue = {
  /** The connected wallet's positions (those still holding PT or YT). */
  positions: PositionValue[];
  /** USDC / PT / YT balances for the connected wallet. */
  balances: Balances;
  /** Whether the connected wallet has the PT/YT trustlines needed to deposit. */
  trustlines: TrustlineStatus;
  /** True once `trustlines` holds a real answer for this wallet and series (false while the first
   *  read is in flight or has failed) — so "Enable PT" is never shown for a read not made yet. */
  trustlinesKnown: boolean;
  /** True once `receipts` holds a real answer for this wallet and series (same reason, for
   *  "No receipts yet"). */
  receiptsKnown: boolean;
  /** Protocol-wide solvency snapshot. */
  solvency: Solvency | null;
  /** PT maturity, unix seconds (protocol-wide). */
  maturity: number | null;
  /** Whether the protocol is paused. */
  paused: boolean;
  /** The Fixed-Rate Vault's health snapshot (null until deployed / on read failure). */
  vaultStats: VaultStats | null;
  /** The connected wallet's open fixed-rate receipts. */
  receipts: Receipt[];
  /** The Market (PT/USDC AMM) pool + curve snapshot (null until deployed / on read failure). */
  marketStats: MarketStats | null;
  /** The connected wallet's LP position in the market pool. */
  lpPosition: LpPosition | null;
  /** True while the first load is in flight. */
  loading: boolean;
  /** True while a background refresh is running. */
  refreshing: boolean;
  /** Last load error, if any. */
  error: string | null;
  /** Unix ms of the last *successful* full read, or null if none has succeeded yet. */
  lastUpdated: number | null;
  /** True when the most recent read failed — the displayed numbers may be out of date. */
  stale: boolean;
  /** Re-read everything from chain (call after a successful write). */
  refresh: () => Promise<void>;
  // Aggregates across the wallet's positions, base units.
  totalPrincipal: bigint;
  totalClaimable: bigint;
};

const EMPTY_BALANCES: Balances = { usdc: 0n, pt: 0n, yt: 0n };
const EMPTY_TRUSTLINES: TrustlineStatus = { pt: false, yt: false, ready: false };

const ProtocolContext = createContext<ProtocolContextValue | undefined>(undefined);

export const ProtocolProvider = ({ children }: { children: ReactNode }) => {
  const { address, isConnected } = useWallet();
  const { activeSeriesId, activeSeries } = useSeries();

  const [positions, setPositions] = useState<PositionValue[]>([]);
  const [balances, setBalances] = useState<Balances>(EMPTY_BALANCES);
  const [trustlines, setTrustlines] = useState<TrustlineStatus>(EMPTY_TRUSTLINES);
  // Which wallet + series the trustline / receipt answers belong to (null = none read yet).
  const [trustlinesFor, setTrustlinesFor] = useState<string | null>(null);
  const [receiptsFor, setReceiptsFor] = useState<string | null>(null);
  const [solvency, setSolvency] = useState<Solvency | null>(null);
  const [maturity, setMaturity] = useState<number | null>(null);
  const [paused, setPaused] = useState(false);
  const [vaultStats, setVaultStats] = useState<VaultStats | null>(null);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [marketStats, setMarketStats] = useState<MarketStats | null>(null);
  const [lpPosition, setLpPosition] = useState<LpPosition | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);

  // Track the latest request so a slow stale fetch can't clobber a newer one.
  const reqId = useRef(0);
  // React Strict Mode re-runs mount effects in development. Remembering the
  // account avoids starting a duplicate full on-chain scan for the same mount.
  const initialLoadKey = useRef<string | null>(null);
  // Whether the wallet state on screen is the last *good* answer rather than a current one. It
  // outlives the load that set it: the background poll skips wallet reads, so without this a poll
  // would clear the error and leave, say, an empty receipt list from a failed first load looking
  // like a real "No receipts yet". While it is set, the poll re-reads the wallet so it recovers.
  const walletStale = useRef(false);

  const load = useCallback(
    async (isInitial: boolean, includeWallet = true) => {
      const id = ++reqId.current;
      if (getActiveSeriesId() !== activeSeriesId) return;
      if (activeSeries.source !== 'blend') {
        setPositions([]); setBalances(EMPTY_BALANCES); setSolvency(null); setMaturity(null);
        setPaused(false); setVaultStats(null); setReceipts([]); setMarketStats(null); setLpPosition(null);
        setLastUpdated(null); setError(null); setLoading(false); setRefreshing(false);
        return;
      }
      if (isInitial) setLoading(true);
      else setRefreshing(true);
      // `error` is settled when this load finishes, not cleared here: clearing it up front made the
      // stale banner blink off for the length of every background poll.
      try {
        // Protocol-wide reads always run; wallet-specific reads only when connected.
        //
        // The read helpers resolve a real answer (including "nothing here") and THROW when they
        // could not ask the chain. A throw keeps the previous value, exactly like the wallet reads
        // below: resolving `null`/`false` here used to blank the solvency card, the pool and the
        // vault, and report "not paused", on every throttled refresh.
        const [solvR, matR, pausedR, vStatsR, mStatsR] = await Promise.allSettled([
          getSolvency(),
          getMaturity(),
          getPaused(),
          getVaultStats(),
          getMarketStats(),
        ]);
        const protocolReadFailed = [solvR, matR, pausedR, vStatsR, mStatsR].some(
          (r) => r.status === 'rejected',
        );

        if (id !== reqId.current || getActiveSeriesId() !== activeSeriesId) return;

        // Wallet-specific reads. Each can fail independently; a failed read must
        // PRESERVE the previous value, not blank it — otherwise a transient RPC
        // error wipes the user's positions to an empty "No open positions" state.
        // `undefined` = this read failed → keep prior state; a value (incl. `[]`)
        // = a real answer → apply it. `anyWalletReadFailed` flags the result stale.
        let nextPositions: PositionValue[] | undefined;
        let nextBalances: Balances | undefined;
        let nextTrustlines: TrustlineStatus | undefined;
        let nextReceipts: Receipt[] | undefined;
        let nextLp: LpPosition | null | undefined;
        let anyWalletReadFailed = false;
        const readWallet = includeWallet || walletStale.current;
        if (isConnected && address && readWallet) {
          const [posR, balR, tlR, rcptR, lpR] = await Promise.allSettled([
            getOwnerPositions(address),
            getWalletBalances(address),
            getTrustlines(address),
            getOwnerReceipts(address),
            getLpPosition(address),
          ]);
          if (posR.status === 'fulfilled') nextPositions = posR.value;
          else anyWalletReadFailed = true;
          if (balR.status === 'fulfilled') nextBalances = balR.value;
          else anyWalletReadFailed = true;
          if (tlR.status === 'fulfilled') nextTrustlines = tlR.value;
          else anyWalletReadFailed = true;
          if (rcptR.status === 'fulfilled') nextReceipts = rcptR.value;
          else anyWalletReadFailed = true;
          if (lpR.status === 'fulfilled') nextLp = lpR.value;
          else anyWalletReadFailed = true;
        } else if (!isConnected) {
          // Disconnected: reset wallet state to empty.
          nextPositions = [];
          nextBalances = EMPTY_BALANCES;
          nextTrustlines = EMPTY_TRUSTLINES;
          nextReceipts = [];
          nextLp = null;
        }

        if (id !== reqId.current) return; // a newer load superseded us
        // Only overwrite state when the read actually succeeded.
        if (solvR.status === 'fulfilled') setSolvency(solvR.value);
        if (matR.status === 'fulfilled') setMaturity(matR.value);
        if (pausedR.status === 'fulfilled') setPaused(pausedR.value);
        if (vStatsR.status === 'fulfilled') setVaultStats(vStatsR.value);
        if (mStatsR.status === 'fulfilled') setMarketStats(mStatsR.value);
        if (nextPositions !== undefined) setPositions(nextPositions);
        if (nextBalances !== undefined) setBalances(nextBalances);
        const answerKey = isConnected && address ? `${activeSeriesId}:${address}` : null;
        if (nextTrustlines !== undefined) {
          setTrustlines(nextTrustlines);
          setTrustlinesFor(answerKey);
        }
        if (nextReceipts !== undefined) {
          setReceipts(nextReceipts);
          setReceiptsFor(answerKey);
        }
        if (nextLp !== undefined) setLpPosition(nextLp);
        // A load that read the wallet settles its staleness; one that skipped it leaves it as is.
        if (!isConnected) walletStale.current = false;
        else if (isConnected && address && readWallet) walletStale.current = anyWalletReadFailed;
        if (walletStale.current) {
          setError('Some wallet data failed to load; showing the last known values.');
        } else if (protocolReadFailed) {
          setError('Some protocol data failed to load; showing the last known values.');
        } else {
          setError(null);
        }
        // Not after a failed protocol read: the charts sample on this stamp, and they must not
        // record the previous load's numbers as a fresh point. (Wallet staleness is carried by
        // `error`/`stale` above; the protocol numbers on screen are current either way.)
        if (!protocolReadFailed) setLastUpdated(Date.now());
      } catch (err) {
        if (id === reqId.current) {
          setError(err instanceof Error ? err.message : 'Failed to read protocol state.');
        }
      } finally {
        if (id === reqId.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [address, isConnected, activeSeriesId, activeSeries.source],
  );

  // Initial load + reload whenever the connected account or active series changes.
  useEffect(() => {
    const key = `${isConnected && address ? address : '__disconnected__'}:${activeSeriesId}`;
    if (initialLoadKey.current === key) return;
    initialLoadKey.current = key;
    // Clear previous series state so old values don't flicker
    walletStale.current = false;
    setError(null);
    setPositions([]);
    setReceipts([]);
    setVaultStats(null);
    setMarketStats(null);
    setLpPosition(null);
    void load(true, true);
  }, [address, isConnected, activeSeriesId, load]);

  // Explicit/user-initiated refreshes (including post-transaction refreshes)
  // include wallet details. The background poll below deliberately does not:
  // owner-position and receipt scans are the expensive reads in this app.
  const refresh = useCallback(() => load(false, true), [load]);

  // Poll chain state in the background so yield, solvency, pool, and receipt numbers stay
  // live without the user clicking Refresh or doing a transaction. We skip the tick while the
  // tab is hidden (no point hammering the RPC for a screen nobody's looking at) and fire an
  // immediate catch-up refresh when it becomes visible again so a returning user sees fresh
  // data right away rather than waiting out the next interval.
  useEffect(() => {
    const POLL_MS = 30_000;
    const tick = () => {
      if (document.visibilityState === 'visible') void load(false, false);
    };
    const timer = setInterval(tick, POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load(false, false);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  const { totalPrincipal, totalClaimable } = useMemo(() => {
    return positions.reduce(
      (acc, p) => ({
        totalPrincipal: acc.totalPrincipal + p.principal,
        totalClaimable: acc.totalClaimable + p.claimableYield,
      }),
      { totalPrincipal: 0n, totalClaimable: 0n },
    );
  }, [positions]);

  const value = useMemo<ProtocolContextValue>(
    () => ({
      positions,
      balances,
      trustlines,
      trustlinesKnown: !!address && trustlinesFor === `${activeSeriesId}:${address}`,
      receiptsKnown: !!address && receiptsFor === `${activeSeriesId}:${address}`,
      solvency,
      maturity,
      paused,
      vaultStats,
      receipts,
      marketStats,
      lpPosition,
      loading,
      refreshing,
      error,
      lastUpdated,
      stale: error !== null,
      refresh,
      totalPrincipal,
      totalClaimable,
    }),
    [
      positions,
      balances,
      trustlines,
      trustlinesFor,
      receiptsFor,
      address,
      activeSeriesId,
      solvency,
      maturity,
      paused,
      vaultStats,
      receipts,
      marketStats,
      lpPosition,
      loading,
      refreshing,
      error,
      lastUpdated,
      refresh,
      totalPrincipal,
      totalClaimable,
    ],
  );

  return <ProtocolContext.Provider value={value}>{children}</ProtocolContext.Provider>;
};

export const useProtocol = (): ProtocolContextValue => {
  const ctx = useContext(ProtocolContext);
  if (!ctx) {
    throw new Error('useProtocol must be used within a <ProtocolProvider>.');
  }
  return ctx;
};
