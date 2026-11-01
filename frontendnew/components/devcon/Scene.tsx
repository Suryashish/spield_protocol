"use client";

import { useEffect, useId, useRef } from "react";

/**
 * The sky around the world, after the DevCon banners: a faint band of the
 * galaxy, a handful of bright glints, two small moons, an axis and two
 * hairlines of time with their markers, an orbit with a satellite on it,
 * out-of-focus light in the foreground, and the sunrise on the crown.
 *
 * Every piece sits at its own depth. VisionHero moves anything carrying
 * `data-depth` by that fraction of the scroll, and sets `--p` (0 at the
 * top, 1 once the first screen has scrolled away) for the things that
 * respond to scroll rather than travel with it: the time lines draw down
 * and their markers move along them, and the sunrise glow comes up.
 *
 * Deliberately quiet. Nothing here animates on its own except three
 * glints breathing, so the motion on the page is the visitor's scroll.
 */

/* ---------- the far sky: galaxy band and starlight, drawn once ---------- */

export function FarSky() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    const hero = canvas?.closest<HTMLElement>(".vh");
    if (!canvas || !hero) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const draw = () => {
      const w = hero.clientWidth;
      const planet = hero.querySelector<SVGElement>(".vp")?.getBoundingClientRect();
      const heroTop = hero.getBoundingClientRect().top;
      if (!planet) return;
      const R = planet.width / 2;
      const apex = planet.top - heroTop;
      /* The whole hero, not just the sky above the crown: on a phone the
         world is narrow enough that sky shows down its sides and below it,
         and a canvas that stopped at the limb left a hard edge there. The
         galaxy stays in the upper sky (`sky`); only starlight goes lower.
         A tall canvas drops to 1x density so it stays a few MB. */
      const half = Math.min(w / 2, R);
      const sky = Math.ceil(apex + R - Math.sqrt(R * R - half * half) + 120);
      const h = hero.scrollHeight;
      const dpr = w * h > 2_000_000 ? 1 : Math.min(devicePixelRatio || 1, 1.5);
      canvas.style.height = `${h}px`;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      let seed = 23;
      const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
      const gauss = () => (rand() + rand() + rand() - 1.5) / 1.5;
      const area = (w * sky) / 1e6;
      const fullArea = (w * h) / 1e6;

      /* the galaxy: a long diagonal band, upper right toward lower left,
         as haze plus a dense fine dust along its spine */
      const x0 = w * 1.05;
      const y0 = sky * -0.05;
      const x1 = w * -0.1;
      const y1 = sky * 0.85;
      const len = Math.hypot(x1 - x0, y1 - y0);
      const ux = (x1 - x0) / len;
      const uy = (y1 - y0) / len;
      const nx = -uy;
      const ny = ux;
      const width = Math.max(90, w * 0.11);
      for (let i = 0; i < 26; i++) {
        const t = rand();
        const off = gauss() * width * 0.5;
        const cx = x0 + ux * len * t + nx * off;
        const cy = y0 + uy * len * t + ny * off;
        const r = width * (0.8 + rand() * 1.2);
        const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
        g.addColorStop(0, `rgba(255,255,255,${(0.02 + rand() * 0.025).toFixed(3)})`);
        g.addColorStop(1, "rgba(255,255,255,0)");
        ctx.fillStyle = g;
        ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
      }
      for (let i = 0; i < 2200 * area; i++) {
        const t = rand();
        const off = gauss() * width;
        const x = x0 + ux * len * t + nx * off;
        const y = y0 + uy * len * t + ny * off;
        ctx.fillStyle = `rgba(255,255,255,${(0.05 + rand() * 0.22).toFixed(3)})`;
        const s = 0.4 + rand() * 0.7;
        ctx.fillRect(x, y, s, s);
      }
      /* and the open field: sparse, faint, a few brighter */
      for (let i = 0; i < 260 * fullArea; i++) {
        const x = rand() * w;
        const y = rand() * h;
        const bright = rand() < 0.08;
        ctx.fillStyle = `rgba(255,255,255,${(bright ? 0.55 + rand() * 0.35 : 0.1 + rand() * 0.3).toFixed(3)})`;
        const s = bright ? 1.2 + rand() * 0.6 : 0.5 + rand() * 0.8;
        ctx.fillRect(x, y, s, s);
      }
    };

    draw();
    let t = 0;
    const onResize = () => {
      clearTimeout(t);
      t = window.setTimeout(draw, 150);
    };
    addEventListener("resize", onResize);
    document.fonts?.ready.then(draw);
    return () => {
      clearTimeout(t);
      removeEventListener("resize", onResize);
    };
  }, []);

  return (
    <div className="vh-far" data-depth="0.6" aria-hidden="true">
      <canvas ref={ref} className="vh-far-canvas" />
      <Glint className="vh-glint vh-glint-a" />
      <Glint className="vh-glint vh-glint-b" />
      <Glint className="vh-glint vh-glint-c" />
    </div>
  );
}

/* the banners' bright star: a point with a long cross of light (CSS) */
function Glint({ className }: { className: string }) {
  return <span className={className} />;
}

/* ---------- a small second moon, setting behind the first ---------- */

