import { describe, it, expect } from "vitest";
import { callLLMWithTools, deterministicComposeResponse } from "./llm-tool-calling";
import { repairSitePlan, validateSitePlan } from "./site-compose";
import { getPack } from "./topic-packs";

const tools = [{ id: "site.compose", name: "Compose Site", description: "x", parameters: {} }] as never[];
const ask = [{ role: "user", content: "Make a website for a dog grooming business in Spring Lake, Michigan, blue, with services, prices and a booking button." }] as never[];

describe("instant approval plan (Larry 2026-12-13)", () => {
  it("precomputes the compose plan with no model wait on BUILD step one", async () => {
    const t0 = Date.now();
    const res = await callLLMWithTools("sys", ask, tools, { fastFirstStep: true });
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(1000);
    expect(res.toolCalls?.[0]?.toolId).toBe("site.compose");
    expect((res.toolCalls?.[0]?.inputs as { title?: string })?.title).toBe("Spring Lake Dog Grooming");
  });
  it("does not precompute for non-build asks or after a compose ran", () => {
    expect(deterministicComposeResponse([{ role: "user", content: "hello there" }] as never[], tools)).toBeNull();
    expect(deterministicComposeResponse([...ask, { role: "tool", content: "site.compose done" }] as never[], tools)).toBeNull();
  });
  it("run 1da4c37c: resolver annotations never supply the build intent — the gate reads the user's own words only", () => {
    // Production, 2026-12-21: a spoken story request reached the
    // loop with the turn resolver's "[Context: <original brief>]"
    // annotation prepended; the precompute fired on the brief's
    // words and produced a site.compose approval card for a story.
    const brief =
      "Build a website for my dog grooming business in Spring Lake, Michigan. We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths.";
    const story = "yes sir can you tell me a full story in detail of anything that's going on latest topic";
    expect(
      deterministicComposeResponse([{ role: "user", content: `[Context: ${brief.slice(0, 100)}] ${story}` }] as never[], tools),
    ).toBeNull();
    // The generic resolver suffix form carries the same hazard.
    expect(
      deterministicComposeResponse([{ role: "user", content: `tell me a story about that — referring to: ${brief}` }] as never[], tools),
    ).toBeNull();
    // Control: a brief in the user's own words still precomputes,
    // with or without an unrelated annotation in front of it.
    expect(deterministicComposeResponse([{ role: "user", content: brief }] as never[], tools)).not.toBeNull();
    expect(
      deterministicComposeResponse([{ role: "user", content: `[Context: the earlier chat about pricing] ${brief}` }] as never[], tools),
    ).not.toBeNull();
  });
  it("plans the brief's own design: dark theme, green accent (2026-12-18 live defect)", () => {
    const brief =
      "Build a one-page website for a dog grooming business in Spring Lake, Michigan. " +
      "Services with prices, about section, photo gallery, hours, and a booking form with " +
      "name, phone, dog breed, and preferred date. Dark design with green accents.";
    const res = deterministicComposeResponse([{ role: "user", content: brief }] as never[], tools);
    const inputs = res?.toolCalls?.[0]?.inputs as { theme?: string; accentHue?: number };
    expect(inputs.theme).toBe("dark");
    expect(inputs.accentHue).toBeGreaterThanOrEqual(120);
    expect(inputs.accentHue).toBeLessThanOrEqual(170);
    expect(inputs.accentHue).not.toBe(210);
  });
  it("keeps today's default when the brief states no design", () => {
    const res = deterministicComposeResponse(
      [{ role: "user", content: "Build a website for a dog grooming business in Spring Lake with services and a booking form." }] as never[],
      tools,
    );
    const inputs = res?.toolCalls?.[0]?.inputs as { theme?: string; accentHue?: number };
    expect(inputs.theme).toBe("ocean");
    expect(inputs.accentHue).toBe(210);
  });
  it("plans the brief's own sections: About and Gallery in, Reviews out (2026-12-18 live defect)", () => {
    const brief =
      "Build a one-page website for a dog grooming business in Spring Lake, Michigan. " +
      "Services with prices, about section, photo gallery, hours, and a booking form with " +
      "name, phone, dog breed, and preferred date. Dark design with green accents.";
    const res = deterministicComposeResponse([{ role: "user", content: brief }] as never[], tools);
    const inputs = res?.toolCalls?.[0]?.inputs as { sections: Array<Record<string, unknown>> };
    const kinds = inputs.sections.map((s) => s.kind);
    const headings = inputs.sections.map((s) => String(s.heading ?? ""));
    // Requested sections are present, and visible as what they are.
    expect(kinds).toContain("services");
    expect(kinds).toContain("about");
    expect(kinds).toContain("gallery");
    expect(kinds).toContain("hours");
    expect(kinds).toContain("booking");
    expect(headings).toContain("About");
    expect(headings).toContain("Gallery");
    // About sits early, gallery right after it, both after Services.
    expect(kinds.indexOf("about")).toBe(kinds.indexOf("services") + 1);
    expect(kinds.indexOf("gallery")).toBe(kinds.indexOf("about") + 1);
    // Nothing testimonial-shaped the brief did not ask for.
    expect(kinds).not.toContain("testimonials");
    expect(headings).not.toContain("Reviews");
    expect(headings).not.toContain("Happy guests");
  });
  it("the live path (composer + brief-aware repair) yields the brief's sections and still pack-validates", () => {
    const brief =
      "Build a one-page website for a dog grooming business in Spring Lake, Michigan. " +
      "Services with prices, about section, photo gallery, hours, and a booking form with " +
      "name, phone, dog breed, and preferred date. Dark design with green accents.";
    const res = deterministicComposeResponse([{ role: "user", content: brief }] as never[], tools);
    const inputs = res?.toolCalls?.[0]?.inputs as Record<string, unknown>;
    const pack = getPack("pets-animals");
    expect(pack).toBeTruthy();
    const repaired = repairSitePlan(inputs, pack!, { userBrief: brief });
    const sections = repaired.sections as Array<Record<string, unknown>>;
    const kinds = sections.map((s) => s.kind);
    // Exactly one about section (the composer's — repair must not
    // top up a second "How we care" beside it), headed as asked.
    expect(kinds.filter((k) => k === "about")).toHaveLength(1);
    expect(sections.find((s) => s.kind === "about")?.heading).toBe("About");
    expect(sections.find((s) => s.kind === "gallery")?.heading).toBe("Gallery");
    for (const kind of ["services", "hours", "booking"]) expect(kinds).toContain(kind);
    const v = validateSitePlan(repaired, { pack: pack! });
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
  });
  it("omits the testimonials section even when the brief asks for reviews (run 13 follow-up)", () => {
    // Run 13 follow-up (2026-12-22): the composer has no real
    // customer words to put in a reviews section, and its old sample
    // item shipped as page content. The ask is honored by omission —
    // no section — never by a placeholder review.
    const res = deterministicComposeResponse(
      [{ role: "user", content: "Build a website for a dog grooming business in Spring Lake with services and a reviews section." }] as never[],
      tools,
    );
    const inputs = res?.toolCalls?.[0]?.inputs as { sections: Array<Record<string, unknown>> };
    expect(inputs.sections.map((s) => s.kind)).not.toContain("testimonials");
    expect(JSON.stringify(inputs.sections)).not.toContain("Sample review");
  });
  it("a brief naming no sections keeps the historical plan shape and the pack default", () => {
    const res = deterministicComposeResponse(
      [{ role: "user", content: "Build a website for my dog grooming business in Spring Lake, Michigan." }] as never[],
      tools,
    );
    const inputs = res?.toolCalls?.[0]?.inputs as Record<string, unknown> & { sections: Array<Record<string, unknown>> };
    // Historical composer list, gallery still wearing the pack label —
    // the only change is the composer's own testimonials section,
    // which is now brief-gated (see the Reviews test above).
    expect(inputs.sections.map((s) => s.kind)).toEqual([
      "services", "gallery", "process", "features", "areas", "faq", "booking", "contact", "footer",
    ]);
    expect(inputs.sections.find((s) => s.kind === "gallery")?.heading).toBe("Happy guests");
    // Through brief-less repair the pack shape is restored — except
    // testimonials (Run 13 follow-up, 2026-12-22): repair no longer
    // synthesizes a sample-review section to satisfy the pack, and
    // validation accepts the absence. Validation stays green.
    const pack = getPack("pets-animals");
    const repaired = repairSitePlan(inputs, pack!);
    const kinds = (repaired.sections as Array<Record<string, unknown>>).map((s) => s.kind);
    expect(kinds).not.toContain("testimonials");
    const v = validateSitePlan(repaired, { pack: pack! });
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
  });
  it("repaired plan passes pack validation (pet name bounce regression)", () => {
    const res = deterministicComposeResponse(ask, tools);
    const inputs = res?.toolCalls?.[0]?.inputs as Record<string, unknown>;
    const pack = getPack("pets-animals");
    expect(pack).toBeTruthy();
    const repaired = repairSitePlan(inputs, pack!);
    const v = validateSitePlan(repaired, { pack: pack! });
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
  });
  // 2026-12-18 live rerun #4: the brief's form fields, hours and
  // prices must survive the whole composer → repair path.
  it("plans the brief's own form fields first, dog breed included (rerun #4)", () => {
    const brief =
      "Build a one-page website for a dog grooming business in Spring Lake, Michigan. " +
      "Services with prices, about section, photo gallery, hours, and a booking form with " +
      "name, phone, dog breed, and preferred date. Dark design with green accents.";
    const res = deterministicComposeResponse([{ role: "user", content: brief }] as never[], tools);
    const inputs = res?.toolCalls?.[0]?.inputs as { sections: Array<Record<string, unknown>> };
    const booking = inputs.sections.find((s) => s.kind === "booking")!;
    const fields = booking.fields as Array<Record<string, unknown>>;
    expect(fields.slice(0, 4).map((f) => f.name)).toEqual(["name", "phone", "dog_breed", "date"]);
    expect(fields.slice(0, 4).map((f) => f.label)).toEqual(["Name", "Phone", "Dog breed", "Preferred date"]);
    // Standard extras ride along, and no second breed-shaped field.
    expect(fields.map((f) => f.name)).toContain("pet_name");
    expect(fields.filter((f) => /breed/i.test(`${f.name} ${f.label}`))).toHaveLength(1);
    // Through brief-aware repair the field survives canonicalization.
    const pack = getPack("pets-animals");
    const repaired = repairSitePlan(inputs as Record<string, unknown>, pack!, { userBrief: brief });
    const repairedBooking = (repaired.sections as Array<Record<string, unknown>>).find((s) => s.kind === "booking")!;
    const repairedFields = repairedBooking.fields as Array<Record<string, unknown>>;
    expect(repairedFields.map((f) => f.name)).toContain("dog_breed");
    expect(repairedFields.map((f) => f.name)).toContain("pet_name");
    const v = validateSitePlan(repaired, { pack: pack! });
    expect(v.errors).toEqual([]);
  });
  it("plans hours as the by-appointment line and pack prices plainly (rerun #4, run 13 follow-up)", () => {
    const brief =
      "Build a one-page website for a dog grooming business in Spring Lake, Michigan. " +
      "Services with prices, about section, photo gallery, hours, and a booking form with " +
      "name, phone, dog breed, and preferred date. Dark design with green accents.";
    const res = deterministicComposeResponse([{ role: "user", content: brief }] as never[], tools);
    const inputs = res?.toolCalls?.[0]?.inputs as { sections: Array<Record<string, unknown>> };
    const hours = inputs.sections.find((s) => s.kind === "hours")!;
    // Run 13 follow-up (2026-12-22): the pack's demoHours rows no
    // longer stand in for hours the brief never gave — they were
    // flagged as invented and settlement-rewritten to "[Your
    // opening hours]" on the stored page. The planned hours block
    // is the by-appointment line and claims no days or times.
    expect(hours.items).toEqual([
      { day: "Visit", hours: "By appointment — book online for current hours" },
    ]);
    expect(JSON.stringify(hours)).not.toContain("[Your");
    const services = inputs.sections.find((s) => s.kind === "services")!;
    const items = services.items as Array<Record<string, unknown>>;
    expect(items.length).toBeGreaterThanOrEqual(5);
    for (const it of items) {
      expect(it.priceSource).toBe("pack");
      expect(String(it.price)).toContain("$");
      expect(String(it.text)).not.toContain("Sample price");
    }
  });
  it("plans the brief's own enumerated services 1-to-1 (run 13, 2026-12-21)", () => {
    // Run 13: the standard brief's six services were planned from the
    // pack's demo list, which folds "haircuts" into a "Full groom"
    // bundle and adds "Teeth brushing add-on" the brief never named —
    // the page was never 1-to-1 with the brief. The brief's own list
    // is now authoritative, exactly like its design words, sections
    // and form fields.
    const brief =
      "Build a website for my dog grooming business in Spring Lake, Michigan. " +
      "We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths. " +
      "Make it warm and professional with photos of happy groomed dogs, a services section, a gallery, and a booking form.";
    const res = deterministicComposeResponse([{ role: "user", content: brief }] as never[], tools);
    const inputs = res?.toolCalls?.[0]?.inputs as { sections: Array<Record<string, unknown>> };
    const services = inputs.sections.find((s) => s.kind === "services")!;
    const items = services.items as Array<Record<string, unknown>>;
    expect(items.map((i) => i.title)).toEqual([
      "Baths", "Haircuts", "Nail trims", "De-shedding", "Puppy grooms", "Flea baths",
    ]);
    // Every brief service stands alone with a real description —
    // nothing folded into a bundle, nothing unlisted riding along.
    for (const item of items) {
      expect(String(item.text ?? "").trim().length).toBeGreaterThan(10);
    }
    expect(items.map((i) => i.title)).not.toContain("Full groom");
    expect(items.map((i) => i.title)).not.toContain("Teeth brushing add-on");
    // The brief-faithful plan still repairs and pack-validates clean.
    const pack = getPack("pets-animals")!;
    const repaired = repairSitePlan(inputs as Record<string, unknown>, pack, { userBrief: brief });
    const repairedServices = (repaired.sections as Array<Record<string, unknown>>).find((s) => s.kind === "services")!;
    const repairedItems = repairedServices.items as Array<Record<string, unknown>>;
    expect(repairedItems.map((i) => i.title)).toEqual([
      "Baths", "Haircuts", "Nail trims", "De-shedding", "Puppy grooms", "Flea baths",
    ]);
    const v = validateSitePlan(repaired, { pack });
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
  });
  it("a brief naming no services keeps the pack demo services", () => {
    const res = deterministicComposeResponse(
      [{ role: "user", content: "Build a website for my dog grooming business in Spring Lake, Michigan." }] as never[],
      tools,
    );
    const inputs = res?.toolCalls?.[0]?.inputs as { sections: Array<Record<string, unknown>> };
    const services = inputs.sections.find((s) => s.kind === "services")!;
    const items = services.items as Array<Record<string, unknown>>;
    expect(items.map((i) => i.title)).toContain("Full groom");
    expect(items.map((i) => i.title)).toContain("Bath & brush");
  });
  it("a brief naming no form fields keeps the historical booking fields", () => {
    const res = deterministicComposeResponse(
      [{ role: "user", content: "Build a website for my dog grooming business in Spring Lake, Michigan." }] as never[],
      tools,
    );
    const inputs = res?.toolCalls?.[0]?.inputs as { sections: Array<Record<string, unknown>> };
    const booking = inputs.sections.find((s) => s.kind === "booking")!;
    const fields = booking.fields as Array<Record<string, unknown>>;
    expect(fields.map((f) => f.name)).toEqual([
      "name", "phone", "email", "pet_name", "breed", "service", "date", "notes",
    ]);
    expect(fields.find((f) => f.name === "breed")?.label).toBe("Breed");
  });
});

