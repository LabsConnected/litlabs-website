import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("public landing demo truth", () => {
  const source = readFileSync(join(__dirname, "LandingHeroV3.tsx"), "utf-8");

  const homePage = readFileSync(join(__dirname, "../../app/HomePageClient.tsx"), "utf-8");
  const simulatedDemo = readFileSync(join(__dirname, "InteractiveProductDemo.tsx"), "utf-8");
  const realProject = readFileSync(join(__dirname, "RealProjectWalkthrough.tsx"), "utf-8");

  it("shows the real live build as homepage proof, with no simulated panel", () => {
    // Homepage mockup port (Larry's order, 2026-11-18) put a simulated
    // workspace panel in the hero, labeled an example / recorded preview,
    // never a live feed. The seven-section restructure (owner order,
    // 2026-12-05) removed that simulated panel entirely: the only build
    // proof on the homepage is now the real, live Grand Haven Roofing
    // site, linked at its real address and labeled an example build.
    // Larry 2026-12-10 scratched the Grand Haven Roofing card; showcase is
    // one-of-each category preview builds, accurately labeled.
    expect(homePage).not.toContain("e15fb697-03a1-43c5-a4d4-71f163ef2d79");
    expect(homePage).toContain("AAA Roofing LLC");
    expect(homePage).toContain('label: "Sample build"');
    expect(homePage).toContain("Spring Lake, Michigan · Serving businesses everywhere");
    expect(homePage).toContain(
      "Built in Spring Lake, Michigan, for businesses everywhere that need websites and apps.",
    );
    expect(homePage).not.toContain("Serving Grand Haven");
    expect(homePage).not.toContain("for Grand Haven-area businesses");
    // Sample showcase hidden until new LiTT-built proof; code/data preserved.
    expect(homePage).toContain("const SHOW_SAMPLE_SHOWCASE = false;");
    expect(homePage).toContain("{SHOW_SAMPLE_SHOWCASE ? <ShowcaseSection /> : null}");
    expect(homePage).toContain("const SHOWCASE_CATEGORIES");
    // Website services are proposed-pilot, quote-only: no legacy
    // Digital Starter / Done-For-You offers and no buy.stripe.com links.
    expect(homePage).not.toContain("Digital Starter");
    expect(homePage).not.toContain("Done-For-You");
    expect(homePage).not.toContain("buy.stripe.com");
    expect(homePage).toContain("Proposed pilot prices — not live offers yet");
    expect(homePage).toContain('price: "$100"');
    expect(homePage).toContain('price: "$200"');
    expect(homePage).toContain('price: "$29"');
    expect(homePage).toContain("Creator Beta");
    expect(homePage).toContain("(fictional)");
    expect(homePage).toContain("not customer work, customer results, or endorsements");
    expect(homePage).not.toContain("Murphy Construction");
    expect(homePage).toContain("https://litt-preview-aaa-roofing.netlify.app/");
    expect(homePage).not.toContain("Example workspace panel");
    expect(homePage).not.toContain("Recorded preview");
    expect(homePage).not.toContain("After Midnight");
    expect(homePage).not.toContain("● LIVE");
    expect(homePage).not.toContain("Missions active");
    expect(homePage).not.toContain("Current mission");
    expect(simulatedDemo).toContain("Interactive product demonstration");
    expect(simulatedDemo).toContain('text-white/20">Demo</span>');
    expect(realProject).toContain("not a continuous live recording");
  });

  it("labels synthetic runtime activity as an example or recorded preview", () => {
    expect(source).toContain("Example activity");
    expect(source).toContain("Recorded preview");
    expect(source).toContain("Example mission");
    expect(source).toContain("Recorded Studio preview");
    expect(source).not.toContain("Missions active");
    expect(source).not.toContain("Current mission");
    expect(source).not.toContain("✓ workspace loaded");
    expect(source).not.toContain("✓ verification passed");
  });

  it("never claims a live status or an invented check count on public pages", () => {
    // The hero pill sits next to static example content, so it must not
    // claim LiTT "is online" (public-page truth pass, 2026-12-01).
    expect(source).not.toContain("is online");
    // The real project check gate has 7 checks (PROJECT_CHECK_IDS in
    // src/lib/projects/project-checks.ts). The homepage example panel
    // previously showed "14 / 14" — a gate that does not exist — and the
    // panel's "7 / 7" display went away with the panel itself in the
    // 2026-12-05 restructure: the homepage now shows no check-count
    // display of any kind, invented or real.
    expect(homePage).not.toContain("14 / 14");
    expect(homePage).not.toContain("14/14");
    expect(homePage).not.toContain("7 / 7");
    expect(homePage).not.toContain("7/7");
  });
});
