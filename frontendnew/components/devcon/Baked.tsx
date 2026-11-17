import { preload } from "react-dom";

/**
 * The night's stone and rock, as pictures rendered ahead of time.
 *
 * The stone lettering, the rock on the worlds and the small moons were SVG
 * filters (fractal noise, lighting, morphology, blur). Chrome caches their
 * output; Safari runs them again on the CPU for every paint, so on first
 * load the page froze for seconds while they arrived, and drawing them to
 * a bitmap at runtime only moved the freeze later. They are now rendered
 * once by `scripts/bake-night-art.mjs`, which is where the filters live,
 * and shown here as plain images: no browser runs a filter for them.
 *
 * Each picture keeps the box of the SVG it replaced (`viewBox`, as aspect
 * ratio) and is laid over it by percentage at the region it was rendered
 * from, so the layout and every rule around it are unchanged. Two widths
 * each, so a phone does not download the desktop's.
 */

type Box = [x: number, y: number, width: number, height: number];
type Art = { viewBox: Box; region: Box; widths: number[] };

/* keep in step with JOBS in scripts/bake-night-art.mjs */
const ART = {
  "stone-title": { viewBox: [0, 0, 1300, 330], region: [-195, -49.5, 1690, 429], widths: [1456, 2912] },
  "stone-footer": { viewBox: [0, -40, 860, 300], region: [0, -40, 860, 300], widths: [1600, 3200] },
  "planet-crown": { viewBox: [0, 0, 1000, 1000], region: [-60, -60, 1120, 480], widths: [2016, 4032] },
  "world-0": { viewBox: [-80, -80, 1160, 1160], region: [-80, -80, 1160, 1160], widths: [1200, 2400] },
  "world-180": { viewBox: [-80, -80, 1160, 1160], region: [-80, -80, 1160, 1160], widths: [1200, 2400] },
  "world-270": { viewBox: [-80, -80, 1160, 1160], region: [82, -80, 836, 490], widths: [1421, 2842] },
  moon: { viewBox: [0, 0, 100, 100], region: [0, 0, 100, 100], widths: [256] },
} satisfies Record<string, Art>;

export type ArtName = keyof typeof ART;

const pct = (n: number) => `${+(n * 100).toFixed(4)}%`;

export default function Baked({
  name,
  sizes,
  className = "",
  priority = false,
}: {
  name: ArtName;
  /** the rendered width of the picture (the region, not the box) */
  sizes: string;
  className?: string;
  /** above the fold: preloaded and fetched first; the rest load last */
  priority?: boolean;
}) {
  const { viewBox, region, widths } = ART[name] as Art;
  const [vx, vy, vw, vh] = viewBox;
  const [x, y, w, h] = region;
  const srcSet = widths.map((n) => `/night/${name}-${n}.webp ${n}w`).join(", ");
  const src = `/night/${name}-${widths[widths.length - 1]}.webp`;
  if (priority) preload(src, { as: "image", imageSrcSet: srcSet, imageSizes: sizes, fetchPriority: "high" });
  return (
    <span className={`baked ${className}`.trim()} style={{ aspectRatio: `${vw} / ${vh}` }} aria-hidden="true">
      {/* eslint-disable-next-line @next/next/no-img-element -- fixed art at known widths; next/image would add a loader round trip for nothing */}
      <img
        src={src}
        srcSet={srcSet}
        sizes={sizes}
        alt=""
        draggable={false}
        decoding="async"
        /* eager but last in line, rather than lazy: a world that only
           starts downloading as it nears the screen pops in mid-scroll */
        fetchPriority={priority ? "high" : "low"}
        style={{ left: pct((x - vx) / vw), top: pct((y - vy) / vh), width: pct(w / vw), height: pct(h / vh) }}
      />
    </span>
  );
}
