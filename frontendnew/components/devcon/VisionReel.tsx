"use client";

import { useEffect, useId, useRef } from "react";
import { SERIES } from "@/lib/series";

/**
 * The mechanism's three beats, redrawn for the new vision.
 *
 * The classic cards play three illustrated reels. These keep what each
 * reel says and tell it in the vision's own language (worlds, orbits,
 * trajectories, light) instead of characters:
 *
 * 01 Deposit, "Everyone in orbit". The reel introduces who Spield is for:
 *    savers, treasuries and businesses, yield traders, liquidity
 *    providers. Here a deposit falls as light into one world, and the four
 *    of them orbit it, a caption naming each in turn as its orbit lights.
 * 02 Split, "Two paths". The reel shows PT pulled up to $1.00 at maturity
 *    in a market built for time-decaying yield. Here one beam splits:
 *    PT climbs a smooth arc and docks on a star at 1.0000 at maturity,
 *    YT rides a wavering path beneath it.
 * 03 Choose, "Small body, wide pull". The reel is yield exposure: a small
 *    YT holding swinging a large share of yield. Here a tiny body draws
 *    the yield of a whole position in toward it, with the exposure and its
 *    price above and the two doors (PT or YT) beneath.
 *
 * Every moving part is SMIL, not CSS, so the one SVG clock drives all of
 * it: `pauseAnimations()` holds a card exactly like pausing its video, and
 * `setCurrentTime()` puts a card that has never played on a composed frame
 * instead of an empty first one.
 */

/** `true` plays, `false` holds, `null` plays whenever it is on screen */
export default function VisionReel({ beat, live }: { beat: number; live: boolean | null }) {
  const ref = useRef<SVGSVGElement>(null);
  const started = useRef(false);

  useEffect(() => {
    const svg = ref.current;
    if (!svg) return;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const run = (on: boolean) => {
      if (on && !reduce) {
        svg.unpauseAnimations();
        started.current = true;
      } else {
        svg.pauseAnimations();
        /* a card that has never run rests on its composed frame */
        if (!started.current) svg.setCurrentTime(REST[beat] ?? 3);
      }
    };
    if (live !== null) {
      run(live);
      return;
    }
    run(false);
    const io = new IntersectionObserver(([e]) => run(e.isIntersecting), { threshold: 0.2 });
    io.observe(svg);
    return () => io.disconnect();
  }, [live, beat]);

  return (
    <svg
      ref={ref}
      className="vr"
      viewBox="0 0 300 400"
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
    >
      <Sky />
      {beat === 0 && <Orbit />}
      {beat === 1 && <Paths />}
      {beat === 2 && <Pull />}
    </svg>
  );
}

/** the second each scene rests on before it has ever played */
const REST = [3.2, 4.4, 2.6];

/* ---------- shared: a little sky, and the beat's label ---------- */

const STARS: Array<[number, number, number]> = [
  [22, 52, 0.5], [64, 92, 0.3], [150, 46, 0.4], [214, 54, 0.5], [270, 30, 0.3],
  [252, 150, 0.35], [30, 176, 0.3], [284, 238, 0.4], [16, 300, 0.35], [78, 386, 0.3],
  [236, 372, 0.4], [196, 112, 0.25], [44, 248, 0.25], [176, 318, 0.2],
];

function Sky() {
  return (
    <g className="vr-sky">
      <rect width="300" height="400" fill="#030303" />
      {STARS.map(([x, y, o], i) => (
        <circle key={i} cx={x} cy={y} r={0.7} fill="#fff" opacity={o} />
      ))}
    </g>
  );
}

function Label({ n, name }: { n: string; name: string }) {
  return (
    <text x="20" y="30" className="vr-label">
      {n} <tspan className="vr-label-dim">&middot; {name}</tspan>
    </text>
  );
}

