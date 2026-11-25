import { ChevronDown, Check, Landmark, Layers, Package } from 'lucide-react';
import { Select as SelectPrimitive } from 'radix-ui';
import { SelectContent } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { units } from '@/lib/ustry';
import type { FundAsset } from '@/lib/ustry-route';

/**
 * Everything the picker can offer: the funding assets, sUSTRY receipts for the USTRY PT/YT market,
 * and SR (the Blend-backed share) for the Blend PT/YT market.
 */
export type PickerAsset = FundAsset | 'sustry' | 'sr';
export type PickerOption<T extends PickerAsset> = { id: T; name: string; note: string };

/**
 * The token chip of an amount field, turned into an asset choice (USDC / USTRY by default). It
 * wears the chip's own shape (`token-chip`) plus a chevron, so the field looks as it always did
 * until opened. Only the asset name is the item text, so the closed chip reads "USDC", not the
 * whole row.
 */
const OPTIONS: PickerOption<FundAsset>[] = [
  { id: 'usdc', name: 'USDC', note: 'Swapped on the Stellar DEX' },
  { id: 'ustry', name: 'USTRY', note: 'Direct, no swap' },
];

/** The asset's round glyph, as the picker shows it (also used by the USTRY cross-chain picker). */
export function Disc({ asset, size }: { asset: PickerAsset; size: 'sm' | 'md' }) {
  const icon = size === 'sm' ? 11 : 13;
  return (
    <span
      aria-hidden="true"
      className={cn(
        'grid shrink-0 place-items-center rounded-full border',
        size === 'sm' ? 'size-5' : 'size-7',
        // USTRY and sUSTRY share the route strip's colour and differ by glyph, as they do there.
        asset === 'usdc' ? 'border-usdc/30 bg-usdc/10 text-usdc-text' : 'border-brand/30 bg-brand/10 text-brand-text',
      )}
    >
      {asset === 'usdc' ? (
        <span className={cn('font-display leading-none font-semibold', size === 'sm' ? 'text-[11px]' : 'text-[13px]')}>
          $
        </span>
      ) : asset === 'sr' ? (
        <Layers size={icon} strokeWidth={2} />
      ) : asset === 'sustry' ? (
        // The same receipt glyph the route strip and the wrapper card use for sUSTRY.
        <Package size={icon} strokeWidth={2} />
      ) : (
        <Landmark size={icon} strokeWidth={2} />
      )}
    </span>
  );
}

export default function AssetPicker<T extends PickerAsset = FundAsset>({
  value,
  onChange,
  label,
  balances,
  disabled,
  options,
}: {
  value: T;
  onChange: (asset: T) => void;
  /** Accessible name of the control, e.g. "Pay with". */
  label: string;
  /** Wallet balances shown beside each option; null hides a figure. */
  balances?: Partial<Record<T, bigint | null>>;
  disabled?: boolean;
  /** The choices, in order. Defaults to USDC and USTRY. */
  options?: PickerOption<T>[];
}) {
  const choices = options ?? (OPTIONS as PickerOption<T>[]);
  return (
    <SelectPrimitive.Root value={value} onValueChange={(next) => onChange(next as T)} disabled={disabled}>
      <SelectPrimitive.Trigger
        aria-label={label}
        className="token-chip cursor-pointer gap-1.5 pr-2.5 pl-2 transition-colors duration-200 outline-none hover:border-line-strong focus-visible:border-brand/55 focus-visible:ring-3 focus-visible:ring-brand/15 disabled:cursor-not-allowed disabled:opacity-60 data-[state=open]:border-brand/50"
      >
        <Disc asset={value} size="sm" />
        <SelectPrimitive.Value />
        <SelectPrimitive.Icon asChild>
          <ChevronDown size={13} className="text-subtle transition-transform duration-200 in-data-[state=open]:rotate-180" />
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectContent position="popper" align="end" sideOffset={6} className="w-64">
        {choices.map((o) => {
          const balance = balances?.[o.id];
          return (
            <SelectPrimitive.Item
              key={o.id}
              value={o.id}
              className="relative flex cursor-pointer items-center gap-2.5 rounded-lg py-2 pr-8 pl-2 outline-hidden select-none data-highlighted:bg-accent"
            >
              <Disc asset={o.id} size="md" />
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline justify-between gap-2">
                  <SelectPrimitive.ItemText>
                    <span className="text-[13px] font-medium">{o.name}</span>
                  </SelectPrimitive.ItemText>
                  {balance !== undefined && balance !== null && (
                    <span className="num truncate text-[11px] text-muted-foreground">{units(balance)}</span>
                  )}
                </span>
                <span className="block text-[11px] text-muted-foreground">{o.note}</span>
              </span>
              <SelectPrimitive.ItemIndicator className="absolute right-2.5 text-brand-text">
                <Check size={14} />
              </SelectPrimitive.ItemIndicator>
            </SelectPrimitive.Item>
          );
        })}
      </SelectContent>
    </SelectPrimitive.Root>
  );
}
