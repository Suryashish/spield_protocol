/**
 * Renders the night vision's stone and rock to WebP, once, ahead of time.
 *
 * Why: the stone lettering (hero headline, footer monument), the rock on
 * the worlds and the small moons were SVG filters: fractal noise, diffuse
 * lighting, morphology, blur. Chrome caches their output. Safari runs them
 * again on the CPU every time it paints them, and it paints them on first
 * load, so the page froze for seconds while it arrived (measured in
 * WebKit: 5.5s of the first 9s in long frames, one stall of 1.8s). Drawing
 * them to a bitmap in the browser at runtime only moved that cost later.
 *
 * So this script is now the only place those filters live. It renders each
 * one in Chromium (the look the page was designed against) and writes two
 * widths per asset to public/night/, for `srcset`. The components show the
 * images with `components/devcon/Baked.tsx`; no browser runs a filter.
 *
 * Run from website/frontendnew, after changing any of the art below:
 *
 *   NODE_PATH=~/.npm/_npx/e41f203b7505f1fb/node_modules node scripts/bake-night-art.mjs
 *
 * Needs playwright-core with a Chromium build; encodes with the sharp that
 * Next installs.
 * If you change a region or a width here, change it in Baked.tsx's ART too.
 */
import { createRequire } from "node:module";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/* resolved through NODE_PATH, which ESM imports ignore */
const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");
/* sharp ships with Next; pnpm keeps it under .pnpm */
const sharp = require(require.resolve("sharp", { paths: [join(process.cwd(), "node_modules/.pnpm/node_modules")] }));

const OUT = "public/night";
const font = readFileSync("public/fonts/Satoshi-Bold.woff2").toString("base64");
const FACE = `@font-face{font-family:Stone;src:url(data:font/woff2;base64,${font}) format("woff2");font-weight:700}`;

/* ---------- the art, exactly as it was drawn live ---------- */

function stoneFilter(id, { fat, key1, key2, bloom, grain }) {
  return `
  <filter id="${id}" x="-3%" y="-8%" width="106%" height="116%" color-interpolation-filters="sRGB">
    <feMorphology in="SourceAlpha" operator="dilate" radius="${fat}" result="fat"/>
    <feTurbulence type="fractalNoise" baseFrequency="${grain}" numOctaves="4" seed="11" result="noise"/>
    <feDiffuseLighting in="noise" surfaceScale="2" diffuseConstant="1.1" lighting-color="#ffffff" result="relief">
      <feDistantLight azimuth="235" elevation="50"/>
    </feDiffuseLighting>
    <feComponentTransfer in="relief" result="pale">
      <feFuncR type="linear" slope="0.5" intercept="0.5"/>
      <feFuncG type="linear" slope="0.5" intercept="0.5"/>
      <feFuncB type="linear" slope="0.5" intercept="0.5"/>
    </feComponentTransfer>
    <feTurbulence type="fractalNoise" baseFrequency="0.8" numOctaves="1" seed="3" result="grain"/>
    <feColorMatrix in="grain" type="matrix" values="0 0 0 0 0.08  0 0 0 0 0.08  0 0 0 0 0.08  -16 0 0 0 4.6" result="specks"/>
    <feComposite in="specks" in2="pale" operator="over" result="stone"/>
    <feComposite in="stone" in2="fat" operator="in" result="face"/>
    <feMorphology in="fat" operator="dilate" radius="${key1}" result="k1"/>
    <feMorphology in="fat" operator="dilate" radius="${key2}" result="k2"/>
    <feFlood flood-color="#8a8a86" result="rimInk"/>
    <feComposite in="rimInk" in2="k2" operator="in" result="rim"/>
    <feFlood flood-color="#050505" result="keyInk"/>
    <feComposite in="keyInk" in2="k1" operator="in" result="key"/>
    <feGaussianBlur in="k2" stdDeviation="${bloom}" result="bloomA"/>
    <feFlood flood-color="#ffffff" flood-opacity="0.1" result="bloomInk"/>
    <feComposite in="bloomInk" in2="bloomA" operator="in" result="bloom"/>
    <feMerge><feMergeNode in="bloom"/><feMergeNode in="rim"/><feMergeNode in="key"/><feMergeNode in="face"/></feMerge>
  </filter>`;
}