export function Moonlet({ className = "", depth }: { className?: string; depth: number }) {
  /* rendered more than once, so its gradient and filter ids are its own */
  const id = useId().replace(/:/g, "");
  return (
    <div className={`vh-moonlet ${className}`.trim()} data-depth={depth} aria-hidden="true">
      <svg viewBox="0 0 100 100">
        <defs>
          {/* lit from the sunrise on the big world's crown: below and inward */}
          <radialGradient id={`${id}b`} cx="0.66" cy="0.7" r="0.75">
            <stop offset="0" stopColor="#202020" />
            <stop offset="0.45" stopColor="#0b0b0b" />
            <stop offset="1" stopColor="#020202" />
          </radialGradient>
          <linearGradient id={`${id}r`} x1="0.2" y1="0.15" x2="0.85" y2="0.9">
            <stop offset="0.45" stopColor="#fff" stopOpacity="0" />
            <stop offset="1" stopColor="#fff" stopOpacity="0.9" />
          </linearGradient>
          <filter id={`${id}t`} x="0" y="0" width="1" height="1">
            <feTurbulence type="fractalNoise" baseFrequency="0.09" numOctaves="3" seed="8" />
            <feDiffuseLighting surfaceScale="1.6" lightingColor="#fff">
              <feDistantLight azimuth="45" elevation="35" />
            </feDiffuseLighting>
          </filter>
          <clipPath id={`${id}c`}>
            <circle cx="50" cy="50" r="48" />
          </clipPath>
        </defs>
        <circle cx="50" cy="50" r="48" fill={`url(#${id}b)`} />
        <rect width="100" height="100" filter={`url(#${id}t)`} clipPath={`url(#${id}c)`} opacity="0.07" />
        <circle cx="50" cy="50" r="47.6" fill="none" stroke={`url(#${id}r)`} strokeWidth="0.8" />
      </svg>
    </div>
  );
}

/* ---------- the axis: a hairline rising off the crown ---------- */

/* Where the poster had a star on a spire, the banners have a single
   hairline with a marker on it. The marker sets into the horizon as the
   page scrolls, the way a rate locks in. */
export function Axis() {
  return (
    /* same depth as the moon, so the hairline always meets the crown */
    <div className="vh-axis" data-depth="0.2" aria-hidden="true">
      <span className="vh-axis-in vh-in" style={{ "--d": "500ms" } as React.CSSProperties}>
        <span className="vh-axis-line" />
        <span className="vh-axis-marker" />
      </span>
    </div>
  );
}

/* ---------- an orbit around the world, with a satellite on it ---------- */

/* The ellipse lives in the world's own 1000-unit frame (the SVG is laid
   over the sphere exactly), tilted so one side dips behind the limb. It
   sits in the sky layer, behind the opaque world, so the part of the orbit
   that passes behind the sphere is hidden by it, and so is the satellite
   when it gets there. The satellite's place on the orbit is the scroll. */
const ORBIT = { cx: 500, cy: 300, rx: 620, ry: 300, tilt: 14 };

export function Orbit() {
  const dot = useRef<SVGGElement>(null);

  useEffect(() => {
    const g = dot.current;
    if (!g) return;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let raf = 0;
    const place = () => {
      raf = 0;
      const p = reduce ? 0.5 : Math.min(1, scrollY / (innerHeight * 0.8));
      const t = ((222 + p * 120) * Math.PI) / 180;
      const x = ORBIT.cx + ORBIT.rx * Math.cos(t);
      const y = ORBIT.cy + ORBIT.ry * Math.sin(t);
      g.setAttribute("transform", `translate(${x.toFixed(1)} ${y.toFixed(1)})`);
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(place);
    };
    place();
    addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      removeEventListener("scroll", onScroll);
    };
  }, []);

  const { cx, cy, rx, ry, tilt } = ORBIT;
  return (
    <svg className="vh-orbit" viewBox="0 0 1000 1000" aria-hidden="true">
      <g transform={`rotate(${tilt} ${cx} ${cy})`}>
        <ellipse cx={cx} cy={cy} rx={rx} ry={ry} className="vh-orbit-path" />
        <g ref={dot}>
          <circle r="9" className="vh-orbit-glow" />
          <circle r="3.2" className="vh-orbit-dot" />
        </g>
      </g>
    </svg>
  );
}

/* ---------- the nearest layer: out-of-focus light in front of it all ---------- */

export function Bokeh() {
  return (
    <div className="vh-near" data-depth="-0.3" aria-hidden="true">
      <span className="vh-bokeh vh-bokeh-a" />
      <span className="vh-bokeh vh-bokeh-b" />
      <span className="vh-bokeh vh-bokeh-c" />
    </div>
  );
}

/* ---------- two hairlines of time, drawn by the scroll ---------- */

export function TimeLines() {
  return (
    <div className="vh-lines" data-depth="0.2" aria-hidden="true">
      <span className="vh-line vh-line-a">
        <span className="vh-line-stroke" />
        <span className="vh-marker vh-marker-diamond" />
      </span>
      <span className="vh-line vh-line-b">
        <span className="vh-line-stroke" />
        <span className="vh-marker vh-marker-dot" />
      </span>
    </div>
  );
}

/* ---------- sunrise glow on the crown, brightening as you scroll ---------- */

export function Flare() {
  return (
    <div className="vh-flare" aria-hidden="true">
      <span className="vh-flare-bloom" />
    </div>
  );
}
