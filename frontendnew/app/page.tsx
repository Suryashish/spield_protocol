import Partners from "@/components/Partners";
import SplitSection from "@/components/SplitSection";
import VaultSection from "@/components/VaultSection";
import TradersSection from "@/components/TradersSection";
import TrustSection from "@/components/TrustSection";
import FAQ from "@/components/FAQ";
import ClosingCTA from "@/components/ClosingCTA";
import SiteFooter from "@/components/SiteFooter";
import VisionEdition from "@/components/edition/Edition";
import DevconLanding from "@/components/devcon/DevconLanding";
import { homePageGraph } from "@/lib/seo/schema";

/**
 * The page, and its machine-readable twin.
 *
 * `homePageGraph()` carries the WebPage, the breadcrumb, the FAQ, the
 * mechanism as a HowTo, the vocabulary as DefinedTerms, and the protocol
 * facts as a Dataset — every one of them assembled from the same modules
 * the components below render from, so the graph cannot claim something
 * the page does not say. Emitted from a server component so it is in the
 * first byte of HTML rather than after hydration: most AI crawlers never
 * run the JS, and a page whose meaning only exists post-hydration reads
 * to them as an empty shell.
 *
 * The landing page is the DevCon vision and only that. The classic vault
 * page is retired and there is no switch between the two.
 */
export default function Home() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(homePageGraph()) }}
      />
      <VisionEdition>
        <DevconLanding>
          {/* First after the hero, so the ecosystem it is built on is the
              first thing the page says once the hero recedes: credibility
              before the argument. */}
          <Partners />
          <SplitSection />
          <VaultSection />
          <TradersSection />
          {/* After the three arguments and before the questions: the page
              has now claimed a fixed rate, a split, and a market, and this
              is where it hands over the addresses and says check it
              yourself. */}
          <TrustSection />
          <FAQ />
          <ClosingCTA />
          <SiteFooter />
        </DevconLanding>
      </VisionEdition>
    </>
  );
}
