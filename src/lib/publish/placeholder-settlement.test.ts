import { describe, expect, it } from "vitest";
import {
  validateNoFabricatedContent,
  visibleTextProjection,
  type FabricationCheckFile,
} from "./fabrication-guard";
import {
  coverageFlagsNote,
  placeholderFlagsNote,
  projectionWithIndexMap,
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

/**
 * Run-6 regression (2026-12-20): the brief again gave no hours, and
 * the generated page rendered them as a split-element table — day in
 * one span, time in the next, and a day-first "Sunday Closed". On
 * raw markup the guard's adjacency patterns matched NOTHING (tags
 * sit between the words), so no "Opening hours" violation was ever
 * raised and the settlement never engaged: the invented hours
 * shipped as real facts while the prices (bare tokens) were caught.
 */
const RUN6_PAGE = `<!doctype html>
<html><head><title>Spring Lake Dog Grooming</title></head><body>
<h1>Spring Lake Dog Grooming</h1>
<section id="services">
  <div class="service"><h3>Full groom</h3><p class="price">$75</p></div>
</section>
<section id="hours">
  <h2>Hours</h2>
  <div class="hours-row"><span class="day">Monday – Friday</span><span class="time">9 AM – 5 PM</span></div>
  <div class="hours-row"><span class="day">Saturday</span><span class="time">9 AM – 3 PM</span></div>
  <div class="hours-row"><span class="day">Sunday</span><span class="time">Closed</span></div>
</section>
</body></html>`;

describe("placeholder settlement — run 6 split-element hours", () => {
  it("the guard now flags hours split across sibling elements and the day-first closed form", () => {
    const { guard } = settle(RUN6_PAGE);
    expect(guard.violations.map((v) => v.section)).toContain("Opening hours");
  });

  it("settles every invented hours row to the marked placeholder and completes", () => {
    const { result } = settle(RUN6_PAGE);
    expect(result.status).toBe("placeholder-completed");
    expect(result.remainingViolations).toEqual([]);
    const page = result.changedFiles[0].content;
    // No invented hour survives as a rendered fact, in any row.
    expect(page).not.toContain("9 AM");
    expect(page).not.toContain("5 PM");
    expect(page).not.toContain("3 PM");
    expect(page).not.toMatch(/Sunday<\/span><span class="time">Closed/);
    expect(page).toContain("[Your opening hours]");
    expect(result.substitutions.filter((s) => s.kind === "hours").length).toBeGreaterThanOrEqual(3);
    // The settled page passes the guard clean.
    const recheck = validateNoFabricatedContent({
      files: result.changedFiles,
      providedFacts: FACTS,
    });
    expect(recheck.violations).toEqual([]);
  });

  it("leaves hours the customer actually provided untouched, split elements or not", () => {
    // Round 14 (coverage): the facts now state ALL of the page's
    // hours. As written before, they stated only Monday–Friday
    // while the page also claimed Saturday 9–3 and Sunday
    // Closed, and the expectation passed only because the
    // guard checked the first claim and never reached the
    // invented rows — the exact shielding defect round 14
    // fixes. The test's intent (provided hours untouched) is
    // unchanged; its facts now actually provide them.
    const facts = `${FACTS} We are open Monday to Friday, 9 AM to 5 PM. Saturday 9 AM to 3 PM. Closed on Sundays.`;
    const { guard } = settle(RUN6_PAGE, facts);
    expect(guard.violations.map((v) => v.section)).not.toContain("Opening hours");
  });

  it("the settlement's index-mapped projection is the guard's projection, character for character", () => {
    expect(projectionWithIndexMap(RUN6_PAGE).text).toBe(visibleTextProjection(RUN6_PAGE));
    expect(projectionWithIndexMap("<p>plain</p>").text).toBe(visibleTextProjection("<p>plain</p>"));
  });
});

describe("placeholder settlement — run 8 repeat day labels", () => {
  it("settles invented hours rows but keeps their day labels", () => {
    // The repeat's Hours section rendered three identical
    // "[Your opening hours]" cells with no day labels: the
    // whole-span substitution consumed the weekday prefix along
    // with the invented times. Settlement must mark the invented
    // TIMES, not erase which days the rows are about.
    const { result } = settle(INVENTED_PAGE);
    const page = result.changedFiles[0].content;
    expect(page).toContain("Monday–Friday: [Your opening hours]");
    expect(page).toContain("Saturday: [Your opening hours]");
    expect(page).not.toMatch(/9am\s*–\s*5pm/);
    expect(page).not.toMatch(/9am\s*–\s*3pm/);
    // The settled page still passes the guard clean.
    const recheck = validateNoFabricatedContent({
      files: result.changedFiles,
      providedFacts: FACTS,
    });
    expect(recheck.violations).toEqual([]);
  });
});

describe("closing-text composers", () => {
  it("coverageFlagsNote names the photo gap as a flag, not a failure", () => {
    const note = coverageFlagsNote([
      "(thin image coverage: 1 distinct photo(s), >=3 required for a visual marketing page)",
    ]);
    expect(note).toContain("1 distinct photo(s)");
    expect(note).toMatch(/build finished/i);
    expect(coverageFlagsNote([])).toBe("");
  });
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

describe("placeholder settlement — printed placeholder markers block (run 13 follow-up)", () => {
  it("a page that ARRIVES with placeholder markers is blocked, never settled over", () => {
    // The settlement substitutes placeholders for INVENTED facts.
    // A marker already printed on the page is a different fact:
    // the composer shipped placeholder text as content (Run 13).
    // "Placeholder content" is not a settlement-eligible section,
    // so the settlement must refuse and leave the violation
    // standing for the run to fail on honestly.
    const html = `<html><body><section id="hours"><p>Hours: [Your opening hours]</p></section></body></html>`;
    const files: FabricationCheckFile[] = [{ path: "index.html", content: html }];
    const guard = validateNoFabricatedContent({ files, flagPlaceholderContent: true });
    expect(guard.violations.map((v) => v.section)).toContain("Placeholder content");
    const result = settleFabricationWithPlaceholders({
      files,
      violations: guard.violations,
      providedFacts: undefined,
    });
    expect(result.status).toBe("blocked");
    expect(result.changedFiles).toEqual([]);
    expect(result.remainingViolations.map((v) => v.section)).toContain("Placeholder content");
  });

  it("a fact gap mixed with a printed marker still blocks — the marker is not substituted away", () => {
    const html = `<html><body>
      <div class="card"><h3>Bath</h3><p>from $45</p></div>
      <figure><p>Sample review — replace this with a real customer review.</p></figure>
    </body></html>`;
    const files: FabricationCheckFile[] = [{ path: "index.html", content: html }];
    const guard = validateNoFabricatedContent({
      files,
      providedFacts: "Dog grooming in Spring Lake",
      flagPlaceholderContent: true,
    });
    const result = settleFabricationWithPlaceholders({
      files,
      violations: guard.violations,
      providedFacts: "Dog grooming in Spring Lake",
    });
    expect(result.status).toBe("blocked");
    expect(result.changedFiles).toEqual([]);
  });
});
