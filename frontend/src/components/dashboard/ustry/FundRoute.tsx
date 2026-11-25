import { Fragment, type CSSProperties } from 'react';
import { ArrowLeftRight, Building2, Check, Droplets, Globe2, Landmark, Layers, Package, Repeat2, X, Zap } from 'lucide-react';
import { cn } from '@/lib/utils';
import { NetworkIcon } from '../sections/networkIcons';
import type { FundRoute as Route, RouteEdge, RouteNodeKind } from '@/lib/ustry-route';

/**
 * The "how your funds move" strip inside the USTRY deposit, SR Wrapper and PT/YT trade cards, and
 * the Blend PT/YT trade card.
 *
 * Nodes are the assets the funds pass through; each connector is one hop, with the venue (Stellar
 * DEX, the series contract, a market, or the Blend pool) sitting on the line as a pill. A hop is
 * one wallet confirmation unless its edge names a shared signature (`tx`) — Blend's router does
 * two hops in one, and they then run and complete together. A packet runs
 * along each connector: slowly while previewing, quickly on the step in flight. Finished
 * connectors fill in and their destination node gets a check, so a two-step USDC deposit shows
 * its own progress where the user is already looking.
 */
export type RouteProgress =
  | { state: 'idle' }
  | { state: 'running'; step: number }
  | { state: 'done' }
  | { state: 'failed'; step: number };

