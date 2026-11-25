import { useMemo, useState, useSyncExternalStore } from 'react';
import { AlertTriangle, CheckCircle2, Circle, ExternalLink, Loader2, Lock, Route, Wallet, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { InfoTooltip } from '@/components/ui/tooltip';
import { useNav } from '@/context/NavContext';
import { useWallet } from '@/context/WalletContext';
import { formatTokenUnits, getCctpConfig } from '@/lib/cctp';
import { NETWORK, NETWORK_KEY, getSeriesForNetwork } from '@/lib/config';
import { shortenAddress } from '@/lib/stellar';
import { cn } from '@/lib/utils';
import {
  TERMS_ISSUE_TEXT,
  cctpUsdcContract,
  isOpen,
  journeyStore,
  maturityOptions,
  useJourneys,
  type BridgeJourney,
  WRAPS_FIRST,
  arrivedUnits,
  isUstryTarget,
  type JourneyTarget,
} from '@/lib/bridgeJourney';
import {
  advanceJourney,
  isJourneyRunning,
  keepInWallet,
  keepInWalletChecked,
  markReceived,
  readVaultTerms,
  subscribeRunning,
  switchMaturity,
} from '@/lib/bridgeJourneyRunner';
import { isUstrySource, isWithdrawOpen, useWithdrawals } from '@/lib/withdrawJourney';
import { standardWait } from '@/lib/crosschain-route';

/**
 * Deposits from other chains: a step list per journey, the decisions a stopped journey needs, and
 * resume. One journey is one CCTP transfer on its way to a Fixed-Rate Vault receipt.
 */

const usdc7 = (units: string | null | undefined) =>
  units ? `${formatTokenUnits(BigInt(units), 7, 4)} USDC` : '—';
const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;
const date = (secs: number) =>
  new Date(secs * 1000).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

const pt7 = (units: string | null | undefined) => formatTokenUnits(BigInt(units ?? '0'), 7, 4);

/** What each target is called on the card. */
const targetOf = (j: BridgeJourney) => j.target ?? 'vault';

const useRunning = (id: string) =>
  useSyncExternalStore(subscribeRunning, () => isJourneyRunning(id), () => false);

type StepState = 'done' | 'active' | 'waiting' | 'pending' | 'failed' | 'skipped';

/** USTRY targets: what the final action is called on the card. */
const USTRY_ACTION: Partial<Record<JourneyTarget, string>> = {
  ustryWrap: 'Wrap into sUSTRY',
  ustryMint: 'Mint PT + YT',
  ustryBuyPt: 'Buy PT',
  ustryBuyYt: 'Buy YT',
  ustryLp: 'Add liquidity',
};

const stepsOf = (j: BridgeJourney, running: boolean) => {
  const ustry = isUstryTarget(j.target);
  const steps: { key: BridgeJourney['stage'] | 'sent'; label: string; sub: string }[] = [
    { key: 'sent', label: `Sent from ${j.sourceChainName}`, sub: `${j.amount} USDC` },
    { key: 'attesting', label: 'Circle confirms the transfer', sub: j.mode === 'fast' ? 'Usually seconds' : `Usually ${standardWait(j.sourceChainShort, true)}` },
    { key: 'receiving', label: 'Receive on Stellar', sub: 'You sign this' },
    ...(j.convert
      ? [{ key: 'converting' as const, label: 'Convert to the vault’s USDC', sub: 'On the Stellar exchange, at least 99% · you sign this' }]
      : []),
    ...(ustry
      ? [{ key: 'swapping' as const, label: 'Swap USDC for USTRY', sub: 'On the Stellar exchange, checked against the NAV · you sign this' }]
      : []),
    ustry
      ? {
          key: 'depositing' as const,
          label: `${USTRY_ACTION[j.target!]} · ${j.seriesName}`,
          sub: j.target === 'ustryLp' ? `With ${pt7(j.lpPtUnits)} PT · you sign this` : 'You sign this',
        }
      : j.target === 'sr'
      ? { key: 'depositing' as const, label: 'Wrap into SR', sub: 'You sign this' }
      : j.target === 'mint'
        ? { key: 'depositing' as const, label: `Mint PT + YT in ${j.seriesName}`, sub: 'Wrap the USDC, then split it 1:1 · you sign twice' }
      : j.target === 'buyPt'
        ? { key: 'depositing' as const, label: `Buy PT in ${j.seriesName}`, sub: 'At least 99% of the live quote · you sign this' }
      : j.target === 'buyYt'
        ? { key: 'depositing' as const, label: `Buy YT in ${j.seriesName}`, sub: 'Wrap the USDC, then buy YT with it · you sign twice' }
      : j.target === 'lp'
        ? { key: 'depositing' as const, label: `Add liquidity to ${j.seriesName}`, sub: `Wrap the USDC, then add it with ${pt7(j.lpPtUnits)} PT · you sign twice` }
        : { key: 'depositing' as const, label: `Deposit into ${j.seriesName}`, sub: `Fixed ${pct(j.quotedRateBps)} · you sign this` },
  ];
  // Review and depositing are the same visible step (for USTRY, review before the swap is the
  // swap step); complete/kept are past the last one.
  const current = j.stage === 'review' ? (ustry && j.ustryUnits == null ? 'swapping' : 'depositing') : j.stage;
  const at = current === 'complete' || current === 'kept' ? steps.length : steps.findIndex((s) => s.key === current);
  return steps.map((s, i) => {
    let state: StepState;
    // The send on the source chain never went through: nothing moved, nothing follows.
    if (j.stage === 'failed') state = i === 0 ? 'failed' : 'skipped';
    else if (j.stage === 'kept' && (s.key === 'depositing' || (s.key === 'swapping' && j.ustryUnits == null))) state = 'skipped';
    else if (i === 0 || i < at) state = 'done';
    else if (i > at) state = 'pending';
    else if (j.error) state = 'failed';
    else state = running ? 'active' : 'waiting';
    return { label: s.label, sub: s.sub, state };
  });
};

const StepIcon = ({ state }: { state: StepState }) =>
  state === 'done' ? (
    <CheckCircle2 size={15} className="text-brand-text" />
  ) : state === 'active' ? (
    <Loader2 size={15} className="animate-spin text-brand-text" />
  ) : state === 'failed' ? (
    <AlertTriangle size={15} className="text-ember-text" />
  ) : state === 'waiting' ? (
    <Circle size={15} className="fill-brand/20 text-brand-text" />
  ) : (
    <Circle size={15} className="text-subtle" />
  );

const primaryLabel = (j: BridgeJourney): string =>
  j.stage === 'attesting'
    ? 'Check with Circle'
    : j.stage === 'receiving'
      ? 'Receive on Stellar'
      : j.stage === 'converting'
        ? 'Convert'
        : isUstryTarget(j.target)
          ? j.ustryUnits != null ? USTRY_ACTION[j.target!]! : `Swap + ${USTRY_ACTION[j.target!]!.toLowerCase()}`
        : j.target === 'lp'
          ? j.srUnits != null ? 'Add liquidity' : 'Wrap + add liquidity'
          : j.target === 'mint'
            ? j.srUnits != null ? 'Mint PT + YT' : 'Wrap + mint'
            : j.target === 'buyPt'
              ? 'Buy PT'
              : j.target === 'buyYt'
                ? j.srUnits != null ? 'Buy YT' : 'Wrap + buy YT'
                : 'Deposit';

const HEADLINE: Record<JourneyTarget, (j: BridgeJourney) => string> = {
  vault: (j) => j.seriesName,
  sr: () => 'SR',
  lp: (j) => `Liquidity · ${j.seriesName}`,
  mint: (j) => `PT + YT · ${j.seriesName}`,
  buyPt: (j) => `PT · ${j.seriesName}`,
  buyYt: (j) => `YT · ${j.seriesName}`,
  ustryWrap: (j) => `sUSTRY · ${j.seriesName}`,
  ustryMint: (j) => `PT + YT · ${j.seriesName}`,
  ustryBuyPt: (j) => `PT · ${j.seriesName}`,
  ustryBuyYt: (j) => `YT · ${j.seriesName}`,
  ustryLp: (j) => `Liquidity · ${j.seriesName}`,
};

/** Where a kept journey's USDC can be used later, by hand. */
const KEPT_WHERE: Record<JourneyTarget, string> = {
  vault: 'deposit it from the Fixed Vault',
  sr: 'wrap it from the SR Wrapper',
  lp: 'add it from Liquidity',
  mint: 'mint with it from Deposit',
  buyPt: 'trade it from Markets',
  buyYt: 'trade it from Markets',
  ustryWrap: 'wrap it from the SR Wrapper',
  ustryMint: 'mint with it from Deposit',
  ustryBuyPt: 'trade it from Markets',
  ustryBuyYt: 'trade it from Markets',
  ustryLp: 'add it from Liquidity',
};

export const JourneyCard = ({ journey: j }: { journey: BridgeJourney }) => {
  const wallet = useWallet();
  const running = useRunning(j.id);
  const [choice, setChoice] = useState('');
  const [switching, setSwitching] = useState(false);
  // Read once per card: the list only matters while a journey is stopped, and a stale minute is harmless.
  const [nowSecs] = useState(() => Math.floor(Date.now() / 1000));
  const steps = stepsOf(j, running);
  const open = isOpen(j);
  const walletMatches = wallet.address === j.recipient;
  const source = getCctpConfig(j.environment).sources.find((s) => s.short === j.sourceChainShort);

  const options = useMemo(
    () =>
      maturityOptions(getSeriesForNetwork(NETWORK_KEY), NETWORK_KEY, cctpUsdcContract(NETWORK_KEY), j.mode, nowSecs)
        // Only maturities taking the USDC this journey holds now, so no second conversion is needed.
        .filter((o) => !o.blocked && o.series.id !== j.seriesId && o.series.contracts?.usdc === j.usdc),
    [j.mode, j.seriesId, j.usdc, nowSecs],
  );

  const go = (acceptLowerRate = false) => void advanceJourney(j.id, { acceptLowerRate });
  // Wrapped into SR already (a two-step journey past its first step): what stays is SR, not USDC.
  const keptAsSr = j.srUnits != null && WRAPS_FIRST.includes(targetOf(j));
  // A USTRY journey past its swap holds USTRY, not USDC.
  const ustry = isUstryTarget(j.target);
  const keptAsUstry = ustry && j.ustryUnits != null;
  const heldText = keptAsUstry ? `${pt7(j.ustryUnits)} USTRY` : usdc7(j.convertedUnits ?? j.receivedUnits);
  const pricePause = open && (j.error ?? '').startsWith('PRICE:');
  const errorText = pricePause ? j.error!.slice('PRICE:'.length) : j.error;

  const applyMaturity = async () => {
    const pick = options.find((o) => o.series.id === choice)?.series;
    if (!pick?.contracts) return;
    setSwitching(true);
    const amount = BigInt(j.receivedUnits ?? j.expectedUnits ?? '0');
    const terms = await readVaultTerms(pick.contracts.vault, pick.contracts.sr, amount);
    setSwitching(false);
    if (!terms) return;
    switchMaturity(j.id, pick, terms.rateBps, amount + terms.coupon);
    go();
  };

  return (
    <div className="well space-y-3 rounded-lg p-3.5" data-testid="bridge-journey">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-sm font-medium">
            {j.amount} USDC · {j.sourceChainName} → {HEADLINE[targetOf(j)](j)}
          </div>
          <div className="text-[11px] text-muted-foreground">
            {j.target === 'ustryWrap' ? 'Swap into USTRY, then wrap into sUSTRY'
              : j.target === 'ustryMint' ? `Swap into USTRY, then mint PT + YT · matures ${date(j.maturity)}`
              : j.target === 'ustryBuyPt' ? `≈ ${pt7(j.quotedPayout)} PT quoted · matures ${date(j.maturity)}`
              : j.target === 'ustryBuyYt' ? `≈ ${pt7(j.quotedPayout)} YT quoted · matures ${date(j.maturity)}`
              : j.target === 'ustryLp' ? `Paired with ${pt7(j.lpPtUnits)} PT · pool closes ${date(j.maturity)}`
              : j.target === 'sr' ? 'Wrap into SR'
              : j.target === 'lp' ? `Paired with ${pt7(j.lpPtUnits)} PT · pool closes ${date(j.maturity)}`
              : j.target === 'mint' ? `Mint at par · matures ${date(j.maturity)}`
              : j.target === 'buyPt' ? `≈ ${pt7(j.quotedPayout)} PT quoted · matures ${date(j.maturity)}`
              : j.target === 'buyYt' ? `≈ ${pt7(j.quotedPayout)} YT quoted · matures ${date(j.maturity)}`
              : `Fixed ${pct(j.quotedRateBps)} · matures ${date(j.maturity)}`} · to {shortenAddress(j.recipient, 4, 4)}
          </div>
        </div>
        {!open && (
          <button
            type="button"
            className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            title="Remove from this list"
            onClick={() => journeyStore.remove(j.id)}
          >
            <X size={14} />
          </button>
        )}
      </div>

      <ol className="space-y-2">
        {steps.map((s) => (
          <li key={s.label} className="flex items-start gap-2.5">
            <span className="mt-0.5 shrink-0"><StepIcon state={s.state} /></span>
            <span className={cn('min-w-0 leading-tight', (s.state === 'pending' || s.state === 'skipped') && 'opacity-55')}>
              <span className={cn('block text-[12.5px]', s.state === 'skipped' && 'line-through')}>{s.label}</span>
              <span className="block text-[11px] text-muted-foreground">{s.sub}</span>
            </span>
          </li>
        ))}
      </ol>

      {j.stage === 'complete' && ustry && (
        <p className="rounded-md border border-brand/25 bg-brand/10 p-2 text-xs text-brand-text">
          {j.target === 'ustryWrap' ? `Wrapped into ${pt7(j.outUnits)} sUSTRY. It is in your Stellar wallet.`
            : j.target === 'ustryMint' ? `Minted ${pt7(j.outUnits)} PT + ${pt7(j.outUnits)} YT. They are in your Stellar wallet.`
            : j.target === 'ustryBuyPt' ? `Bought ${pt7(j.outUnits)} PT.`
            : j.target === 'ustryBuyYt' ? `Bought ${pt7(j.outUnits)} YT.`
            : `Added liquidity: ${pt7(j.outUnits)} LP shares. Any PT not needed to match stays in your wallet.`}
          {BigInt(j.ustryLeftUnits ?? '0') > 0n ? ` ${pt7(j.ustryLeftUnits)} USTRY not needed stays in your wallet.` : ''}
          {arrivedUnits(j) > BigInt(j.swapInUnits ?? j.depositUnits ?? '0') && BigInt(j.swapInUnits ?? '0') > 0n
            ? ` ${usdc7((arrivedUnits(j) - BigInt(j.swapInUnits!)).toString())} was not needed and stays in your wallet as USDC.`
            : ''}
        </p>
      )}
      {j.stage === 'complete' && !ustry && (
        <p className="rounded-md border border-brand/25 bg-brand/10 p-2 text-xs text-brand-text">
          {j.target === 'sr'
            ? `Wrapped ${usdc7(j.depositUnits)} into SR. It is in your Stellar wallet, earning the Blend rate.`
            : j.target === 'lp'
              ? `Added liquidity: ${pt7(j.lpShares)} LP shares, earning the pool's swap fees. Anything not needed to match stays in your wallet. See it under Your Liquidity.`
            : j.target === 'mint'
              ? `Minted ${pt7(j.outUnits)} PT + ${pt7(j.outUnits)} YT. They are in your Stellar wallet.`
            : j.target === 'buyPt'
              ? `Bought ${pt7(j.outUnits)} PT. It redeems 1:1 for USDC at maturity.`
            : j.target === 'buyYt'
              ? `Bought ${pt7(j.outUnits)} YT. It earns the variable yield until maturity.${
                  arrivedUnits(j) > BigInt(j.depositUnits ?? '0') ? ` The pool could only fill this size, so ${usdc7((arrivedUnits(j) - BigInt(j.depositUnits ?? '0')).toString())} stays in your wallet as USDC.` : ''
                }${BigInt(j.srLeftUnits ?? '0') > 0n ? ` ${pt7(j.srLeftUnits)} SR not needed was refunded to your wallet.` : ''}`
              : `Deposited ${usdc7(j.depositUnits)} at a fixed rate. Your receipt pays out at maturity — see it under Receipts.`}
        </p>
      )}
      {j.stage === 'kept' && keptAsUstry && (
        <p className="rounded-md border border-border bg-muted/30 p-2 text-xs text-muted-foreground">
          Your {pt7(j.ustryUnits)} USTRY stays in your Stellar wallet. You can use it, or swap it back to USDC, from the USTRY dashboard any time.
        </p>
      )}
      {j.stage === 'kept' && keptAsSr && (
        <p className="rounded-md border border-border bg-muted/30 p-2 text-xs text-muted-foreground">
          {j.target === 'lp' ? 'The pool closed before the liquidity could be added.' : 'This was stopped after the wrap.'} Your {pt7(j.srUnits)} SR{j.target === 'lp' ? ' (and your PT)' : ''} stays in your Stellar wallet; SR keeps earning the Blend rate, and you can unwrap it from the SR Wrapper.
        </p>
      )}
      {j.stage === 'kept' && !keptAsSr && !keptAsUstry && (
        <p className="rounded-md border border-border bg-muted/30 p-2 text-xs text-muted-foreground">
          {usdc7(j.convertedUnits ?? j.receivedUnits)} stays in your Stellar wallet. You can {KEPT_WHERE[targetOf(j)]} any time.
        </p>
      )}
      {errorText && open && (
        <p className="rounded-md border border-ember/20 bg-ember/5 p-2 text-xs text-ember-text">{errorText}</p>
      )}
      {j.stage === 'failed' && (
        <p className="rounded-md border border-ember/20 bg-ember/5 p-2 text-xs text-ember-text" data-testid="journey-failed">
          {j.error ?? `The send on ${j.sourceChainName} did not go through, so nothing left your wallet there.`} You can close this and try again.
        </p>
      )}
      {/* A YT buy paused after the wrap because the price moved: decide with the SR in hand. */}
      {pricePause && !running && walletMatches && (
        <div className="flex gap-1.5">
          <Button size="sm" variant="outline" className="flex-1" onClick={() => go(true)}>Buy at the new price</Button>
          <Button size="sm" variant="outline" className="flex-1" onClick={() => keepInWallet(j.id)}>Keep the SR</Button>
        </div>
      )}

      {/* A stopped journey: the terms changed while the USDC was on its way. */}
      {j.termsIssue && open && !running && (
        <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs">
          <p className="flex items-start gap-1.5">
            <AlertTriangle size={13} className="mt-0.5 shrink-0 text-amber-500" />
            <span>
              {ustry
                ? `${j.termsIssue === 'unavailable' && j.termsDetail ? '' : TERMS_ISSUE_TEXT[j.termsIssue]}${j.termsDetail ? ` ${j.termsDetail}` : ''}`
                : (j.target === 'buyPt' || j.target === 'buyYt' || j.target === 'mint') && j.termsIssue === 'unavailable' ? 'The market could not be read. Try again in a moment.' : j.target === 'mint' && j.termsIssue === 'pt' ? 'Your wallet must trust PT before it can receive the mint: use Enable PT on the Deposit page, then check again.' : j.target === 'lp' && j.termsIssue === 'unavailable' ? 'The pool could not be read. Try again in a moment.' : j.target === 'lp' && j.termsIssue === 'matured' ? 'The pool has closed for this maturity, so it can no longer take liquidity.' : TERMS_ISSUE_TEXT[j.termsIssue]} Your {heldText} is safe in your Stellar wallet. Choose what to do:
            </span>
          </p>
          {!walletMatches && (
            <Button size="sm" variant="outline" className="w-full gap-1.5" onClick={wallet.openWalletPicker}>
              <Wallet size={13} /> Connect {shortenAddress(j.recipient, 4, 4)} to deposit
            </Button>
          )}
          {j.termsIssue === 'rate' && (
            <Button size="sm" className="w-full" disabled={!walletMatches} onClick={() => go(true)}>
              Deposit at the current rate
            </Button>
          )}
          {j.termsIssue === 'price' && (
            <Button size="sm" className="w-full" disabled={!walletMatches} onClick={() => go(true)}>
              Buy at the new price
            </Button>
          )}
          {j.termsIssue === 'pt' && j.target === 'mint' && (
            <Button size="sm" className="w-full" disabled={!walletMatches} onClick={() => go()}>
              Check again
            </Button>
          )}
          {j.termsIssue === 'pt' && j.target !== 'mint' && (
            <Button size="sm" className="w-full" disabled={!walletMatches} onClick={() => go(true)}>
              Add with the PT I have now
            </Button>
          )}
          {(j.termsIssue === 'unavailable' ||
            (ustry && ['nav', 'closed', 'route', 'trustline', 'paused', 'frozen', 'cap', 'gone'].includes(j.termsIssue))) && (
            <Button size="sm" variant="outline" className="w-full" disabled={!walletMatches} onClick={() => go()}>
              Check again
            </Button>
          )}
          {targetOf(j) === 'vault' && options.length > 0 && (
            <div className="flex gap-1.5">
              <select
                aria-label="Another maturity"
                className="h-8 min-w-0 flex-1 rounded-md border border-border bg-card px-2 text-xs"
                value={choice}
                onChange={(e) => setChoice(e.target.value)}
              >
                <option value="">Another maturity…</option>
                {options.map((o) => (
                  <option key={o.series.id} value={o.series.id}>
                    {o.series.name} · {o.series.maturityDate}
                  </option>
                ))}
              </select>
              <Button size="sm" variant="outline" disabled={!choice || switching || !walletMatches} onClick={() => void applyMaturity()}>
                {switching ? <Loader2 size={13} className="animate-spin" /> : 'Use it'}
              </Button>
            </div>
          )}
          <Button size="sm" variant="ghost" className="w-full" onClick={() => (ustry ? void keepInWalletChecked(j.id) : keepInWallet(j.id))}>
            Keep the {keptAsUstry ? 'USTRY' : 'USDC'} in my wallet
          </Button>
        </div>
      )}

      {open && !j.termsIssue && (
        <div className="space-y-1.5">
          {!walletMatches ? (
            <Button size="sm" variant="outline" className="w-full gap-1.5" onClick={wallet.openWalletPicker}>
              <Wallet size={13} /> Connect {shortenAddress(j.recipient, 4, 4)} to continue
            </Button>
          ) : (
            <Button size="sm" className="w-full" disabled={running} onClick={() => go()}>
              {running ? <Loader2 size={13} className="mr-1.5 animate-spin" /> : null}
              {running ? 'Working…' : `Continue · ${primaryLabel(j)}`}
            </Button>
          )}
          {j.stage === 'receiving' && j.error && !running && (
            <Button size="sm" variant="ghost" className="w-full text-xs" onClick={() => markReceived(j.id)}>
              The USDC is already in my wallet — continue
            </Button>
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
        {source && (
          <a className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground" target="_blank" rel="noreferrer" href={`${source.explorer}${j.id}${source.explorerSuffix ?? ''}`}>
            {j.sourceChainName} transaction <ExternalLink size={10} />
          </a>
        )}
        {j.mintHash && (
          <a className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground" target="_blank" rel="noreferrer" href={`${NETWORK.explorer}/tx/${j.mintHash}`}>
            Receive <ExternalLink size={10} />
          </a>
        )}
        {j.wrapHash && (
          <a className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground" target="_blank" rel="noreferrer" href={`${NETWORK.explorer}/tx/${j.wrapHash}`}>
            Wrap <ExternalLink size={10} />
          </a>
        )}
        {j.swapHash && (
          <a className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground" target="_blank" rel="noreferrer" href={`${NETWORK.explorer}/tx/${j.swapHash}`}>
            Swap <ExternalLink size={10} />
          </a>
        )}
        {j.depositHash && (
          <a className="inline-flex items-center gap-1 text-brand-text hover:text-foreground" target="_blank" rel="noreferrer" href={`${NETWORK.explorer}/tx/${j.depositHash}`}>
            {ustry ? USTRY_ACTION[j.target!] : j.target === 'lp' ? 'Add liquidity' : j.target === 'mint' ? 'Mint' : j.target === 'buyPt' || j.target === 'buyYt' ? 'Buy' : 'Deposit'} <ExternalLink size={10} />
          </a>
        )}
      </div>
    </div>
  );
};

/**
 * Deposits from other chains on this network, newest first: in progress, waiting for a decision,
 * or recently finished (dismissable). Renders nothing when there are none.
 */
const LIST_TITLE: Record<JourneyTarget, string> = {
  vault: 'Deposits from other chains',
  sr: 'Wraps from other chains',
  lp: 'Liquidity from other chains',
  mint: 'Mints from other chains',
  buyPt: 'Buys from other chains',
  buyYt: 'Buys from other chains',
  ustryWrap: 'Wraps from other chains',
  ustryMint: 'Mints from other chains',
  ustryBuyPt: 'Buys from other chains',
  ustryBuyYt: 'Buys from other chains',
  ustryLp: 'Liquidity from other chains',
};
const LIST_END: Record<JourneyTarget, string> = {
  vault: 'a fixed-rate deposit',
  sr: 'a wrap into SR',
  lp: 'liquidity in the pool, paired with your PT',
  mint: 'PT + YT minted at par',
  buyPt: 'a market buy',
  buyYt: 'a market buy',
  ustryWrap: 'USTRY wrapped into sUSTRY',
  ustryMint: 'PT + YT minted from USTRY',
  ustryBuyPt: 'a market buy',
  ustryBuyYt: 'a market buy',
  ustryLp: 'liquidity in the PT/USTRY pool, paired with your PT',
};

/** Journeys for one target, or several (Markets lists PT and YT buys together). */
export const JourneyList = ({ target = 'vault' }: { target?: JourneyTarget | JourneyTarget[] }) => {
  const targets = Array.isArray(target) ? target : [target];
  const first = targets[0];
  const journeys = useJourneys(NETWORK_KEY).filter((j) => targets.includes(targetOf(j)));
  if (journeys.length === 0) return null;
  return (
    <div className="space-y-2" data-testid="journey-list">
      <div className="flex items-center gap-1.5 text-[12.5px] font-medium">
        <Route size={14} className="text-brand-text" /> {LIST_TITLE[first]}
        <InfoTooltip content={`Each one carries USDC from another chain through to ${LIST_END[first]}. If you leave mid-way, it resumes from where it stopped; until then, your USDC waits in your own Stellar wallet.`} />
      </div>
      {journeys.map((j) => <JourneyCard key={j.id} journey={j} />)}
    </div>
  );
};

/**
 * A reminder anywhere in the dashboard that money is moving between chains — coming in or going out
 * — with a way back to where it is shown: the Fixed Vault (receipts) or the SR Wrapper (SR). Not
 * shown on the page that already lists it.
 */
export const PendingJourneysBanner = ({ section, product = 'blend' }: { section: string; product?: 'blend' | 'ustry' }) => {
  const { navigate } = useNav();
  const homeOf = (kind: string | undefined) =>
    kind === 'sr' || kind === 'ustryWrap' || kind === 'ustryUnwrap' ? 'srwrap'
      : kind === 'lp' || kind === 'ustryLp' || kind === 'ustryLpRemove' ? 'liquidity'
      : kind === 'mint' || kind === 'redeemPy' || kind === 'ustryMint' || kind === 'ustryCombine' ? 'deposit'
      : kind === 'buyPt' || kind === 'buyYt' || kind === 'sellPt' || kind === 'sellYt'
        || kind === 'ustryBuyPt' || kind === 'ustryBuyYt' || kind === 'ustrySellPt' || kind === 'ustrySellYt' ? 'markets'
      : 'vault';
  // Each product's dashboard lists only its own transfers: "Resume" must land on a page that shows it.
  const ustry = product === 'ustry';
  const deposits = useJourneys(NETWORK_KEY).filter((j) => isOpen(j) && isUstryTarget(j.target) === ustry && homeOf(j.target) !== section);
  const withdrawals = useWithdrawals(NETWORK_KEY).filter((j) => isWithdrawOpen(j) && isUstrySource(j.source) === ustry && homeOf(j.source) !== section);
  if (deposits.length === 0 && withdrawals.length === 0) return null;
  const target = homeOf(deposits[0] ? deposits[0].target : withdrawals[0].source);
  const needsDecision = deposits.some((j) => j.termsIssue);
  const text = [
    deposits.length === 1 ? 'A deposit from another chain is in progress' : deposits.length > 1 ? `${deposits.length} deposits from other chains are in progress` : '',
    withdrawals.length === 1 ? 'a withdrawal to another chain is in progress' : withdrawals.length > 1 ? `${withdrawals.length} withdrawals to other chains are in progress` : '',
  ].filter(Boolean).join(', and ');
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-brand/30 bg-brand/5 px-3 py-2 text-xs" data-testid="journey-banner">
      <span className="flex items-center gap-2">
        <Lock size={13} className="text-brand-text" />
        {text.charAt(0).toUpperCase() + text.slice(1)}
        {needsDecision ? ' and needs your decision.' : '.'}
      </span>
      <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => navigate(target)}>
        Resume
      </Button>
    </div>
  );
};
