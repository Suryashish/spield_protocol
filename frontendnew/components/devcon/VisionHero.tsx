"use client";

import { useEffect, useRef, useState } from "react";
import { ILLUSTRATIVE_NOTE, SERIES, fmtInt } from "@/lib/series";
import { ArrowRight, DriftLock } from "@/components/icons";
import { SITE } from "@/lib/seo/site";
import StoneTitle from "./StoneTitle";
import Planet from "./Planet";
import { Axis, Bokeh, FarSky, Flare, Moonlet, Orbit, TimeLines } from "./Scene";

/**
 * The new vision's hero, after the poster and the DevCon banners: the
 * headline cut in stone over an axis rising off the crown of a world. The
 * rest of the classic hero's content (the poster's own line, the rate,
 * both actions and the engraved terms) sits in a panel of its own below
 * the world, never on it.
 *
 * Scrolling is a parallax through the sky. Each layer marked `data-depth`
 * moves down by that fraction of the scroll, so it lags the page by that
 * much and reads as further away: the galaxy most, then the two small
 * moons, the headline, the time lines, and the world with its axis and
 * orbit. The copy has no depth, so it travels with the page while the
 * world sinks away behind it. The foreground bokeh has a negative depth,
 * so it runs ahead of the scroll and reads as nearer than the page. The
 * world is opaque, so the headline sets below its horizon, and it fades
 * into the night above the copy, so the copy stands in open sky. `--p` runs 0
 * to 1 over the first screen for the pieces that are triggered by the
 * scroll rather than carried by it (see Scene.tsx).
 */
export default function VisionHero() {
  const heroRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const hero = heroRef.current;
    if (!hero) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      hero.querySelectorAll<HTMLElement>(".vh-lines, .vh-axis-marker, .vh-flare-bloom").forEach((el) => el.style.setProperty("--p", "1"));
      return;
    }
    const layers = Array.from(hero.querySelectorAll<HTMLElement>("[data-depth]"), (el) => ({
      el,
      depth: Number(el.dataset.depth),
    }));
    /* `--p` goes only on the small pieces that read it, never on the hero
       itself. In Safari a custom property changed on an ancestor repaints
       everything under it, and under the hero are the stone headline and
       the world's rock: SVG filters WebKit re-runs on the CPU per repaint. */
    const readers = Array.from(hero.querySelectorAll<HTMLElement>(".vh-lines, .vh-axis-marker, .vh-flare-bloom"));
    let raf = 0;
    const apply = () => {
      raf = 0;
      const y = Math.min(scrollY, innerHeight * 1.2);
      const p = Math.min(1, y / (innerHeight * 0.8)).toFixed(3);
      for (const el of readers) el.style.setProperty("--p", p);
      for (const { el, depth } of layers) {
        el.style.transform = `translate3d(0, ${(y * depth).toFixed(1)}px, 0)`;
      }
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
    <section ref={heroRef} className="vh" aria-label="Spield, fixed income on Stellar">
      <FarSky />
      <div className="vh-sky">
        <TimeLines />
        <Moonlet depth={0.5} />
        <Moonlet className="vh-moonlet-far" depth={0.72} />
        <div className="vh-mark" data-depth="0.42">
          <StoneTitle className="vh-in" />
        </div>

        <Axis />
      </div>

      {/* The moon has a zone of its own under the headline, and moves at its
          own depth, lagging the scroll. It fades into the night above the
          copy (see .vh-world), so the two never share a surface: as the
          page scrolls the copy rises while the moon sinks and fades. */}
      <div className="vh-world">
        <div className="vh-moon" data-depth="0.2">
          <Orbit />
          <Planet />
          <Flare />
        </div>
      </div>

      <div className="vh-panel">
        <div className="vh-content">
          {/* The poster's line, split by the axis coming down off the world:
              the two halves of a deposit, one on each side of it. Read
              aloud it is still one sentence. */}
          <p className="vh-split vh-in" style={{ "--d": "900ms" } as React.CSSProperties}>
            <span className="vh-split-side vh-split-l">
              <span className="vh-split-word">Fixed return.</span>
            </span>
            <span className="vh-split-axis" aria-hidden="true">
              <span className="vh-split-node" />
            </span>
            <span className="vh-split-side vh-split-r">
              <span className="vh-split-word">Yield leverage.</span>
            </span>
          </p>
          <span className="vh-stem" aria-hidden="true" />

          <Readout />

          <div className="vh-actions">
            {/* Straight into the Fixed Vault, as on the classic hero. */}
            <a className="btn btn-primary" href={`${SITE.appOrigin}/vault`}>
              Lock the rate
              <ArrowRight />
            </a>
            <a className="btn btn-ghost" href="#split">
              How it works
            </a>
          </div>
        </div>

      </div>

      <Bokeh />
    </section>
  );
}

