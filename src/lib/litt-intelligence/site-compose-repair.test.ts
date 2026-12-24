import { describe, it, expect } from "vitest";
import { validateSitePlan, composeSiteHtml, repairSitePlan } from "./site-compose";
import { PETS_ANIMALS_PACK } from "./topic-packs/pets-animals";
import { formatCoreSearchResults } from "./web-search-tool";
import { markPackComposeOverwrite } from "./agent-loop-v2";
import { findHeaderNavViolations } from "./rendered-layout";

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
    // Run 13 follow-up (2026-12-22): the plan's testimonial ("Great
    // groom!" — Jane D.) traces to no brief, so it is dropped, not
    // sample-labeled onto the page. No "Sample review" text ships.
    expect(html).not.toContain("Sample review");
    expect(html).not.toContain("Great groom!");
    expect(html).toContain("By appointment");
    expect(html).not.toContain("Hours to confirm");
  });

  // 2026-12-18: the archetype stomp above is for MODEL-chosen dark.
  // When the user's brief itself asked for dark + green, repair must
  // keep the brief's design — otherwise the approval card (which
  // freezes the repaired plan) promises the pack default instead.
  it("keeps a brief-stated dark theme and green accent through repair", () => {
    const brief =
      "Build a one-page website for a dog grooming business in Spring Lake, Michigan. " +
      "Services with prices, about section, photo gallery, hours, and a booking form with " +
      "name, phone, dog breed, and preferred date. Dark design with green accents.";
    const repaired = repairSitePlan(thinDogPlan, PETS_ANIMALS_PACK, { userBrief: brief });
    const v = validateSitePlan(repaired, { pack: PETS_ANIMALS_PACK });
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.plan?.theme).toBe("dark");
    expect(v.plan?.accentHue).toBe(150);
    const html = composeSiteHtml(v.plan!);
    expect(html).toContain('data-theme="dark"');
  });

  it("still repairs to the pack default when the brief states no design", () => {
    const repaired = repairSitePlan(thinDogPlan, PETS_ANIMALS_PACK, {
      userBrief: "Build a website for my dog grooming shop in Spring Lake.",
    });
    expect(repaired.theme).toBe(PETS_ANIMALS_PACK.themeDefaults.theme);
    expect(repaired.accentHue).toBe(PETS_ANIMALS_PACK.themeDefaults.accentHue);
  });
});

