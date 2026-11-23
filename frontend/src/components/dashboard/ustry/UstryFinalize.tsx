import { CalendarClock, Loader2, Wallet } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { finalizeBlockedReason, finalizeSignatures } from '@/lib/ustry';
import type { UstryDashboardModel } from './useUstryDashboard';

/**
 * A matured USTRY v2 series stays open until someone finalizes it, and PT-only holders cannot redeem
 * before that. Finalizing is permissionless, so this card sits where people look for their exit
 * (Deposit and Yield), not only on the Solvency page. It shows nothing once the series is final.
 */
export default function UstryFinalize({
  model: m,
  className,
}: {
  model: UstryDashboardModel;
  className?: string;
}) {
  const d = m.data;
  if (!m.awaitingFinalization || !d) return null;
  const signatures = finalizeSignatures(d, m.graceEnd);
  const possible = d.finalizable;
  const disabled = !!m.address && (!m.onCorrectNetwork || m.busy || m.loading || !!m.error || !possible);
  return (
    <div
      role="status"
      data-testid="ustry-finalize"
      className={cn('well space-y-3 rounded-xl border border-ember/25 p-4 text-[13px] leading-relaxed', className)}
    >
      <div className="flex items-start gap-2.5">
        <CalendarClock size={16} className="mt-0.5 shrink-0 text-ember-text" aria-hidden />
        <div className="space-y-1">
          <p className="font-medium text-foreground">Awaiting finalization</p>
          <p className="text-muted-foreground">
            This series has matured. PT redeems for its USTRY once the series is finalized, and
            anyone can finalize it. Your unclaimed yield stays claimable.
          </p>
          {!possible && <p className="text-ember-text">{finalizeBlockedReason(m.graceEnd)}</p>}
        </div>
      </div>
      <Button
        className="w-full"
        disabled={disabled}
        onClick={() => (!m.address ? m.openWalletPicker() : void m.finalize())}
      >
        {!m.address ? (
          <Wallet className="mr-2 h-4 w-4" aria-hidden />
        ) : m.busy ? (
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        ) : null}
        {!m.address
          ? 'Connect wallet'
          : !m.onCorrectNetwork
            ? 'Switch your wallet network'
            : signatures === 1
              ? 'Finalize series (1 signature)'
              : `Finalize series (${signatures} signatures)`}
      </Button>
      {possible && signatures > 1 && (
        <p className="text-xs text-muted-foreground">
          The first signature reads the latest NAV into the series, so no yield is dropped. The second
          finalizes it.
        </p>
      )}
    </div>
  );
}
