"use client";

import { useRef } from "react";
import { useBakedSvg } from "./useBakedSvg";

/**
 * The hero headline, cut from pale stone after the DevCon poster's
 * wordmark: keyed in black, with a hairline of light outside the key so
 * the black still reads against the night behind it.
 *
 * It is the page's h1. The words are in the heading as real text for
 * screen readers and crawlers; the SVG beside them is the picture of
 * those words, so it is hidden from assistive tech rather than read twice.
 *
 * All of it is one SVG filter over live text, so it stays sharp at any
 * width. Once the page settles it is swapped for a bitmap of itself at
 * the same device size (useBakedSvg), because Safari re-runs the filter on
 * every repaint. The face is Satoshi Bold,
 * fattened inside the filter (`fat`) toward the black weight the poster is
 * set in; the site does not ship a 900.
 */
export default function StoneTitle({ className = "" }: { className?: string }) {
  const ref = useRef<SVGSVGElement>(null);
  /* drawn once to a bitmap after the arrival (2.15s), see useBakedSvg */
  useBakedSvg(ref, { after: 2400 });
  return (
    <h1 className={className}>
      <span className="sr-only">Tomorrow&rsquo;s yield, locked today.</span>
      <svg ref={ref} className="vh-word" viewBox="0 0 1300 330" aria-hidden="true">
        <defs>
          <StoneFilter id="vw-stone" fat={1.8} key1={2.4} key2={3.6} bloom={12} grain={0.07} />
        </defs>
        <g
          fill="#fff"
          filter="url(#vw-stone)"
          textAnchor="middle"
          style={{
            fontFamily: "var(--ff-display)",
            fontWeight: 700,
            fontSize: 150,
            letterSpacing: "-0.03em",
          }}
        >
          <text x="650" y="138">
            Tomorrow&rsquo;s yield,
          </text>
          <text x="650" y="300">
            locked today.
          </text>
        </g>
      </svg>
    </h1>
  );
}

/**
 * The stone itself, as a filter over white text: a pale relief lit from
 * the upper left, dark specks pressed into it, a black key around the
 * letters and a hairline of light outside the key. The radii are in the
 * user units of the SVG it sits in, so each use passes its own: a bigger
 * face wants a heavier key. `fat` thickens the letters toward the black
 * weight the DevCon poster is set in.
 */
export function StoneFilter({
  id,
  fat,
  key1,
  key2,
  bloom,
  grain,
}: {
  id: string;
  fat: number;
  key1: number;
  key2: number;
  bloom: number;
  grain: number;
}) {
  return (
    <filter id={id} x="-3%" y="-8%" width="106%" height="116%" colorInterpolationFilters="sRGB">
      <feMorphology in="SourceAlpha" operator="dilate" radius={fat} result="fat" />

      <feTurbulence type="fractalNoise" baseFrequency={grain} numOctaves="4" seed="11" result="noise" />
      <feDiffuseLighting in="noise" surfaceScale="2" diffuseConstant="1.1" lightingColor="#ffffff" result="relief">
        <feDistantLight azimuth="235" elevation="50" />
      </feDiffuseLighting>
      <feComponentTransfer in="relief" result="pale">
        <feFuncR type="linear" slope="0.5" intercept="0.5" />
        <feFuncG type="linear" slope="0.5" intercept="0.5" />
        <feFuncB type="linear" slope="0.5" intercept="0.5" />
      </feComponentTransfer>

      <feTurbulence type="fractalNoise" baseFrequency="0.8" numOctaves="1" seed="3" result="grain" />
      <feColorMatrix
        in="grain"
        type="matrix"
        values="0 0 0 0 0.08  0 0 0 0 0.08  0 0 0 0 0.08  -16 0 0 0 4.6"
        result="specks"
      />
      <feComposite in="specks" in2="pale" operator="over" result="stone" />
      <feComposite in="stone" in2="fat" operator="in" result="face" />

      <feMorphology in="fat" operator="dilate" radius={key1} result="k1" />
      <feMorphology in="fat" operator="dilate" radius={key2} result="k2" />
      <feFlood floodColor="#8a8a86" result="rimInk" />
      <feComposite in="rimInk" in2="k2" operator="in" result="rim" />
      <feFlood floodColor="#050505" result="keyInk" />
      <feComposite in="keyInk" in2="k1" operator="in" result="key" />
      <feGaussianBlur in="k2" stdDeviation={bloom} result="bloomA" />
      <feFlood floodColor="#ffffff" floodOpacity="0.1" result="bloomInk" />
      <feComposite in="bloomInk" in2="bloomA" operator="in" result="bloom" />

      <feMerge>
        <feMergeNode in="bloom" />
        <feMergeNode in="rim" />
        <feMergeNode in="key" />
        <feMergeNode in="face" />
      </feMerge>
    </filter>
  );
}
