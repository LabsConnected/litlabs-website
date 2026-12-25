/**
 * fabrication-guard tests — the pre-publish honesty check must catch
 * unedited template content without false-flagging real user content.
 */
import { describe, expect, it } from "vitest";

import {
  checkFabricatedContent,
  fabricationFailureMessage,
  NO_INVENTED_FACTS_PROMPT,
  providedFactsText,
  validateNoFabricatedContent,
  type FabricationCheckFile,
} from "./fabrication-guard";

function file(path: string, content: string): FabricationCheckFile {
  return { path, content };
}

describe("validateNoFabricatedContent", () => {
  it("passes a clean site with real-looking content", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<html><body><h1>Muskegon Dog Grooming</h1><p>Call (231) 555-0134 for appointments.</p><p>Basic bath $45, full groom $85.</p></body></html>`,
        ),
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it("passes when there are no files", () => {
    expect(validateNoFabricatedContent({ files: [] }).ok).toBe(true);
  });

  it("skips binary files", () => {
    const result = validateNoFabricatedContent({
      files: [file("hero.png", "Sarah Chen binary garbage\x00\x01")],
    });
    expect(result.ok).toBe(true);
  });

  it("detects invented testimonial names (case-insensitive)", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<div class="testimonial"><p>Great product!</p><span>sarah chen</span><span>CTO, TechFlow</span></div>`,
        ),
      ],
    });
    expect(result.ok).toBe(false);
    const v = result.violations.find((x) => x.section === "Testimonials");
    expect(v).toBeDefined();
    expect(v!.file).toBe("index.html");
    expect(v!.message).toContain("Testimonials");
    expect(v!.message).not.toMatch(/error|exception|stack|undefined/i);
  });

  it("flags each distinct fabricated name", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<p>"Loved it" — Sarah Chen</p><p>"Amazing" — Marcus Reid</p><p>"Wow" — Aisha Patel</p>`,
        ),
      ],
    });
    // One violation per section per file — names share the Testimonials section.
    expect(result.violations.filter((v) => v.section === "Testimonials")).toHaveLength(1);
  });

  it("detects LiTT-marketing hero copy", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<h1>Build Something Amazing</h1><p>Your vision, powered by LiTTree.</p>`,
        ),
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.section === "Hero section")).toBe(true);
  });

  it("detects LiTT-marketing CTA copy", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<h2>Ready to Build Something Great?</h2><p>Join thousands of builders using LiTTree to ship faster.</p>`,
        ),
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.section === "Call to action")).toBe(true);
  });

  it("detects the fake logo cloud by heading + company names", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<p>Trusted by teams at</p><div><span>Acme</span><span>Globex</span><span>Initech</span></div>`,
        ),
      ],
    });
    expect(result.ok).toBe(false);
    const v = result.violations.find((x) => x.section === "Logo cloud");
    expect(v).toBeDefined();
    expect(v!.message).toContain("logo cloud");
  });

  it("detects the fake logo cloud by names alone (4+ co-occurring)", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<div><span>Acme</span><span>Globex</span><span>Initech</span><span>Umbrella</span><span>Hooli</span></div>`,
        ),
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.section === "Logo cloud")).toBe(true);
  });

  it("does NOT flag a single plausible company name", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<p>Our partners include Acme Plumbing of Muskegon.</p>`,
        ),
      ],
    });
    expect(result.ok).toBe(true);
  });

  it("detects the invented pricing table (plan names + prices)", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<h3>Starter</h3><p>$0</p><h3>Pro</h3><p>$29</p><h3>Enterprise</h3><p>$99</p>`,
        ),
      ],
    });
    expect(result.ok).toBe(false);
    const v = result.violations.find((x) => x.section === "Pricing");
    expect(v).toBeDefined();
    expect(v!.message).toContain("$0/$29/$99");
  });

  it("detects the invented pricing table by plan descriptions", () => {
    const result = validateNoFabricatedContent({
      files: [
        file("index.html", `<p>Perfect for trying out</p><p>For growing projects</p>`),
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.section === "Pricing")).toBe(true);
  });

  it("does NOT flag a real business's own prices", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<h2>Pricing</h2><p>Basic bath $45</p><p>Full groom $85</p><p>De-shedding $65</p>`,
        ),
      ],
    });
    expect(result.ok).toBe(true);
  });

  it("aggregates violations across files and sections", () => {
    const result = validateNoFabricatedContent({
      files: [
        file("index.html", `<h1>Build Something Amazing</h1>`),
        file("pricing.html", `<h3>Starter</h3><p>$0</p><h3>Pro</h3><p>$29</p><h3>Enterprise</h3><p>$99</p>`),
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.violations).toHaveLength(2);
    expect(result.violations.map((v) => v.file).sort()).toEqual(["index.html", "pricing.html"]);
  });

  it("includes a short matched excerpt with each violation", () => {
    const result = validateNoFabricatedContent({
      files: [file("index.html", `<p>"Loved it" — Sarah Chen, CTO</p>`)],
    });
    expect(result.violations[0].matched).toContain("Sarah Chen");
    expect(result.violations[0].matched.length).toBeLessThanOrEqual(140);
  });

  it("detects placeholder contact details shipped on a generated site (Harbor City Cycles shape)", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<footer><p>123 Main St, Grand Haven, MI 49417</p><p>(616) 555-1234</p><p>info@example.com</p></footer>`,
        ),
      ],
    });
    expect(result.ok).toBe(false);
    const v = result.violations.find((x) => x.section === "Contact details");
    expect(v).toBeDefined();
    expect(v!.message).toContain("Contact details");
    expect(v!.message).not.toMatch(/error|exception|stack|undefined/i);
  });

  it("detects an example-domain email on its own", () => {
    const result = validateNoFabricatedContent({
      files: [file("contact.html", `<a href="mailto:hello@example.org">Email us</a>`)],
    });
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.section === "Contact details")).toBe(true);
  });

  it("detects a 555 placeholder number but not the fictional-safe 0100–0199 block", () => {
    const flagged = validateNoFabricatedContent({
      files: [file("index.html", `<p>Call us at 616-555-1234 today.</p>`)],
    });
    expect(flagged.ok).toBe(false);
    const safe = validateNoFabricatedContent({
      files: [file("index.html", `<p>Call (231) 555-0134 for appointments.</p>`)],
    });
    expect(safe.ok).toBe(true);
  });

  it("detects lorem ipsum and placeholder filler text", () => {
    const lorem = validateNoFabricatedContent({
      files: [file("index.html", `<p>Lorem ipsum dolor sit amet, consectetur.</p>`)],
    });
    expect(lorem.ok).toBe(false);
    expect(lorem.violations.some((v) => v.section === "Placeholder text")).toBe(true);
    const filler = validateNoFabricatedContent({
      files: [file("index.html", `<p>This is placeholder text for the about section.</p>`)],
    });
    expect(filler.ok).toBe(false);
  });

  it("does not flag example emails inside placeholder attributes (form hints, not contact details)", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<form><input type="email" name="email" placeholder="you@example.com"></form>`,
        ),
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it("does not flag a real address, phone, and email", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<footer><p>418 Washington Ave, Grand Haven, MI 49417</p><p>(616) 842-1070</p><p>ride@harborcitycycles.com</p></footer>`,
        ),
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it("tolerates null/empty content without crashing", () => {
    const result = validateNoFabricatedContent({
      files: [
        { path: "index.html", content: "" },
        { path: "style.css", content: "body { color: red; }" },
      ],
    });
    expect(result.ok).toBe(true);
  });
});

// ─── FR-074: invented-fact claim classes ─────────────────────────
// Ratings, review counts, years claims and fresh testimonials are
// flagged as claim PATTERNS (no fingerprint list), unless the claim's
// key token is traceable to the facts the user actually provided.

describe("validateNoFabricatedContent — FR-074 claim classes", () => {
  it("detects an invented star rating with review count (the QA Roofing shape)", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<div class="rating"><span>★★★★★</span><p>Rated 4.9 out of 5 from 300+ reviews</p></div>`,
        ),
      ],
    });
    expect(result.ok).toBe(false);
    const v = result.violations.find((x) => x.section === "Ratings and reviews");
    expect(v).toBeDefined();
    expect(v!.message).toContain("rating");
    expect(v!.message).not.toMatch(/error|exception|stack|undefined/i);
  });

  it("detects a bare star-glyph rating and an N-star claim", () => {
    const glyphs = validateNoFabricatedContent({
      files: [file("index.html", `<p>★★★★★</p><p>Our customers love us</p>`)],
    });
    expect(glyphs.ok).toBe(false);
    const nStar = validateNoFabricatedContent({
      files: [file("index.html", `<p>A 5-star rated roofing crew.</p>`)],
    });
    expect(nStar.ok).toBe(false);
    expect(nStar.violations.some((v) => v.section === "Ratings and reviews")).toBe(true);
  });

  it("detects an invented review count on its own", () => {
    const result = validateNoFabricatedContent({
      files: [
        file("index.html", `<p>Based on 1,200 verified reviews across the lakeshore.</p>`),
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.section === "Ratings and reviews")).toBe(true);
  });

  it("does NOT flag a bare decimal, a price, or opening hours", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<p>Now running version 4.9 of our booking app.</p><p>Espresso $4.99.</p><p>Open Monday to Friday, 9 to 5.</p>`,
        ),
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it("passes a rating and review count the user actually provided", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<p>Rated 4.9 out of 5 from 300+ reviews</p>`,
        ),
      ],
      providedFacts:
        "Family roofing crew. We are rated 4.9 on Google with over 300 reviews from lakeshore homeowners.",
    });
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it("still flags a rating that is NOT in the provided facts", () => {
    const result = validateNoFabricatedContent({
      files: [file("index.html", `<p>Rated 4.9 out of 5</p>`)],
      providedFacts: "Family roofing crew in Grand Haven. Call for a free inspection.",
    });
    expect(result.ok).toBe(false);
  });

  it("detects invented years-in-business and founding claims", () => {
    const shapes = [
      `<p>25 years in business and counting.</p>`,
      `<p>Serving Grand Haven for over 20 years.</p>`,
      `<p>Family-owned since 1998.</p>`,
      `<p>Est. 2009 — Grand Haven's roofers.</p>`,
      `<p>With 30 years of experience on every roof.</p>`,
    ];
    for (const html of shapes) {
      const result = validateNoFabricatedContent({ files: [file("index.html", html)] });
      expect(result.ok, html).toBe(false);
      expect(
        result.violations.some((v) => v.section === "Experience claims"),
        html,
      ).toBe(true);
    }
  });

  it("does NOT flag a bare duration or warranty", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<p>Every roof carries a 10-year workmanship warranty. Shingles rated for 25 years.</p>`,
        ),
      ],
    });
    expect(result.ok).toBe(true);
  });

  it("passes years claims the user actually provided", () => {
    const inFacts = validateNoFabricatedContent({
      files: [file("index.html", `<p>25 years in business.</p><p>Family-owned since 1998.</p>`)],
      providedFacts:
        "We have been a family roofing business for 25 years, family-owned since 1998 in Grand Haven.",
    });
    expect(inFacts.ok).toBe(true);
    const notInFacts = validateNoFabricatedContent({
      files: [file("index.html", `<p>25 years in business.</p>`)],
      providedFacts: "We started the company last spring and love roofing.",
    });
    expect(notInFacts.ok).toBe(false);
  });

  it("detects a freshly invented testimonial in the site.compose shape (cite attribution)", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<figure class="quote"><p>&ldquo;They replaced our whole roof in two days and left the yard spotless.&rdquo;</p><figcaption><cite>Daniel Whitaker</cite> <span>· Homeowner</span></figcaption></figure>`,
        ),
      ],
    });
    expect(result.ok).toBe(false);
    const v = result.violations.find((x) => x.section === "Testimonials");
    expect(v).toBeDefined();
    expect(v!.message).toContain("Daniel Whitaker");
  });

  it("detects an invented testimonial as a quote with a dash attribution", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<p>“Best crew we have ever hired, hands down. They were on time every single day.” — Melissa Grant</p>`,
        ),
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.section === "Testimonials")).toBe(true);
  });

  it("detects an invented testimonial inside a blockquote", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<blockquote><p>Fast, fair and friendly from quote to cleanup.</p><footer>— Tom Becker, Spring Lake</footer></blockquote>`,
        ),
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.section === "Testimonials")).toBe(true);
  });

  it("does NOT flag a name in ordinary prose, or a quote with no attribution", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<p>Owner Daniel Whitaker answers every call himself.</p><p>Our motto: “Do it right the first time.”</p>`,
        ),
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it("passes a testimonial whose reviewer the user actually provided", () => {
    const result = validateNoFabricatedContent({
      files: [
        file(
          "index.html",
          `<figure class="quote"><p>&ldquo;They replaced our whole roof in two days.&rdquo;</p><figcaption><cite>Daniel Whitaker</cite></figcaption></figure>`,
        ),
      ],
      providedFacts:
        "Recent review from Daniel Whitaker: they replaced our whole roof in two days.",
    });
    expect(result.ok).toBe(true);
  });

  it("keeps the fingerprint classes strict even when facts are supplied", () => {
    // providedFacts must never launder a definitionally-fake placeholder.
    const result = validateNoFabricatedContent({
      files: [file("index.html", `<p>Call us at 616-555-1234.</p>`)],
      providedFacts: "Our number is 616-555-1234.",
    });
    expect(result.ok).toBe(false);
  });
});

describe("checkFabricatedContent — build-settlement adapter (FR-074)", () => {
  const reader =
    (files: Record<string, string>) =>
    async (path: string): Promise<{ content: string }> => {
      const content = files[path];
      if (content === undefined) throw new Error(`not found: ${path}`);
      return { content };
    };

  it("flags invented facts in the files a build just wrote", async () => {
    const result = await checkFabricatedContent({
      candidatePaths: ["index.html"],
      readFile: reader({
        "index.html": `<p>Rated 4.9 out of 5 from 300+ reviews</p>`,
      }),
    });
    expect(result.applies).toBe(true);
    expect(result.violations.length).toBeGreaterThan(0);
  });

  it("passes a clean build, and renders no opinion when nothing is readable", async () => {
    const clean = await checkFabricatedContent({
      candidatePaths: ["index.html"],
      readFile: reader({ "index.html": `<h1>Grand Haven Roofing</h1><p>Call for a free inspection.</p>` }),
    });
    expect(clean.applies).toBe(true);
    expect(clean.violations).toEqual([]);

    const unreadable = await checkFabricatedContent({
      candidatePaths: ["index.html", "hero.png"],
      readFile: reader({}),
    });
    expect(unreadable.applies).toBe(false);
    expect(unreadable.violations).toEqual([]);
  });

  it("forwards providedFacts so user-provided claims pass at settlement too", async () => {
    const result = await checkFabricatedContent({
      candidatePaths: ["index.html"],
      readFile: reader({ "index.html": `<p>Rated 4.9 out of 5</p>` }),
      providedFacts: "Rated 4.9 on Google — the owner pasted this from their listing.",
    });
    expect(result.applies).toBe(true);
    expect(result.violations).toEqual([]);
  });
});

describe("fabricationFailureMessage + helpers (FR-074)", () => {
  it("composes a plain-language settlement message from the first violation", () => {
    const check = validateNoFabricatedContent({
      files: [file("index.html", `<p>Rated 4.9 out of 5 from 300+ reviews</p>`)],
    });
    const message = fabricationFailureMessage(check.violations);
    expect(message).toContain("isn't real yet");
    expect(message).toContain("rating");
    expect(message).not.toMatch(/error|exception|stack|undefined/i);
  });

  it("has a sane fallback for an empty violation list", () => {
    expect(fabricationFailureMessage([])).toContain("isn't real yet");
  });

  it("NO_INVENTED_FACTS_PROMPT carries the omission convention", () => {
    // Run 13 follow-up (2026-12-22): missing facts are omitted, not
    // bracketed — the prompt no longer teaches [Your phone number] /
    // [Your opening hours] placeholders, because the build check
    // (class 13) fails a stored page that carries them. The one
    // surviving bracket is [Your price] for an unpriced item.
    expect(NO_INVENTED_FACTS_PROMPT).toContain("Never invent");
    expect(NO_INVENTED_FACTS_PROMPT).toContain("leave it out entirely");
    expect(NO_INVENTED_FACTS_PROMPT).not.toContain("in the form [Your phone number]");
    expect(NO_INVENTED_FACTS_PROMPT).toContain("[Your price]");
  });

  it("providedFactsText composes the profile into one searchable blob", () => {
    expect(providedFactsText(null)).toBeUndefined();
    expect(providedFactsText({})).toBeUndefined();
    const text = providedFactsText({
      description: "Rated 4.9 on Google",
      businessName: "QA Roofing",
      services: ["Roof repair"],
    });
    expect(text).toContain("Rated 4.9 on Google");
    expect(text).toContain("QA Roofing");
    expect(text).toContain("Roof repair");
  });
});

describe("validateNoFabricatedContent — FR-093 prices/hours/placeholders", () => {
  const bakery = `<h1>Spring Lake Bakery</h1><p>Wild Berry Vanilla Cake $18.00</p><p>Sourdough $6.50</p><p>Closed Mondays for baking research</p>`;

  it("flags invented menu prices and closed day when facts were provided", () => {
    const result = validateNoFabricatedContent({
      files: [file("index.html", bakery)],
      providedFacts: "Spring Lake Bakery. Build me a website for my bakery.",
    });
    const sections = result.violations.map((v) => v.section);
    expect(sections).toContain("Prices");
    expect(sections).toContain("Opening hours");
  });

  it("passes prices/hours the user actually provided", () => {
    const result = validateNoFabricatedContent({
      files: [file("index.html", bakery)],
      providedFacts: "Cake is $18.00, sourdough $6.50. Closed Mondays.",
    });
    expect(result.violations.map((v) => v.section)).not.toContain("Prices");
    expect(result.violations.map((v) => v.section)).not.toContain("Opening hours");
  });

  it("honest placeholders pass settlement but block at publish", () => {
    const html = `<p>Cake [Your price]</p><p>[Your opening hours]</p>`;
    const settle = validateNoFabricatedContent({
      files: [file("index.html", html)],
      providedFacts: "Bakery",
    });
    expect(settle.ok).toBe(true);
    const publish = validateNoFabricatedContent({
      files: [file("index.html", html)],
      providedFacts: "Bakery",
      flagUnresolvedPlaceholders: true,
    });
    expect(publish.ok).toBe(false);
    expect(publish.violations[0].section).toBe("Unfinished details");
  });

  it("does not price-flag when no facts were supplied at all", () => {
    const result = validateNoFabricatedContent({
      files: [file("index.html", bakery)],
    });
    expect(result.violations.map((v) => v.section)).not.toContain("Prices");
  });
});

describe("validateNoFabricatedContent — labeled demo content (2026-12-12)", () => {
  it("does not read a gallery img alt as an attributed review", () => {
    const html = `<h1>Spring Lake Dog Grooming</h1><img src="assets/images/dog-1.jpg" alt="Spring Lake Dog Grooming — Pet Services in Spring Lake, MI photo 1" style="width:100%">`;
    const result = validateNoFabricatedContent({
      files: [file("index.html", html)],
      providedFacts: "Dog grooming in Spring Lake, Michigan",
    });
    expect(result.violations.map((v) => v.section)).not.toContain("Testimonials");
  });

  it("still flags a real attributed quote in visible text", () => {
    const html = `<p>&ldquo;They treated my dog like family and the groom was perfect.&rdquo; — Sarah Chen</p>`;
    const result = validateNoFabricatedContent({
      files: [file("index.html", html)],
      providedFacts: "Dog grooming in Spring Lake, Michigan",
    });
    expect(result.violations.map((v) => v.section)).toContain("Testimonials");
  });

  it("passes a clearly labeled sample price, flags an unlabeled one", () => {
    const labeled = `<div class="card"><h3>Bath &amp; brush</h3><div class="card-price">from $45</div><p>Warm bath and brush-out. Sample price — update with your real price.</p></div>`;
    const okResult = validateNoFabricatedContent({
      files: [file("index.html", labeled)],
      providedFacts: "Dog grooming with services and prices",
    });
    expect(okResult.violations.map((v) => v.section)).not.toContain("Prices");

    const unlabeled = `<div class="card"><h3>Bath &amp; brush</h3><div class="card-price">from $45</div><p>Warm bath and brush-out.</p></div>`;
    const badResult = validateNoFabricatedContent({
      files: [file("index.html", unlabeled)],
      providedFacts: "Dog grooming with services and prices",
    });
    expect(badResult.violations.map((v) => v.section)).toContain("Prices");
  });
});

describe("validateNoFabricatedContent — placeholder markers (run 13 follow-up, class 13)", () => {
  // Run 13 shipped two "Sample review — replace this with a real
  // customer review." testimonials and an "[Your opening hours]"
  // line while the build-settlement check passed the page: class 9
  // exempted labeled samples by design and the bracket class was
  // publish-only. Class 13 closes that: markers already printed on
  // the stored page fail the build check.
  const run13Page = `<html><body>
    <section id="testimonials"><figure><p>&ldquo;Sample review — replace this with a real customer review. Friendly, careful groomers.&rdquo;</p><cite>Sample review</cite></figure></section>
    <section id="hours"><p>Hours: [Your opening hours]</p></section>
  </body></html>`;

  it("the build-settlement adapter fails a page carrying Run 13's placeholder markers", async () => {
    const result = await checkFabricatedContent({
      candidatePaths: ["index.html"],
      readFile: async () => ({ content: run13Page }),
    });
    expect(result.applies).toBe(true);
    expect(result.violations.map((v) => v.section)).toContain("Placeholder content");
  });

  it("flags each marker family: sample review, replace-this-with, and [Your ...] brackets", () => {
    for (const snippet of [
      `<p>Sample review — friendly, careful groomers.</p>`,
      `<p>Replace this with your own story.</p>`,
      `<p>Call us at [Your phone number] today.</p>`,
      `<p>Hours: [Your opening hours]</p>`,
    ]) {
      const result = validateNoFabricatedContent({
        files: [file("index.html", `<html><body>${snippet}</body></html>`)],
        flagPlaceholderContent: true,
      });
      expect(result.violations.map((v) => v.section), snippet).toContain("Placeholder content");
    }
  });

  it("is opt-in: without the flag the same page raises no Placeholder content violation", () => {
    const result = validateNoFabricatedContent({
      files: [file("index.html", run13Page)],
    });
    expect(result.violations.map((v) => v.section)).not.toContain("Placeholder content");
  });

  it("never flags the brief-services judge's own [Your price] marker", async () => {
    const page = `<html><body><div class="card"><h3>Baths</h3><p>[Your price]</p></div></body></html>`;
    const result = await checkFabricatedContent({
      candidatePaths: ["index.html"],
      readFile: async () => ({ content: page }),
    });
    expect(result.violations.map((v) => v.section)).not.toContain("Placeholder content");
  });

  it("passes a clean page through the adapter", async () => {
    const page = `<html><body><h1>Spring Lake Dog Grooming</h1><p>By appointment — book online for current hours.</p></body></html>`;
    const result = await checkFabricatedContent({
      candidatePaths: ["index.html"],
      readFile: async () => ({ content: page }),
    });
    expect(result.violations).toEqual([]);
  });
});

/**
 * PR #1362 round 14 sibling audit (Larry order, 2026-12-23): the
 * first-only defect family in the guard's other traceable claim
 * classes. A traceable (or exempt) first claim must never shield
 * a fabricated second one — every claim is evaluated, and one
 * untraceable claim flags. Existence-only classes (example
 * email/address, filler, placeholders, fingerprints) need no
 * enumeration: their first match is itself the violation and
 * nothing traceable can stand in front of it.
 */
describe("round 14 sibling audit — every traceable claim is checked", () => {
  const sections = (content: string, providedFacts?: string) =>
    validateNoFabricatedContent({
      files: [file("index.html", `<html><body>${content}</body></html>`)],
      providedFacts,
    }).violations.map((v) => v.section);

  it("phone: a fictional-safe 555 number does not shield a placeholder second number", () => {
    expect(sections(`<p>Call 231-555-0134 or 231-555-1234 today.</p>`)).toContain(
      "Contact details",
    );
    expect(sections(`<p>Call 231-555-0134 today.</p>`)).not.toContain("Contact details");
  });

  it("rating: a traceable first rating does not shield an invented second rating", () => {
    const facts = "Our customers rate us 4.9.";
    expect(sections(`<p>4.9 stars on Google. 3.2 stars on Yelp.</p>`, facts)).toContain(
      "Ratings and reviews",
    );
    expect(sections(`<p>4.9 stars on Google.</p>`, facts)).not.toContain("Ratings and reviews");
  });

  it("review count: a traceable first count does not shield an invented second count", () => {
    const facts = "We have 300 reviews from happy customers.";
    expect(sections(`<p>300 reviews and counting. 900 reviews in total.</p>`, facts)).toContain(
      "Ratings and reviews",
    );
    expect(sections(`<p>300 reviews and counting.</p>`, facts)).not.toContain(
      "Ratings and reviews",
    );
  });

  it("years: a traceable first claim does not shield an invented founding year", () => {
    const facts = "Family run for 25 years.";
    expect(
      sections(`<p>25 years in business. Founded in 1990.</p>`, facts),
    ).toContain("Experience claims");
    expect(sections(`<p>25 years in business.</p>`, facts)).not.toContain("Experience claims");
  });

  it("attributed testimonials: a traceable first review does not shield an invented second", () => {
    const facts = "Priya Nair is a regular customer who loves the grooming.";
    const page =
      `<blockquote>"They treat my dog like family every single visit." — Priya Nair</blockquote>` +
      `<blockquote>"Best grooming in the whole county, hands down." — Marcus Webb</blockquote>`;
    expect(sections(page, facts)).toContain("Testimonials");
    const clean =
      `<blockquote>"They treat my dog like family every single visit." — Priya Nair</blockquote>`;
    expect(sections(clean, facts)).not.toContain("Testimonials");
  });

  it("attributed testimonials: a labeled sample does not shield an invented review", () => {
    const page =
      `<blockquote>Sample review — "Great service for every dog that walks in." — Jane Doe</blockquote>` +
      `<blockquote>"Best grooming in the whole county, hands down." — Marcus Webb</blockquote>`;
    expect(sections(page, "A dog grooming business in Spring Lake.")).toContain("Testimonials");
  });

  it("unattributed testimonials: a traced first quote does not shield an invented second", () => {
    const realQuote = "They treat my dog like family every single visit we come in";
    const facts = `A customer told us: ${realQuote}.`;
    const page =
      `<section class="testimonials"><p>"${realQuote}."</p>` +
      `<p>"Absolutely the finest grooming salon anywhere in Michigan state."</p></section>`;
    expect(sections(page, facts)).toContain("Testimonials");
    const clean = `<section class="testimonials"><p>"${realQuote}."</p></section>`;
    expect(sections(clean, facts)).not.toContain("Testimonials");
  });
});

describe("Runs 17/18 false pricing-listed claim", () => {
  it("flags prices-listed claim with no price amounts", () => {
    const r = validateNoFabricatedContent({ files: [file("index.html", "<p>Prices are listed with each service; final price depends on size.</p>")] });
    expect(r.ok).toBe(false);
    expect(r.violations.some((v) => v.section === "Pricing")).toBe(true);
  });
  it("passes prices-listed claim when amounts present", () => {
    const r = validateNoFabricatedContent({ files: [file("index.html", "<p>Prices are listed with each service. Bath $45.</p>")] });
    expect(r.violations.some((v) => v.section === "Pricing")).toBe(false);
  });
  it("passes honest quote wording with no prices", () => {
    const r = validateNoFabricatedContent({ files: [file("index.html", "<p>Pricing depends on size — ask for a quote; no price is promised here.</p>")] });
    expect(r.ok).toBe(true);
  });
  it("flags claim broken by inline formatting", () => {
    const r = validateNoFabricatedContent({ files: [file("index.html", "<p>Prices are <strong>listed with each service</strong>.</p>")] });
    expect(r.violations.some((v) => v.section === "Pricing")).toBe(true);
  });
  it("passes split-span visible price amounts", () => {
    const r = validateNoFabricatedContent({ files: [file("index.html", "<p>Prices are listed below</p><div>Bath: <span class=\"currency\">$</span><span class=\"amount\">45</span></div>")] });
    expect(r.violations.some((v) => v.section === "Pricing")).toBe(false);
  });
  it("hidden comment price does not satisfy claim", () => {
    const r = validateNoFabricatedContent({ files: [file("index.html", "<p>Prices are listed with each service.</p><!-- old price: $45 -->")] });
    expect(r.violations.some((v) => v.section === "Pricing")).toBe(true);
  });
});