describe("round 16 — internal prompts never supply the build intent", () => {
  it("a loop-injected nudge after a non-build owner message does not precompute a compose", () => {
    const messages = [
      { role: "user", content: "hello there, what are your hours?" },
      {
        role: "user",
        origin: "internal",
        content: "Continue now: build the website page and finish writing the project files.",
      },
    ] as never[];
    expect(deterministicComposeResponse(messages, tools)).toBeNull();
  });
  it("control: the owner's own build brief still precomputes after an internal nudge", () => {
    const messages = [
      ...ask,
      { role: "user", origin: "internal", content: "Continue now." },
    ] as never[];
    expect(deterministicComposeResponse(messages, tools)).not.toBeNull();
  });
});


describe("2026-12-29 qualification — request fidelity", () => {
  it("does not force the business template onto a non-business brief", () => {
    const brief =
      "Build me a website about backyard astronomy for beginners, just an intro " +
      "and a list of constellations. This is not a business: no services, no booking, no contact form.";
    expect(
      deterministicComposeResponse([{ role: "user", content: brief }] as never[], tools),
    ).toBeNull();
  });

  it("the brief's own quoted name and town win over the dog template title", () => {
    const res = deterministicComposeResponse(
      [{ role: "user", content: 'Build a website for a dog grooming business in Austin, Texas called "Paws Up Austin" with baths and haircuts.' }] as never[],
      tools,
    );
    const inputs = res?.toolCalls?.[0]?.inputs as { title?: string; hero?: { heading?: string } };
    expect(inputs?.title).toBe("Paws Up Austin");
    expect(inputs?.hero?.heading).not.toContain("Spring Lake");
  });

  it("explicitly refused sections never enter the plan", () => {
    const res = deterministicComposeResponse(
      [{ role: "user", content: "Build a website for my plumbing business in Grand Haven. No booking form, no contact section, no FAQ." }] as never[],
      tools,
    );
    const inputs = res?.toolCalls?.[0]?.inputs as { sections?: Array<{ kind: string }> };
    const kinds = (inputs?.sections ?? []).map((s) => s.kind);
    expect(kinds).not.toContain("booking");
    expect(kinds).not.toContain("contact");
    expect(kinds).not.toContain("faq");
    expect(kinds).toContain("services");
  });
});

describe("pilot 2026-12-30: exact hero headline", () => {
  it("honors 'hero headline must be exactly: X' instead of the generic template", () => {
    const brief =
      'Build a one-page website for a bakery called "Pilot Bakery 20261231035054". ' +
      "The hero headline must be exactly: Fresh pilot bread 20261231035054. " +
      "Include a menu section and a contact section. Do not publish.";
    const res = deterministicComposeResponse([{ role: "user", content: brief }] as never[], tools);
    const inputs = res?.toolCalls?.[0]?.inputs as { title?: string; hero?: { heading?: string } };
    expect(inputs?.title).toBe("Pilot Bakery 20261231035054");
    expect(inputs?.hero?.heading).toBe("Fresh pilot bread 20261231035054");
  });

  it("honors a quoted exact hero headline", () => {
    const brief =
      'Build a website for a bakery called "Crumb Co". The hero headline must be exactly "Warm bread daily". Include a menu.';
    const res = deterministicComposeResponse([{ role: "user", content: brief }] as never[], tools);
    const inputs = res?.toolCalls?.[0]?.inputs as { hero?: { heading?: string } };
    expect(inputs?.hero?.heading).toBe("Warm bread daily");
  });
});
