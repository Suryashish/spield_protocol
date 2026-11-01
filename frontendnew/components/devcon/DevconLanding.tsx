"use client";

import SiteNav from "@/components/SiteNav";
import VisionHero from "./VisionHero";
import Backdrop from "./Backdrop";
import Descent from "./Descent";
import "./vision.css";

/**
 * The new vision of the landing page, shown at DevCon.
 *
 * Same page, same words, same order as the classic one: only the hero is
 * new. `children` is the classic page's own section list (see app/page.tsx),
 * re-themed by the `[data-edition="devcon"]` tokens in vision.css.
 */
export default function DevconLanding({ children }: { children: React.ReactNode }) {
  return (
    <>
      <SiteNav />
      <main className="vision">
        <VisionHero />
        <div className="vision-body">
          <Backdrop />
          <Descent />
          <div className="vision-sections">{children}</div>
        </div>
      </main>
    </>
  );
}