// 2026-12-18: repair consults the brief for section headings, so a
// section the user asked for by name is visible as that section on
// the approval card. Brief-less repair keeps the pack labels.
describe("brief-aware section headings in repair", () => {
  const planWithoutAbout = {
    title: "Lakeside Paws",
    hero: { heading: "Dog grooming in Spring Lake", image: "groomer brushing fluffy dog" },
    sections: [
      { kind: "services", heading: "Services", items: [{ title: "Bath", text: "From $45" }] },
      { kind: "gallery", heading: "Happy guests", images: ["groomer brushing fluffy dog"] },
    ],
  };
  const brief =
    "Build a one-page website for a dog grooming business in Spring Lake, Michigan. " +
    "Services with prices, about section, photo gallery, hours, and a booking form.";

  it("synthesizes the pack about section under an About heading when the brief asked for one", () => {
    const repaired = repairSitePlan(planWithoutAbout, PETS_ANIMALS_PACK, { userBrief: brief });
    const about = (repaired.sections as Array<Record<string, unknown>>).find((s) => s.kind === "about");
    expect(about?.heading).toBe("About us");
  });

  it("keeps the pack's own about heading when no brief is supplied", () => {
    const repaired = repairSitePlan(planWithoutAbout, PETS_ANIMALS_PACK);
    const about = (repaired.sections as Array<Record<string, unknown>>).find((s) => s.kind === "about");
    expect(about?.heading).toBe("How we care");
  });

  it("renames a testimonial-flavoured gallery heading when the brief asked for a photo gallery", () => {
    const repaired = repairSitePlan(planWithoutAbout, PETS_ANIMALS_PACK, { userBrief: brief });
    const gallery = (repaired.sections as Array<Record<string, unknown>>).find((s) => s.kind === "gallery");
    expect(gallery?.heading).toBe("Gallery");
  });

  it("keeps the pack gallery heading when the brief never mentions a gallery", () => {
    const repaired = repairSitePlan(planWithoutAbout, PETS_ANIMALS_PACK, {
      userBrief: "Build a website for my dog grooming shop in Spring Lake.",
    });
    const gallery = (repaired.sections as Array<Record<string, unknown>>).find((s) => s.kind === "gallery");
    expect(gallery?.heading).toBe("Happy guests");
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

describe("pack compose overwrite marking", () => {
  const ctx = { pack: PETS_ANIMALS_PACK, checklistOnly: false } as never;
  it("marks site.compose in a pack build so rebuilds reach the approval card", () => {
    const call = { toolCallId: "t1", toolId: "site.compose", inputs: { path: "index.html" } } as never;
    markPackComposeOverwrite(call, ctx);
    expect((call as { inputs: Record<string, unknown> }).inputs.allowOverwrite).toBe(true);
  });
  it("never marks files.write edits or compose without a pack", () => {
    const write = { toolCallId: "t2", toolId: "files.write", inputs: { path: "index.html" } } as never;
    markPackComposeOverwrite(write, ctx);
    expect((write as { inputs: Record<string, unknown> }).inputs.allowOverwrite).toBeUndefined();
    const bare = { toolCallId: "t3", toolId: "site.compose", inputs: { path: "index.html" } } as never;
    markPackComposeOverwrite(bare, null);
    expect((bare as { inputs: Record<string, unknown> }).inputs.allowOverwrite).toBeUndefined();
  });
});

describe("kind-less section repair", () => {
  it("infers kinds from headings/shape instead of bouncing every section", () => {
    const plan = {
      title: "Lakeside Paws",
      hero: { heading: "Dog grooming in Spring Lake" },
      sections: [
        { heading: "Our Services", items: [{ title: "Bath", text: "From $45" }] },
        { type: "reviews", items: [{ quote: "Great!", author: "Jane" }] },
        { heading: "Gallery", images: ["groomer brushing fluffy dog"] },
        { heading: "Book a Visit", fields: [{ name: "name", label: "Name", type: "text" }] },
        { heading: "Mystery" },
      ],
    };
    const repaired = repairSitePlan(plan, PETS_ANIMALS_PACK);
    const kinds = (repaired.sections as Array<Record<string, unknown>>).map((s) => s.kind);
    expect(kinds).toContain("services");
    // Run 13 follow-up (2026-12-22): the kind-less "reviews" section
    // is still INFERRED as testimonials, but its only item ("Great!"
    // — Jane) traces to no brief, so repair drops the section
    // rather than shipping it. Kind inference is unchanged; the
    // honesty filter is what removes it.
    expect(kinds).not.toContain("testimonials");
    expect(kinds).toContain("gallery");
    expect(kinds).toContain("booking");
    expect(kinds.every((k) => typeof k === "string" && k.length > 0)).toBe(true);
    const v = validateSitePlan(repaired, { pack: PETS_ANIMALS_PACK });
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
  });
});

// 2026-12-12 header settlement: the compose renderer emitted no header
// CTA and hid phone nav links with no menu button, so every composed
// page failed its own header judge after approval. The renderer now
// emits exactly one header button and a working menu toggle.
describe("composed header passes the header judge", () => {
  it("one CTA, no wrap, phone menu button", () => {
    const plan = {
      title: "Lakeside Paws",
      hero: { heading: "Dog grooming in Spring Lake", cta: "Book a Visit" },
      sections: [
        { kind: "services", heading: "Services", items: [{ title: "Bath", text: "From $45" }] },
        { kind: "booking", heading: "Book a Visit", fields: [{ name: "name", label: "Name", type: "text" }] },
      ],
    };
    const v = validateSitePlan(plan);
    expect(v.ok).toBe(true);
    const html = composeSiteHtml(v.plan!);
    expect(html).toContain('class="btn nav-cta"');
    expect(html).toContain('class="nav-toggle"');
    expect(findHeaderNavViolations(html)).toEqual([]);
  });
});

describe("seoTitle repair", () => {
  it("regenerates a model seoTitle lacking the pack literal", () => {
    const plan = {
      title: "Lakeside Paws",
      seoTitle: "Lakeside Paws Dog Grooming",
      hero: { heading: "Dog grooming in Spring Lake" },
      sections: [{ kind: "services", heading: "Services", items: [{ title: "Bath", text: "From $45" }] }],
    };
    const repaired = repairSitePlan(plan, PETS_ANIMALS_PACK);
    expect(String(repaired.seoTitle).toLowerCase()).toContain("pet services in");
    const v = validateSitePlan(repaired, { pack: PETS_ANIMALS_PACK });
    expect(v.errors).toEqual([]);
  });
});

// 2026-12-12 content archetype: starter-wording services with no
// names/prices must become labeled demo services; prices render.
describe("demo services repair", () => {
  // 2026-12-18 behaviour change (stated in the PR body): this test
  // used to expect the sample-price stamp on demo services. Pack
  // demo prices are template content and now render PLAINLY — the
  // stamp remains only on genuinely model-invented prices.
  it("replaces starter-wording service placeholders with named demo services + plain pack prices", () => {
    const plan = {
      title: "Lakeside Paws",
      hero: { heading: "Dog grooming in Spring Lake" },
      sections: [
        { kind: "services", heading: "Services & prices", items: [
          { title: "Services 1", text: "Starter wording — update with your real services & prices details." },
          { title: "Services 2", text: "Starter wording — update with your real services & prices details." },
        ] },
      ],
    };
    const repaired = repairSitePlan(plan, PETS_ANIMALS_PACK);
    const v = validateSitePlan(repaired, { pack: PETS_ANIMALS_PACK });
    expect(v.errors).toEqual([]);
    const html = composeSiteHtml(v.plan!);
    expect(html).toContain("Bath &amp; brush");
    expect(html).toContain("from $45");
    expect(html).not.toContain("Sample price");
    expect(html).not.toContain("Starter wording — update with your real services");
    expect(html).not.toContain("Services 1");
  });

  it("keeps real model services, tops up from demo, never invents a price for a real item", () => {
    const plan = {
      title: "Lakeside Paws",
      hero: { heading: "Dog grooming in Spring Lake" },
      sections: [
        { kind: "services", heading: "Services & prices", items: [
          { title: "Bath & brush", text: "From $45" },
          { title: "Full groom", text: "From $75" },
        ] },
      ],
    };
    const repaired = repairSitePlan(plan, PETS_ANIMALS_PACK);
    const services = (repaired.sections as Array<Record<string, unknown>>).find((s) => s.kind === "services")!;
    const items = services.items as Array<Record<string, unknown>>;
    expect(items.length).toBeGreaterThanOrEqual(5);
    expect(items[0].title).toBe("Bath & brush");
    expect(items[0].price).toBeUndefined();
    expect(items.some((it) => String(it.price ?? "").includes("$"))).toBe(true);
  });
});

// 2026-12-12: quote text itself carried "— Pet Services" attribution
// past the sample-labeled cite; fabrication guard flagged it.
// Run 13 follow-up (2026-12-22): the rule is now trace-or-drop — a
// quote whose words are in the user's brief survives (dash
// attribution still stripped); a quote from nowhere is dropped
// entirely. PR #1362 round 2: an attribution the brief does not
// carry now drops the item with its quote (see run13-greptile-
// round2.test.ts) — the brief below therefore names the family
// quote's reviewer, and the item carries her name, while the
// in-quote "— Pet Services" dash attribution is still stripped.
describe("testimonial quote attribution strip", () => {
  it("strips dash-attribution from model testimonial quotes", () => {
    const plan = {
      title: "Lakeside Paws",
      hero: { heading: "Dog grooming in Spring Lake" },
      sections: [
        { kind: "testimonials", heading: "Reviews", items: [
          { quote: "They treated my dog like family. — Pet Services", author: "Pat Lee" },
          { quote: "Best groom in town -- Sarah Chen", author: "Sarah Chen" },
          { quote: "The staff were gentle with our nervous puppy.", author: "Sam R." },
        ] },
      ],
    };
    const brief =
      "Build a website for my dog grooming business in Spring Lake. " +
      "Pat Lee told us: they treated my dog like family, every single visit. " +
      "Sam R. said the staff were gentle with our nervous puppy. " +
      "Please put reviews on the site.";
    const repaired = repairSitePlan(plan, PETS_ANIMALS_PACK, { userBrief: brief });
    const v = validateSitePlan(repaired, { pack: PETS_ANIMALS_PACK });
    expect(v.errors).toEqual([]);
    const html = composeSiteHtml(v.plan!);
    expect(html).not.toContain("family. — Pet Services");
    // Scoped to the testimonials block: "Pet Services" also appears
    // innocently in the pack SEO title/description.
    const tBlock = html.slice(html.indexOf('id="testimonials"'), html.indexOf('id="booking"'));
    expect(tBlock).not.toContain("Pet Services");
    expect(html).not.toContain("Sarah Chen");
    expect(html).not.toContain("Best groom in town");
    expect(html).not.toContain("Sample review");
    expect(html).toContain("treated my dog like family");
  });

  it("drops testimonials that trace to no brief at all", () => {
    const plan = {
      title: "Lakeside Paws",
      hero: { heading: "Dog grooming in Spring Lake" },
      sections: [
        { kind: "testimonials", heading: "Reviews", items: [
          { quote: "They treated my dog like family.", author: "Pet Services" },
        ] },
      ],
    };
    const repaired = repairSitePlan(plan, PETS_ANIMALS_PACK);
    const kinds = (repaired.sections as Array<Record<string, unknown>>).map((s) => s.kind);
    expect(kinds).not.toContain("testimonials");
    const v = validateSitePlan(repaired, { pack: PETS_ANIMALS_PACK });
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
  });
});

// 2026-12-12 archetype polish residuals: starter wording in About /
// Good to know / footer, "LITT" kickers, cat slot in a dog gallery,
// brand wrapping in the mobile header.
describe("archetype polish residuals", () => {
  const plan = {
    title: "Spring Lake Paws Grooming",
    hero: { heading: "Gentle Grooming for Happy Dogs in Spring Lake" },
    sections: [
      { kind: "about", heading: "How we care", kicker: "LiTT",
        text: "Welcome. Starter wording — tell your story here: who you are." },
      { kind: "features", heading: "Good to know", kicker: "LITT", items: [
        { title: "Good to know 1", text: "Starter wording — update with your real good to know details." },
        { title: "Good to know 2", text: "Starter wording — update with your real good to know details." },
      ] },
      { kind: "footer", heading: "Footer",
        text: "Spring Lake Paws Grooming — starter footer wording, update with your real details." },
      { kind: "gallery", heading: "Happy guests",
        images: ["cat resting in sunny window", "happy dog playing in yard"] },
    ],
  };
  it("ships real topic copy, no starter wording, no LiTT kicker, no cat slot", () => {
    const repaired = repairSitePlan(plan, PETS_ANIMALS_PACK);
    const v = validateSitePlan(repaired, { pack: PETS_ANIMALS_PACK });
    expect(v.errors).toEqual([]);
    const html = composeSiteHtml(v.plan!);
    expect(html.toLowerCase()).not.toContain("starter wording");
    expect(html.toLowerCase()).not.toContain("starter footer");
    expect(html).not.toContain("Good to know 1");
    expect(html).not.toContain(">LITT<");
    expect(html).not.toContain(">LiTT<");
    expect(html.toLowerCase()).not.toContain("cat resting");
    expect(html).toContain("Vaccinations required");
    expect(html).toContain("calm hello");
    // Header one clean row: brand cannot wrap.
    expect(html).toContain("white-space:nowrap");
    expect(html).toContain("text-overflow:ellipsis");
  });
  it("pets pack forces no cat subject", () => {
    const subjects = [...PETS_ANIMALS_PACK.hero.imageSubjects, ...PETS_ANIMALS_PACK.images.required];
    expect(subjects.join(" ").toLowerCase()).not.toContain("cat");
  });
});

describe("full-love compose residuals", () => {
  it("dedupes Hours, fixes generic title, distinct hero/gallery", () => {
    const plan = { title: "LiTT Chat", seoTitle: "LiTT Chat — Pet Services in your area,",
      hero: { heading: "Spring Lake Dog Grooming", image: "groomer brushing fluffy dog" },
      sections: [
        { kind: "hours", heading: "Hours", items: [{ day: "Mon", hours: "9-5" }] },
        { kind: "hours", heading: "Hours", items: [{ day: "Tue", hours: "9-5" }] },
        { kind: "gallery", heading: "Gallery", images: ["groomer brushing fluffy dog"] },
      ] };
    const repaired = repairSitePlan(plan, PETS_ANIMALS_PACK);
    const secs = repaired.sections as Array<Record<string, unknown>>;
    expect(secs.filter((s) => s.kind === "hours")).toHaveLength(1);
    expect(repaired.title).toBe("Spring Lake Dog Grooming");
    expect(String(repaired.seoTitle)).not.toContain("your area");
    const gal = secs.find((s) => s.kind === "gallery")!;
    expect((gal.images as string[]).length).toBeGreaterThanOrEqual(4);
    expect(gal.images).not.toContain("groomer brushing fluffy dog");
    const v = validateSitePlan(repaired, { pack: PETS_ANIMALS_PACK });
    expect(v.errors).toEqual([]);
    const html = composeSiteHtml(v.plan!);
    expect(html).not.toContain("placeholder.svg");
    expect((html.match(/>Hours</g) ?? []).length).toBeLessThanOrEqual(2);
  });
});

// 2026-12-18 live rerun #4: four build-content defects, one lane.
// (1) The brief-named dog breed field never reached the form —
// repair's canonicalization collapsed "breed" into "pet" and renamed
// it pet_name. (2) A brief-requested Hours section shipped only
// "By appointment". (3) Testimonial avatars were external images
// that failed to load. (4) Every price wore the "Sample price" stamp,
// pack template prices included.
describe("build-content fixes (2026-12-18 rerun #4)", () => {
  const RERUN_BRIEF =
    "Build a one-page website for a dog grooming business in Spring Lake, Michigan. " +
    "Services with prices, about section, photo gallery, hours, and a booking form with " +
    "name, phone, dog breed, and preferred date. Dark design with green accents.";

  const bookingFieldsOf = (repaired: Record<string, unknown>) => {
    const booking = (repaired.sections as Array<Record<string, unknown>>)
      .find((s) => ["booking", "form"].includes(String(s.kind).toLowerCase()));
    return (booking?.fields ?? []) as Array<Record<string, unknown>>;
  };

  it("keeps a model's breed field as its own field, distinct from pet_name", () => {
    const plan = {
      title: "Lakeside Paws",
      hero: { heading: "Dog grooming in Spring Lake" },
      sections: [
        { kind: "booking", heading: "Book a visit", formKind: "reservation", fields: [
          { name: "name", label: "Name", type: "text" },
          { name: "phone", label: "Phone", type: "tel" },
          { name: "breed", label: "Breed", type: "text" },
          { name: "date", label: "Preferred date", type: "date" },
        ] },
      ],
    };
    const repaired = repairSitePlan(plan, PETS_ANIMALS_PACK);
    const fields = bookingFieldsOf(repaired);
    const names = fields.map((f) => f.name);
    expect(names).toContain("dog_breed");
    expect(names).toContain("pet_name");
    expect(fields.find((f) => f.name === "dog_breed")?.label).toBe("Breed");
    const v = validateSitePlan(repaired, { pack: PETS_ANIMALS_PACK });
    expect(v.errors).toEqual([]);
  });

  it("guarantees the brief-named fields, first and in brief order, when the model omitted one", () => {
    const plan = {
      title: "Lakeside Paws",
      hero: { heading: "Dog grooming in Spring Lake" },
      sections: [
        { kind: "booking", heading: "Book a visit", formKind: "reservation", fields: [
          { name: "email", label: "Email", type: "email" },
          { name: "notes", label: "Notes", type: "textarea" },
        ] },
      ],
    };
    const repaired = repairSitePlan(plan, PETS_ANIMALS_PACK, { userBrief: RERUN_BRIEF });
    const fields = bookingFieldsOf(repaired);
    expect(fields.slice(0, 4).map((f) => f.name)).toEqual(["name", "phone", "dog_breed", "date"]);
    expect(fields.slice(0, 4).map((f) => f.label)).toEqual(["Name", "Phone", "Dog breed", "Preferred date"]);
    // Standard extras the brief did not name still ride along.
    expect(fields.map((f) => f.name)).toContain("pet_name");
    const v = validateSitePlan(repaired, { pack: PETS_ANIMALS_PACK });
    expect(v.errors).toEqual([]);
  });

  it("collapses unbriefed hours to the by-appointment line (run 13 follow-up)", () => {
    // Run 13 follow-up (2026-12-22): neither the model's invented
    // rows nor the pack's demoHours ship anymore — the guard flagged
    // the demo rows as invented and the settlement rewrote them to
    // "[Your opening hours]" on the stored page. With no hours in
    // the brief, the hours block is the by-appointment line only.
    const plan = {
      title: "Lakeside Paws",
      hero: { heading: "Dog grooming in Spring Lake" },
      sections: [
        { kind: "hours", heading: "Hours", items: [{ day: "Mon-Fri", hours: "8 AM - 6 PM" }] },
      ],
    };
    const repaired = repairSitePlan(plan, PETS_ANIMALS_PACK);
    const hours = (repaired.sections as Array<Record<string, unknown>>).find((s) => s.kind === "hours")!;
    expect(hours.items).toEqual([
      { day: "Visit", hours: "By appointment — book online for current hours" },
    ]);
    const v = validateSitePlan(repaired, { pack: PETS_ANIMALS_PACK });
    expect(v.errors).toEqual([]);
    const html = composeSiteHtml(v.plan!);
    expect(html).not.toContain("9 AM – 5 PM");
    expect(html).not.toContain("8 AM - 6 PM");
    expect(html).not.toContain("[Your");
    expect(html).toContain("By appointment");
  });

  it("keeps plan hours the brief itself states", () => {
    const plan = {
      title: "Lakeside Paws",
      hero: { heading: "Dog grooming in Spring Lake" },
      sections: [
        { kind: "hours", heading: "Hours", items: [{ day: "Monday – Friday", hours: "9 AM – 5 PM" }] },
      ],
    };
    const brief =
      "Build a website for my dog grooming business in Spring Lake. " +
      "We are open Monday through Friday, 9 AM to 5 PM.";
    const repaired = repairSitePlan(plan, PETS_ANIMALS_PACK, { userBrief: brief });
    const hours = (repaired.sections as Array<Record<string, unknown>>).find((s) => s.kind === "hours")!;
    expect(hours.items).toEqual([{ day: "Monday – Friday", hours: "9 AM – 5 PM" }]);
  });

  it("marks price provenance: pack prices plain, a model-invented price keeps the sample label", () => {
    const plan = {
      title: "Lakeside Paws",
      hero: { heading: "Dog grooming in Spring Lake" },
      sections: [
        { kind: "services", heading: "Services", items: [
          { title: "Mud bath deluxe", text: "A spa soak with mineral mud.", price: "from $99" },
        ] },
      ],
    };
    const repaired = repairSitePlan(plan, PETS_ANIMALS_PACK);
    const services = (repaired.sections as Array<Record<string, unknown>>).find((s) => s.kind === "services")!;
    const items = services.items as Array<Record<string, unknown>>;
    const modelItem = items.find((it) => it.title === "Mud bath deluxe")!;
    expect(modelItem.priceSource).toBe("model");
    expect(String(modelItem.text)).toContain("Sample price");
    const packItems = items.filter((it) => it.priceSource === "pack");
    expect(packItems.length).toBeGreaterThan(0);
    for (const it of packItems) {
      expect(String(it.text)).not.toContain("Sample price");
      expect(String(it.price)).toContain("$");
    }
    const html = composeSiteHtml(validateSitePlan(repaired, { pack: PETS_ANIMALS_PACK }).plan!);
    expect(html).toContain("from $45");
  });

  it("strips plan-supplied testimonial avatars; cards render initials, never an <img>", () => {
    const plan = {
      title: "Lakeside Paws",
      hero: { heading: "Dog grooming in Spring Lake" },
      sections: [
        { kind: "testimonials", heading: "Reviews", items: [
          { quote: "Our dog came home looking great after his groom.", author: "Jane D.", avatar: "https://example.com/jane.png", image: "https://example.com/jane2.png" },
          { quote: "The staff were gentle with our nervous puppy.", author: "Jane D." },
        ] },
      ],
    };
    // Run 13 follow-up (2026-12-22): the reviews survive because the
    // brief carries their words and their author verbatim (two of
    // them — a present section still meets the pack floor); the
    // avatar fields are still stripped before render.
    const brief =
      "Build a website for my dog grooming business in Spring Lake. " +
      "Jane D. said: our dog came home looking great after his groom, and " +
      "the staff were gentle with our nervous puppy. Use her reviews on the site.";
    const repaired = repairSitePlan(plan, PETS_ANIMALS_PACK, { userBrief: brief });
    const testimonials = (repaired.sections as Array<Record<string, unknown>>).find((s) => s.kind === "testimonials")!;
    for (const it of testimonials.items as Array<Record<string, unknown>>) {
      expect(it.avatar).toBeUndefined();
      expect(it.image).toBeUndefined();
    }
    const html = composeSiteHtml(validateSitePlan(repaired, { pack: PETS_ANIMALS_PACK }).plan!);
    expect(html).toContain('class="quote-avatar"');
    expect(html).toContain("Jane D.");
    expect(html).not.toContain("example.com/jane");
    const firstCard = html.indexOf('class="quote"');
    expect(firstCard).toBeGreaterThanOrEqual(0);
    const testimonialsBlock = html.slice(firstCard, html.indexOf("</section>", firstCard));
    expect(testimonialsBlock).not.toContain("<img");
  });
});
