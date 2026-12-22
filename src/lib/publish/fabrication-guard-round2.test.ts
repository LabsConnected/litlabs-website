import { describe, expect, it } from "vitest";
import { validateNoFabricatedContent } from "./fabrication-guard";

/**
 * PR #1362 Greptile round-2 triage (2026-12-22) — the guard half of
 * the four reproduced defects: class 11 traced an hours claim on
 * "weekday appears in the facts + the facts contain a digit", class
 * 13 matched "replace it with" anywhere in the raw markup (comments
 * and ordinary instructions included), and an unattributed quoted
 * endorsement inside a testimonials section was invisible to every
 * class.
 */

const file = (content: string) => [{ path: "index.html", content }];
const sectionsOf = (r: ReturnType<typeof validateNoFabricatedContent>) =>
  r.violations.map((v) => v.section);

describe("round-2 fix 1 — class 11 traces an hours claim by its own times", () => {
  it("flags a time range whose own times are not in the facts, even when the weekday and digits are", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Monday 8 AM – 8 PM</p>`),
      providedFacts: "We are open Monday 9 AM to 5 PM",
    });
    expect(sectionsOf(result)).toContain("Opening hours");
  });

  it("passes a time range the facts state for that day", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Monday 9 AM – 5 PM</p>`),
      providedFacts: "We are open Monday 9 AM to 5 PM",
    });
    expect(sectionsOf(result)).not.toContain("Opening hours");
  });

  it("flags the brief's own times claimed for a day the brief never gave", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Tuesday 9 AM – 5 PM</p>`),
      providedFacts: "We are open Monday 9 AM to 5 PM",
    });
    expect(sectionsOf(result)).toContain("Opening hours");
  });

  it("passes a weekday range claim the facts state as a range", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Monday – Friday 9 AM – 5 PM</p>`),
      providedFacts: "We are open Monday through Friday, 9 AM to 5 PM.",
    });
    expect(sectionsOf(result)).not.toContain("Opening hours");
  });
});

describe("round-2 fix 4 — class 13 reads visible text and owner-addressed shapes only", () => {
  const withFlag = (content: string) =>
    validateNoFabricatedContent({
      files: file(content),
      flagPlaceholderContent: true,
    });

  it("does not flag an ordinary instruction that uses 'replace it with'", () => {
    const result = withFlag(
      `<html><body><p>Unscrew the old filter and replace it with a new one.</p></body></html>`,
    );
    expect(sectionsOf(result)).not.toContain("Placeholder content");
  });

  it("does not flag the phrase inside an HTML comment", () => {
    const result = withFlag(
      `<html><body><!-- replace this with a real hero photo --><p>Welcome to our shop.</p></body></html>`,
    );
    expect(sectionsOf(result)).not.toContain("Placeholder content");
  });

  it("does not flag the phrase inside a script", () => {
    const result = withFlag(
      `<html><body><p>Welcome.</p><script>var s = "replace this with a real thing";</script></body></html>`,
    );
    expect(sectionsOf(result)).not.toContain("Placeholder content");
  });

  it("still flags owner-addressed unfinished copy", () => {
    for (const snippet of [
      `<p>Sample review — replace this with a real customer review.</p>`,
      `<p>Replace this with your own story.</p>`,
      `<p>Hours: [Your opening hours]</p>`,
    ]) {
      const result = withFlag(`<html><body>${snippet}</body></html>`);
      expect(sectionsOf(result), snippet).toContain("Placeholder content");
    }
  });
});

describe("round-2 fix 3 — guard backstop for unattributed endorsements", () => {
  const QUOTE =
    "Absolutely wonderful service, my dog has never looked better in her entire life!";
  const page =
    `<section id="testimonials-1" class="section"><div class="container">` +
    `<figure class="quote"><p>&ldquo;${QUOTE}&rdquo;</p></figure>` +
    `</div></section>`;

  it("flags an unattributed quoted endorsement inside a testimonials section", () => {
    const result = validateNoFabricatedContent({
      files: file(`<html><body>${page}</body></html>`),
      providedFacts: "Dog grooming in Spring Lake. Baths, haircuts and nail trims.",
    });
    expect(sectionsOf(result)).toContain("Testimonials");
  });

  it("passes an unattributed endorsement the facts actually carry", () => {
    const result = validateNoFabricatedContent({
      files: file(`<html><body>${page}</body></html>`),
      providedFacts: `A customer wrote: "${QUOTE}"`,
    });
    expect(sectionsOf(result)).not.toContain("Testimonials");
  });

  it("does not flag a quote with no attribution outside a testimonials section", () => {
    const result = validateNoFabricatedContent({
      files: file(`<p>Our motto: “Do it right the first time.”</p>`),
    });
    expect(sectionsOf(result)).not.toContain("Testimonials");
  });

  it("does not flag a testimonials section the renderer left empty", () => {
    // The compose choke point drops untraced items at render; the
    // section shell that remains carries no endorsement, so the
    // backstop must stay silent on it (regression: the first
    // backstop draft read the section's own heading as a review).
    const emptySection =
      `<section id="testimonials-1" class="section"><div class="container">` +
      `<div class="section-head"><h2>Testimonials</h2></div><div class="grid"></div>` +
      `</div></section>`;
    const result = validateNoFabricatedContent({
      files: file(`<html><body>${emptySection}</body></html>`),
      providedFacts: "Dog grooming in Spring Lake.",
    });
    expect(sectionsOf(result)).not.toContain("Testimonials");
  });
});
