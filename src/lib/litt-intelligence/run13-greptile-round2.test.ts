import { describe, it, expect } from "vitest";
import {
  repairSitePlan,
  validateSitePlan,
  composeSiteHtml,
  applySectionEdit,
  type SitePlan,
} from "./site-compose";
import { getPack } from "./topic-packs";

/**
 * PR #1362 Greptile round-2 triage (2026-12-22) — all four threads
 * were reproduced against the Run-13 follow-up package's own
 * functions. These are the triage acceptance cases as permanent
 * tests: invented hours that trace by weekday+any-digit, marketing
 * copy reshuffled into "reviews", fake reviews rendering on the
 * paths repair never sees, and the renderer choke point.
 */

const PACK = getPack("pets-animals")!;

type Sec = Record<string, unknown>;
const sectionsOf = (plan: Record<string, unknown>): Sec[] =>
  plan.sections as Sec[];
const sectionOf = (plan: Record<string, unknown>, kind: string): Sec | undefined =>
  sectionsOf(plan).find((s) => s.kind === kind);

// ─── Fix 1: invented hours — repair keeps only brief-stated rows ────

describe("round-2 fix 1 — repair hours rows must match the brief's own day and times", () => {
  const planWithHours = (items: unknown[]) => ({
    title: "Lakeside Paws",
    hero: { heading: "Dog grooming in Spring Lake" },
    sections: [{ kind: "hours", heading: "Hours", items }],
  });

  it("drops a model row whose times the brief never stated for that day", () => {
    const brief =
      "Build a website for my dog grooming business in Spring Lake. " +
      "We are open Monday 9 AM to 5 PM.";
    const repaired = repairSitePlan(
      planWithHours([{ day: "Monday", hours: "8 AM – 8 PM" }]),
      PACK,
      { userBrief: brief },
    );
    const hours = sectionOf(repaired, "hours")!;
    expect(JSON.stringify(hours.items)).not.toContain("8 AM");
    expect(hours.items).toEqual([
      { day: "Visit", hours: "By appointment — book online for current hours" },
    ]);
  });

  it("keeps a row that matches the brief's stated day and both times", () => {
    const brief =
      "Build a website for my dog grooming business in Spring Lake. " +
      "We are open Monday 9 AM to 5 PM.";
    const repaired = repairSitePlan(
      planWithHours([{ day: "Monday", hours: "9 AM – 5 PM" }]),
      PACK,
      { userBrief: brief },
    );
    const hours = sectionOf(repaired, "hours")!;
    expect(hours.items).toEqual([{ day: "Monday", hours: "9 AM – 5 PM" }]);
  });

  it("keeps rows for days inside a brief-stated range and drops days outside it", () => {
    const brief =
      "Build a website for my dog grooming business in Spring Lake. " +
      "We are open Monday through Friday, 9 AM to 5 PM.";
    const repaired = repairSitePlan(
      planWithHours([
        { day: "Tuesday", hours: "9 AM – 5 PM" },
        { day: "Saturday", hours: "9 AM – 5 PM" },
      ]),
      PACK,
      { userBrief: brief },
    );
    const hours = sectionOf(repaired, "hours")!;
    expect(hours.items).toEqual([{ day: "Tuesday", hours: "9 AM – 5 PM" }]);
  });
});

// ─── Fix 2: marketing copy is not a review ──────────────────────────

