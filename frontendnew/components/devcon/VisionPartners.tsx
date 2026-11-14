"use client";

import { useState } from "react";
import { useInView } from "@/lib/useInView";
import { PARTNERS } from "@/components/Partners";

/**
 * "Built on the Stellar ecosystem", on the new vision: what Spield is built
 * on, drawn as what it is built inside.
 *
 * Spield sits at the centre of four orbits. The nearest is USDC, the asset
 * it settles in; then Blend, the lending market its yield comes from; then
 * USTRY, the tokenized US Treasury it is bringing in as a second yield
 * source; then Stellar, the network everything runs on. Each layer's mark
 * rides its own ring and a point of light sits still on every ring, spread
 * round so the picture stays calm. Hovering a layer lights its ring.
 *
 * A phone gets the same picture, not a different one. The desktop frame is
 * too flat to hold four labelled marks at that width, so the phone draws
 * the same rings in a squarer frame and moves each mark round its ring to
 * where its label fits: nothing on the right edge, nothing under the core,
 * where the beam down into the mechanism runs (Descent.tsx). CSS shows one
 * frame or the other, so there is no layout to guess at hydration.
 *
 * Same names, roles and links as the classic strip (they are its data), so
 * the claim stays checkable in one click.
 */

type Ring = {
  name: string;
  rx: number;
  ry: number;
  /** where on its ring the mark sits, in degrees from the right-hand end */
  at: number;
  /** where its point of light sits, clear of every mark and label */
  dot: number;
};
type Layout = { w: number; h: number; cx: number; cy: number; rings: Ring[] };

/* the desktop frame: wide and flat, the marks spread so no two labels
   share a side */
const WIDE: Layout = {
  w: 1000,
  h: 420,
  cx: 500,
  cy: 210,
  rings: [
    { name: "USDC", rx: 150, ry: 46, at: 150, dot: -110 },
    { name: "Blend", rx: 260, ry: 82, at: -28, dot: 140 },
    { name: "USTRY", rx: 370, ry: 120, at: 205, dot: -62 },
    { name: "Stellar", rx: 470, ry: 158, at: 55, dot: -128 },
  ],
};

/* the phone frame: the same four rings, opened up into a squarer frame
   so the marks have room, and turned round to where their labels fit */
const TALL: Layout = {
  w: 1000,
  h: 900,
  cx: 500,
  cy: 360,
  rings: [
    { name: "USDC", rx: 190, ry: 112, at: 196, dot: -60 },
    { name: "Blend", rx: 290, ry: 178, at: -40, dot: -120 },
    { name: "USTRY", rx: 385, ry: 248, at: 40, dot: 250 },
    { name: "Stellar", rx: 466, ry: 318, at: 112, dot: -70 },
  ],
};

export default function VisionPartners() {
  const ref = useInView<HTMLElement>(0.25);
  const d = (ms: number) => ({ "--d": `${ms}ms` }) as React.CSSProperties;

  return (
    <section ref={ref} className="vps" aria-label="Built on the Stellar ecosystem">
      <p className="vps-eyebrow io" style={d(0)}>
        Built on the Stellar ecosystem
      </p>
      <Orbits layout={WIDE} className="vps-wide" style={d(120)} />
      <Orbits layout={TALL} className="vps-tall" style={d(120)} />
    </section>
  );
}

function Orbits({ layout, className, style }: { layout: Layout; className: string; style: React.CSSProperties }) {
  const [hover, setHover] = useState<string | null>(null);
  const byName = Object.fromEntries(PARTNERS.map((p) => [p.name, p]));
  const { w, h, cx: CX, cy: CY, rings } = layout;
  const id = className;

  /* a point on a ring, `deg` degrees round from its right-hand end */
  const onRing = (rx: number, ry: number, deg: number) => {
    const a = (deg * Math.PI) / 180;
    return { cx: CX + Math.cos(a) * rx, cy: CY + Math.sin(a) * ry };
  };

  return (
    <div
      className={`vps-stage io ${className}`}
      style={{ ...style, aspectRatio: `${w} / ${h}`, "--core-y": `${(CY / h) * 100}%` } as React.CSSProperties}
      data-hover={hover ?? ""}
    >
      <svg className="vps-svg" viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
        <defs>
          <radialGradient id={`${id}-core-glow`} cx="0.5" cy="0.5" r="0.5">
            <stop offset="0" stopColor="#fff" stopOpacity="0.3" />
            <stop offset="1" stopColor="#fff" stopOpacity="0" />
          </radialGradient>
        </defs>
        {rings.map((r) => (
          <g key={r.name} className="vps-ring" data-ring={r.name}>
            {/* the far side of each ring is fainter than the near side */}
            <linearGradient id={`${id}-depth-${r.name}`} gradientUnits="userSpaceOnUse" x1="0" y1={CY - r.ry} x2="0" y2={CY + r.ry}>
              <stop offset="0" stopColor="#fff" stopOpacity="0.05" />
              <stop offset="1" stopColor="#fff" stopOpacity="0.3" />
            </linearGradient>
            <ellipse cx={CX} cy={CY} rx={r.rx} ry={r.ry} className="vps-ring-path" stroke={`url(#${id}-depth-${r.name})`} />
            <circle r="2.6" className="vps-ring-light" {...onRing(r.rx, r.ry, r.dot)} />
          </g>
        ))}
        <circle cx={CX} cy={CY} r="60" fill={`url(#${id}-core-glow)`} />
        <rect x={CX - 6} y={CY - 6} width="12" height="12" transform={`rotate(45 ${CX} ${CY})`} className="vps-core-node" />
      </svg>
      <span className="vps-core-label" aria-hidden="true">
        Spield
      </span>

      <ul className="vps-nodes">
        {rings.map((r) => {
          const p = byName[r.name];
          const pt = onRing(r.rx, r.ry, r.at);
          return (
            <li key={r.name} className="vps-node" style={{ left: `${(pt.cx / w) * 100}%`, top: `${(pt.cy / h) * 100}%` }}>
              <a
                href={p.href}
                target="_blank"
                rel="noopener noreferrer"
                onPointerEnter={() => setHover(r.name)}
                onPointerLeave={() => setHover(null)}
                onFocus={() => setHover(r.name)}
                onBlur={() => setHover(null)}
              >
                <span className="vps-orb">
                  <p.Mark size={p.size} className="vps-mark" />
                </span>
                <span className="vps-name">{p.name}</span>
                <span className="vps-role">{p.role}</span>
              </a>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
