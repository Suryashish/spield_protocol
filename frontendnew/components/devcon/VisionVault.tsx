"use client";

import { fmtInt, fmtUsd } from "@/lib/series";
import { PRESETS, TERMS } from "@/lib/vault";
import { useVaultQuote } from "@/lib/useVaultQuote";
import Illustrative from "@/components/Illustrative";

/**
 * The vault's instrument, on the new vision: the term drawn as a
 * trajectory.
 *
 * One curve of light leaves today (a small world, bottom left) and rises
 * across a year. The three maturities sit on it as the vision's diamonds,
 * each placed by its real day count, so the later dates are further along
 * and, because they pay more, higher up: the curve is the rate curve. The
 * chosen date lights the curve from today to its node and drops a hairline
 * from it, like the hero's axis. Nothing loops; the curve only moves when
 * the reader does something.
 *
 * Underneath, money in on the left, under today, and money out on the
 * right, under the end of the curve, each down to a label, a number and
 * one short line. Same quote and same decline as the classic card
 * (components/VaultSection.tsx), with no action of its own; over capacity
 * the curve goes to moonlight, the node goes hollow, and the right-hand
 * side says no with the two ways to a yes.
 */

/* the drawing's frame, and the curve in it: a cubic from today (bottom
   left) to a year out (top right), shallow at first and steepening, as a
   rate curve does */
const VB = { w: 1000, h: 300 };
const P = [
  [64, 252],
  [430, 250],
  [740, 196],
  [968, 54],
] as const;
const YEAR = 365;

const bez = (a: number, b: number, c: number, d: number, t: number) => {
  const m = 1 - t;
  return m * m * m * a + 3 * m * m * t * b + 3 * m * t * t * c + t * t * t * d;
};
const at = (t: number) => ({
  x: bez(P[0][0], P[1][0], P[2][0], P[3][0], t),
  y: bez(P[0][1], P[1][1], P[2][1], P[3][1], t),
});
const CURVE = `M${P[0][0]},${P[0][1]} C${P[1][0]},${P[1][1]} ${P[2][0]},${P[2][1]} ${P[3][0]},${P[3][1]}`;

/* arc length along the curve, sampled once, so the lit stroke can be cut
   at a node in the same units `pathLength="1"` measures it in */
const SAMPLES = 400;
const LEN = (() => {
  const acc = [0];
  let prev = at(0);
  for (let i = 1; i <= SAMPLES; i++) {
    const p = at(i / SAMPLES);
    acc.push(acc[i - 1] + Math.hypot(p.x - prev.x, p.y - prev.y));
    prev = p;
  }
  return acc;
})();

/* each maturity's place: x is its day count across the year, and the
   curve gives the rest */
const NODES = TERMS.map((term) => {
  const want = P[0][0] + (term.days / YEAR) * (P[3][0] - P[0][0]);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (at(mid).x < want) lo = mid;
    else hi = mid;
  }
  const { x, y } = at(lo);
  const frac = LEN[Math.round(lo * SAMPLES)] / LEN[SAMPLES];
  return { x, y, frac };
});

