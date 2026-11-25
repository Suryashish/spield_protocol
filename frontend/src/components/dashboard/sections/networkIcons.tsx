import { useState } from 'react';

/**
 * Network icons for the bridge, keyed by the local CCTP source symbol.
 *
 * Every logo is a small SVG shipped with the app (`public/chain-icons/`), so no icon depends on a
 * third-party CDN (the old jsDelivr set 404'd for Arbitrum and OP and had no Base). Symbols without
 * a logo, or an image that fails to load, fall back to a colored disc with the chain's initials.
 */

type IconMeta = {
  /** Local SVG under `public/chain-icons/`. */
  src?: string;
  /** Short label drawn on the fallback disc. */
  short: string;
  /** Fallback disc background (brand color). */
  color: string;
};

const local = (file: string) => `/chain-icons/${file}.svg`;

const ICONS: Record<string, IconMeta> = {
  ETH: { src: local('eth'), short: 'ETH', color: '#627EEA' },
  BASE: { src: local('base'), short: 'BAS', color: '#0052FF' },
  BAS: { src: local('base'), short: 'BAS', color: '#0052FF' },
  ARB: { src: local('arb'), short: 'ARB', color: '#213147' },
  OP: { src: local('op'), short: 'OP', color: '#FF0420' },
  OPT: { src: local('op'), short: 'OP', color: '#FF0420' },
  POL: { src: local('pol'), short: 'POL', color: '#8247E5' },
  AVAX: { src: local('avax'), short: 'AVA', color: '#E84142' },
  AVA: { src: local('avax'), short: 'AVA', color: '#E84142' },
  SOL: { src: local('sol'), short: 'SOL', color: '#9945FF' },
  UNI: { src: local('uni'), short: 'UNI', color: '#F50DB4' },
  LINEA: { src: local('linea'), short: 'LIN', color: '#121212' },
  LIN: { src: local('linea'), short: 'LIN', color: '#121212' },
  ARC: { src: local('arc'), short: 'ARC', color: '#17212B' },
  SRB: { src: local('xlm'), short: 'XLM', color: '#08B5E5' },
  STLR: { src: local('xlm'), short: 'XLM', color: '#08B5E5' },
  // Not CCTP sources here: initials only.
  BSC: { short: 'BNB', color: '#F3BA2F' },
  CEL: { short: 'CEL', color: '#FCFF52' },
  TRX: { short: 'TRX', color: '#EF0027' },
  SUI: { short: 'SUI', color: '#4DA2FF' },
  SNC: { short: 'SNC', color: '#FE6601' },
  ALG: { short: 'ALG', color: '#000000' },
  STX: { short: 'STX', color: '#5546FF' },
};

const meta = (chainSymbol: string): IconMeta =>
  ICONS[chainSymbol] ?? { short: chainSymbol.slice(0, 3), color: '#6B7280' };

/** Round network icon: local logo with a colored-initials fallback. */
export const NetworkIcon = ({
  chainSymbol,
  size = 20,
}: {
  chainSymbol: string;
  size?: number;
}) => {
  const m = meta(chainSymbol);
  const [failed, setFailed] = useState(false);

  if (m.src && !failed) {
    return (
      <img
        src={m.src}
        alt=""
        width={size}
        height={size}
        loading="lazy"
        onError={() => setFailed(true)}
        className="shrink-0 rounded-full"
        style={{ width: size, height: size }}
      />
    );
  }
  return (
    <span
      aria-hidden
      className="inline-flex shrink-0 items-center justify-center rounded-full font-bold text-white"
      style={{
        width: size,
        height: size,
        backgroundColor: m.color,
        fontSize: Math.max(7, size * 0.34),
      }}
    >
      {m.short}
    </span>
  );
};