function Glyph({ kind, chain }: { kind: RouteNodeKind; chain?: string }) {
  switch (kind) {
    case 'chain':
      return chain ? <NetworkIcon chainSymbol={chain} size={22} /> : <Globe2 size={15} strokeWidth={2} />;
    case 'lp':
      return <Droplets size={15} strokeWidth={2} />;
    case 'usdc':
      return <span className="font-display text-[15px] leading-none font-semibold">$</span>;
    case 'ustry':
      return <Landmark size={15} strokeWidth={2} />;
    case 'receipt':
      return <Package size={15} strokeWidth={2} />;
    case 'sr':
      return <Layers size={15} strokeWidth={2} />;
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
  // SR is a share of a USDC position in Blend: USDC's colour, its own glyph.
  sr: 'border-usdc/30 bg-usdc/10 text-usdc-text',
  // USDC on another chain: the chain's own icon fills the disc.
  chain: 'border-usdc/30 bg-card text-usdc-text',
  lp: 'border-brand/30 bg-brand/10 text-brand-text',
};

function Connector({
  edge,
  status,
  preview,
  dense,
}: {
  edge: RouteEdge;
  status: 'pending' | 'active' | 'done' | 'failed';
  preview: boolean;
  /** Four or more nodes: the pill shows only its icon (the venue is in its tooltip and caption). */
  dense: boolean;
}) {
  // USDC itself moving (a DEX swap, a Blend supply/withdrawal, or Circle moving it between chains)
  // runs in USDC's colour.
  const dex = edge.kind === 'dex' || edge.kind === 'blend' || edge.kind === 'cctp';
  const running = status === 'active' || (status === 'pending' && preview);
  return (
    <li
      aria-hidden="true"
      className={cn('relative mt-[18px] h-[2px] flex-1 self-start', dense ? 'mx-0 min-w-3' : 'mx-1 min-w-6 sm:min-w-12')}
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
        title={edge.label}
        className={cn(
          'absolute top-1/2 left-1/2 z-10 inline-flex -translate-x-1/2 -translate-y-1/2 items-center gap-1 rounded-full border py-0.5 text-[10px] leading-none font-medium whitespace-nowrap shadow-float-sm transition-colors duration-300',
          dense ? 'px-1' : 'px-1.5',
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
        ) : edge.kind === 'cctp' ? (
          <Globe2 size={10} />
        ) : edge.kind === 'blend' ? (
          <Building2 size={10} />
        ) : dex ? (
          <ArrowLeftRight size={10} />
        ) : edge.kind === 'market' ? (
          <Repeat2 size={10} />
        ) : (
          <Zap size={10} />
        )}
        {!dense && <span className="hidden sm:inline">{edge.label}</span>}
        {!dense && <span className="sm:hidden">{edge.short}</span>}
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
  // `progress.step` counts SIGNATURES. Each edge belongs to one; without `tx`, edge i is signature i.
  const txOf = (i: number) => route.edges[i].tx ?? i;
  const steps = route.edges.reduce((n, _, i) => Math.max(n, txOf(i) + 1), 0);
  // Wallet confirmations: per signature group, the most any of its hops needs (a CCTP hop is
  // approve + send on one chain and the receive on the other).
  const signatures = Array.from({ length: steps }, (_, t) =>
    route.edges.reduce((n, e, i) => (txOf(i) === t ? Math.max(n, e.signatures ?? 1) : n), 0),
  ).reduce((a, b) => a + b, 0);
  const crossChain = route.edges.some((e) => e.kind === 'cctp');
  // Four or more stops do not fit the narrow cards (Markets) at full size.
  const dense = route.nodes.length >= 4;
  const edgeStatus = (i: number) => {
    const t = txOf(i);
    return progress.state === 'done'
      ? 'done'
      : progress.state === 'running'
        ? t < progress.step
          ? 'done'
          : t === progress.step
            ? 'active'
            : 'pending'
        : progress.state === 'failed'
          ? t < progress.step
            ? 'done'
            : t === progress.step
              ? 'failed'
              : 'pending'
          : 'pending';
  };
  // What the signature in flight is doing: its hops' descriptions, joined.
  const doingAt = (step: number) =>
    route.edges
      .filter((_, i) => txOf(i) === step)
      .map((e, k) => (k === 0 ? e.doing : e.doing.charAt(0).toLowerCase() + e.doing.slice(1)))
      .join(', then ');
  // A node is reached once the edge into it has finished; the first node is where funds start.
  const reached = (i: number) => i > 0 && edgeStatus(i - 1) === 'done';
  const target = (i: number) => i > 0 && edgeStatus(i - 1) === 'active';
  const busy = progress.state === 'running';
  const status =
    progress.state === 'running'
      ? `Step ${progress.step + 1} of ${steps}: ${doingAt(progress.step)}…`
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
            // Never wraps: in a narrow card (the Blend trade panel) the badge otherwise breaks into
            // two lines; the heading beside it is the part that gives way.
            'eyebrow shrink-0 rounded-full px-1.5 py-0.5 whitespace-nowrap',
            steps === 1 && !crossChain ? 'bg-brand/10 text-brand-text' : 'text-subtle',
          )}
        >
          {crossChain
            ? `${signatures} signatures · 2 chains`
            : steps === 1
              ? route.edges.length === 1
                ? 'Direct · 1 signature'
                : '1 signature'
              : `${steps} signatures`}
        </span>
      </div>
      <ol className="flex items-start justify-center" aria-label="Route of your funds">
        {route.nodes.map((node, i) => (
          <Fragment key={`${node.kind}-${i}`}>
            <li className={cn('flex shrink-0 flex-col items-center gap-1.5 text-center', dense ? 'w-[40px]' : 'w-[60px]')}>
              <span
                className={cn(
                  'relative grid size-9 place-items-center rounded-full border transition-[opacity,box-shadow] duration-300',
                  DISC[node.kind],
                  busy && i > 0 && !reached(i) && !target(i) && 'opacity-55',
                  target(i) && 'animate-pulse ring-2 ring-brand/25',
                )}
              >
                <Glyph kind={node.kind} chain={node.chain} />
                {reached(i) && (
                  <span className="absolute -right-0.5 -bottom-0.5 grid size-3.5 place-items-center rounded-full bg-brand text-white ring-2 ring-sunken">
                    <Check size={9} strokeWidth={3} />
                  </span>
                )}
              </span>
              <span className={cn('leading-tight font-medium', dense ? 'text-[10px]' : 'text-[11.5px]')}>{node.label}</span>
            </li>
            {i < route.edges.length && (
              <Connector edge={route.edges[i]} status={edgeStatus(i)} preview={preview && !busy} dense={dense} />
            )}
          </Fragment>
        ))}
      </ol>
      {/* Compact strips show icon-only pills, so name the venues in order underneath. */}
      {dense && !status && (
        <p className="mt-2.5 text-center text-[10.5px] leading-snug text-muted-foreground" data-testid="fund-route-venues">
          {route.edges.map((e) => e.label).join(' → ')}
        </p>
      )}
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
