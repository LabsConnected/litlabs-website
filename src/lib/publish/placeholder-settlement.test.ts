import { describe, expect, it } from "vitest";
import {
  validateNoFabricatedContent,
  type FabricationCheckFile,
} from "./fabrication-guard";
import {
  placeholderFlagsNote,
  settleFabricationWithPlaceholders,
  substituteUnverifiedFacts,
  verifiedFilesNote,
} from "./placeholder-settlement";

/**
 * Run-5 settlement (Larry ruling 2026-12-19): a fact the brief never
 * provided — a price, hours, a phone, an email, an address — is
 * settled with a marked placeholder and the build FINISHES. It must
 * never stay on the page as a real-looking value, and it must never
 * fail the run. Fabricated proof (testimonials, ratings) still
 * blocks. These tests pin that settlement against the real guard.
 */

// The run-5 shape: a grooming page whose brief gave services and a
// town, but no prices, no hours, no contact details — while the
// generated page invented all of them.
const FACTS =
  "Build a one-page website for a dog grooming business in Spring Lake, Michigan. " +
  "Services: Bath & tidy, Full groom, Puppy's first groom, Nail trim. Dark design with green accents.";

const INVENTED_PAGE = `<!doctype html>
<html><head><title>Spring Lake Dog Grooming</title></head><body>
<h1>Spring Lake Dog Grooming</h1>
<section id="services">
  <div class="service"><h3>Bath & tidy</h3><p class="price">$45</p></div>
  <div class="service"><h3>Full groom</h3><p class="price">$75</p></div>
  <div class="service"><h3>Puppy's first groom</h3><p class="price">$35</p></div>
  <div class="service"><h3>Nail trim & paw care</h3><p class="price">$20</p></div>
</section>
<section id="hours">
  <p>Monday–Friday: 9am – 5pm</p>
  <p>Saturday: 9am – 3pm</p>
  <p>Closed on Sundays</p>
</section>
</body></html>`;

function settle(html: string, facts: string | undefined = FACTS) {
  const files: FabricationCheckFile[] = [{ path: "index.html", content: html }];
  const guard = validateNoFabricatedContent({ files, providedFacts: facts });
  return {
    guard,
    result: settleFabricationWithPlaceholders({
      files,
      violations: guard.violations,
      providedFacts: facts,
    }),
  };
}