/* ---------- the rate: a world with the term as its ring ---------- */

/* The rate sits like a small world inside a tilted ring of 149 ticks, one
   per day of the term: the same perspective as the moon above and the
   orbits below it. The far half of the ring is drawn behind the number and
   dimmer, the near half in front of it, so the ring really goes round. The
   axis comes down onto the ring's far point.

   The section explains itself by what it does rather than by captions.
   While the market rate is loose it flickers and a light circles the ring
   looking for it. Then it locks: the padlock shuts, the ticks come up in
   order from the axis all the way round, the number flares once, and
   only then does the one line of money arrive, its payout counting up.
   After that a single slow light walks the ring, the term passing. What
   a tick means is there for anyone who hovers the ring. */
const RING = { cx: 300, cy: 75, rx: 290, ry: 64 };
const RING_PATH = `M${RING.cx},${RING.cy - RING.ry} a${RING.rx},${RING.ry} 0 1,1 0,${RING.ry * 2} a${RING.rx},${RING.ry} 0 1,1 0,${-RING.ry * 2}`;
const TICKS = Array.from({ length: SERIES.days }, (_, i) => {
  const a = -Math.PI / 2 + (i / SERIES.days) * Math.PI * 2;
  const major = i % Math.round(SERIES.days / 4) === 0;
  const inner = major ? 0.9 : 0.95;
  const c = Math.cos(a);
  const s = Math.sin(a);
  return {
    i,
    x1: RING.cx + c * RING.rx * inner,
    y1: RING.cy + s * RING.ry * inner,
    x2: RING.cx + c * RING.rx,
    y2: RING.cy + s * RING.ry,
    major,
    near: s >= 0,
  };
});

/* how long the ticks take to come up, so the money waits for them */
const SWEEP_MS = SERIES.days * 7;
const COUNT_MS = 1200;

/* whole dollars, rounded down: the line never promises a cent more than
   the worked example pays */
const dollars = (n: number) => `$${fmtInt(Math.floor(n))}`;

