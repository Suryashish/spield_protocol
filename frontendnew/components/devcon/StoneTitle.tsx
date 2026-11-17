import Baked from "./Baked";

/**
 * The hero headline, cut from pale stone after the DevCon poster's
 * wordmark: keyed in black, with a hairline of light outside the key so
 * the black still reads against the night behind it.
 *
 * It is the page's h1. The words are in the heading as real text for
 * screen readers and crawlers; the picture beside them is the picture of
 * those words, so it is hidden from assistive tech rather than read twice.
 *
 * The stone is an SVG filter over Satoshi Bold, fattened toward the black
 * weight the poster is set in. It is rendered ahead of time by
 * `scripts/bake-night-art.mjs` and shown as an image (see Baked.tsx),
 * because Safari re-runs a filter like this on the CPU on every paint.
 */
export default function StoneTitle({ className = "" }: { className?: string }) {
  return (
    <h1 className={className}>
      <span className="sr-only">Tomorrow&rsquo;s yield, locked today.</span>
      {/* the picture is 1.3x the headline's box, for the bloom around it */}
      <Baked name="stone-title" className="vh-word" sizes="(max-width: 900px) 120vw, min(115vw, 1456px)" priority />
    </h1>
  );
}
