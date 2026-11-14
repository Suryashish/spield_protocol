/**
 * The sky over the head of a content page: a soft moonlight at the top of
 * the page and, on the three hubs, one drawing in the landing page's
 * hairline vocabulary, set off to the right of the title.
 *
 * - `orbits` (Learn): the rings the ecosystem section draws, a lit core
 *   and the beam falling from it.
 * - `constellation` (Glossary): the FAQ's star map, terms as stars.
 * - `binary` (Compare): two systems whose orbits cross.
 *
 * Plain strokes and gradient fills only. No SVG filters, no blur and no
 * animation, so it rasterises once and costs nothing while the page
 * scrolls. Decorative throughout, so the whole thing is aria-hidden and
 * carries no text.
 */

export type OrnamentKind = "orbits" | "constellation" | "binary";

const STAR = "rgba(255,255,255,";

function Glow({ id }: { id: string }) {
  return (
    <radialGradient id={id}>
      <stop offset="0" stopColor="#fff" stopOpacity="0.32" />
      <stop offset="0.35" stopColor="#fff" stopOpacity="0.08" />
      <stop offset="1" stopColor="#fff" stopOpacity="0" />
    </radialGradient>
  );
}

/** a lit point: a soft halo and a hard core */
function Light({ x, y, r = 2.4, halo = 9 }: { x: number; y: number; r?: number; halo?: number }) {
  return (
    <g>
      <circle cx={x} cy={y} r={halo} fill="url(#orn-glow)" />
      <circle cx={x} cy={y} r={r} fill="#fff" />
    </g>
  );
}

/** the hero's diamond marker */
function Diamond({ x, y, s = 7, lit = true }: { x: number; y: number; s?: number; lit?: boolean }) {
  return (
    <rect
      x={x - s / 2}
      y={y - s / 2}
      width={s}
      height={s}
      transform={`rotate(45 ${x} ${y})`}
      fill={lit ? "#fff" : "#000"}
      stroke={lit ? "none" : `${STAR}0.55)`}
      strokeWidth="1"
    />
  );
}

/** a four-point glint, drawn as two crossed fading hairlines. Thin rects
    rather than lines: a gradient in bounding-box units does not paint on a
    line whose box has no height or no width. */
function Glint({ x, y, s }: { x: number; y: number; s: number }) {
  return (
    <g>
      <rect x={x - 0.5} y={y - s} width="1" height={s * 2} fill="url(#orn-v)" />
      <rect x={x - s * 0.7} y={y - 0.5} width={s * 1.4} height="1" fill="url(#orn-h)" />
      <circle cx={x} cy={y} r="1.6" fill="#fff" />
    </g>
  );
}

function Orbits() {
  const cx = 360;
  const cy = 200;
  const rings: [number, number, number][] = [
    [86, 26, 0.16],
    [160, 50, 0.12],
    [238, 74, 0.09],
    [318, 98, 0.065],
  ];
  /* a body on each ring, at an angle that keeps them apart */
  const bodies: [number, number][] = [
    [0, 200],
    [1, -38],
    [2, 152],
    [3, 18],
  ];
  return (
    <>
      <rect x={cx - 0.6} y={cy + 10} width="1.2" height="200" fill="url(#orn-beam)" />
      <g transform={`rotate(-12 ${cx} ${cy})`}>
        {rings.map(([rx, ry, a], i) => (
          <ellipse key={i} cx={cx} cy={cy} rx={rx} ry={ry} fill="none" stroke={`${STAR}${a})`} strokeWidth="1" />
        ))}
        {bodies.map(([ring, deg], i) => {
          const [rx, ry] = rings[ring];
          const t = (deg * Math.PI) / 180;
          return <Light key={i} x={cx + rx * Math.cos(t)} y={cy + ry * Math.sin(t)} r={i === 1 ? 2.8 : 2.2} />;
        })}
      </g>
      <circle cx={cx} cy={cy} r="54" fill="url(#orn-glow)" />
      <Diamond x={cx} y={cy} s={9} />
      <Glint x={640} y={70} s={26} />
      <Glint x={96} y={330} s={16} />
    </>
  );
}