/* the hero headline (StoneTitle) */
const title = `
<defs>${stoneFilter("s", { fat: 1.8, key1: 2.4, key2: 3.6, bloom: 12, grain: 0.07 })}</defs>
<g fill="#fff" filter="url(#s)" text-anchor="middle" style="font-family:Stone;font-weight:700;font-size:150px;letter-spacing:-0.03em">
  <text x="650" y="138">Tomorrow’s yield,</text>
  <text x="650" y="300">locked today.</text>
</g>`;

/* the footer monument (SiteFooter) */
const footer = `
<defs>${stoneFilter("s", { fat: 3, key1: 3.5, key2: 5, bloom: 16, grain: 0.05 })}</defs>
<text x="430" y="196" text-anchor="middle" fill="#fff" filter="url(#s)" style="font-family:Stone;font-weight:700;font-size:262px;letter-spacing:-0.035em">Spield</text>`;

/* the hero's world (Planet): the lit crown, haze, limb and rock */
const planet = `
<defs>
  <filter id="rock" x="0" y="0" width="1" height="0.4" color-interpolation-filters="sRGB">
    <feTurbulence type="fractalNoise" baseFrequency="0.1" numOctaves="4" seed="4" result="noise"/>
    <feDiffuseLighting in="noise" surfaceScale="3.2" diffuseConstant="1.2" lighting-color="#ffffff">
      <feDistantLight azimuth="270" elevation="38"/>
    </feDiffuseLighting>
  </filter>
  <radialGradient id="band" cx="500" cy="500" r="500" gradientUnits="userSpaceOnUse">
    <stop offset="0.84" stop-color="#fff" stop-opacity="0"/>
    <stop offset="0.95" stop-color="#fff" stop-opacity="0.45"/>
    <stop offset="0.985" stop-color="#fff" stop-opacity="0.6"/>
    <stop offset="1" stop-color="#fff" stop-opacity="0.2"/>
  </radialGradient>
  <radialGradient id="cap" cx="500" cy="0" r="300" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#fff" stop-opacity="0.95"/>
    <stop offset="0.45" stop-color="#fff" stop-opacity="0.22"/>
    <stop offset="1" stop-color="#fff" stop-opacity="0"/>
  </radialGradient>
  <mask id="mask" maskUnits="userSpaceOnUse" x="0" y="0" width="1000" height="1000">
    <circle cx="500" cy="500" r="500" fill="url(#band)"/>
    <circle cx="500" cy="500" r="500" fill="url(#cap)"/>
  </mask>
  <linearGradient id="fall" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#fff"/>
    <stop offset="0.2" stop-color="#fff" stop-opacity="0.55"/>
    <stop offset="0.37" stop-color="#fff" stop-opacity="0"/>
  </linearGradient>
  <mask id="fade" maskUnits="userSpaceOnUse" x="0" y="0" width="1000" height="1000">
    <rect width="1000" height="1000" fill="url(#fall)"/>
  </mask>
  <radialGradient id="limb" cx="500" cy="500" r="500" gradientUnits="userSpaceOnUse">
    <stop offset="0.975" stop-color="#fff"/>
    <stop offset="1" stop-color="#fff" stop-opacity="0"/>
  </radialGradient>
  <mask id="edge" maskUnits="userSpaceOnUse" x="0" y="0" width="1000" height="1000">
    <circle cx="500" cy="500" r="500" fill="url(#limb)"/>
  </mask>
  <radialGradient id="haze" cx="500" cy="500" r="560" gradientUnits="userSpaceOnUse">
    <stop offset="0.86" stop-color="#fff" stop-opacity="0.16"/>
    <stop offset="0.9" stop-color="#fff" stop-opacity="0.07"/>
    <stop offset="0.95" stop-color="#fff" stop-opacity="0.02"/>
    <stop offset="1" stop-color="#fff" stop-opacity="0"/>
  </radialGradient>
  <linearGradient id="hazeFall" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#fff"/>
    <stop offset="0.35" stop-color="#fff" stop-opacity="0.35"/>
    <stop offset="0.6" stop-color="#fff" stop-opacity="0"/>
  </linearGradient>
  <mask id="hazeMask" maskUnits="userSpaceOnUse" x="-100" y="-100" width="1200" height="1200">
    <rect x="-100" y="-100" width="1200" height="1200" fill="url(#hazeFall)"/>
  </mask>
</defs>
<circle cx="500" cy="500" r="560" fill="url(#haze)" mask="url(#hazeMask)"/>
<g mask="url(#edge)">
  <circle cx="500" cy="500" r="500" fill="#000"/>
  <g mask="url(#fade)">
    <rect width="1000" height="1000" filter="url(#rock)" mask="url(#mask)" opacity="0.72"/>
  </g>
</g>`;

