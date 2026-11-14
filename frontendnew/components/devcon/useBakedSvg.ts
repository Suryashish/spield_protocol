"use client";

import { useEffect, useRef, type RefObject } from "react";

/**
 * Bitmaps of the page's heavy SVG filters, drawn once.
 *
 * Why: the stone lettering (StoneTitle, the footer monument) and the rock on
 * the worlds (Planet, Backdrop's orbs) are SVG filters: fractal noise,
 * lighting, morphology, blur. Chrome caches their result. Safari runs the
 * whole filter again on the CPU every time anything under it is painted:
 * each new tile of a large layer as the page scrolls, every time a layer
 * comes back into view, every time a neighbour repaints. On a Retina screen
 * that is hundreds of milliseconds a time, and it was the stutter.
 *
 * So once the page is idle, the filtered content is rasterised by the
 * browser's own SVG renderer at the exact device-pixel size it has on
 * screen, and shown as a bitmap in its place. Same engine and same pixels,
 * so it looks the same; from then on a repaint is a bitmap copy. Everything
 * is kept in whole device pixels (size and offset), because a fractional
 * offset makes the browser resample the bitmap and smears one-pixel grain
 * into streaks. The <svg> stays in the DOM with its CSS, masks and reveals
 * untouched. A resize bakes again. If any step fails (an old browser, a
 * canvas too large for the device), the live SVG simply stays.
 */

const SVG_NS = "http://www.w3.org/2000/svg";
type Region = [x: number, y: number, width: number, height: number];
/* iOS Safari's canvas area limit */
const MAX_PIXELS = 16_000_000;

/* Safari has no requestIdleCallback until 18.x */
const idle = (fn: () => void) => {
  const w = window as Window & { requestIdleCallback?: Window["requestIdleCallback"] };
  if (w.requestIdleCallback) w.requestIdleCallback(fn, { timeout: 1500 });
  else window.setTimeout(fn, 1);
};

/** SVG markup → a blob URL of a PNG at exactly cw × ch, already decoded */
async function rasterize(markup: string, cw: number, ch: number) {
  if (cw * ch > MAX_PIXELS) throw new Error("too large");
  const src = URL.createObjectURL(new Blob([markup], { type: "image/svg+xml" }));
  const img = new Image();
  img.src = src;
  try {
    await img.decode();
  } finally {
    URL.revokeObjectURL(src);
  }
  const canvas = document.createElement("canvas");
  canvas.width = cw;
  canvas.height = ch;
  canvas.getContext("2d")!.drawImage(img, 0, 0, cw, ch);
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
  canvas.width = canvas.height = 0;
  if (!blob) throw new Error("no blob");
  const url = URL.createObjectURL(blob);
  /* decoded before it is shown, so there is never a frame with neither */
  await new Promise<void>((resolve) => {
    const probe = new Image();
    probe.onload = probe.onerror = () => resolve();
    probe.src = url;
  });
  return url;
}

/** device pixels per user unit of an <svg>, as it renders now */
function scaleOf(svg: SVGSVGElement) {
  const w = svg.getBoundingClientRect().width;
  return w ? { w, k: (w / svg.viewBox.baseVal.width) * (window.devicePixelRatio || 1) } : null;
}

/**
 * Runs `bake` once idle after `after` ms, and again when the SVG's width
 * changes; returns the cleanup.
 */
function schedule(svg: SVGSVGElement, after: number, bake: () => Promise<number | void>) {
  let bakedWidth = 0;
  const run = () =>
    idle(() => {
      bake().then((w) => {
        if (w) bakedWidth = w;
      });
    });
  const timer = window.setTimeout(run, after);
  let resizeTimer = 0;
  const onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      const w = svg.getBoundingClientRect().width;
      if (bakedWidth && Math.abs(w - bakedWidth) > 0.5) run();
    }, 250);
  };
  addEventListener("resize", onResize);
  return () => {
    clearTimeout(timer);
    clearTimeout(resizeTimer);
    removeEventListener("resize", onResize);
  };
}

function bitmapImage(x: number, y: number, w: number, h: number, href: string, into?: SVGImageElement | null) {
  const image = into ?? (document.createElementNS(SVG_NS, "image") as SVGImageElement);
  image.setAttribute("preserveAspectRatio", "none");
  image.setAttribute("x", String(x));
  image.setAttribute("y", String(y));
  image.setAttribute("width", String(w));
  image.setAttribute("height", String(h));
  image.setAttribute("href", href);
  return image;
}

