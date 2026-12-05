import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("public landing demo truth", () => {
  const source = readFileSync(join(__dirname, "LandingHeroV3.tsx"), "utf-8");

  const homePage = readFileSync(join(__dirname, "../../app/HomePageClient.tsx"), "utf-8");
  const simulatedDemo = readFileSync(join(__dirname, "InteractiveProductDemo.tsx"), "utf-8");
  const realProject = readFileSync(join(__dirname, "RealProjectWalkthrough.tsx"), "utf-8");

  it("labels the homepage example panel as a recorded preview, never as live", () => {
    // Homepage mockup port (Larry's order, 2026-11-18): the old hero +
    // walkthrough composition was replaced by the mockup's sections. The
    // truth contract carries over — the simulated workspace panel in the
    // hero is labeled an example / recorded preview, never a live feed.
    expect(homePage).toContain("Example workspace panel");
    expect(homePage).toContain("Recorded preview");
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
    // previously showed "14 / 14" — a gate that does not exist.
    expect(homePage).not.toContain("14 / 14");
    expect(homePage).not.toContain("14/14");
    expect(homePage).toContain("7 / 7");
  });
});
