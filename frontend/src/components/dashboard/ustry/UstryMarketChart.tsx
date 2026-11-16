import { useEffect, useState } from 'react';
import { MarketChartView } from '../sections/MarketChart';
import { getMarketHistory, type MarketHistory } from '@/lib/marketHistory';
import { formatAmount } from '@/lib/soroban';
import { feePct, ustryToFace } from '@/lib/ustry-market';
import type { UstryDashboardModel } from './useUstryDashboard';
import type { UstryMarketModel } from './useUstryMarket';

/**
 * The Blend Markets chart, fed from a USTRY series' PT/USTRY market. PT price is in dollars of face
 * at the series' high-water NAV; executed swap prices are converted from USTRY to face at the
 * series' current factor so they share the axis with the pool's own `pt_price` reads. (The factor
 * moves by the NAV growth between a trade and now — about 0.01% a day — so that backfill is a close
 * approximation; every live sample is the contract's own figure.)
 */
export default function UstryMarketChart({
  model: m,
  market,
}: {
  model: UstryDashboardModel;
  market: UstryMarketModel;
}) {
  const d = market.data;
  const factor = m.data?.state.factor ?? 0n;
  const [history, setHistory] = useState<MarketHistory | null>(null);
  const [loading, setLoading] = useState(true);
  const tick = d?.readAt;
  const contract = d?.market;
  const ptPrice = d?.ptPrice;
  const impliedApy = d?.impliedApy;

  useEffect(() => {
    if (!contract || factor <= 0n) return;
    let cancelled = false;
    getMarketHistory(
      Math.floor(Date.now() / 1000),
      ptPrice !== undefined && impliedApy !== undefined ? { ptPrice, impliedApy } : null,
      { contract, assetToFace: (amount) => ustryToFace(amount, factor) },
    )
      .then((h) => {
        if (!cancelled) {
          setHistory(h);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [contract, factor, tick, ptPrice, impliedApy]);

  const price = d ? Number(d.ptPrice) / 1e12 : 0;
  return (
    <MarketChartView
      // A failed series read leaves no factor to convert with: show the empty state, not a spinner.
      loading={loading && !history && !m.error}
      history={history}
      apyPct={d ? Number(d.impliedApy) / 1e10 : 0}
      ptPrice={price}
      tvlUsd={d ? Number(d.assetReserveUsd) / 1e7 + (Number(d.ptReserve) / 1e7) * price : 0}
      hasLiquidity={!!d && (d.ptReserve > 0n || d.assetReserve > 0n)}
      reserveHint={d ? `${formatAmount(d.ptReserve, 1)} PT · ${formatAmount(d.assetReserve, 1)} USTRY` : undefined}
      maturity={d?.expiry}
      // The fee scales with time left, so short-dated series need more than two decimals.
      feeHint={d ? `${feePct(d.lnFeeRoot, d.expiry).toFixed(3)}% fee` : undefined}
      priceUnit="USD"
    />
  );
}
