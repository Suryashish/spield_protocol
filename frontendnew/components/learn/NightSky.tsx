/**
 * The night behind the Learn, Glossary and Compare pages.
 *
 * The landing page's starfield (Backdrop.tsx) is drawn on a canvas and
 * drifts with the scroll. These are long reading pages, so their sky is
 * the same two tiles of stars, written out once as static SVGs (same seeds,
 * same counts) and simply held still behind the column: one fixed,
 * composited layer that never repaints while the reader scrolls. A faint
 * moonlight sits at the top of the page so the nav and the title open on
 * a lit sky rather than flat black.
 */
export default function NightSky() {
  return (
    <div className="night-sky" aria-hidden="true">
      <div className="night-sky-far" />
      <div className="night-sky-near" />
    </div>
  );
}