/** opacity steps that show item `i` of `n` for its share of a loop */
function turn(i: number, n: number, lo: number, hi: number) {
  const a = i / n;
  const b = (i + 1) / n;
  const f = 0.03;
  const pts: Array<[number, number]> = [];
  if (a > 0) pts.push([0, lo], [a, lo]);
  pts.push([a + (a === 0 ? 0 : f), hi], [b - f, hi], [b, lo]);
  if (b < 1) pts.push([1, lo]);
  return {
    values: pts.map((p) => p[1]).join(";"),
    keyTimes: pts.map((p) => +p[0].toFixed(4)).join(";"),
  };
}

/** a full ellipse as a path, for animateMotion */
const ellipse = (cx: number, cy: number, rx: number, ry: number) =>
  `M${cx - rx},${cy} a${rx},${ry} 0 1,0 ${rx * 2},0 a${rx},${ry} 0 1,0 ${-rx * 2},0`;

/* ---------- 01 · everyone in orbit ---------- */

const ROLES = [
  { who: "Savers", what: "Lock a fixed return" },
  { who: "Treasuries", what: "Plan around predictable cash flow" },
  { who: "Yield traders", what: "Take a view on future yield" },
  { who: "Liquidity providers", what: "Power the market, earn swap fees" },
];
const RINGS = [
  { rx: 62, ry: 17, dur: 7 },
  { rx: 86, ry: 25, dur: 10 },
  { rx: 110, ry: 32, dur: 13 },
  { rx: 133, ry: 40, dur: 17 },
];
const CYCLE = 12;

