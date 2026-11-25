import { useCallback, useEffect, useState } from 'react';

import { DEFAULT_CCTP_ENVIRONMENT, type CctpStep, type TransferMode } from './cctp';
import type { NetworkKey } from './config';

/** Local, best-effort history for Circle CCTP burns initiated by this browser. */
const STORAGE_KEY = 'spield.cctp.transfers.v2';
const MAX_TRANSFERS = 25;

export type BridgeTransfer = {
  /** Source-chain CCTP burn transaction hash. */
  hash: string;
  sourceChainShort: string;
  sourceChainName: string;
  amount: string;
  recipient: string;
  environment: NetworkKey;
  mode: TransferMode;
  startedAt: number;
  updatedAt: number;
  status: Exclude<CctpStep, 'idle' | 'approving' | 'burning'>;
  stellarHash: string | null;
  error: string | null;
};

export type NewBridgeTransfer = Pick<
  BridgeTransfer,
  | 'hash'
  | 'sourceChainShort'
  | 'sourceChainName'
  | 'amount'
  | 'recipient'
  | 'environment'
  | 'mode'
  | 'startedAt'
  | 'status'
>;

const isBrowser = typeof window !== 'undefined';

/** Still in flight: its burn may still need receiving on Stellar. Never dropped to make room. */
const inFlight = (transfer: BridgeTransfer): boolean =>
  transfer.status === 'attesting' || transfer.status === 'forwarding';

/** Keep at most MAX_TRANSFERS, but never drop an in-flight transfer (only finished / failed ones). */
const trim = (transfers: BridgeTransfer[]): BridgeTransfer[] => {
  const open = transfers.filter(inFlight);
  if (transfers.length <= MAX_TRANSFERS) return transfers;
  let room = Math.max(0, MAX_TRANSFERS - open.length);
  return transfers.filter((transfer) => inFlight(transfer) || (room-- > 0));
};

const load = (): BridgeTransfer[] => {
  if (!isBrowser) return [];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return (parsed as BridgeTransfer[])
      .filter((transfer) =>
        typeof transfer.hash === 'string' && typeof transfer.status === 'string')
      .map((transfer) => ({
        ...transfer,
        environment: transfer.environment ?? DEFAULT_CCTP_ENVIRONMENT,
      }));
  } catch {
    return [];
  }
};

const save = (transfers: BridgeTransfer[]) => {
  if (!isBrowser) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(trim(transfers)));
  } catch {
    // History must never block a bridge if browser storage is unavailable.
  }
};

export const useBridgeHistory = () => {
  const [transfers, setTransfers] = useState<BridgeTransfer[]>(load);

  useEffect(() => save(transfers), [transfers]);

  const track = useCallback((transfer: NewBridgeTransfer) => {
    setTransfers((current) => {
      if (current.some((item) => item.hash === transfer.hash)) return current;
      return trim([{
        ...transfer,
        updatedAt: transfer.startedAt,
        stellarHash: null,
        error: null,
      }, ...current]);
    });
  }, []);

  const update = useCallback((
    hash: string,
    patch: Partial<Pick<BridgeTransfer, 'status' | 'stellarHash' | 'error' | 'amount' | 'recipient'>>,
  ) => {
    setTransfers((current) => current.map((transfer) =>
      transfer.hash === hash
        ? { ...transfer, ...patch, updatedAt: Date.now() }
        : transfer,
    ));
  }, []);

  const clear = useCallback((environment?: NetworkKey) => {
    // Transfers still in flight stay: clearing must never lose a burn that needs receiving.
    setTransfers((current) => current.filter((transfer) =>
      inFlight(transfer) || (environment !== undefined && transfer.environment !== environment)));
  }, []);

  return { transfers, track, update, clear };
};
