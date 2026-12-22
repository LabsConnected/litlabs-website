import { describe, it, expect } from "vitest";
import { deterministicComposeResponse } from "./llm-tool-calling";
import { repairSitePlan, validateSitePlan, composeSiteHtml } from "./site-compose";
import { getPack } from "./topic-packs";
import { checkFabricatedContent } from "../publish/fabrication-guard";

/**
 * Run 13 follow-up (2026-12-22) — the standard acceptance brief,
 * end to end through the deterministic compose path.
 *
 * Run 13's page (production 68b02cce) carried two placeholder
 * testimonials, an "[Your opening hours]" line, and a service-area
 * list expanded with towns the brief never named — while the
 * fabricated-content check passed it. These tests pin the fixed
 * contract on the exact brief the acceptance walk uses:
 *  - the gallery the brief asked for is a real section with image
 *    slots for enrichment to fill;
 *  - NO placeholder content anywhere: no testimonials section, no
 *    "Sample review", no "[Your ...]" markers;
 *  - the service area names only the brief's town;
 *  - hours claim no days or times the brief never gave;
 *  - the stored page passes the build-settlement fabrication
 *    check (which now fails on placeholder markers).
 */

const tools = [{ id: "site.compose", name: "Compose Site", description: "x", parameters: {} }] as never[];

const STANDARD_BRIEF =
  "Build a website for my dog grooming business in Spring Lake, Michigan. " +
  "We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths. " +
  "Make it warm and professional with photos of happy groomed dogs, a services section, " +
  "a gallery, and a booking form.";

function buildStandardPage() {
  const res = deterministicComposeResponse(
    [{ role: "user", content: STANDARD_BRIEF }] as never[],
    tools,
  );
  const inputs = res?.toolCalls?.[0]?.inputs as Record<string, unknown>;
  expect(inputs).toBeTruthy();
  const pack = getPack("pets-animals")!;
  const repaired = repairSitePlan(inputs, pack, { userBrief: STANDARD_BRIEF });
  const v = validateSitePlan(repaired, { pack });
  expect(v.errors).toEqual([]);
  expect(v.ok).toBe(true);
  return { plan: v.plan!, html: composeSiteHtml(v.plan!) };
}

describe("run 13 follow-up — the standard brief composes an honest page", () => {
  it("composes the brief-requested gallery as a real section with image slots", () => {
    const { html } = buildStandardPage();
    const gallery = html.match(/<section[^>]*id="gallery[^"]*"[^>]*>([\s\S]*?)<\/section>/i)?.[1] ?? "";
    expect(gallery).not.toBe("");
    const slots = [...gallery.matchAll(/data-litt-image=/g)];
    expect(slots.length).toBeGreaterThanOrEqual(3);
  });

  it("ships no placeholder content: no testimonials, no sample markers, no [Your ...] brackets", () => {
    const { plan, html } = buildStandardPage();
    const kinds = plan.sections.map((s) => (s as { kind?: unknown }).kind);
    expect(kinds).not.toContain("testimonials");
    expect(html).not.toContain("Sample review");
    expect(html).not.toContain("replace this with");
    expect(html).not.toContain("[Your");
  });

  it("names only the brief's town in the service area", () => {
    const { html } = buildStandardPage();
    const areas = html.match(/<section[^>]*id="areas[^"]*"[^>]*>([\s\S]*?)<\/section>/i)?.[1] ?? "";
    expect(areas).toContain("Spring Lake");
    for (const invented of ["Grand Haven", "Ferrysburg", "Fruitport"]) {
      expect(areas).not.toContain(invented);
    }
  });

  it("claims no opening hours the brief never gave", () => {
    const { html } = buildStandardPage();
    const hours = html.match(/<section[^>]*id="hours[^"]*"[^>]*>([\s\S]*?)<\/section>/i)?.[1] ?? "";
    // The brief asked for no hours section at all; repair still
    // synthesizes the pack-required block — as the by-appointment
    // line, with no weekday or time claims anywhere in it.
    expect(hours).toContain("By appointment");
    expect(hours).not.toMatch(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i);
    expect(hours).not.toMatch(/\d{1,2}\s*(?:am|pm)/i);
  });

  it("the stored page passes the build-settlement fabrication check", async () => {
    const { html } = buildStandardPage();
    const result = await checkFabricatedContent({
      candidatePaths: ["index.html"],
      readFile: async () => ({ content: html }),
      providedFacts: STANDARD_BRIEF,
    });
    expect(result.applies).toBe(true);
    expect(result.violations).toEqual([]);
  });
});
