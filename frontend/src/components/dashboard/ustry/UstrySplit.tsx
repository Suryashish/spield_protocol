import { useState } from 'react';
import { Layers, Loader2, Wallet } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { InfoTooltip } from '@/components/ui/tooltip';
import AmountField from '../sections/AmountField';
import { ustrySplitCard } from '@/lib/shareCard';
import { faceFor, minFaceFor, quantity, units } from '@/lib/ustry';
import type { UstryDashboardModel } from './useUstryDashboard';

const amountOf = (value: string) => {
  try {
    return quantity(value);
  } catch {
    return 0n;
  }
};

/**
 * Turn sUSTRY receipts you already hold into equal PT and YT, without buying or swapping anything.
 * Calls the series' `split(owner, amount, min_face)`. Like a deposit, a split needs a fresh NAV
 * that is not below its previous high, so it follows the same entry gate. The `min_face` bound is
 * computed the same way as `deposit_split`'s.
 */
export default function UstrySplit({ model: m }: { model: UstryDashboardModel }) {
  const [amount, setAmount] = useState('');
  const [error, setError] = useState('');
  const d = m.data;
  // The v1 series has no split verb in this app.
  if (!d || d.version !== 2) return null;
  const entered = amountOf(amount);
  const factor = d.state.factor;
  const held = d.holding.receipt;
  const face = faceFor(entered, factor);
  const minimum = minFaceFor(entered, factor);
  const over = entered > held;
  const blocked = m.matured
    ? 'This series has matured, so splitting is closed.'
    : m.frozen
      ? 'Frozen: the series holds less USTRY than it owes.'
      : m.entryBlocked
        ? 'New splits are closed right now: NAV is stale or below its previous high, or the series is paused or full.'
        : null;
  const disabled =
    !!m.address &&
    (!m.onCorrectNetwork || m.busy || m.loading || !!m.error || !!blocked || entered <= 0n || over || minimum <= 0n || factor <= 0n);
  async function submit() {
    if (!m.address || disabled) return;
    setError('');
    // PT and YT are the face the preview showed (never below `minimum`, which the contract enforces).
    const ok = await m.transact('Split sUSTRY into PT + YT', 'split', entered, minimum, () =>
      ustrySplitCard({
        amount: entered,
        paidUnit: 'sUSTRY',
        pt: face,
        yt: face,
        maturity: m.activeSeries.expiry,
      }),
    );
    if (ok) setAmount('');
    else setError('The split did not go through. Your sUSTRY is unchanged.');
  }
  return (
    <Card className="rounded-xl" data-testid="ustry-split">
      <CardHeader>
        <CardTitle className="flex items-center justify-between">
          <span className="flex items-center gap-2">
            <Layers className="h-4 w-4" aria-hidden />
            Split receipts into PT + YT
          </span>
          <InfoTooltip
            title="Split receipts"
            content="Burns your sUSTRY and mints equal PT and YT in USD face at the current NAV. One wallet signature, no swap. To get sUSTRY back you combine PT and YT on the Deposit page. PT is not a dollar guarantee if NAV falls."
          />
        </CardTitle>
        <CardDescription>Use sUSTRY you already hold. No swap, one signature.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <AmountField
          label="sUSTRY to split"
          token="sUSTRY"
          value={amount}
          onChange={(v) => {
            setAmount(v);
            setError('');
          }}
          balance={m.address ? units(held) : undefined}
          onMax={held > 0n ? () => setAmount(units(held)) : undefined}
          disabled={m.busy}
          invalid={over}
        />
        <div className="well space-y-1.5 rounded-lg p-3 text-[12.5px]">
          <div className="flex justify-between gap-2">
            <span className="text-muted-foreground">You receive</span>
            <span className="num">{face > 0n ? `${units(face)} PT + ${units(face)} YT` : '—'}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-muted-foreground">Minimum you receive</span>
            <span className="num">{minimum > 0n ? `${units(minimum)} PT + ${units(minimum)} YT` : '—'}</span>
          </div>
        </div>
        {over && <p className="text-xs text-danger-text">Insufficient sUSTRY balance.</p>}
        {blocked && <p className="text-xs leading-relaxed text-ember-text">{blocked}</p>}
        {error && (
          <p role="alert" className="text-xs text-danger-text">
            {error}
          </p>
        )}
        <Button className="w-full" disabled={disabled} onClick={() => (!m.address ? m.openWalletPicker() : void submit())}>
          {!m.address ? (
            <Wallet className="mr-2 h-4 w-4" aria-hidden />
          ) : m.busy ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : null}
          {!m.address ? 'Connect wallet' : entered <= 0n ? 'Enter an amount' : 'Split into PT + YT'}
        </Button>
      </CardContent>
    </Card>
  );
}
