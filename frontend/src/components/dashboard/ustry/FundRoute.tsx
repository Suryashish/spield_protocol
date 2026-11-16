import { Fragment, type CSSProperties } from 'react';
import { ArrowLeftRight, Check, Landmark, Package, Repeat2, X, Zap } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { FundRoute as Route, RouteEdge, RouteNodeKind } from '@/lib/ustry-route';

/**
 * The "how your funds move" strip inside the USTRY deposit, SR Wrapper and PT/YT trade cards.
 *
 * Nodes are the assets the funds pass through; each connector is one wallet confirmation, with
 * the venue (Stellar DEX or the series contract) sitting on the line as a pill. A packet runs
 * along each connector: slowly while previewing, quickly on the step in flight. Finished
 * connectors fill in and their destination node gets a check, so a two-step USDC deposit shows
 * its own progress where the user is already looking.
 */
export type RouteProgress =
  | { state: 'idle' }
  | { state: 'running'; step: number }
  | { state: 'done' }
  | { state: 'failed'; step: number };

function Glyph({ kind }: { kind: RouteNodeKind }) {
  switch (kind) {
    case 'usdc':
      return <span className="font-display text-[15px] leading-none font-semibold">$</span>;
    case 'ustry':
      return <Landmark size={15} strokeWidth={2} />;
    case 'receipt':
      return <Package size={15} strokeWidth={2} />;
    case 'pt':
      return <span className="text-[10px] leading-none font-bold tracking-tight">PT</span>;
    case 'yt':
      return <span className="text-[10px] leading-none font-bold tracking-tight">YT</span>;
    case 'ptyt':
      return (
        <span className="flex items-center text-[9px] leading-none font-bold tracking-tight">
          <span className="text-brand-text">PT</span>
          <span className="mx-px text-subtle">·</span>
          <span className="text-ember-text">YT</span>
        </span>
      );
  }
}

const DISC: Record<RouteNodeKind, string> = {
  usdc: 'border-usdc/30 bg-usdc/10 text-usdc-text',
  ustry: 'border-brand/30 bg-brand/10 text-brand-text',
  receipt: 'border-brand/30 bg-brand/10 text-brand-text',
  pt: 'border-brand/30 bg-brand/10 text-brand-text',
  yt: 'border-ember/30 bg-ember/10 text-ember-text',
  ptyt: 'border-border bg-card text-foreground',
};

function Connector({
  edge,
  status,
  preview,
}: {
  edge: RouteEdge;
  status: 'pending' | 'active' | 'done' | 'failed';
  preview: boolean;
}) {
  const dex = edge.kind === 'dex';
  const running = status === 'active' || (status === 'pending' && preview);
  return (
    <li
      aria-hidden="true"
      className="relative mx-1 mt-[18px] h-[2px] min-w-12 flex-1 self-start"
      data-status={status}
    >
      <span className="absolute inset-0 rounded-full bg-border" />
      <span
        className={cn(
          'absolute inset-0 origin-left rounded-full transition-transform duration-500 ease-out',
          status === 'failed' ? 'bg-danger' : 'bg-brand',
          status === 'done' || status === 'failed' ? 'scale-x-100' : 'scale-x-0',
        )}
      />
      {running && (
        <span className="absolute inset-x-0 -inset-y-1 overflow-hidden">
          <span
            className={cn('route-run', dex ? 'text-usdc' : 'text-brand', status === 'pending' && 'opacity-70')}
            style={{ '--route-speed': status === 'active' ? '1.15s' : '2.6s' } as CSSProperties}
          />
        </span>
      )}
      <span
        className={cn(
          'absolute top-1/2 left-1/2 z-10 inline-flex -translate-x-1/2 -translate-y-1/2 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] leading-none font-medium whitespace-nowrap shadow-float-sm transition-colors duration-300',
          status === 'failed'
            ? 'border-danger/40 bg-card text-danger-text'
            : status === 'active'
              ? dex
                ? 'border-usdc/50 bg-card text-usdc-text'
                : 'border-brand/50 bg-card text-brand-text'
              : 'border-border bg-card text-muted-foreground',
        )}
      >
        {status === 'failed' ? (
          <X size={10} />
        ) : dex ? (
          <ArrowLeftRight size={10} />
        ) : edge.kind === 'market' ? (
          <Repeat2 size={10} />
        ) : (
          <Zap size={10} />
        )}
        <span className="hidden sm:inline">{edge.label}</span>
        <span className="sm:hidden">{edge.short}</span>
      </span>
    </li>
  );
}

