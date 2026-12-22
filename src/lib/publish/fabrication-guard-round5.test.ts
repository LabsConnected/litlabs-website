import { describe, expect, it } from "vitest";
import { validateNoFabricatedContent } from "./fabrication-guard";

/**
 * PR #1362 Greptile round-5 triage (2026-12-22) — thread
 * PRRT_kwDOSpoYD87Hz0oA: "Tuesday gets Monday's hours." Class 11
 * checked a claim's times and its weekdays as two independent
 * pooled tests over the whole facts text, so a range stated for
 * one day traced under any other named day. Triage verdict: the
 * claim is REAL, and the independence is PRE-EXISTING — the
 * non-noon swaps below pass on the pre-round-4 tree (30d06bf)
 * too; round 4 only fixed the noon endpoint resolution, which
 * put 12 PM into the pooled times and exposed the independence
 * for the noon case. The fix pairs each claimed weekday with
 * the times the facts state for that weekday (factTimesByWeekday),
 * the same per-day discipline repair applies in site-compose.
 * The composer side never had the hole — see
 * run13-greptile-round5.test.ts.
 */

const file = (content: string) => [{ path: "index.html", content }];
const sectionsOf = (r: ReturnType<typeof validateNoFabricatedContent>) =>
  r.violations.map((v) => v.section);
const NOON_FACTS = "Monday 12:00–14:00. Tuesday 09:00–11:00.";
const SWAP_FACTS = "Monday 9 AM – 5 PM. Tuesday 10 AM – 2 PM.";

describe("round-5 — class 11 pairs each claimed day with that day's stated times", () => {
  it("flags Monday's noon hours claimed under Tuesday's name (the claim case)", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Tuesday: 12 PM – 2 PM</p>`),
      providedFacts: NOON_FACTS,
    });
    expect(sectionsOf(result)).toContain("Opening hours");
  });

  it("passes Tuesday's own hours from the same facts", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Tuesday: 9 AM – 11 AM</p>`),
      providedFacts: NOON_FACTS,
    });
    expect(sectionsOf(result)).not.toContain("Opening hours");
  });

  it("passes Monday's own noon hours (round-4 noon resolution preserved)", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Monday: 12 PM – 2 PM</p>`),
      providedFacts: NOON_FACTS,
    });
    expect(sectionsOf(result)).not.toContain("Opening hours");
  });

  it("still flags the midnight reading of Monday's noon range", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Monday: 12 AM – 2 PM</p>`),
      providedFacts: NOON_FACTS,
    });
    expect(sectionsOf(result)).toContain("Opening hours");
  });

  it("flags a non-noon cross-day swap in both directions (the independence was general)", () => {
    const tue = validateNoFabricatedContent({
      files: file(`<p>Tuesday: 9 AM – 5 PM</p>`),
      providedFacts: SWAP_FACTS,
    });
    expect(sectionsOf(tue)).toContain("Opening hours");
    const mon = validateNoFabricatedContent({
      files: file(`<p>Monday: 10 AM – 2 PM</p>`),
      providedFacts: SWAP_FACTS,
    });
    expect(sectionsOf(mon)).toContain("Opening hours");
  });

  it("passes each day's own hours in the swap facts", () => {
    const mon = validateNoFabricatedContent({
      files: file(`<p>Monday: 9 AM – 5 PM</p>`),
      providedFacts: SWAP_FACTS,
    });
    expect(sectionsOf(mon)).not.toContain("Opening hours");
    const tue = validateNoFabricatedContent({
      files: file(`<p>Tuesday: 10 AM – 2 PM</p>`),
      providedFacts: SWAP_FACTS,
    });
    expect(sectionsOf(tue)).not.toContain("Opening hours");
  });

  it("flags a day-range claim when only one of its days carries the times", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Monday – Tuesday: 12 PM – 2 PM</p>`),
      providedFacts: NOON_FACTS,
    });
    expect(sectionsOf(result)).toContain("Opening hours");
  });

  it("pairs shorthand facts per day too", () => {
    const facts = "Monday 9-5. Tuesday 10-2.";
    const swapped = validateNoFabricatedContent({
      files: file(`<p>Tuesday: 9 AM – 5 PM</p>`),
      providedFacts: facts,
    });
    expect(sectionsOf(swapped)).toContain("Opening hours");
    const own = validateNoFabricatedContent({
      files: file(`<p>Monday: 9 AM – 5 PM</p>`),
      providedFacts: facts,
    });
    expect(sectionsOf(own)).not.toContain("Opening hours");
  });

  it("still supports a mid-range day from range-stated facts", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Wednesday: 9 AM – 5 PM</p>`),
      providedFacts: "We are open Monday through Friday, 9 AM to 5 PM.",
    });
    expect(sectionsOf(result)).not.toContain("Opening hours");
  });

  it("still supports the times-first facts order", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Wednesday: 9 AM – 5 PM</p>`),
      providedFacts: "Open 9 AM – 5 PM, Monday through Friday.",
    });
    expect(sectionsOf(result)).not.toContain("Opening hours");
  });

  it("still flags hours for a day the facts never name", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Wednesday: 9 AM – 5 PM</p>`),
      providedFacts: SWAP_FACTS,
    });
    expect(sectionsOf(result)).toContain("Opening hours");
  });
});