function Orbit() {
  const id = useId().replace(/:/g, "");
  const cx = 150;
  const cy = 228;
  const rings = () =>
    RINGS.map((r, i) => {
      const t = turn(i, RINGS.length, 0.16, 0.75);
      return (
        <g key={i}>
          <ellipse cx={cx} cy={cy} rx={r.rx} ry={r.ry} className="vr-ring" strokeOpacity="0.16">
            <animate attributeName="stroke-opacity" dur={`${CYCLE}s`} repeatCount="indefinite" values={t.values} keyTimes={t.keyTimes} />
          </ellipse>
          <circle r={i === 1 || i === 3 ? 2.6 : 2} className="vr-body">
            <animateMotion dur={`${r.dur}s`} repeatCount="indefinite" path={ellipse(cx, cy, r.rx, r.ry)} />
          </circle>
        </g>
      );
    });

  return (
    <g>
      <Label n="01" name="Deposit" />
      <defs>
        <radialGradient id={`${id}w`} cx="0.5" cy="0.12" r="0.9">
          <stop offset="0" stopColor="#3a3a37" />
          <stop offset="0.4" stopColor="#121211" />
          <stop offset="1" stopColor="#030303" />
        </radialGradient>
        <linearGradient id={`${id}r`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity="0.8" />
          <stop offset="0.45" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={`${id}s`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity="0" />
          <stop offset="1" stopColor="#fff" stopOpacity="0.45" />
        </linearGradient>
        {/* the half of each orbit nearer to us, drawn again over the world */}
        <clipPath id={`${id}f`}>
          <rect x="0" y={cy} width="300" height="200" />
        </clipPath>
        <radialGradient id={`${id}g`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#fff" stopOpacity="0.14" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
      </defs>

      {/* the deposit: USDC falling as light into the world */}
      <text x={cx} y="74" className="vr-tag" textAnchor="middle">USDC</text>
      <line x1={cx} y1="84" x2={cx} y2={cy - 40} stroke={`url(#${id}s)`} strokeWidth="1" />
      {[0, 0.8, 1.6].map((b) => (
        <circle key={b} r="1.8" className="vr-body">
          <animateMotion dur="2.4s" begin={`${b}s`} repeatCount="indefinite" path={`M${cx},86 L${cx},${cy - 42}`} />
          <animate attributeName="opacity" dur="2.4s" begin={`${b}s`} repeatCount="indefinite" values="0;1;1;0" keyTimes="0;0.15;0.8;1" />
        </circle>
      ))}

      <circle cx={cx} cy={cy} r="92" fill={`url(#${id}g)`} />
      <g transform={`rotate(-12 ${cx} ${cy})`}>{rings()}</g>
      <circle cx={cx} cy={cy} r="38" fill={`url(#${id}w)`} />
      <circle cx={cx} cy={cy} r="37.6" fill="none" stroke={`url(#${id}r)`} strokeWidth="0.8" />
      <g transform={`rotate(-12 ${cx} ${cy})`} clipPath={`url(#${id}f)`}>
        {rings()}
      </g>
      <text x={cx} y={cy + 4} className="vr-tag vr-tag-on" textAnchor="middle">Blend</text>

      {/* who is in orbit, one at a time, with their ring */}
      {ROLES.map((r, i) => {
        const t = turn(i, ROLES.length, 0, 1);
        return (
          <g key={r.who} opacity="0">
            <animate attributeName="opacity" dur={`${CYCLE}s`} repeatCount="indefinite" values={t.values} keyTimes={t.keyTimes} />
            <text x={cx} y="346" className="vr-who" textAnchor="middle">{r.who}</text>
            <text x={cx} y="366" className="vr-what" textAnchor="middle">{r.what}</text>
          </g>
        );
      })}
    </g>
  );
}

/* ---------- 02 · two paths ---------- */

const PT_PATH = "M104,262 C150,262 196,236 228,170 S258,118 266,114";
const YT_PATH = "M104,262 C126,286 146,300 168,284 S204,248 222,272 S256,306 284,286";
const LOOP = 8;

function Paths() {
  const id = useId().replace(/:/g, "");
  /* both travel in the first half of the loop and then hold, so the
     frame reads finished before it begins again */
  const motion = { dur: `${LOOP}s`, repeatCount: "indefinite", keyPoints: "0;1;1", keyTimes: "0;0.55;1", calcMode: "linear" } as const;
  const draw = { dur: `${LOOP}s`, repeatCount: "indefinite", values: "1;0;0;1", keyTimes: "0;0.55;0.94;1" } as const;
  return (
    <g>
      <Label n="02" name="Split" />
      <defs>
        <linearGradient id={`${id}in`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#fff" stopOpacity="0" />
          <stop offset="1" stopColor="#fff" stopOpacity="0.8" />
        </linearGradient>
        <radialGradient id={`${id}g`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#fff" stopOpacity="0.55" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
      </defs>

      {/* par, and the maturity it is reached at */}
      <line x1="40" y1="114" x2="290" y2="114" className="vr-guide" />
      <text x="40" y="106" className="vr-tag">par</text>
      <line x1="266" y1="114" x2="266" y2="350" className="vr-guide" />

      {/* the deposit arriving as one beam, and the split */}
      <line x1="16" y1="262" x2="100" y2="262" stroke={`url(#${id}in)`} strokeWidth="1.2" />
      <circle r="1.8" className="vr-body">
        <animateMotion dur="1.6s" repeatCount="indefinite" path="M16,262 L100,262" />
        <animate attributeName="opacity" dur="1.6s" repeatCount="indefinite" values="0;1;1;0" keyTimes="0;0.2;0.85;1" />
      </circle>
      <rect x="99" y="257" width="10" height="10" transform="rotate(45 104 262)" className="vr-diamond" />

      {/* PT: pulled up to par */}
      <path d={PT_PATH} pathLength={1} className="vr-pt" strokeDasharray="1" strokeDashoffset="1">
        <animate attributeName="stroke-dashoffset" {...draw} />
      </path>
      {/* YT: the floating yield, wavering under it */}
      <path d={YT_PATH} className="vr-yt" />

      <circle r="10" fill={`url(#${id}g)`}>
        <animateMotion path={PT_PATH} {...motion} />
      </circle>
      <circle r="3.2" className="vr-body">
        <animateMotion path={PT_PATH} {...motion} />
      </circle>
      <circle r="2.4" className="vr-body vr-body-dim">
        <animateMotion path={YT_PATH} {...motion} />
      </circle>

      {/* the star PT docks on */}
      <path
        d="M266 100 Q268 112 280 114 Q268 116 266 128 Q264 116 252 114 Q264 112 266 100 Z"
        className="vr-star"
        opacity="0.35"
      >
        <animate attributeName="opacity" dur={`${LOOP}s`} repeatCount="indefinite" values="0.35;0.35;1;1;0.35" keyTimes="0;0.5;0.56;0.94;1" />
      </path>
      <text x="262" y="88" className="vr-value" textAnchor="end">1.0000</text>

      <text x="196" y="160" className="vr-tag vr-tag-on" textAnchor="end">PT &middot; principal</text>
      <text x="200" y="316" className="vr-tag" textAnchor="middle">YT &middot; yield</text>

      {/* time */}
      <line x1="20" y1="350" x2="284" y2="350" className="vr-axis" />
      {[60, 112, 164, 216].map((x) => (
        <line key={x} x1={x} y1="347" x2={x} y2="353" className="vr-axis" />
      ))}
      <text x="20" y="370" className="vr-tag">today</text>
      <text x="284" y="370" className="vr-tag vr-tag-on" textAnchor="end">maturity</text>
    </g>
  );
}

/* ---------- 03 · small body, wide pull ---------- */

const MOTES = 10;

function Pull() {
  const id = useId().replace(/:/g, "");
  const cx = 150;
  const cy = 244;
  return (
    <g>
      <Label n="03" name="Choose" />
      <defs>
        <radialGradient id={`${id}g`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#fff" stopOpacity="0.8" />
          <stop offset="0.3" stopColor="#fff" stopOpacity="0.18" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
      </defs>

      {/* what the small body is worth, and what it costs */}
      <text x={cx} y="74" className="vr-tag" textAnchor="middle">yield exposure</text>
      <text x={cx} y="122" className="vr-big" textAnchor="middle">{SERIES.ytLeverage}&times;</text>
      <text x={cx} y="144" className="vr-tag" textAnchor="middle">
        for {SERIES.ytPrice.toFixed(4)} &middot; illustrative
      </text>

      {/* the pull: rings of exposure going out */}
      {[0, 1, 2].map((k) => (
        <circle key={k} cx={cx} cy={cy} r="8" className="vr-wave">
          <animate attributeName="r" dur="3.6s" begin={`${k * 1.2}s`} repeatCount="indefinite" values="8;80" />
          <animate attributeName="opacity" dur="3.6s" begin={`${k * 1.2}s`} repeatCount="indefinite" values="0.55;0" />
        </circle>
      ))}
      <circle cx={cx} cy={cy} r="80" className="vr-ring" strokeOpacity="0.1" />

      {/* and a whole position's yield drawn in toward it */}
      {Array.from({ length: MOTES }, (_, i) => {
        const a = (i / MOTES) * Math.PI * 2 + 0.3;
        const x = cx + Math.cos(a) * 84;
        const y = cy + Math.sin(a) * 84;
        const begin = `${(i * 0.37).toFixed(2)}s`;
        return (
          <circle key={i} r="1.6" className="vr-body" opacity="0">
            <animateMotion dur="2.6s" begin={begin} repeatCount="indefinite" path={`M${x.toFixed(1)},${y.toFixed(1)} L${cx},${cy}`} />
            <animate attributeName="opacity" dur="2.6s" begin={begin} repeatCount="indefinite" values="0;0.9;0.9;0" keyTimes="0;0.2;0.85;1" />
          </circle>
        );
      })}

      <circle cx={cx} cy={cy} r="20" fill={`url(#${id}g)`} />
      <circle cx={cx} cy={cy} r="4.4" className="vr-body" />
      <text x={cx + 14} y={cy - 12} className="vr-tag vr-tag-on">YT</text>

      {/* the two doors */}
      <line x1={cx} y1="336" x2={cx} y2="374" className="vr-guide" />
      <text x="84" y="348" className="vr-who" textAnchor="middle">PT</text>
      <text x="84" y="366" className="vr-what" textAnchor="middle">1.0000 at maturity</text>
      <text x="216" y="348" className="vr-who" textAnchor="middle">YT</text>
      <text x="216" y="366" className="vr-what" textAnchor="middle">a full position&rsquo;s yield</text>
    </g>
  );
}
