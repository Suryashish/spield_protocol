"use client";

import { useEffect, useId, useRef } from "react";
import { Moonlet } from "./Scene";
import { useBakedFilter, useBakedSvg } from "./useBakedSvg";

/**
 * The night behind the rest of the new vision, so the page below the hero
 * is one continuous sky rather than sections on flat black.
 *
 * Two kinds of layer, both behind the section content:
 *
 * - Starfield. Two fixed sheets of stars, a far one and a nearer one, that
 *   drift up at a fraction of the scroll (6% and 15%). Being fixed, they
 *   cost nothing per section; `.vision-body`'s clip keeps them out of the
 *   hero, which has its own sky.
 * - Objects. The hero's vocabulary (worlds, small moons, hairlines of time,
 *   an eclipse, glints, a band of the galaxy) placed at the edges of each
 *   section, where they frame the content without sitting under the copy.
 *   Each is anchored to its section and given a depth; its parallax is
 *   measured from the moment its anchor point crosses the middle of the
 *   screen, so every object is exactly where it was placed when you are
 *   looking at it, and drifts as you scroll past (on `translate`). Objects
 *   that respond to the scroll (the time-line markers) read `--p`, which
 *   runs 0 to 1 while the object crosses the screen.
 */

type Kind = "orb" | "moon" | "line" | "glint" | "band" | "eclipse";

type Spec = {
  kind: Kind;
  /** section to sit in: a selector inside .vision-body */
  anchor: string;
  /** where down that section, 0 top to 1 bottom */
  at: number;
  /** horizontal centre, any CSS length */
  x: string;
  /** width, any CSS length; height follows the asset */
  w: string;
  /** fraction of the scroll it lags by: higher is further away */
  depth: number;
  /** where light comes from, in degrees (0 right, 90 below, 270 above) */
  light?: number;
  /** extra class, e.g. to drop it on a phone */
  className?: string;
};

const SPECS: Spec[] = [
  /* the ecosystem: two glints either side of the logos */
  { kind: "glint", anchor: ".vision-sections > section:first-child", at: 0.3, x: "7%", w: "48px", depth: 0.3 },
  { kind: "glint", anchor: ".vision-sections > section:first-child", at: 0.75, x: "93%", w: "34px", depth: 0.45 },
  /* and the way down into the mechanism: a small moon in the sky the beam
     crosses (Descent.tsx), far enough off to drift against it */
  { kind: "moon", anchor: ".vision-sections > section:first-child", at: 1, x: "9%", w: "clamp(30px, 3.4vw, 54px)", depth: 0.6 },
  { kind: "glint", anchor: "#split", at: 0, x: "78%", w: "26px", depth: 0.7, className: "vb-wide" },

  /* the mechanism: a world off the left edge, lit from the right */
  { kind: "orb", anchor: "#split", at: 0.42, x: "-24vw", w: "68vw", depth: 0.32, light: 0 },
  { kind: "glint", anchor: "#split", at: 0.12, x: "90%", w: "56px", depth: 0.5 },

  /* the vault: time running down the right edge, a small moon on the left */
  { kind: "line", anchor: "#vault", at: 0.35, x: "95%", w: "1px", depth: 0.12, className: "vb-wide" },
  { kind: "moon", anchor: "#vault", at: 0.72, x: "5%", w: "clamp(40px, 5vw, 80px)", depth: 0.5 },

  /* the market: a world off the right edge */
  { kind: "orb", anchor: "#traders", at: 0.68, x: "122vw", w: "56vw", depth: 0.28, light: 180 },

  /* the receipts: an eclipse on the right, time on the left */
  { kind: "eclipse", anchor: "#trust", at: 0.3, x: "88%", w: "clamp(90px, 11vw, 170px)", depth: 0.4 },
  { kind: "line", anchor: "#trust", at: 0.5, x: "5%", w: "1px", depth: 0.12, className: "vb-wide" },

  /* the questions: the galaxy band across; the section draws its own
     constellation, so nothing else sits near it */
  { kind: "band", anchor: "#faq", at: 0.45, x: "50%", w: "170vw", depth: 0.55 },
  { kind: "moon", anchor: "#faq", at: 0.8, x: "92%", w: "clamp(26px, 2.6vw, 42px)", depth: 0.65 },


  /* the close: the page ends where it began, on a world rising behind
     the closing card. Depth 0, pinned to the footer, because its fade has
     to finish just above the footer's plate at every scroll position. */
  { kind: "orb", anchor: ".footer", at: 0, x: "50%", w: "130vw", depth: 0, light: 270, className: "vb-crown" },
];

