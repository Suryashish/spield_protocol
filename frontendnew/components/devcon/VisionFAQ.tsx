"use client";

import { useState } from "react";
import Link from "next/link";
import { FAQ_ITEMS } from "@/lib/faq";
import { useInView } from "@/lib/useInView";
import { ArrowRight } from "@/components/icons";

/**
 * The questions, on the new vision: "your questions draw the map".
 *
 * Two columns. The questions run down a hairline of time, each with a
 * diamond on the line that fills and glows when its answer is open. Beside
 * them, held in view while you read, is the section's statement and a
 * small constellation with one star per question: opening a question
 * lights its star and joins it to the others you have opened, so the
 * shape on the left is the record of what you have asked.
 *
 * The answers keep the classic FAQ's contract (see components/FAQ.tsx):
 * every answer is in the HTML, open or not, because the FAQPage JSON-LD
 * repeats them verbatim and search wants the prose in the markup. Closed
 * panels collapse to a 0fr grid track and are `inert`.
 */

/* a fixed sky, laid out by hand so the lines between neighbours in the
   list draw a shape rather than a scribble */
const STARS: Array<[number, number]> = [
  [36, 52], [84, 30], [128, 62], [176, 38], [226, 70], [262, 120], [214, 146],
  [164, 118], [118, 150], [70, 128], [52, 184], [116, 204], [184, 192], [246, 200],
];

export default function VisionFAQ() {
  const sectionRef = useInView<HTMLElement>(0.1);
  const statementRef = useInView<HTMLDivElement>(0.25, "seen");
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set([0]));
  const [hover, setHover] = useState<number | null>(null);

  const toggle = (i: number) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (!next.delete(i)) next.add(i);
      return next;
    });

  const d = (ms: number) => ({ "--d": `${ms}ms` }) as React.CSSProperties;
  const lit = [...open].sort((a, b) => a - b);
  /* one star per question; any question past the hand-placed sky gets a
     seeded spot so adding an FAQ never breaks the figure */
  const stars = FAQ_ITEMS.map((_, i): [number, number] =>
    STARS[i] ?? [30 + ((i * 97) % 240), 30 + ((i * 61) % 170)],
  );

  return (
    <section ref={sectionRef} id="faq" className="vf" aria-label="Frequently asked questions">
      <div className="vf-grid">
        <aside className="vf-side">
          <div ref={statementRef} className="vf-side-in">
            <span className="vf-eyebrow blur-in" style={d(0)}>
              <span className="pulse-dot" aria-hidden="true" /> Straight answers
            </span>
            <h2 className="vf-title blur-in" style={d(110)}>
              Everything you&rsquo;d ask <span className="vf-serif">before</span> depositing.
            </h2>
            <p className="vf-sub blur-in" style={d(220)}>
              Including the ones with <strong>uncomfortable answers</strong>&nbsp;&mdash; where the
              protocol isn&rsquo;t there yet, it says so.
            </p>

            <div className="vf-map blur-in" style={d(320)}>
              <svg viewBox="0 0 300 230" aria-hidden="true">
                {/* the whole figure, faintly, so the shape is there to be filled in */}
                <polyline className="vf-map-ghost" points={stars.map((p) => p.join(",")).join(" ")} />
                {lit.length > 1 && (
                  <polyline
                    className="vf-map-line"
                    points={lit.map((i) => stars[i].join(",")).join(" ")}
                  />
                )}
                {stars.map(([x, y], i) => {
                  const on = open.has(i);
                  return (
                    <g
                      key={i}
                      className="vf-star"
                      data-on={on}
                      data-hover={hover === i}
                      onClick={() => toggle(i)}
                      onPointerEnter={() => setHover(i)}
                      onPointerLeave={() => setHover(null)}
                    >
                      <circle cx={x} cy={y} r="12" className="vf-star-hit" />
                      <circle cx={x} cy={y} r="9" className="vf-star-halo" />
                      <circle cx={x} cy={y} r={on ? 3 : 2} className="vf-star-core" />
                    </g>
                  );
                })}
              </svg>
              <p className="vf-count">
                <span>{String(open.size).padStart(2, "0")}</span> / {FAQ_ITEMS.length} answered
              </p>
            </div>
          </div>
        </aside>

        <div className="vf-list">
          {FAQ_ITEMS.map((item, i) => {
            const isOpen = open.has(i);
            return (
              <div
                key={item.q}
                className="vf-item io"
                data-open={isOpen}
                data-hover={hover === i}
                style={d(Math.min(i, 5) * 55)}
                onPointerEnter={() => setHover(i)}
                onPointerLeave={() => setHover(null)}
              >
                <span className="vf-node" aria-hidden="true" />
                <h3 className="vf-h">
                  <button
                    type="button"
                    className="vf-q"
                    id={`faq-q-${i}`}
                    aria-expanded={isOpen}
                    aria-controls={`faq-a-${i}`}
                    onClick={() => toggle(i)}
                  >
                    <span className="vf-n" aria-hidden="true">
                      Q.{String(i + 1).padStart(2, "0")}
                    </span>
                    <span className="vf-q-text">{item.q}</span>
                    <span className="vf-mark" aria-hidden="true" />
                  </button>
                </h3>

                <div
                  className="vf-a"
                  id={`faq-a-${i}`}
                  role="region"
                  aria-labelledby={`faq-q-${i}`}
                  inert={!isOpen}
                >
                  <div className="vf-a-clip">
                    <div className="vf-a-inner">
                      <p>{item.a}</p>
                      {item.more &&
                        (item.more.href.startsWith("/") ? (
                          <Link className="vf-link" href={item.more.href}>
                            {item.more.label}
                            <ArrowRight size={13} />
                          </Link>
                        ) : (
                          <a className="vf-link" href={item.more.href} target="_blank" rel="noopener noreferrer">
                            {item.more.label}
                            <ArrowRight size={13} />
                          </a>
                        ))}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