/* a world in the backdrop (Backdrop's Orb), lit from `light` degrees */
function orb(light) {
  const a = (light * Math.PI) / 180;
  const lx = 500 + Math.cos(a) * 520;
  const ly = 500 + Math.sin(a) * 520;
  const fx = Math.max(0, Math.floor(lx - 560));
  const fy = Math.max(0, Math.floor(ly - 560));
  const fx2 = Math.min(1000, Math.ceil(lx + 560));
  const fy2 = Math.min(1000, Math.ceil(ly + 560));
  return `
<defs>
  <filter id="r" filterUnits="userSpaceOnUse" x="${fx}" y="${fy}" width="${fx2 - fx}" height="${fy2 - fy}" color-interpolation-filters="sRGB">
    <feTurbulence type="fractalNoise" baseFrequency="0.09" numOctaves="4" seed="5"/>
    <feDiffuseLighting surfaceScale="3" diffuseConstant="1.2" lighting-color="#fff">
      <feDistantLight azimuth="${light}" elevation="35"/>
    </feDiffuseLighting>
  </filter>
  <radialGradient id="l" cx="${lx}" cy="${ly}" r="560" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#fff" stop-opacity="0.95"/>
    <stop offset="0.45" stop-color="#fff" stop-opacity="0.3"/>
    <stop offset="1" stop-color="#fff" stop-opacity="0"/>
  </radialGradient>
  <mask id="m" maskUnits="userSpaceOnUse" x="0" y="0" width="1000" height="1000">
    <rect width="1000" height="1000" fill="url(#l)"/>
  </mask>
  <radialGradient id="e" cx="500" cy="500" r="500" gradientUnits="userSpaceOnUse">
    <stop offset="0.975" stop-color="#fff"/>
    <stop offset="1" stop-color="#fff" stop-opacity="0"/>
  </radialGradient>
  <mask id="f" maskUnits="userSpaceOnUse" x="0" y="0" width="1000" height="1000">
    <circle cx="500" cy="500" r="500" fill="url(#e)"/>
  </mask>
  <radialGradient id="h" cx="500" cy="500" r="560" gradientUnits="userSpaceOnUse">
    <stop offset="0.86" stop-color="#fff" stop-opacity="0.14"/>
    <stop offset="0.92" stop-color="#fff" stop-opacity="0.04"/>
    <stop offset="1" stop-color="#fff" stop-opacity="0"/>
  </radialGradient>
  <mask id="hm" maskUnits="userSpaceOnUse" x="-80" y="-80" width="1160" height="1160">
    <rect x="-80" y="-80" width="1160" height="1160" fill="url(#l)"/>
  </mask>
</defs>
<circle cx="500" cy="500" r="560" fill="url(#h)" mask="url(#hm)"/>
<g mask="url(#f)">
  <circle cx="500" cy="500" r="500" fill="#000"/>
  <rect width="1000" height="1000" filter="url(#r)" mask="url(#m)" opacity="0.55"/>
</g>`;
}