export default function Backdrop() {
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const root = rootRef.current;
    const body = root?.parentElement;
    if (!root || !body) return;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const items = Array.from(root.querySelectorAll<HTMLElement>(".vb-item"));
    /* absolute page position of each object's centre, and its depth */
    let tops: number[] = [];
    let bodyTop = 0;

    const layout = () => {
      bodyTop = body.getBoundingClientRect().top + scrollY;
      tops = items.map((el, i) => {
        const spec = SPECS[i];
        const anchor = body.querySelector<HTMLElement>(spec.anchor);
        if (!anchor) {
          el.style.display = "none";
          return 0;
        }
        const r = anchor.getBoundingClientRect();
        const y = r.top + scrollY - bodyTop + r.height * spec.at;
        el.style.top = `${y.toFixed(0)}px`;
        return bodyTop + y;
      });
      apply();
    };

    let raf = 0;
    const apply = () => {
      raf = 0;
      const vh = innerHeight;
      const mid = scrollY + vh / 2;
      /* Safari: the parallax goes on `translate`, not a custom property,
         and `--p` is written only where it is read (the time lines).
         WebKit cannot tell what a changed custom property affects, so it
         repaints the element, and a repainted world re-runs its rock
         filter on the CPU every frame. A `translate` change on a
         composited layer is recomposited without a repaint. */
      items.forEach((el, i) => {
        const delta = mid - tops[i];
        if (Math.abs(delta) > vh * 2) return;
        const spec = SPECS[i];
        if (!reduce && spec.depth) el.style.translate = `0 ${(delta * spec.depth).toFixed(1)}px`;
        if (spec.kind === "line") {
          const p = Math.min(1, Math.max(0, (delta + vh * 0.6) / (vh * 1.2)));
          el.style.setProperty("--p", reduce ? "1" : p.toFixed(3));
        }
      });
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(apply);
    };

    layout();
    /* the sections reveal, load fonts and resize charts after mount; any
       of that moves the anchors, so lay out again whenever the body does */
    const ro = new ResizeObserver(() => layout());
    ro.observe(body);
    addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      removeEventListener("scroll", onScroll);
    };
  }, []);

  return (
    <>
      <Starfield />
      <div ref={rootRef} className="vb" aria-hidden="true">
        {SPECS.map((s, i) => (
          <div
            key={i}
            className={`vb-item vb-${s.kind} ${s.className ?? ""}`.trim()}
            style={{ left: s.x, width: s.w }}
          >
            <Asset spec={s} order={i} />
          </div>
        ))}
      </div>
    </>
  );
}

function Asset({ spec, order }: { spec: Spec; order: number }) {
  switch (spec.kind) {
    case "orb":
      return <Orb light={spec.light ?? 0} bakeAfter={3600 + order * 250} crown={spec.className === "vb-crown"} />;
    case "moon":
      return <Moonlet depth={0} className="vb-moonlet" />;
    case "line":
      return (
        <>
          <span className="vh-line-stroke" />
          <span className="vh-marker vh-marker-diamond" />
        </>
      );
    case "glint":
      return <span className="vh-glint vb-glint" />;
    case "band":
      return <span className="vb-band-haze" />;
    case "eclipse":
      return <Eclipse />;
  }
}

/* ---------- a world, lit from one side ---------- */

/* The closing world shows only its crown: `.vb-crown` fades it out
   `9vw + 160px` below the top of its 130vw box. In the SVG's units that is
   the band from the top down to here, plus a margin; across the middle,
   the 100vw of it that is on screen. */
function crownRegion(): [number, number, number, number] {
  const vw = window.innerWidth || 1440;
  const perPx = 1160 / (1.3 * vw);
  const bottom = -80 + (0.09 * vw + 160) * perPx + 12;
  const side = -80 + 0.15 * 1160 - 12;
  return [side, -80, 1160 - 2 * (side + 80), bottom + 80];
}