describe("placeholder settlement — run 5 fact gaps", () => {
  it("flags the invented prices and hours in the guard, then settles them as placeholders and completes", () => {
    const { guard, result } = settle(INVENTED_PAGE);
    // Detection stays: the guard still sees the inventions.
    expect(guard.violations.map((v) => v.section)).toContain("Prices");
    expect(guard.violations.map((v) => v.section)).toContain("Opening hours");
    // Settlement: completed with placeholders, nothing left blocking.
    expect(result.status).toBe("placeholder-completed");
    expect(result.remainingViolations).toEqual([]);
    expect(result.changedFiles).toHaveLength(1);
    const kinds = result.substitutions.map((s) => s.kind);
    expect(kinds).toContain("price");
    expect(kinds).toContain("hours");
  });

  it("regression: an unverified price never renders as a bare number after settlement", () => {
    const { result } = settle(INVENTED_PAGE);
    const page = result.changedFiles[0].content;
    expect(page).not.toMatch(/\$\s?45\b/);
    expect(page).not.toMatch(/\$\s?75\b/);
    expect(page).not.toMatch(/\$\s?35\b/);
    expect(page).not.toMatch(/\$\s?20\b/);
    expect(page).toContain("[Your price]");
    // Every invented price became the marked placeholder (4 services).
    expect(result.substitutions.filter((s) => s.kind === "price")).toHaveLength(4);
    // And the settled page passes the guard clean — the publish-side
    // backstop agrees the fact gaps are honestly marked now.
    const recheck = validateNoFabricatedContent({
      files: result.changedFiles,
      providedFacts: FACTS,
    });
    expect(recheck.violations).toEqual([]);
  });

  it("substitutes placeholders for hours claims the brief never gave", () => {
    const { result } = settle(INVENTED_PAGE);
    const page = result.changedFiles[0].content;
    expect(page).not.toMatch(/9am\s*–\s*5pm/);
    expect(page).not.toMatch(/Closed on Sundays/i);
    expect(page).toContain("[Your opening hours]");
  });

  it("settles invented contact details — phone, email, address — the same way", () => {
    const page = `<!doctype html>
<html><head><title>Spring Lake Dog Grooming</title></head><body>
<h1>Spring Lake Dog Grooming</h1>
<p>Call us at 231-555-1234 or write to hello@example.com.</p>
<p>Find us at 123 Main Street, Spring Lake.</p>
<p>Gentle grooming and spa care for Spring Lake dogs, with baths, full grooms, and nail care tailored to your dog.</p>
</body></html>`;
    const { guard, result } = settle(page);
    expect(guard.violations.map((v) => v.section)).toContain("Contact details");
    expect(result.status).toBe("placeholder-completed");
    const settledPage = result.changedFiles[0].content;
    expect(settledPage).toContain("[Your phone number]");
    expect(settledPage).toContain("[Your email]");
    expect(settledPage).toContain("[Your address]");
    expect(settledPage).not.toContain("231-555-1234");
    expect(settledPage).not.toContain("hello@example.com");
    expect(settledPage).not.toContain("123 Main");
    const kinds = result.substitutions.map((s) => s.kind);
    expect(kinds).toEqual(expect.arrayContaining(["phone", "email", "address"]));
  });

  it("leaves a price the customer actually provided untouched", () => {
    const facts = `${FACTS} Bath & tidy is $45.`;
    const page = `<!doctype html>
<html><head><title>Spring Lake Dog Grooming</title></head><body>
<h1>Spring Lake Dog Grooming</h1>
<div class="service"><h3>Bath & tidy</h3><p class="price">$45</p></div>
<p>Gentle grooming and spa care for Spring Lake dogs, with baths, full grooms, puppy visits, and nail care.</p>
</body></html>`;
    const { guard, result } = settle(page, facts);
    expect(guard.violations).toEqual([]);
    expect(result.status).toBe("clean");
    expect(result.substitutions).toEqual([]);
  });

  it("still blocks on fabricated proof — and writes nothing for a blocked build", () => {
    const page = `<!doctype html>
<html><head><title>Spring Lake Dog Grooming</title></head><body>
<h1>Spring Lake Dog Grooming</h1>
<div class="service"><h3>Bath & tidy</h3><p class="price">$45</p></div>
<blockquote><p>“My dog has never looked better. Worth every penny!”</p><cite>— Karen Whitfield</cite></blockquote>
<p>Gentle grooming and spa care for Spring Lake dogs, with baths, full grooms, puppy visits, and nail care.</p>
</body></html>`;
    const { guard, result } = settle(page);
    expect(guard.violations.map((v) => v.section)).toContain("Testimonials");
    expect(result.status).toBe("blocked");
    // No partial fix is written over a blocked build.
    expect(result.changedFiles).toEqual([]);
    expect(result.remainingViolations.length).toBeGreaterThan(0);
  });

  it("substituteUnverifiedFacts alone clears exactly what the guard flags", () => {
    const files = [{ path: "index.html", content: INVENTED_PAGE }];
    const { files: settled, substitutions } = substituteUnverifiedFacts({
      files,
      providedFacts: FACTS,
    });
    expect(substitutions.length).toBeGreaterThan(0);
    const recheck = validateNoFabricatedContent({ files: settled, providedFacts: FACTS });
    expect(recheck.violations).toEqual([]);
  });
});

describe("closing-text composers", () => {
  it("placeholderFlagsNote names the marked spots in plain words", () => {
    const note = placeholderFlagsNote([
      { file: "index.html", kind: "price", original: "$45", placeholder: "[Your price]" },
      { file: "index.html", kind: "price", original: "$75", placeholder: "[Your price]" },
      { file: "index.html", kind: "hours", original: "Closed on Sundays", placeholder: "[Your opening hours]" },
    ]);
    expect(note).toContain("[Your price]");
    expect(note).toContain("[Your opening hours]");
    expect(note).toMatch(/fill in/i);
    expect(placeholderFlagsNote([])).toBe("");
  });

  it("verifiedFilesNote states the verified count and names, from evidence only", () => {
    expect(verifiedFilesNote([])).toBe("");
    expect(verifiedFilesNote(["index.html"])).toContain("1 file verified");
    const note = verifiedFilesNote(["index.html", "assets/images/dog.jpg", "styles.css"]);
    expect(note).toContain("3 files verified");
    expect(note).toContain("index.html");
  });
});
