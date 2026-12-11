import { useEffect, useState } from 'react';

import { readContract } from '@/lib/soroban';
import type { SeriesConfig } from '@/lib/series';

/** The PT market a series trades on: the SR market for Blend, the PT/USTRY market for USTRY. */
export const seriesMarket = (s: SeriesConfig): string | undefined =>
  s.source === 'ustry' ? s.ustry?.market : s.contracts?.market;

const toBig = (v: unknown): bigint => (typeof v === 'bigint' ? v : BigInt(String(v ?? 0)));

/**
 * The fixed rate each series pays right now, in percent: its market's `implied_apy` (SCALAR_12),
 * the rate a PT bought now locks in to maturity. This is the same view the market panels read
 * for the active series; here it is read for every series given, so the series picker can show
 * the rate next to each name.
 *
 * Not the `fixedAprPct` in `series.ts`: that is a static launch number (3.0 for every Blend
 * series, 0 for USTRY), not what the market prices today.
 *
 * Re-read every `refreshMs`. A failed read (a throttled RPC, say) keeps the last good value, so an
 * option never flickers to blank; a series never read successfully is simply absent.
 */
export function useSeriesFixedRates(series: SeriesConfig[], refreshMs = 60_000): Record<string, number> {
  const [rates, setRates] = useState<Record<string, number>>({});
  const key = series.map((s) => `${s.id}:${seriesMarket(s) ?? ''}`).join('|');

  useEffect(() => {
    let alive = true;
    const load = async () => {
      const read = await Promise.all(
        series.map(async (s): Promise<[string, number] | null> => {
          const market = seriesMarket(s);
          if (!market) return null;
          try {
            const apy = toBig(await readContract<unknown>(market, 'implied_apy'));
            return [s.id, Number(apy) / 1e10];
          } catch {
            return null;
          }
        }),
      );
      if (!alive) return;
      const fresh = Object.fromEntries(read.filter((r): r is [string, number] => r !== null));
      if (Object.keys(fresh).length > 0) setRates((prev) => ({ ...prev, ...fresh }));
    };
    void load();
    const timer = setInterval(() => void load(), refreshMs);
    return () => {
      alive = false;
      clearInterval(timer);
    };
    // `key` captures every input that matters; `series` itself is a new array on most renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, refreshMs]);

  return rates;
}

/** "3.21% fixed", or null while the rate is unknown. */
export const formatFixedRate = (pct: number | undefined): string | null =>
  pct === undefined || !Number.isFinite(pct) ? null : `${pct.toFixed(2)}% fixed`;