function Orb({ light, bakeAfter, crown }: { light: number; bakeAfter: number; crown: boolean }) {
  const id = useId().replace(/:/g, "");
  /* Drawn once to a bitmap when the page is idle, staggered so the worlds
     never bake together: Safari re-runs the rock filter and the three masks
     on the CPU for every tile it paints (useBakedSvg.ts). The whole world
     if it fits a canvas on this screen, otherwise just its rock. */
  const ref = useRef<SVGSVGElement>(null);
  useBakedSvg(ref, { after: bakeAfter, font: false, region: crown ? crownRegion : [-80, -80, 1160, 1160] });
  useBakedFilter(ref, { after: bakeAfter + 300 });
  const a = (light * Math.PI) / 180;
  /* the lit point on the limb, and the glow centred just beyond it */
  const lx = 500 + Math.cos(a) * 520;
  const ly = 500 + Math.sin(a) * 520;
  /* The rock is only computed where it can show. The lit-side mask below
     is fully transparent beyond 560 units of the lit point, so the filter
     region is that circle's box, not the whole 1000-unit square. Same
     pixels, roughly half the work, which matters because Safari runs this
     filter on the CPU whenever the world is repainted. */
  const f = {
    x: Math.max(0, Math.floor(lx - 560)),
    y: Math.max(0, Math.floor(ly - 560)),
    x2: Math.min(1000, Math.ceil(lx + 560)),
    y2: Math.min(1000, Math.ceil(ly + 560)),
  };
  return (
    <svg ref={ref} className="vb-orb-svg" viewBox="-80 -80 1160 1160">
      <defs>
        <filter
          id={`${id}r`}
          filterUnits="userSpaceOnUse"
          x={f.x}
          y={f.y}
          width={f.x2 - f.x}
          height={f.y2 - f.y}
          colorInterpolationFilters="sRGB"
        >
          <feTurbulence type="fractalNoise" baseFrequency="0.09" numOctaves="4" seed="5" />
          <feDiffuseLighting surfaceScale="3" diffuseConstant="1.2" lightingColor="#fff">
            <feDistantLight azimuth={light} elevation="35" />
          </feDiffuseLighting>
        </filter>
        {/* the rock only shows on the lit side, thinning into night */}
        <radialGradient id={`${id}l`} cx={lx} cy={ly} r="560" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#fff" stopOpacity="0.95" />
          <stop offset="0.45" stopColor="#fff" stopOpacity="0.3" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <mask id={`${id}m`} maskUnits="userSpaceOnUse" x="0" y="0" width="1000" height="1000">
          <rect width="1000" height="1000" fill={`url(#${id}l)`} />
        </mask>
        {/* feathered limb, as on the hero's world */}
        <radialGradient id={`${id}e`} cx="500" cy="500" r="500" gradientUnits="userSpaceOnUse">
          <stop offset="0.975" stopColor="#fff" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <mask id={`${id}f`} maskUnits="userSpaceOnUse" x="0" y="0" width="1000" height="1000">
          <circle cx="500" cy="500" r="500" fill={`url(#${id}e)`} />
        </mask>
        {/* atmosphere, only on the lit side */}
        <radialGradient id={`${id}h`} cx="500" cy="500" r="560" gradientUnits="userSpaceOnUse">
          <stop offset="0.86" stopColor="#fff" stopOpacity="0.14" />
          <stop offset="0.92" stopColor="#fff" stopOpacity="0.04" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <mask id={`${id}hm`} maskUnits="userSpaceOnUse" x="-80" y="-80" width="1160" height="1160">
          <rect x="-80" y="-80" width="1160" height="1160" fill={`url(#${id}l)`} />
        </mask>
      </defs>
      <circle cx="500" cy="500" r="560" fill={`url(#${id}h)`} mask={`url(#${id}hm)`} />
      <g mask={`url(#${id}f)`}>
        <circle cx="500" cy="500" r="500" fill="#000" />
        <rect
          width="1000"
          height="1000"
          filter={`url(#${id}r)`}
          mask={`url(#${id}m)`}
          opacity="0.55"
          data-bake={`${f.x} ${f.y} ${f.x2 - f.x} ${f.y2 - f.y}`}
        />
      </g>
    </svg>
  );
}

/* ---------- an eclipse: a small moon across a burst of light ---------- */

function Eclipse() {
  return (
    <div className="vb-eclipse-in">
      <span className="vb-eclipse-light" />
      <Moonlet depth={0} className="vb-eclipse-moon" />
    </div>
  );
}

/* ---------- the starfield: two fixed sheets at two speeds ---------- */

function Starfield() {
  const farRef = useRef<HTMLDivElement>(null);
  const nearRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const far = farRef.current;
    const near = nearRef.current;
    if (!far || !near) return;

    /* a seamless tile of stars, drawn once and repeated */
    const tile = (size: number, count: number, seed: number, bright: number) => {
      const c = document.createElement("canvas");
      c.width = c.height = size;
      const g = c.getContext("2d")!;
      let s = seed;
      const rand = () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
      for (let i = 0; i < count; i++) {
        const big = rand() < 0.06;
        g.fillStyle = `rgba(255,255,255,${(big ? bright : 0.1 + rand() * bright * 0.6).toFixed(3)})`;
        const d = big ? 1.6 : 0.6 + rand() * 0.8;
        g.fillRect(rand() * size, rand() * size, d, d);
      }
      return { url: c.toDataURL("image/png"), size };
    };
    const a = tile(520, 150, 41, 0.55);
    const b = tile(860, 70, 97, 0.85);
    far.style.backgroundImage = `url(${a.url})`;
    far.style.backgroundSize = `${a.size}px ${a.size}px`;
    near.style.backgroundImage = `url(${b.url})`;
    near.style.backgroundSize = `${b.size}px ${b.size}px`;

    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let raf = 0;
    const apply = () => {
      raf = 0;
      /* wrapped to one tile, so the sheet never needs to be taller than
         the screen plus a tile */
      far.style.transform = `translate3d(0, ${-((scrollY * 0.06) % a.size)}px, 0)`;
      near.style.transform = `translate3d(0, ${-((scrollY * 0.15) % b.size)}px, 0)`;
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(apply);
    };
    apply();
    addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      removeEventListener("scroll", onScroll);
    };
  }, []);

  return (
    <div className="vb-stars" aria-hidden="true">
      <div ref={farRef} className="vb-stars-sheet vb-stars-far" />
      <div ref={nearRef} className="vb-stars-sheet vb-stars-near" />
    </div>
  );
}
