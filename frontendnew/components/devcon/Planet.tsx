"use client";

import { useEffect, useRef } from "react";
import Baked from "./Baked";

/**
 * The world the new vision stands on: a sphere far wider than the screen,
 * so only its crown shows, with the stone of its surface catching light at
 * the top and falling away into night with stars across it.
 *
 * Two layers. The picture is the body, its rock and its atmosphere, and it
 * is opaque black inside the circle, so the headline sinks behind the horizon
 * as the page scrolls. The limb is feathered rather than cut, with a wide
 * haze beyond it, so the world sits in the sky instead of on top of it.
 * The canvas over it is the starfield, drawn only inside the circle: dust
 * packed toward the rim where the poster's surface is lit, a thinner field
 * across the interior, and a few four-point sparkles that
 * breathe. The dust is drawn once to an offscreen layer; each frame only
 * composites it and redraws the sparkles.
 */
export default function Planet() {
  /* The lit crown (haze, limb and rock, down to y 420) is rendered ahead of
     time by scripts/bake-night-art.mjs and shown as an image: Safari re-runs
     the rock filter and its masks on the CPU on every paint (Baked.tsx).
     Below the crown the world is plain black with its limb off the sides
     of the screen, so a plain black disc stands in for it, overlapping the
     picture by one unit so the two never show a seam. */
  return (
    <>
      <svg className="vp" viewBox="0 0 1000 1000" aria-hidden="true">
        <defs>
          <clipPath id="vp-below">
            <rect x="-100" y="419" width="1200" height="700" />
          </clipPath>
        </defs>
        <circle cx="500" cy="500" r="500" fill="#000" clipPath="url(#vp-below)" />
      </svg>
      {/* 1.12 x the sphere's 118vw */}
      <Baked name="planet-crown" className="vp-crown" sizes="133vw" priority />
      <Dust />
    </>
  );
}

type Sparkle = { x: number; y: number; r: number; phase: number; speed: number };

function Dust() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    const host = canvas?.parentElement;
    if (!canvas || !host) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;

    let layer: HTMLCanvasElement | null = null;
    let sparkles: Sparkle[] = [];
    let w = 0;
    let h = 0;
    let dpr = 1;

    /* the planet is `width: 118vw`, centred, apex at the top of the host */
    const build = () => {
      dpr = Math.min(devicePixelRatio || 1, 2);
      w = host.clientWidth;
      h = host.clientHeight;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      const planet = host.querySelector<SVGElement>(".vp");
      const R = (planet?.getBoundingClientRect().width ?? w * 1.18) / 2;
      const cx = w / 2;
      const cy = R;

      /* seeded so a resize redraws the same sky, not a new one */
      let seed = 7;
      const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
      const inside = (x: number, y: number) => y >= 0 && y <= h && (x - cx) ** 2 + (y - cy) ** 2 < R * R;

      layer = document.createElement("canvas");
      layer.width = canvas.width;
      layer.height = canvas.height;
      const l = layer.getContext("2d")!;
      l.scale(dpr, dpr);

      const area = (w * h) / 1e6;
      /* dust: depth below the limb is exponential, so it packs at the rim */
      for (let i = 0; i < 2600 * area; i++) {
        const a = Math.PI * (1.04 + rand() * 0.92);
        /* offset off the limb itself, so the dust thickens just inside the
           feathered edge instead of drawing a dotted line along it */
        const depth = R * 0.012 - Math.log(1 - rand()) * R * 0.07;
        const x = cx + Math.cos(a) * (R - depth);
        const y = cy + Math.sin(a) * (R - depth);
        if (!inside(x, y)) continue;
        l.fillStyle = `rgba(255,255,255,${(0.12 + rand() * 0.5).toFixed(3)})`;
        const s = 0.4 + rand() * 0.9;
        l.fillRect(x, y, s, s);
      }
      /* the open field */
      for (let i = 0; i < 420 * area; i++) {
        const x = rand() * w;
        const y = rand() * h;
        if (!inside(x, y)) continue;
        l.fillStyle = `rgba(255,255,255,${(0.2 + rand() * 0.6).toFixed(3)})`;
        const s = 0.6 + rand() * 1.1;
        l.fillRect(x, y, s, s);
      }
      sparkles = [];
      /* kept out of the column the copy is set in, so none lands on a word */
      const column = Math.min(400, w * 0.36);
      for (let i = 0; i < 40 * area + 8; i++) {
        const x = rand() * w;
        const y = 40 + rand() * (h - 40);
        if (!inside(x, y) || Math.abs(x - cx) < column) continue;
        sparkles.push({ x, y, r: 2.2 + rand() * 3.6, phase: rand() * Math.PI * 2, speed: 0.5 + rand() * 0.9 });
      }
    };

    const sparkle = (s: Sparkle, alpha: number) => {
      const { x, y, r } = s;
      const k = r * 0.22;
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.moveTo(x, y - r);
      ctx.quadraticCurveTo(x + k, y - k, x + r, y);
      ctx.quadraticCurveTo(x + k, y + k, x, y + r);
      ctx.quadraticCurveTo(x - k, y + k, x - r, y);
      ctx.quadraticCurveTo(x - k, y - k, x, y - r);
      ctx.fill();
    };

    const draw = (t: number) => {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (layer) ctx.drawImage(layer, 0, 0);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = "#fff";
      for (const s of sparkles) {
        const a = reduce ? 0.85 : 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(s.phase + (t / 1000) * s.speed));
        sparkle(s, a);
      }
      ctx.globalAlpha = 1;
    };

    build();
    draw(0);

    let raf = 0;
    let last = 0;
    let visible = false;
    const loop = (t: number) => {
      raf = requestAnimationFrame(loop);
      /* sparkles breathe slowly; 30fps is plenty and halves the cost */
      if (t - last < 33) return;
      last = t;
      draw(t);
    };
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting;
      cancelAnimationFrame(raf);
      if (visible && !reduce) raf = requestAnimationFrame(loop);
    });
    io.observe(canvas);

    let resizeTimer = 0;
    const onResize = () => {
      clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        build();
        draw(performance.now());
      }, 150);
    };
    addEventListener("resize", onResize);

    return () => {
      cancelAnimationFrame(raf);
      io.disconnect();
      clearTimeout(resizeTimer);
      removeEventListener("resize", onResize);
    };
  }, []);

  return <canvas ref={ref} className="vp-dust" aria-hidden="true" />;
}
