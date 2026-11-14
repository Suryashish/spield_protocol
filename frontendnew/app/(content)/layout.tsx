import type { Viewport } from "next";
import SiteNav from "@/components/SiteNav";
import SiteFooter from "@/components/SiteFooter";
import VisionEdition from "@/components/edition/Edition";
import NightSky from "@/components/learn/NightSky";
import "@/components/devcon/vision.css";
import "../content.css";

/**
 * Shared chrome for /learn, /glossary and /compare.
 *
 * A route group, so the URLs stay flat — `/learn/pt-vs-yt`, not
 * `/content/learn/pt-vs-yt`. The corpus is the site's topical authority
 * and its URLs should read like it.
 *
 * The nav and footer are the landing page's, unchanged. That is the
 * point: a Learn hub that arrives in its own chrome reads as a different
 * property, and the whole reason to host the guides on the protocol's
 * own domain is that the authority accrues to one entity.
 *
 * The pages are drawn in the landing page's night: `VisionEdition` gives
 * the nav and footer the vision's context (no theme toggle, the stone
 * footer) and holds `data-edition`/`data-theme` on <html>, which the root
 * layout's bootstrap has already set before paint for these paths.
 * `vision.css` is imported for its token block and the nav and footer
 * rules that hang off it; none of its section styles apply here.
 * `content.css` is imported here rather than in the root layout so the
 * landing page never downloads it.
 */
export const viewport: Viewport = {
  colorScheme: "dark",
  themeColor: "#000000",
};

export default function ContentLayout({ children }: { children: React.ReactNode }) {
  return (
    <VisionEdition>
      <div className="night">
        <NightSky />
        <SiteNav />
        {children}
        <SiteFooter />
      </div>
    </VisionEdition>
  );
}
