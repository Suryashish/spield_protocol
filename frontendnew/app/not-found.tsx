import type { Metadata } from "next";
import Link from "next/link";
import SiteNav from "@/components/SiteNav";
import SiteFooter from "@/components/SiteFooter";
import { PILLARS } from "@/lib/content";
import { Doc } from "@/components/learn/DocShell";
import VisionEdition from "@/components/edition/Edition";
import NightSky from "@/components/learn/NightSky";
import "@/components/devcon/vision.css";
import "./content.css";

/**
 * The page that isn't there.
 *
 * A default 404 is a dead end, and a dead end is where a link from
 * somebody else's site stops being worth anything. This one is a way
 * back in: the four pillar guides, the three hubs, and the front door.
 * Most arrivals here came from a stale link to something we do still
 * cover under a different slug, so the answer is usually one row down
 * the page.
 *
 * `noindex` — a soft 404 that Google indexes is worse than a hard one.
 * Next already serves this with a real 404 status; the meta tag is
 * belt-and-braces for anything that renders the body and ignores it.
 */
export const metadata: Metadata = {
  title: { absolute: "Page not found — Spield" },
  robots: { index: false, follow: true },
};

/* The root layout's bootstrap already recognises a 404 by Next's robots
   tag; this repeats the two attributes in case that tag ever moves, so the
   page still marks itself before its content paints. On a client-side
   navigation the script does not run and VisionEdition sets them instead. */
const night = `document.documentElement.setAttribute('data-edition','devcon');document.documentElement.setAttribute('data-theme','dark');`;

export default function NotFound() {
  return (
    <VisionEdition>
      <script dangerouslySetInnerHTML={{ __html: night }} />
      <div className="night">
        <NightSky />
        <SiteNav />
        <Doc wide>
          <header className="hub-head">
            <p className="doc-kicker">
              <span className="pulse-dot-ember" aria-hidden="true" />
              404
            </p>
            <h1 className="doc-title">
              That page isn&rsquo;t <em>here</em>.
            </h1>
            <p className="doc-standfirst">
              The link may be stale, or the page may have moved. Everything Spield publishes is
              below — start with a pillar guide, or go back to the front.
            </p>
          </header>

          <div className="hub-groups">
            <section className="hub-group" aria-labelledby="nf-start">
              <h2 className="hub-group-title" id="nf-start">
                Start here
              </h2>
              <ul className="hub-list hub-list-cards">
                {PILLARS.map((a) => (
                  <li key={a.slug}>
                    <Link className="hub-row" href={`/learn/${a.slug}`}>
                      <span className="hub-row-in">
                        <span className="hub-row-title">{a.title}</span>
                        <span className="hub-row-meta">{a.readingMinutes} min</span>
                        <span className="hub-row-desc">{a.description}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          </div>

          <div className="hub-cta">
            <p className="hub-cta-text">
              Or take the whole thing: <strong>24 guides</strong>, 20 defined terms and two
              head-to-head comparisons.
            </p>
            <span style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
              <Link className="btn btn-primary" href="/">
                Home
              </Link>
              <Link className="btn btn-outline" href="/learn">
                Learn
              </Link>
              <Link className="btn btn-outline" href="/glossary">
                Glossary
              </Link>
            </span>
          </div>
        </Doc>
        <SiteFooter />
      </div>
    </VisionEdition>
  );
}
