import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { CheckCircle2, Loader2, XCircle, ExternalLink, Share2 } from 'lucide-react';

import { useShareCard } from '@/context/ShareCardContext';
import { explorerTx } from '@/lib/config';
import { onArchivedState } from '@/lib/restore';
import type { ShareCard } from '@/lib/shareCard';
import { cn } from '@/lib/utils';

type ToastKind = 'success' | 'error' | 'pending';

type Toast = {
  id: number;
  kind: ToastKind;
  title: string;
  message?: string;
  /** Optional tx hash → renders an explorer link. */
  hash?: string;
  /** Optional share card → a success toast offers to post it. */
  share?: ShareCard;
};

type ToastContextValue = {
  push: (t: Omit<Toast, 'id'>) => number;
  update: (id: number, patch: Partial<Omit<Toast, 'id'>>) => void;
  dismiss: (id: number) => void;
};

const ToastContext = createContext<ToastContextValue | undefined>(undefined);

let nextId = 1;

export const ToastProvider = ({ children }: { children: ReactNode }) => {
  const [toasts, setToasts] = useState<Toast[]>([]);

  const dismiss = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // How long a terminal toast lingers before auto-dismissing. Success stays longer
  // so the confirmation is clearly seen and the explorer link is clickable; errors
  // clear sooner. A success carrying a share card stays longest: it is the only place
  // that card is offered, and nine seconds is not long to notice a second button.
  const lifespan = (kind: ToastKind, sharing = false) =>
    kind === 'success' ? (sharing ? 20_000 : 9000) : 6000;

  const push = useCallback(
    (t: Omit<Toast, 'id'>) => {
      const id = nextId++;
      setToasts((prev) => [...prev, { ...t, id }]);
      // Auto-dismiss terminal toasts; pending ones stay until updated/dismissed.
      if (t.kind !== 'pending') {
        setTimeout(() => dismiss(id), lifespan(t.kind, !!t.share));
      }
      return id;
    },
    [dismiss],
  );

  const update = useCallback(
    (id: number, patch: Partial<Omit<Toast, 'id'>>) => {
      setToasts((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
      if (patch.kind && patch.kind !== 'pending') {
        setTimeout(() => dismiss(id), lifespan(patch.kind, !!patch.share));
      }
    },
    [dismiss],
  );

  const value = useMemo(() => ({ push, update, dismiss }), [push, update, dismiss]);

  // Expired (archived) contract data: explain the extra wallet prompt or the higher fee. The
  // transaction flows emit these from `soroban.ts` and `cctp.ts`; see `lib/restore.ts`.
  useEffect(() => {
    let restoreToast: number | null = null;
    return onArchivedState((event) => {
      if (event.kind === 'auto') {
        const id = push({
          kind: 'pending',
          title: 'This transaction also restores expired data',
          message: `${event.entries} expired contract ${event.entries === 1 ? 'entry is' : 'entries are'} brought back in the same transaction, so the network fee shown in your wallet is higher than usual.`,
        });
        setTimeout(() => dismiss(id), 15_000);
      } else if (event.kind === 'restore-start') {
        restoreToast = push({
          kind: 'pending',
          title: 'Restoring expired data first',
          message: 'Approve the restore in your wallet. Your original transaction follows right after.',
        });
      } else if (restoreToast !== null) {
        const id = restoreToast;
        restoreToast = null;
        if (event.kind === 'restore-done') dismiss(id);
        else update(id, { kind: 'error', title: 'Restore did not complete', message: event.message });
      }
    });
  }, [push, update, dismiss]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-[22rem] max-w-[calc(100vw-2rem)] flex-col gap-2">
        {toasts.map((t) => (
          <ToastCard key={t.id} toast={t} onClose={() => dismiss(t.id)} />
        ))}
      </div>
    </ToastContext.Provider>
  );
};

const ICONS: Record<ToastKind, ReactNode> = {
  success: <CheckCircle2 size={18} className="text-brand-text" />,
  error: <XCircle size={18} className="text-danger-text" />,
  pending: <Loader2 size={18} className="animate-spin text-brand-text" />,
};

/**
 * Prominent success card. A confirmed transaction is the moment that matters, so
 * it gets a larger, celebratory treatment — an animated check ring, a bold
 * "Transaction successful" headline, and a full-width "View transaction" button —
 * rather than the small inline notice used for pending/error states.
 */
const SuccessCard = ({ toast, onClose }: { toast: Toast; onClose: () => void }) => {
  const { share } = useShareCard();
  const card = toast.share;
  return (
    <div
      className={cn(
        'panel pointer-events-auto relative overflow-hidden rounded-2xl border-brand/40 p-5 text-card-foreground shadow-lift',
        'animate-in slide-in-from-right-4 fade-in zoom-in-95 duration-300',
      )}
    >
      {/* Soft success glow */}
      <div className="pointer-events-none absolute inset-x-0 top-0 h-24 bg-gradient-to-b from-brand/15 to-transparent" />

      <button
        type="button"
        onClick={onClose}
        className="absolute right-3 top-3 text-muted-foreground transition-colors hover:text-foreground"
        aria-label="Dismiss"
      >
        <XCircle size={17} />
      </button>

      <div className="relative flex flex-col items-center text-center">
        <div className="mb-3 flex h-14 w-14 items-center justify-center rounded-full bg-brand/15 ring-4 ring-brand/10">
          <CheckCircle2 size={30} className="animate-in zoom-in-50 duration-500 text-brand-text" />
        </div>
        <p className="font-display text-[16px] font-medium tracking-[-0.02em]">Transaction successful</p>
        <p className="mt-1 text-[13px] font-medium text-brand-text">{toast.title}</p>
        {toast.message && (
          <p className="mt-1 break-words text-xs text-muted-foreground">{toast.message}</p>
        )}
        {card && (
          <button
            type="button"
            onClick={() => {
              share(card);
              onClose();
            }}
            className="cta-glow mt-4 inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-[13.5px] font-medium text-primary-foreground transition-all duration-200 ease-vault hover:-translate-y-px hover:brightness-[1.06]"
          >
            <Share2 size={14} /> Share this
          </button>
        )}
        {toast.hash && (
          <a
            href={explorerTx(toast.hash)}
            target="_blank"
            rel="noreferrer"
            className={cn(
              'inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-brand/30 bg-brand/10 px-4 py-2 text-[13.5px] font-medium text-brand-text transition-colors duration-200 hover:bg-brand/20',
              card ? 'mt-2' : 'mt-4',
            )}
          >
            View transaction <ExternalLink size={13} />
          </a>
        )}
      </div>
    </div>
  );
};

const ToastCard = ({ toast, onClose }: { toast: Toast; onClose: () => void }) => {
  if (toast.kind === 'success') return <SuccessCard toast={toast} onClose={onClose} />;

  return (
    <div
      className={cn(
        'panel pointer-events-auto flex items-start gap-3 rounded-xl p-3.5 text-card-foreground shadow-lift',
        'animate-in slide-in-from-right-4 fade-in duration-200',
      )}
    >
      <div className="mt-0.5 shrink-0">{ICONS[toast.kind]}</div>
      <div className="min-w-0 flex-1">
        <p className="text-[13.5px] font-medium">{toast.title}</p>
        {toast.message && (
          <p className="mt-0.5 break-words text-xs text-muted-foreground">{toast.message}</p>
        )}
      </div>
      <button
        type="button"
        onClick={onClose}
        className="shrink-0 text-muted-foreground transition-colors hover:text-foreground"
        aria-label="Dismiss"
      >
        <XCircle size={15} />
      </button>
    </div>
  );
};

export const useToast = (): ToastContextValue => {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast must be used within a <ToastProvider>.');
  }
  return ctx;
};