/* a small moon (Scene's Moonlet) */
const moon = `
<defs>
  <radialGradient id="b" cx="0.66" cy="0.7" r="0.75">
    <stop offset="0" stop-color="#202020"/>
    <stop offset="0.45" stop-color="#0b0b0b"/>
    <stop offset="1" stop-color="#020202"/>
  </radialGradient>
  <linearGradient id="r" x1="0.2" y1="0.15" x2="0.85" y2="0.9">
    <stop offset="0.45" stop-color="#fff" stop-opacity="0"/>
    <stop offset="1" stop-color="#fff" stop-opacity="0.9"/>
  </linearGradient>
  <filter id="t" x="0" y="0" width="1" height="1">
    <feTurbulence type="fractalNoise" baseFrequency="0.09" numOctaves="3" seed="8"/>
    <feDiffuseLighting surfaceScale="1.6" lighting-color="#fff">
      <feDistantLight azimuth="45" elevation="35"/>
    </feDiffuseLighting>
  </filter>
  <clipPath id="c"><circle cx="50" cy="50" r="48"/></clipPath>
</defs>
<circle cx="50" cy="50" r="48" fill="url(#b)"/>
<rect width="100" height="100" filter="url(#t)" clip-path="url(#c)" opacity="0.07"/>
<circle cx="50" cy="50" r="47.6" fill="none" stroke="url(#r)" stroke-width="0.8"/>`;

/* ---------- what to render: region in user units, widths in pixels ---------- */

const JOBS = [
  /* 2x of the headline's widest (1120px), with 15% each side for the bloom */
  { name: "stone-title", art: title, region: [-195, -49.5, 1690, 429], widths: [1456, 2912] },
  /* 2x of the monument at ~1600px; its mask clips to the viewBox */
  { name: "stone-footer", art: footer, region: [0, -40, 860, 300], widths: [1600, 3200] },
  /* the crown down to y 420; 2x of a 1525px-wide screen's 118vw sphere */
  { name: "planet-crown", art: planet, region: [-60, -60, 1120, 480], widths: [2016, 4032] },
  /* the two side worlds, 2x of 68vw on a 1728px screen */
  { name: "world-0", art: orb(0), region: [-80, -80, 1160, 1160], widths: [1200, 2400] },
  { name: "world-180", art: orb(180), region: [-80, -80, 1160, 1160], widths: [1200, 2400] },
  /* the closing world's crown: the middle 100vw of its 130vw, down far
     enough for the fade on a 360px phone (see .vb-crown) */
  { name: "world-270", art: orb(270), region: [82, -80, 836, 490], widths: [1421, 2842] },
  { name: "moon", art: moon, region: [0, 0, 100, 100], widths: [256] },
];

const browser = await chromium.launch();
const tmp = mkdtempSync(join(tmpdir(), "night-art-"));
try {
  for (const job of JOBS) {
    const [x, y, w, h] = job.region;
    const W = Math.max(...job.widths);
    const H = Math.round((W * h) / w);
    const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    await page.setContent(
      `<!doctype html><style>${FACE}html,body{margin:0;background:transparent}svg{display:block}</style>` +
        `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="${x} ${y} ${w} ${h}" preserveAspectRatio="none">${job.art}</svg>`,
    );
    await page.evaluate(async () => {
      await document.fonts.load('700 100px "Stone"');
      await document.fonts.ready;
    });
    const png = join(tmp, `${job.name}.png`);
    await page.screenshot({ path: png, omitBackground: true, clip: { x: 0, y: 0, width: W, height: H } });
    await page.close();
    for (const width of job.widths) {
      const out = join(OUT, `${job.name}-${width}.webp`);
      let img = sharp(png);
      if (width !== W) img = img.resize({ width, kernel: "lanczos3" });
      await img.webp({ quality: 90, alphaQuality: 100, effort: 6, smartSubsample: true }).toFile(out);
      console.log(out);
    }
  }
} finally {
  await browser.close();
  rmSync(tmp, { recursive: true, force: true });
}