export default function FundRoute({
  route,
  progress,
  preview,
}: {
  route: Route;
  progress: RouteProgress;
  /** Animate the packets at preview speed (an amount is entered and nothing is running). */
  preview: boolean;
}) {
  const steps = route.edges.length;
  const edgeStatus = (i: number) =>
    progress.state === 'done'
      ? 'done'
      : progress.state === 'running'
        ? i < progress.step
          ? 'done'
          : i === progress.step
            ? 'active'
            : 'pending'
        : progress.state === 'failed'
          ? i < progress.step
            ? 'done'
            : i === progress.step
              ? 'failed'
              : 'pending'
          : 'pending';
  // A node is reached once the edge into it has finished; the first node is where funds start.
  const reached = (i: number) => i > 0 && edgeStatus(i - 1) === 'done';
  const target = (i: number) => i > 0 && edgeStatus(i - 1) === 'active';
  const busy = progress.state === 'running';
  const status =
    progress.state === 'running'
      ? `Step ${progress.step + 1} of ${steps}: ${route.edges[progress.step].doing}…`
      : progress.state === 'done'
        ? `Done. ${route.nodes.at(-1)!.label} is in your wallet.`
        : progress.state === 'failed'
          ? `Stopped at step ${progress.step + 1} of ${steps}. Details below.`
          : null;
  return (
    <div
      className="well rounded-lg px-3 pt-2.5 pb-3"
      data-testid="fund-route"
      data-progress={progress.state}
      data-step={progress.state === 'running' || progress.state === 'failed' ? progress.step : undefined}
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <span className="eyebrow">How your funds move</span>
        <span
          className={cn(
            'eyebrow rounded-full px-1.5 py-0.5',
            steps === 1 ? 'bg-brand/10 text-brand-text' : 'text-subtle',
          )}
        >
          {steps === 1 ? 'Direct · 1 signature' : `${steps} signatures`}
        </span>
      </div>
      <ol className="flex items-start justify-center" aria-label="Route of your funds">
        {route.nodes.map((node, i) => (
          <Fragment key={`${node.kind}-${i}`}>
            <li className="flex w-[60px] shrink-0 flex-col items-center gap-1.5 text-center">
              <span
                className={cn(
                  'relative grid size-9 place-items-center rounded-full border transition-[opacity,box-shadow] duration-300',
                  DISC[node.kind],
                  busy && i > 0 && !reached(i) && !target(i) && 'opacity-55',
                  target(i) && 'animate-pulse ring-2 ring-brand/25',
                )}
              >
                <Glyph kind={node.kind} />
                {reached(i) && (
                  <span className="absolute -right-0.5 -bottom-0.5 grid size-3.5 place-items-center rounded-full bg-brand text-white ring-2 ring-sunken">
                    <Check size={9} strokeWidth={3} />
                  </span>
                )}
              </span>
              <span className="text-[11.5px] leading-none font-medium">{node.label}</span>
            </li>
            {i < route.edges.length && (
              <Connector edge={route.edges[i]} status={edgeStatus(i)} preview={preview && !busy} />
            )}
          </Fragment>
        ))}
      </ol>
      {/* Only while something is happening; at rest the icons and pills say it all. The
          element stays mounted so screen readers announce the steps as they arrive. */}
      <p
        aria-live="polite"
        className={cn(
          'text-center text-[11.5px] leading-relaxed',
          status && 'mt-3',
          progress.state === 'failed'
            ? 'text-danger-text'
            : progress.state === 'done'
              ? 'text-brand-text'
              : 'text-muted-foreground',
        )}
      >
        {status}
      </p>
    </div>
  );
}
