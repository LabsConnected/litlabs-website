import { describe, expect, it } from "vitest";
import { validateNoFabricatedContent } from "./fabrication-guard";

/**
 * PR #1362 Greptile round-4 triage (2026-12-22) — the guard half
 * of thread PRRT_kwDOSpoYD87HzCIU: class 11 mirrors the shared
 * time grammar, so a bare 12:xx endpoint next to a 24-hour
 * companion resolved to midnight there too. Against facts stating
 * "Monday 12:00–14:00" (noon–2 PM), the TRUE claim "12 PM – 2 PM"
 * was flagged as invented and the WRONG claim "12 AM – 2 PM"
 * traced. Both sides now read the twelve in the companion's
 * half-day, so claim and facts normalize identically.
 */

const file = (content: string) => [{ path: "index.html", content }];
const sectionsOf = (r: ReturnType<typeof validateNoFabricatedContent>) =>
  r.violations.map((v) => v.section);
const FACTS_24H = "We are open Monday 12:00–14:00";

describe("round-4 — class 11 reads a bare twelve next to a 24-hour companion as noon", () => {
  it("passes the true claim the 24-hour facts state ('Monday: 12 PM – 2 PM')", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Monday: 12 PM – 2 PM</p>`),
      providedFacts: FACTS_24H,
    });
    expect(sectionsOf(result)).not.toContain("Opening hours");
  });

  it("flags the midnight claim the facts never stated ('Monday: 12 AM – 2 PM')", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Monday: 12 AM – 2 PM</p>`),
      providedFacts: FACTS_24H,
    });
    expect(sectionsOf(result)).toContain("Opening hours");
  });

  it("passes the same range claimed in the facts' own 24-hour form", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Monday 12:00–14:00</p>`),
      providedFacts: "We are open Monday 12 PM to 2 PM",
    });
    expect(sectionsOf(result)).not.toContain("Opening hours");
  });

  it("reads a bare 12:30 the same way on both sides", () => {
    const facts = "We are open Monday 12:30–14:00";
    const ok = validateNoFabricatedContent({
      files: file(`<p>Monday: 12:30 PM – 2 PM</p>`),
      providedFacts: facts,
    });
    expect(sectionsOf(ok)).not.toContain("Opening hours");
    const wrong = validateNoFabricatedContent({
      files: file(`<p>Monday: 12:30 AM – 2 PM</p>`),
      providedFacts: facts,
    });
    expect(sectionsOf(wrong)).toContain("Opening hours");
  });

  it("still flags a noon claim the facts do not state at all", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Monday: 12 PM – 2 PM</p>`),
      providedFacts: "We are open Monday 9 AM to 5 PM",
    });
    expect(sectionsOf(result)).toContain("Opening hours");
  });
});
