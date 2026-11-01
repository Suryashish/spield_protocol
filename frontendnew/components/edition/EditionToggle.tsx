"use client";

import { ArrowRight } from "@/components/icons";
import { useEdition } from "./Edition";

/**
 * The hero's way into the DevCon edition: an announcement chip above
 * the headline rather than a third button in the CTA row. The row is
 * the page's ask; this is an aside, and on a phone the two actions
 * already fill it.
 */
export function DevconChip({ style }: { style?: React.CSSProperties }) {
  const { setEdition } = useEdition();
  return (
    <button
      type="button"
      className="devcon-chip"
      onClick={() => setEdition("devcon")}
      data-reveal
      style={style}
    >
      <span className="devcon-chip-tag">DevCon</span>
      <span>See the new vision</span>
      <ArrowRight size={13} />
    </button>
  );
}

/** And the way back out, for the DevCon page to place wherever it wants. */
export function ClassicLink({ className }: { className?: string }) {
  const { setEdition } = useEdition();
  return (
    <button type="button" className={className} onClick={() => setEdition("classic")}>
      Back to the classic site
    </button>
  );
}