function Readout() {
  const ref = useRef<HTMLDivElement>(null);
  const [rate, setRate] = useState(SERIES.rate - 0.09);
  const [locked, setLocked] = useState(false);
  const [payout, setPayout] = useState<number>(SERIES.deposit);
  const [day, setDay] = useState<number | null>(null);
  const [note, setNote] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setRate(SERIES.rate);
      setLocked(true);
      setPayout(SERIES.payout);
      return;
    }
    /* a market rate wandering a few basis points either side of 8.33 */
    let v = SERIES.rate - 0.09;
    const drift = window.setInterval(() => {
      v += (Math.random() - 0.5) * 0.05 + (SERIES.rate - 0.09 - v) * 0.12;
      setRate(v);
    }, 150);
    let lock = 0;
    let count = 0;
    let raf = 0;
    const countUp = () => {
      const t0 = performance.now();
      const step = (now: number) => {
        const t = Math.min(1, (now - t0) / COUNT_MS);
        const eased = 1 - Math.pow(1 - t, 3);
        setPayout(SERIES.deposit + (SERIES.payout - SERIES.deposit) * eased);
        if (t < 1) raf = requestAnimationFrame(step);
      };
      raf = requestAnimationFrame(step);
    };
    const io = new IntersectionObserver(
      ([e]) => {
        if (!e.isIntersecting || lock) return;
        lock = window.setTimeout(() => {
          clearInterval(drift);
          setRate(SERIES.rate);
          setLocked(true);
          count = window.setTimeout(countUp, SWEEP_MS * 0.6);
        }, 1400);
      },
      { threshold: 0.9 },
    );
    io.observe(el);
    return () => {
      clearInterval(drift);
      clearTimeout(lock);
      clearTimeout(count);
      cancelAnimationFrame(raf);
      io.disconnect();
    };
  }, []);

  /* Hovering the ring names the day under the pointer. The pointer is put
     back into the ring's own units and squashed onto a circle, so its
     angle is the angle the ticks were laid out on. */
  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "mouse") return;
    const box = e.currentTarget.getBoundingClientRect();
    const x = (((e.clientX - box.left) / box.width) * 600 - RING.cx) / RING.rx;
    const y = (((e.clientY - box.top) / box.height) * 150 - RING.cy) / RING.ry;
    const r = Math.hypot(x, y);
    if (r < 0.78 || r > 1.25) return setDay(null);
    const turn = (Math.atan2(y, x) + Math.PI / 2 + Math.PI * 2) % (Math.PI * 2);
    setDay(Math.round((turn / (Math.PI * 2)) * SERIES.days) % SERIES.days);
  };
  const tip = day === null ? null : TICKS[day];

  const ticks = (near: boolean) =>
    TICKS.filter((t) => t.near === near).map((t) => (
      <line
        key={t.i}
        x1={t.x1}
        y1={t.y1}
        x2={t.x2}
        y2={t.y2}
        className={`vh-tick${t.major ? " vh-tick-major" : ""}${t.i === day ? " vh-tick-on" : ""}`}
        style={{ transitionDelay: locked && day === null ? `${t.i * 7}ms` : "0ms" }}
      />
    ));

  return (
    <div ref={ref} className={`vh-orbitrate${locked ? " locked" : ""}`}>
      <div className="vh-ring" onPointerMove={onMove} onPointerLeave={() => setDay(null)}>
        {/* the far half, behind the number */}
        <svg className="vh-ring-svg vh-ring-far" viewBox="0 0 600 150" aria-hidden="true">
          <defs>
            <radialGradient id="vh-ring-glow" cx="0.5" cy="0.5" r="0.5">
              <stop offset="0" stopColor="#fff" stopOpacity="0.1" />
              <stop offset="1" stopColor="#fff" stopOpacity="0" />
            </radialGradient>
          </defs>
          <ellipse cx={RING.cx} cy={RING.cy} rx="200" ry="70" fill="url(#vh-ring-glow)" />
          <ellipse cx={RING.cx} cy={RING.cy} rx={RING.rx} ry={RING.ry} className="vh-ring-line" />
          {ticks(false)}
          <circle r="2.6" className="vh-ring-light">
            <animateMotion dur="4.5s" repeatCount="indefinite" path={RING_PATH} />
          </circle>
          {/* once locked, the term passing: one slow lap every eight seconds */}
          <circle r="2" className="vh-ring-time">
            <animateMotion dur="8s" repeatCount="indefinite" path={RING_PATH} />
          </circle>
          <rect
            x={RING.cx - 5}
            y={RING.cy - RING.ry - 5}
            width="10"
            height="10"
            transform={`rotate(45 ${RING.cx} ${RING.cy - RING.ry})`}
            className="vh-ring-node"
          />
        </svg>

        <div className="vh-rate">
          <DriftLock />
          <span className="vh-rate-num">{rate.toFixed(2)}</span>
          <span className="vh-unit">
            <span className="vh-pc">%</span>
            <span className="vh-unit-word">{locked ? "fixed" : "moving"}</span>
          </span>
        </div>

        {/* the near half, in front of it */}
        <svg className="vh-ring-svg vh-ring-near" viewBox="0 0 600 150" aria-hidden="true">
          {ticks(true)}
        </svg>

        {tip && (
          <span
            className="vh-day-tip"
            style={{ left: `${(tip.x2 / 600) * 100}%`, top: `${(tip.y2 / 150) * 100}%` }}
            data-below={tip.near ? "" : undefined}
            aria-hidden="true"
          >
            Day {tip.i + 1} of {SERIES.days}
          </span>
        )}
      </div>

      {/* The one line of words: the rate in money. It holds its place
          while the rate is loose and arrives once it locks. */}
      <p className="vh-money">
        Put in <strong>{dollars(SERIES.deposit)}</strong>
        <span className="vh-money-arrow" aria-hidden="true">
          <ArrowRight size={14} />
        </span>
        get <strong className="vh-money-out">{dollars(payout)}</strong> back on {SERIES.maturity}.
        {/* the honesty note, one tap away rather than one line long */}
        <button
          type="button"
          className="vh-money-info"
          title={ILLUSTRATIVE_NOTE}
          aria-expanded={note}
          aria-label="About these numbers"
          onClick={() => setNote((n) => !n)}
          onBlur={() => setNote(false)}
        >
          <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
            <circle cx="8" cy="8" r="7.25" fill="none" stroke="currentColor" strokeWidth="1" />
            <circle cx="8" cy="4.9" r="0.95" fill="currentColor" />
            <path d="M8 7.2v4.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </button>
        {note && (
          <span className="vh-money-note" role="note">
            {ILLUSTRATIVE_NOTE}
          </span>
        )}
      </p>
    </div>
  );
}
