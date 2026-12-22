import { describe, expect, it } from "vitest";
import { validateNoFabricatedContent } from "./fabrication-guard";

/**
 * PR #1362 Greptile round-3 triage (2026-12-22) — the guard half of
 * threads 5 and 7: class 11's claim extractor and its time grammar
 * only understood full meridiem forms, so shorthand claims were
 * never even extracted (invented shorthand hours sailed) and
 * shorthand facts could not support a full-form claim; and class
 * 9b's bare-blockquote branch read ANY unattributed blockquote as
 * a customer review, warranty statements included.
 */

const file = (content: string) => [{ path: "index.html", content }];
const sectionsOf = (r: ReturnType<typeof validateNoFabricatedContent>) =>
  r.violations.map((v) => v.section);

describe("round-3 fix 5 — class 11 speaks the shorthand time grammar", () => {
  it("flags an invented shorthand claim the facts do not state ('Monday: 9–5 PM')", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Monday: 9–5 PM</p>`),
      providedFacts: "We are open Monday 10 AM to 6 PM",
    });
    expect(sectionsOf(result)).toContain("Opening hours");
  });

  it("flags an invented 24-hour claim the facts do not state ('Monday 09:00–17:00')", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Monday 09:00–17:00</p>`),
      providedFacts: "We are open Monday 10 AM to 6 PM",
    });
    expect(sectionsOf(result)).toContain("Opening hours");
  });

  it("passes a shorthand claim the facts state in full form", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Monday: 9–5 PM</p>`),
      providedFacts: "We are open Monday 9 AM to 5 PM",
    });
    expect(sectionsOf(result)).not.toContain("Opening hours");
  });

  it("passes a full-form claim the facts state in shorthand ('open Monday 9-5')", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Monday 9 AM – 5 PM</p>`),
      providedFacts: "We are open Monday 9-5",
    });
    expect(sectionsOf(result)).not.toContain("Opening hours");
  });

  it("passes a 24-hour claim the facts state in full form", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Monday 09:00–17:00</p>`),
      providedFacts: "We are open Monday 9 AM to 5 PM",
    });
    expect(sectionsOf(result)).not.toContain("Opening hours");
  });
});

describe("round-3 fix 7 — class 9b scopes the bare-blockquote branch to endorsements", () => {
  const FACTS = "Roofing and gutter repair in Spring Lake. Shingles, flashing and cleanup.";

  it("does not flag a warranty statement in a bare blockquote", () => {
    const result = validateNoFabricatedContent({
      files: file(
        `<section id="warranty-1"><h2>Our warranty</h2>` +
          `<blockquote>All repairs are covered for one year from the date of service.</blockquote></section>`,
      ),
      providedFacts: FACTS,
    });
    expect(sectionsOf(result)).not.toContain("Testimonials");
  });

  it("does not flag the same statement as a blockquote with no section at all", () => {
    const result = validateNoFabricatedContent({
      files: file(
        `<blockquote>All repairs are covered for one year from the date of service.</blockquote>`,
      ),
      providedFacts: FACTS,
    });
    expect(sectionsOf(result)).not.toContain("Testimonials");
  });

  it("still flags an invented anonymous review in a blockquote inside a testimonials section", () => {
    const result = validateNoFabricatedContent({
      files: file(
        `<section id="testimonials-1"><h2>What our customers say</h2>` +
          `<blockquote>The crew did an amazing job on our roof and left everything spotless.</blockquote></section>`,
      ),
      providedFacts: FACTS,
    });
    expect(sectionsOf(result)).toContain("Testimonials");
  });

  it("still flags an invented anonymous review in a blockquote under a review heading", () => {
    const result = validateNoFabricatedContent({
      files: file(
        `<h2>Customer reviews</h2>` +
          `<blockquote>They were on time every single day and the finished work is flawless.</blockquote>`,
      ),
      providedFacts: FACTS,
    });
    expect(sectionsOf(result)).toContain("Testimonials");
  });

  it("still flags a bare blockquote in first-person customer voice", () => {
    // Scoping rule, pinned deliberately: first-person customer
    // voice IS the endorsement shape the 9b backstop exists for —
    // a fabricated review reads exactly like this, while a
    // warranty/policy statement (third person, no customer voice,
    // no review context) is what falls out of scope.
    const result = validateNoFabricatedContent({
      files: file(
        `<blockquote><p>My dog has never looked better. Worth every penny!</p></blockquote>`,
      ),
      providedFacts: "Dog grooming in Spring Lake. Baths, haircuts and nail trims.",
    });
    expect(sectionsOf(result)).toContain("Testimonials");
  });
});