describe("round-2 fix 2 — a testimonial must trace to a review-shaped span of the brief", () => {
  const planWithTestimonials = (items: unknown[]) => ({
    title: "Lakeside Paws",
    hero: { heading: "Dog grooming in Spring Lake" },
    sections: [{ kind: "testimonials", heading: "Reviews", items }],
  });

  it("drops testimonials reshuffled from the brief's own marketing copy", () => {
    // Bag-of-words containment is not provenance: both quotes below
    // are built entirely from the brief's service-list words.
    const brief =
      "Build a website for my dog grooming business in Spring Lake. " +
      "We offer careful dog grooming, nail trims, and friendly staff. " +
      "Please add reviews from our customers.";
    const repaired = repairSitePlan(
      planWithTestimonials([
        { quote: "Friendly staff, careful grooming and nail trims!", author: "Happy Customer" },
        { quote: "Careful grooming, nail trims and friendly staff!", author: "Happy Customer" },
      ]),
      PACK,
      { userBrief: brief },
    );
    expect(sectionsOf(repaired).map((s) => s.kind)).not.toContain("testimonials");
    expect(JSON.stringify(repaired)).not.toContain("Friendly staff, careful grooming");
  });

  it("keeps verbatim brief-quoted reviews with their brief-named attributions", () => {
    const brief =
      "Build a website for my dog grooming business in Spring Lake. " +
      "Priya Nair wrote: \"The staff were gentle with our nervous puppy and he came home smelling wonderful.\" " +
      "Tom Becker said: \"Our dog came home looking great after his groom and the staff were so kind.\" " +
      "Please show their reviews on the site.";
    const repaired = repairSitePlan(
      planWithTestimonials([
        { quote: "The staff were gentle with our nervous puppy and he came home smelling wonderful.", author: "Priya Nair" },
        { quote: "Our dog came home looking great after his groom and the staff were so kind.", author: "Tom Becker" },
      ]),
      PACK,
      { userBrief: brief },
    );
    const testimonials = sectionOf(repaired, "testimonials")!;
    expect(testimonials).toBeDefined();
    const items = testimonials.items as Sec[];
    expect(items).toHaveLength(2);
    expect(items.map((it) => it.author)).toEqual(["Priya Nair", "Tom Becker"]);
    const v = validateSitePlan(repaired, { pack: PACK });
    expect(v.errors).toEqual([]);
    const html = composeSiteHtml(v.plan!);
    expect(html).toContain("Priya Nair");
    expect(html).toContain("Tom Becker");
  });

  it("drops an item whose attribution the brief does not carry, even when the quote traces", () => {
    const brief =
      "Build a website for my dog grooming business in Spring Lake. " +
      "Priya Nair wrote: \"The staff were gentle with our nervous puppy and he came home smelling wonderful.\" " +
      "Tom Becker said: \"Our dog came home looking great after his groom and the staff were so kind.\" " +
      "Another customer wrote: \"They treated my dog like family on every single visit this year.\"";
    const repaired = repairSitePlan(
      planWithTestimonials([
        { quote: "The staff were gentle with our nervous puppy and he came home smelling wonderful.", author: "Priya Nair" },
        { quote: "Our dog came home looking great after his groom and the staff were so kind.", author: "Tom Becker" },
        { quote: "They treated my dog like family on every single visit this year.", author: "Invented Person" },
      ]),
      PACK,
      { userBrief: brief },
    );
    const testimonials = sectionOf(repaired, "testimonials")!;
    expect(testimonials).toBeDefined();
    const items = testimonials.items as Sec[];
    expect(items).toHaveLength(2);
    expect(JSON.stringify(items)).not.toContain("Invented Person");
    expect(JSON.stringify(items)).not.toContain("treated my dog like family");
  });
});

// ─── Fix 3: the renderer is the choke point ─────────────────────────

describe("round-2 fix 3 — testimonials render only with provenance", () => {
  const INVENTED = "Absolutely wonderful service, my dog has never looked better in her entire life!";

  const packlessPlan = (items: unknown[]): SitePlan => {
    const v = validateSitePlan({
      title: "Ember Roast",
      sections: [
        { kind: "testimonials", heading: "Reviews", items },
        { kind: "footer", text: "Ember Roast" },
      ],
    });
    expect(v.ok).toBe(true);
    return v.plan!;
  };

  it("packless compose drops an untraced testimonial at render", () => {
    const html = composeSiteHtml(packlessPlan([{ quote: INVENTED }]));
    expect(html).not.toContain("Absolutely wonderful");
  });

  it("compose keeps a review that traces to the brief plumbed through", () => {
    const brief =
      "Build my site. Priya Nair wrote: \"The staff were gentle with our nervous puppy and he came home smelling wonderful.\"";
    const html = composeSiteHtml(
      packlessPlan([
        { quote: "The staff were gentle with our nervous puppy and he came home smelling wonderful.", author: "Priya Nair" },
      ]),
      { briefText: brief },
    );
    expect(html).toContain("gentle with our nervous puppy");
    expect(html).toContain("Priya Nair");
  });

  it("compose keeps an explicitly owner-supplied item", () => {
    const html = composeSiteHtml(
      packlessPlan([{ quote: INVENTED, ownerSupplied: true }]),
    );
    expect(html).toContain("Absolutely wonderful");
  });

  it("applySectionEdit list re-render drops an invented quote", () => {
    const page = composeSiteHtml(
      packlessPlan([{ quote: "A real review the owner supplied herself.", ownerSupplied: true }]),
    );
    expect(page).toContain('id="testimonials-');
    const r = applySectionEdit(page, "testimonials", { items: [{ quote: INVENTED }] });
    expect(r.ok).toBe(true);
    expect(r.html).not.toContain("Absolutely wonderful");
  });

  it("applySectionEdit list re-render keeps an owner-supplied quote", () => {
    const page = composeSiteHtml(
      packlessPlan([{ quote: "A real review the owner supplied herself.", ownerSupplied: true }]),
    );
    const r = applySectionEdit(page, "testimonials", {
      items: [{ quote: INVENTED, ownerSupplied: true }],
    });
    expect(r.ok).toBe(true);
    expect(r.html).toContain("Absolutely wonderful");
  });
});
