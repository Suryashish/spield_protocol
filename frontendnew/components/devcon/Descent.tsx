"use client";

import { useEffect, useRef } from "react";

/**
 * The way down from the ecosystem into the mechanism, on the new vision.
 *
 * The two sections share a centre line: Spield's core sits at the middle
 * of the orbits, and the deposit stream (DepositFlow) comes over the lip
 * of the next section straight below it. Between them was a band of empty
 * sky, and the stream began in mid-air. This joins them: a beam of light
 * pours out of the core and becomes the stream.
 *
 * It is drawn by the scroll, not on a timer. The beam is lit down to a
 * line a little below the middle of the screen, so it runs ahead of the
 * reader and pulls back up if they scroll back, with a spark at its tip
 * and a few points of light falling inside it. It goes from white at the
 * core to the deposit's blue at the bottom and fades out across the top
 * of the stream, so the hand-off has no seam.
 *
 * The orbits get a depth of their own at the same time. Once they are
 * above the middle of the screen they lag the scroll and draw back a
 * little, so they read as further away than the stream they pour into.
 * Both are done here, in one frame, because the beam starts at the core
 * and has to know exactly where the core has been moved to.
 *
 * If no orbit frame is on screen, the beam rises from the foot of the
 * section instead, faded in from nothing.
 */

/** how far down the screen the beam is lit to, as a share of its height */
const LIT = 0.76;
/** how much of the scroll the orbits lag by once they are leaving */
const DEPTH = 0.2;
/** how far into the top of the stream the beam carries before it is gone */
const INTO_STREAM = 100;

export default function Descent() {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const root = ref.current;
    const body = root?.parentElement;
    const beam = root?.querySelector<HTMLElement>(".vd-beam");
    if (!root || !body || !beam) return;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;

    const section = body.querySelector<HTMLElement>(".vision-sections > section:first-child");
    /* the orbits are drawn twice, one frame per width; the one on screen
       is picked at every layout, since a resize can swap them */
    const stages = Array.from(section?.querySelectorAll<HTMLElement>(".vps-stage") ?? []);
    let stage: HTMLElement | null = null;
    const flow = body.querySelector<HTMLElement>("#split .flow");
    if (!section || !flow) return;

    /* page positions, measured with the orbits at rest */
    let bodyTop = 0;
    let stageMid = 0;
    let coreFromMid = 0;
    let from = 0;
    let to = 0;
    let orbits = false;

    const layout = () => {
      for (const s of stages) {
        s.style.translate = "";
        s.style.scale = "";
      }
      bodyTop = body.getBoundingClientRect().top + scrollY;
      stage = stages.find((s) => s.offsetParent !== null) ?? null;
      orbits = !!stage;
      if (orbits && stage) {
        const s = stage.getBoundingClientRect();
        const core = stage.querySelector(".vps-core-node")!.getBoundingClientRect();
        stageMid = s.top + scrollY + s.height / 2;
        coreFromMid = core.top + scrollY + core.height / 2 - stageMid;
        from = stageMid + coreFromMid;
        root.dataset.from = "core";
      } else {
        const sec = section.getBoundingClientRect();
        from = sec.bottom + scrollY - 40;
        root.dataset.from = "foot";
      }
      const f = flow.getBoundingClientRect();
      to = f.top + scrollY + INTO_STREAM;
      apply();
    };

    let raf = 0;
    const apply = () => {
      raf = 0;
      const vh = innerHeight;
      let top = from;

      if (orbits && stage && !reduce) {
        /* nothing moves while the orbits are below the middle of the
           screen, so they are exactly where they were placed when read */
        const leaving = Math.max(0, scrollY + vh / 2 - stageMid);
        const ty = leaving * DEPTH;
        const sc = 1 - Math.min(0.06, (leaving / vh) * 0.07);
        stage.style.translate = `0 ${ty.toFixed(1)}px`;
        stage.style.scale = sc.toFixed(4);
        top = stageMid + ty + coreFromMid * sc;
      }

      const len = Math.max(0, to - top);
      beam.style.top = `${(top - bodyTop).toFixed(1)}px`;
      beam.style.height = `${len.toFixed(1)}px`;
      const lit = reduce ? 1 : Math.min(1, Math.max(0, (scrollY + vh * LIT - top) / (len || 1)));
      beam.style.setProperty("--lit", lit.toFixed(4));
      root.dataset.pouring = lit > 0 && lit < 1 ? "true" : "false";
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(apply);
    };

    layout();
    /* the sections reveal and load after mount, which moves both ends */
    const ro = new ResizeObserver(() => layout());
    ro.observe(body);
    addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      removeEventListener("scroll", onScroll);
      for (const s of stages) {
        s.style.translate = "";
        s.style.scale = "";
      }
    };
  }, []);

  return (
    <div ref={ref} className="vd" aria-hidden="true">
      <div className="vd-beam">
        <div className="vd-lit">
          <span className="vd-haze" />
          <span className="vd-line" />
          {DROPS.map((d, i) => (
            <span
              key={i}
              className="vd-drop"
              style={{ "--x": `${d.x}px`, "--dur": `${d.dur}s`, "--delay": `${d.delay}s`, "--s": `${d.s}px` } as React.CSSProperties}
            />
          ))}
        </div>
        <span className="vd-head" />
      </div>
    </div>
  );
}

/* the points of light falling down the beam: a little either side of the
   line, at their own pace, so the fall never reads as a pattern */
const DROPS = [
  { x: -3, dur: 2.6, delay: 0, s: 2 },
  { x: 2, dur: 3.4, delay: 0.9, s: 1.5 },
  { x: -1, dur: 2.2, delay: 1.6, s: 1.5 },
  { x: 4, dur: 3.9, delay: 0.4, s: 1 },
  { x: -5, dur: 3.1, delay: 2.2, s: 1 },
  { x: 1, dur: 2.8, delay: 1.2, s: 2 },
  { x: -2, dur: 4.4, delay: 2.9, s: 1 },
];