/* ---------------- the stone lettering: the whole SVG ---------------- */

const FONT_URL = "/fonts/Satoshi-Bold.woff2";
const FAMILY = "SpieldStoneBake";

let fontData: Promise<string> | null = null;
function displayFont() {
  fontData ??= fetch(FONT_URL)
    .then((r) => {
      if (!r.ok) throw new Error(`font ${r.status}`);
      return r.blob();
    })
    .then(
      (b) =>
        new Promise<string>((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(fr.result as string);
          fr.onerror = () => reject(fr.error);
          fr.readAsDataURL(b);
        }),
    );
  fontData.catch(() => {
    fontData = null;
  });
  return fontData;
}

/**
 * The whole SVG, or the part of it in `region` (user units). With `font`,
 * the display face is embedded in the serialised copy, since an SVG drawn
 * as an image cannot reach the page's fonts. By default the bitmap covers
 * the viewBox plus `pad` on every side, because filters draw past the
 * viewBox (the stone's bloom and key) and the SVGs are `overflow: visible`.
 *
 * Children marked `.svg-keep` are left out of the bitmap and stay live
 * (shown only once it is in place); everything else is hidden behind it.
 */
export function useBakedSvg(
  ref: RefObject<SVGSVGElement | null>,
  {
    after = 0,
    pad = 0.15,
    font = true,
    region,
  }: {
    after?: number;
    pad?: number;
    font?: boolean;
    /** in user units; a function is called at bake time (it may read the window) */
    region?: Region | (() => Region);
  } = {},
) {
  const regionRef = useRef(region);
  regionRef.current = region;
  useEffect(() => {
    const svg = ref.current;
    const vb = svg?.viewBox.baseVal;
    if (!svg || !vb || !vb.width) return;

    /* the live markup, taken once, before anything is added to it */
    const source = svg.cloneNode(true) as SVGSVGElement;
    source.querySelectorAll(".svg-keep").forEach((el) => el.remove());
    const areaOf = () => {
      const r = regionRef.current;
      const [x, y, w, h] = r
        ? typeof r === "function"
          ? r()
          : r
        : [vb.x - vb.width * pad, vb.y - vb.height * pad, vb.width * (1 + 2 * pad), vb.height * (1 + 2 * pad)];
      return { x, y, w, h };
    };
    let image: SVGImageElement | null = null;
    let url = "";
    let cancelled = false;

    const stop = schedule(svg, after, async () => {
      svg.setAttribute("data-bake-pending", "");
      try {
        let face = "";
        if (font) {
          await document.fonts.ready;
          face = await displayFont();
        }
        const s = scaleOf(svg);
        if (cancelled || !s) return;
        const { k } = s;
        const area = areaOf();
        /* snapped outward to the device-pixel grid the live SVG renders on */
        const px = vb.x + Math.floor((area.x - vb.x) * k) / k;
        const py = vb.y + Math.floor((area.y - vb.y) * k) / k;
        const cw = Math.ceil((area.x + area.w - px) * k);
        const ch = Math.ceil((area.y + area.h - py) * k);
        const [pw, ph] = [cw / k, ch / k];

        const doc = source.cloneNode(true) as SVGSVGElement;
        for (const a of Array.from(doc.attributes)) doc.removeAttribute(a.name);
        doc.setAttribute("xmlns", SVG_NS);
        doc.setAttribute("viewBox", `${px} ${py} ${pw} ${ph}`);
        doc.setAttribute("width", String(cw));
        doc.setAttribute("height", String(ch));
        doc.setAttribute("preserveAspectRatio", "none");
        if (font) {
          const style = document.createElementNS(SVG_NS, "style");
          style.textContent = `@font-face{font-family:${FAMILY};src:url(${face}) format("woff2");font-weight:700;font-style:normal}`;
          doc.insertBefore(style, doc.firstChild);
        }
        const markup = new XMLSerializer()
          .serializeToString(doc)
          /* unquoted: it lands inside a style="" attribute */
          .replaceAll("var(--ff-display)", FAMILY);

        const next = await rasterize(markup, cw, ch);
        if (cancelled) return URL.revokeObjectURL(next);
        const fresh = !image;
        image = bitmapImage(px, py, pw, ph, next, image);
        if (fresh) {
          image.setAttribute("class", "svg-baked");
          svg.appendChild(image);
        }
        if (url) URL.revokeObjectURL(url);
        url = next;
        svg.setAttribute("data-baked", "");
        return s.w;
      } catch {
        /* the live SVG stays */
      } finally {
        svg.removeAttribute("data-bake-pending");
      }
    });

    return () => {
      cancelled = true;
      stop();
      svg.removeAttribute("data-baked");
      image?.remove();
      if (url) URL.revokeObjectURL(url);
    };
  }, [ref, after, pad, font]);
}

