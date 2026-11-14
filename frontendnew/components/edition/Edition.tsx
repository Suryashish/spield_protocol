"use client";

import { createContext, useContext, useLayoutEffect } from "react";

/**
 * Which landing page the visitor is looking at.
 *
 * There is one landing page now: the DevCon vision. The classic vault page
 * and the switch between the two are retired, so the home route always
 * renders the vision and nothing reads `?edition=` any more (an old
 * `?edition=devcon` link still lands on the same page).
 *
 * The context stays because the shared sections and the nav and footer
 * ask whether they are on the vision. The landing page provides it, and so
 * do the Learn, Glossary and Compare routes (their route-group layout) and
 * the 404 page, which are night pages in the same palette. Anything outside
 * those reads the default, "classic", and keeps its own theme.
 */
export type Edition = "classic" | "devcon";

function savedTheme() {
  try {
    const saved = localStorage.getItem("spield-theme");
    if (saved === "light" || saved === "dark") return saved;
  } catch {}
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

const EditionContext = createContext<{ edition: Edition }>({ edition: "classic" });

export function useEdition() {
  return useContext(EditionContext);
}

/**
 * Wraps every page drawn in the vision. The layout's bootstrap marks
 * `data-edition` and forces dark on those paths before paint; this keeps it
 * true after a client-side navigation onto one, and hands the saved theme
 * back when the visitor leaves for a page that is not the vision.
 *
 * A layout effect, so it lands in the same commit as the page it wraps:
 * moving between two vision pages (say `/` to `/learn`) unmounts one
 * provider and mounts the next in that commit, the old cleanup and the new
 * effect run back to back, and the browser never paints in between.
 */
export default function VisionEdition({ children }: { children: React.ReactNode }) {
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.setAttribute("data-edition", "devcon");
    root.setAttribute("data-theme", "dark");
    return () => {
      root.removeAttribute("data-edition");
      root.setAttribute("data-theme", savedTheme());
    };
  }, []);

  return <EditionContext.Provider value={{ edition: "devcon" }}>{children}</EditionContext.Provider>;
}