export default function VisionVault() {
  const { termIndex, setTermIndex, amount, term, priced, over, payout, gain, laterIndex, take, field } =
    useVaultQuote();
  const node = NODES[termIndex];
  const d = (ms: number) => ({ "--d": `${ms}ms` }) as React.CSSProperties;
  const pct = (v: number, of: number) => `${((v / of) * 100).toFixed(3)}%`;

  return (
    <div className="vv io" style={d(120)} data-state={over ? "declined" : priced ? "ok" : "empty"}>
      {/* ---- the trajectory ---- */}
      <div className="vv-sky">
        <div className="vv-plot">
        <svg className="vv-svg" viewBox={`0 0 ${VB.w} ${VB.h}`} aria-hidden="true">
          <defs>
            <radialGradient id="vv-halo" cx="0.5" cy="0.5" r="0.5">
              <stop offset="0" stopColor="#fff" stopOpacity="0.32" />
              <stop offset="1" stopColor="#fff" stopOpacity="0" />
            </radialGradient>
            {/* in page units: a vertical line has no width, so a gradient
                sized to its own box would have nothing to span */}
            <linearGradient id="vv-drop" gradientUnits="userSpaceOnUse" x1="0" y1={node.y} x2="0" y2={VB.h}>
              <stop offset="0" stopColor="#fff" stopOpacity="0.55" />
              <stop offset="1" stopColor="#fff" stopOpacity="0" />
            </linearGradient>
          </defs>

          {/* the whole year, faint, and the stretch of it this deposit runs */}
          <path d={CURVE} className="vv-curve" />
          <path
            d={CURVE}
            pathLength={1}
            className="vv-lit vv-lit-glow"
            style={{ "--frac": node.frac } as React.CSSProperties}
          />
          <path
            d={CURVE}
            pathLength={1}
            className="vv-lit"
            style={{ "--frac": node.frac } as React.CSSProperties}
          />

          {/* the chosen date's axis, down out of its node */}
          <line
            className="vv-axis"
            x1={node.x}
            x2={node.x}
            y1={node.y + 12}
            y2={VB.h}
            stroke="url(#vv-drop)"
          />

          {/* today: where the deposit leaves from */}
          <circle cx={P[0][0]} cy={P[0][1]} r="26" fill="url(#vv-halo)" />
          <circle cx={P[0][0]} cy={P[0][1]} r="7" className="vv-today" />

          {NODES.map((n, i) => (
            <g key={i} className="vv-node" data-on={i === termIndex}>
              {i === termIndex && <circle cx={n.x} cy={n.y} r="30" fill="url(#vv-halo)" className="vv-node-halo" />}
              <rect
                x={n.x - 5.5}
                y={n.y - 5.5}
                width="11"
                height="11"
                transform={`rotate(45 ${n.x} ${n.y})`}
                className="vv-diamond"
              />
            </g>
          ))}
        </svg>

        <span className="vv-today-label" style={{ left: pct(P[0][0], VB.w), top: pct(P[0][1], VB.h) }}>
          Today
        </span>

        {/* the dates, hung off their nodes; on a phone they fall into a row */}
        <div className="vv-terms" role="group" aria-label="Maturity">
          {TERMS.map((t, i) => (
            <button
              key={t.maturity}
              type="button"
              className="vv-term"
              aria-pressed={i === termIndex}
              onClick={() => setTermIndex(i)}
              style={{ left: pct(NODES[i].x, VB.w), top: pct(NODES[i].y, VB.h) }}
            >
              <span className="vv-term-date">{t.maturity}</span>
              <span className="vv-term-meta">
                {t.rate.toFixed(2)}% &middot; {t.days}d
              </span>
            </button>
          ))}
        </div>
        </div>
      </div>

      {/* ---- money in, money out ---- */}
      <div className="vv-ends">
        <div className="vv-in">
          <label className="vv-label" htmlFor="deposit">
            You deposit
          </label>
          <div className="vv-field" data-over={String(over)}>
            <input
              id="deposit"
              className="vv-amount"
              size={8}
              {...field}
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
              placeholder="0"
              aria-label="Deposit amount, in USDC"
            />
            <span className="vv-unit">USDC</span>
          </div>

          <div className="vv-presets">
            {PRESETS.map((p) => (
              <button
                key={p}
                type="button"
                className="vv-chip"
                aria-pressed={amount === p}
                onClick={() => take(p)}
              >
                {fmtInt(p)}
              </button>
            ))}
          </div>

          {/* the series' capacity, on screen before the decline rather
              than as its excuse */}
          <div className="vv-cap" data-over={String(over)}>
            <span className="vv-cap-track">
              <span
                className="vv-cap-fill"
                style={{ "--fill": `${Math.min(1, amount / term.capacity) * 100}%` } as React.CSSProperties}
              />
            </span>
            <span className="vv-cap-num">{fmtInt(term.capacity)} left</span>
          </div>
        </div>

        <div className="vv-out">
          <div className="vv-out-head">
            <span className="vv-label">{over ? "The vault declines" : "You get back"}</span>
            {/* the page's hollow dot alone: the note is in its tooltip */}
            <Illustrative tone="stage" label="" className="vv-illus" />
          </div>

          <div className="vv-out-body" aria-live="polite">
            {over ? (
              <>
                <p className="vv-decline">We can&rsquo;t back this size today.</p>
                <p className="vv-decline-sub">
                  This date has <strong>{fmtInt(term.capacity)} USDC</strong> left.
                </p>
                <div className="vv-fixes">
                  <button type="button" className="vv-chip" onClick={() => take(term.capacity)}>
                    Use {fmtInt(term.capacity)}
                  </button>
                  {laterIndex > -1 && (
                    <button type="button" className="vv-chip" onClick={() => setTermIndex(laterIndex)}>
                      Move to {TERMS[laterIndex].maturity}
                    </button>
                  )}
                </div>
              </>
            ) : (
              <>
                <p className="vv-payout">
                  <span className="vv-payout-num">{priced ? fmtUsd(payout) : "—"}</span>
                  <span className="vv-unit">USDC</span>
                </p>
                {/* the date's rate and term are already on the curve */}
                <p className="vv-on">
                  <strong>{priced ? `+${fmtUsd(gain)}` : "—"}</strong> on {term.maturity}
                </p>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