/* ---------------- the rock on the worlds: one filtered shape ---------------- */

/**
 * Only the filter's output, for an SVG whose filtered shapes carry
 * `data-bake="x y width height"`: the filter region in user units. Each is
 * rasterised alone (the shape and its filter, no masks), and an <image> of
 * it takes the shape's place with the shape's own mask and opacity, so
 * every gradient and fade around it stays live vector exactly as it was.
 */
export function useBakedFilter(ref: RefObject<SVGSVGElement | null>, { after = 0 } = {}) {
  useEffect(() => {
    const svg = ref.current;
    const vb = svg?.viewBox.baseVal;
    if (!svg || !vb || !vb.width) return;
    const shapes = Array.from(svg.querySelectorAll<SVGGraphicsElement>("[data-bake]"));
    if (!shapes.length) return;

    const baked: { shape: SVGGraphicsElement; image: SVGImageElement; url: string }[] = [];
    let cancelled = false;

    const stop = schedule(svg, after, async () => {
      /* a fallback for useBakedSvg on the same SVG: wait for it, and stand
         down if it managed the whole thing */
      while (svg.hasAttribute("data-bake-pending")) await new Promise((r) => setTimeout(r, 250));
      if (cancelled || svg.hasAttribute("data-baked")) return;
      const s = scaleOf(svg);
      if (!s) return;
      const { k } = s;
      for (const shape of shapes) {
        try {
          const [x, y, w, h] = shape.dataset.bake!.split(/\s+/).map(Number);
          const id = /#([^)"']+)/.exec(shape.getAttribute("filter") ?? "")?.[1];
          const filter = id && svg.querySelector(`[id="${id}"]`);
          if (!filter) continue;
          /* snapped outward to the device-pixel grid the live SVG renders
             on (its viewBox origin); the extra sliver is outside the filter
             region, so it is transparent */
          const x0 = vb.x + Math.floor((x - vb.x) * k) / k;
          const y0 = vb.y + Math.floor((y - vb.y) * k) / k;
          const cw = Math.ceil((x + w - x0) * k);
          const ch = Math.ceil((y + h - y0) * k);

          const solo = shape.cloneNode(false) as SVGGraphicsElement;
          for (const a of ["mask", "opacity", "data-bake", "style", "class"]) solo.removeAttribute(a);
          const ser = new XMLSerializer();
          const markup =
            `<svg xmlns="${SVG_NS}" width="${cw}" height="${ch}" viewBox="${x0} ${y0} ${cw / k} ${ch / k}" preserveAspectRatio="none">` +
            `<defs>${ser.serializeToString(filter)}</defs>${ser.serializeToString(solo)}</svg>`;

          const url = await rasterize(markup, cw, ch);
          if (cancelled) return URL.revokeObjectURL(url);
          const prev = baked.find((b) => b.shape === shape);
          const image = bitmapImage(x0, y0, cw / k, ch / k, url, prev?.image);
          if (!prev) {
            for (const a of ["mask", "opacity"]) {
              const v = shape.getAttribute(a);
              if (v !== null) image.setAttribute(a, v);
            }
            shape.parentNode!.insertBefore(image, shape);
            shape.style.display = "none";
            baked.push({ shape, image, url });
          } else {
            URL.revokeObjectURL(prev.url);
            prev.url = url;
          }
        } catch {
          /* this shape stays live */
        }
      }
      return s.w;
    });

    return () => {
      cancelled = true;
      stop();
      for (const b of baked) {
        b.image.remove();
        b.shape.style.display = "";
        URL.revokeObjectURL(b.url);
      }
    };
  }, [ref, after]);
}
