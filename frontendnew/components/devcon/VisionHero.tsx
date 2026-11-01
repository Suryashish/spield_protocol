"use client";

import { useEffect, useRef, useState } from "react";
import { SERIES, fmtUsd, fmtInt } from "@/lib/series";
import { ArrowRight, DriftLock } from "@/components/icons";
import Illustrative from "@/components/Illustrative";
import { ClassicLink } from "@/components/edition/EditionToggle";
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
 * orbit. The copy panel has no depth, so it travels with the page and
 * rises over the sinking world. The foreground bokeh has a negative depth,
 * so it runs ahead of the scroll and reads as nearer than the page. The
 * world is opaque, so the headline sets below its horizon. `--p` runs 0
 * to 1 over the first screen for the pieces that are triggered by the
 * scroll rather than carried by it (see Scene.tsx).
 */
export default function VisionHero() {
  const heroRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const hero = heroRef.current;
    if (!hero) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      hero.style.setProperty("--p", "1");
      return;
    }
    const layers = Array.from(hero.querySelectorAll<HTMLElement>("[data-depth]"), (el) => ({
      el,
      depth: Number(el.dataset.depth),
    }));
    let raf = 0;
    const apply = () => {
      raf = 0;
      const y = Math.min(scrollY, innerHeight * 1.2);
      hero.style.setProperty("--p", Math.min(1, y / (innerHeight * 0.8)).toFixed(3));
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
        <div className="vh-meta vh-in" style={{ "--d": "100ms" } as React.CSSProperties}>
          <span className="vh-kicker">
            <span className="pulse-dot" aria-hidden="true" />
            Fixed income on Stellar
          </span>
          <span className="vh-series" aria-hidden="true">
            Series &middot; Dec 2026 &middot; Illustrative
          </span>
        </div>

        <div className="vh-mark" data-depth="0.42">
          <StoneTitle className="vh-in" />
        </div>

        <Axis />
      </div>

      {/* The moon has a zone of its own under the headline, and moves at its
          own depth, lagging the scroll. The copy is a separate panel below
          it, on the page's own black, so the two never share a surface: as
          the page scrolls the panel rises over the sinking moon. */}
      <div className="vh-world">
        <div className="vh-moon" data-depth="0.2">
          <Orbit />
          <Planet />
          <Flare />
        </div>
      </div>

      <div className="vh-panel">
        <div className="vh-content">
          <p className="vh-tagline vh-in" style={{ "--d": "900ms" } as React.CSSProperties}>
            Fixed return.
            <br />
            Yield leverage.
          </p>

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

          <ClassicLink className="vh-classic" />
        </div>

        <Plate />
      </div>

      <Bokeh />
    </section>
  );
}

/* ---------- the rate: loose until you reach it, then it locks ---------- */

function Readout() {
  const ref = useRef<HTMLDivElement>(null);
  const [rate, setRate] = useState(SERIES.rate - 0.09);
  const [locked, setLocked] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setRate(SERIES.rate);
      setLocked(true);
      return;
    }
    /* a market rate wandering a few basis points either side of 8.33 */
    let v = SERIES.rate - 0.09;
    const drift = window.setInterval(() => {
      v += (Math.random() - 0.5) * 0.05 + (SERIES.rate - 0.09 - v) * 0.12;
      setRate(v);
    }, 150);
    let lock = 0;
    const io = new IntersectionObserver(
      ([e]) => {
        if (!e.isIntersecting || lock) return;
        lock = window.setTimeout(() => {
          clearInterval(drift);
          setRate(SERIES.rate);
          setLocked(true);
        }, 1400);
      },
      { threshold: 1 },
    );
    io.observe(el);
    return () => {
      clearInterval(drift);
      clearTimeout(lock);
      io.disconnect();
    };
  }, []);

  return (
    <div ref={ref} className={`vh-readout${locked ? " locked" : ""}`}>
      <span className="vh-readout-meta">
        <span>{locked ? "Fixed APY" : "Market rate"}</span>
        <span className="vh-dot" aria-hidden="true" />
        <span>{SERIES.days} days</span>
        <span className="vh-dot vh-dot-illus" aria-hidden="true" />
        <Illustrative tone="stage" className="readout-illus" />
      </span>
      <div className="vh-rate mono">
        <DriftLock />
        <span>{rate.toFixed(2)}</span>
        <span className="vh-pc">%</span>
      </div>
      <span className="vh-status" aria-live="polite">
        {locked ? <>Locked &middot; yours for {SERIES.days} days</> : " "}
      </span>
    </div>
  );
}

/* ---------- the terms, set along the bottom of the world ---------- */

function Plate() {
  /* a ledger closes about every five and a half seconds on Stellar */
  const [ledger, setLedger] = useState<number>(SERIES.ledgerStart);
  useEffect(() => {
    const id = window.setInterval(() => setLedger((l) => l + 1), 5500);
    return () => clearInterval(id);
  }, []);

  return (
    <div className="vh-plate" aria-hidden="true">
      <span>
        <Illustrative tone="stage" label="Example" />
        {fmtInt(SERIES.deposit)} <span className="vh-plate-dim">&rarr;</span>{" "}
        <span className="vh-plate-val">{fmtUsd(SERIES.payout)}</span> USDC
      </span>
      <span className="vh-plate-sep vh-plate-opt" />
      <span className="vh-plate-opt">matures {SERIES.maturity}</span>
      <span className="vh-plate-sep vh-plate-opt" />
      <span className="vh-plate-opt">
        backing <span className="vh-plate-val">${fmtInt(SERIES.backingStart)}</span>
      </span>
      <span className="vh-plate-sep vh-plate-opt" />
      <span className="vh-plate-opt">
        <span className="pulse-dot" /> ledger <span className="vh-plate-val">{fmtInt(ledger)}</span>
      </span>
    </div>
  );
}
