import { describe, it, expect } from "vitest";
import { validateSitePlan, composeSiteHtml, repairSitePlan } from "./site-compose";
import { PETS_ANIMALS_PACK } from "./topic-packs/pets-animals";
import { formatCoreSearchResults } from "./web-search-tool";

// 2026-12-12 compose gate loop + build truth: a thin, dark, invented-
// facts dog plan must repair deterministically and pass pack
// validation in ONE shot — no model retry loop, no invented phone or
// hours, no cat in a dog gallery, light archetype theme.
describe("pack plan repair", () => {
  const thinDogPlan = {
    title: "Lakeside Paws",
    theme: "dark",
    hero: { heading: "Dog grooming in Spring Lake", image: "cat resting in sunny window" },
    sections: [
      { kind: "services", heading: "Services", items: [
        { title: "Bath & brush", text: "From $45" },
        { title: "Full groom", text: "From $75" },
      ] },
      { kind: "gallery", heading: "Happy guests", images: ["cat resting in sunny window", "groomer brushing fluffy dog"] },
      { kind: "hours", heading: "Hours", items: [{ day: "Mon-Fri", hours: "8 AM - 6 PM" }] },
      { kind: "contact", heading: "Contact", items: [{ title: "Call us", text: "Call (616) 555-0198 to book" }] },
      { kind: "testimonials", items: [{ quote: "Great groom!", author: "Jane D." }] },
    ],
  };

  it("repairs a thin dog plan to pack-valid in one pass", () => {
    const v = validateSitePlan(repairSitePlan(thinDogPlan, PETS_ANIMALS_PACK), { pack: PETS_ANIMALS_PACK });
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.plan?.theme).not.toBe("dark");
    const html = composeSiteHtml(v.plan!);
    expect(html).not.toContain("555-0198");
    expect(html).not.toContain("8 AM - 6 PM");
    expect(html.toLowerCase()).not.toContain("cat resting");
    expect(html).toContain("Sample review");
    expect(html).toContain("Placeholder hours");
  });
});

describe("formatCoreSearchResults title-only results", () => {
  it("lists real titles instead of claiming nothing was found", () => {
    const text = formatCoreSearchResults({
      query: "dog grooming businesses in Spring Lake, Michigan",
      answer: null, abstract: null, abstractSource: null, abstractUrl: null,
      relatedTopics: [],
      results: [{ title: "Best Dog Grooming near Spring Lake, MI - Yelp", url: "https://yelp.com", snippet: null }],
      empty: false,
    });
    expect(text).toContain("Best Dog Grooming near Spring Lake");
    expect(text).not.toContain("no instant answer");
  });
});
