import { useCallback, useEffect, useRef, useState } from 'react';
import { readUstryMarket, type UstryMarketSnapshot } from '@/lib/ustry-market';
import type { UstryDashboardModel } from './useUstryDashboard';

const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Could not read the market.');

/** PT/USTRY market snapshot, re-read whenever the dashboard refreshes (including after every
 *  signed action, which refreshes the dashboard). */
export function useUstryMarket(m: UstryDashboardModel) {
  const [data, setData] = useState<UstryMarketSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const id = ++request.current;
    try {
      const next = await readUstryMarket(m.activeSeries, m.address);
      if (id === request.current) {
        setData(next);
        setError(null);
      }
    } catch (e) {
      if (id === request.current) setError(errorText(e));
    }
  }, [m.activeSeries, m.address]);
  const tick = m.data?.readAt;
  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void refresh();
    });
    return () => {
      active = false;
    };
  }, [refresh, tick]);
  return { data, error, refresh };
}
export type UstryMarketModel = ReturnType<typeof useUstryMarket>;
