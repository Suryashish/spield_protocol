"use client";

import { createContext, useContext, useEffect } from "react";

/**
 * Which landing page the visitor is looking at.
 *
 * There is one landing page now: the DevCon vision. The classic vault page
 * and the switch between the two are retired, so the home route always
 * renders the vision and nothing reads `?edition=` any more (an old
 * `?edition=devcon` link still lands on the same page).
 *
 * The context stays because the shared sections and the nav and footer,
 * which also render on /learn and the other content pages, still ask
 * whether they are on the vision. Only the landing page provides it; every
 * other page reads the default, "classic", and keeps its own theme.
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
 * Wraps the landing page. The layout's bootstrap marks `data-edition` and
 * forces dark on `/` before paint; this keeps that true after a client-side
 * navigation back to `/`, and hands the saved theme back when the visitor
 * leaves for a page that is not the vision.
 */
export default function VisionEdition({ children }: { children: React.ReactNode }) {
  useEffect(() => {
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
