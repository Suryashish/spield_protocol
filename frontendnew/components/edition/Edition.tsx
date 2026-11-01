"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";

/**
 * Which landing page the visitor is looking at.
 *
 * "classic" is the vault; "devcon" is the event edition, a different page
 * built over the same server-rendered SEO graph. The edition lives in the
 * URL (`?edition=devcon`) rather than localStorage: a booth QR code can
 * point straight at it, a shared link opens the version that was shared,
 * and a visitor who wanders in from search on a later day gets the
 * normal site instead of an event page that outlived the event.
 *
 * Switching pushes a history entry, so the back button undoes it.
 */
export type Edition = "classic" | "devcon";

const PARAM = "edition";

function readEdition(): Edition {
  return new URLSearchParams(location.search).get(PARAM) === "devcon" ? "devcon" : "classic";
}

function savedTheme() {
  try {
    const saved = localStorage.getItem("spield-theme");
    if (saved === "light" || saved === "dark") return saved;
  } catch {}
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

const EditionContext = createContext<{
  edition: Edition;
  setEdition: (e: Edition) => void;
}>({ edition: "classic", setEdition: () => {} });

export function useEdition() {
  return useContext(EditionContext);
}

/**
 * Renders exactly one of the two trees, so the edition not on screen has
 * no listeners, no canvas and no video running behind the other.
 *
 * The server always renders classic, because it cannot see the query
 * string of a statically built page. The bootstrap script in the layout
 * sets `data-edition` on <html> before paint, and CSS hides the classic
 * tree under it, so a `?edition=devcon` load never flashes the vault
 * before React swaps it out.
 */
export default function EditionSwitch({
  classic,
  devcon,
}: {
  classic: React.ReactNode;
  devcon: React.ReactNode;
}) {
  /* null until the URL has been read on the client: rendered as classic,
     but not yet written back to <html>, or the first commit would clear
     the bootstrap's `devcon` mark and unhide the vault for a frame */
  const [edition, setState] = useState<Edition | null>(null);

  useEffect(() => {
    setState(readEdition());
    const onPop = () => setState(readEdition());
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  /* The new vision is a night page whatever the visitor's theme is, so it
     forces dark while it is up and hands the saved choice back on the way
     out. Nothing is written to storage: the toggle is the only thing that
     records a preference. */
  useEffect(() => {
    if (!edition) return;
    const root = document.documentElement;
    root.setAttribute("data-edition", edition);
    root.setAttribute("data-theme", edition === "devcon" ? "dark" : savedTheme());
  }, [edition]);

  const setEdition = useCallback((next: Edition) => {
    const url = new URL(location.href);
    if (next === "devcon") url.searchParams.set(PARAM, "devcon");
    else url.searchParams.delete(PARAM);
    url.hash = "";
    history.pushState(null, "", url);
    setState(next);
    /* a new page, so it starts at the top: the classic hero is a 240vh
       scrub and the visitor clicked from inside it */
    scrollTo({ top: 0, behavior: "instant" });
  }, []);

  return (
    <EditionContext.Provider value={{ edition: edition ?? "classic", setEdition }}>
      {edition === "devcon" ? devcon : <div className="edition-classic">{classic}</div>}
    </EditionContext.Provider>
  );
}