function Constellation() {
  /* the map: a lit path through some of the stars, ghost lines to the rest */
  const pts: [number, number][] = [
    [120, 250],
    [210, 196],
    [300, 222],
    [372, 150],
    [470, 168],
    [540, 96],
    [612, 140],
    [430, 270],
    [560, 300],
    [250, 330],
  ];
  const lit = [0, 1, 2, 3, 4, 5, 6];
  const ghost: [number, number][] = [
    [2, 9],
    [4, 7],
    [7, 8],
    [8, 6],
    [9, 0],
  ];
  return (
    <>
      {ghost.map(([a, b], i) => (
        <line
          key={i}
          x1={pts[a][0]}
          y1={pts[a][1]}
          x2={pts[b][0]}
          y2={pts[b][1]}
          stroke={`${STAR}0.09)`}
          strokeWidth="0.9"
          strokeDasharray="2 5"
        />
      ))}
      <polyline
        points={lit.map((i) => pts[i].join(",")).join(" ")}
        fill="none"
        stroke={`${STAR}0.26)`}
        strokeWidth="0.9"
        strokeLinejoin="round"
      />
      {pts.map(([x, y], i) =>
        i === 3 ? (
          <g key={i}>
            <circle cx={x} cy={y} r="13" fill="none" stroke={`${STAR}0.4)`} strokeWidth="0.9" />
            <Light x={x} y={y} r={3} halo={22} />
          </g>
        ) : (
          <circle key={i} cx={x} cy={y} r={lit.includes(i) ? 2.2 : 1.6} fill={`${STAR}${lit.includes(i) ? 0.7 : 0.4})`} />
        ),
      )}
      <Glint x={660} y={250} s={22} />
      <Glint x={70} y={110} s={14} />
    </>
  );
}

function Binary() {
  const a: [number, number] = [270, 200];
  const b: [number, number] = [450, 200];
  return (
    <>
      <rect x="40" y="199.5" width="640" height="1" fill="url(#orn-h)" />
      {[150, 96, 52].map((r, i) => (
        <g key={r}>
          <circle cx={a[0]} cy={a[1]} r={r} fill="none" stroke={`${STAR}${0.07 + i * 0.04})`} strokeWidth="1" />
          <circle cx={b[0]} cy={b[1]} r={r} fill="none" stroke={`${STAR}${0.07 + i * 0.04})`} strokeWidth="1" />
        </g>
      ))}
      <circle cx={a[0]} cy={a[1]} r="48" fill="url(#orn-glow)" />
      <Diamond x={a[0]} y={a[1]} s={9} />
      <Diamond x={b[0]} y={b[1]} s={8} lit={false} />
      {/* a body on each system's middle ring */}
      <Light x={a[0] + 96 * Math.cos(-2.3)} y={a[1] + 96 * Math.sin(-2.3)} />
      <Light x={b[0] + 96 * Math.cos(0.7)} y={b[1] + 96 * Math.sin(0.7)} r={2} />
      <Glint x={640} y={64} s={24} />
    </>
  );
}

export default function Ornament({ kind }: { kind?: OrnamentKind }) {
  return (
    <div className="doc-sky" aria-hidden="true">
      {kind && (
        <svg className={`doc-ornament doc-ornament-${kind}`} viewBox="0 0 720 420" focusable="false">
          <defs>
            <Glow id="orn-glow" />
            <linearGradient id="orn-v" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#fff" stopOpacity="0" />
              <stop offset="0.5" stopColor="#fff" stopOpacity="0.8" />
              <stop offset="1" stopColor="#fff" stopOpacity="0" />
            </linearGradient>
            <linearGradient id="orn-h" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0" stopColor="#fff" stopOpacity="0" />
              <stop offset="0.5" stopColor="#fff" stopOpacity="0.5" />
              <stop offset="1" stopColor="#fff" stopOpacity="0" />
            </linearGradient>
            <linearGradient id="orn-beam" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#fff" stopOpacity="0.7" />
              <stop offset="1" stopColor="#fff" stopOpacity="0" />
            </linearGradient>
          </defs>
          {kind === "orbits" && <Orbits />}
          {kind === "constellation" && <Constellation />}
          {kind === "binary" && <Binary />}
        </svg>
      )}
    </div>
  );
}
