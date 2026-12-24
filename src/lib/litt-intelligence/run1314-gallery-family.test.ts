import { describe, it, expect } from "vitest";
import { designFromBrief } from "./brief-design";
import { deterministicComposeResponse } from "./llm-tool-calling";
import { repairSitePlan, composeSiteHtml } from "./site-compose";
import { PETS_ANIMALS_PACK } from "./topic-packs/pets-animals";
import { findSiteCompletenessViolations } from "./site-completeness";
import { settleRunOutcome } from "./run-settlement";

// Runs 13/14 (2026-12-24, production bef0cb48) failure family:
// warm brief planned ocean/210, gallery subjects replaced with
// off-topic pack subjects, completeness 4 errors (og/favicon),
// settlement completed over a failed quality verdict.
const BRIEF =
  "Build a website for my dog grooming business in Spring Lake, Michigan. We offer baths, haircuts, nail trims, de-shedding, puppy grooms, and flea baths. Make it warm and professional with photos of happy groomed dogs, a services section, a gallery, and a booking form.";

const tools = [
  { id: "site.compose", description: "Compose", inputSchema: { type: "object", properties: {}, required: [] } },
];

function planFor(brief: string) {
  const res = deterministicComposeResponse([{ role: "user", content: brief }] as never[], tools as never[]);
  return res?.toolCalls?.[0]?.inputs as Record<string, unknown>;
}

describe("Run 13/14 gallery failure family", () => {
  it("reads warm design words from the brief", () => {
    const design = designFromBrief(BRIEF);
    expect(design.theme).toBe("warm");
    expect(design.accentHue).toBeGreaterThanOrEqual(15);
    expect(design.accentHue).toBeLessThanOrEqual(55);
  });

  it("explicit color still wins over warm wording", () => {
    const design = designFromBrief("Make it warm with blue accents for my dog grooming site.");
    expect(design.accentHue).toBe(210);
  });

  it("deterministic plan follows the warm brief, not ocean/210", () => {
    const plan = planFor(BRIEF);
    expect(plan.theme).toBe("warm");
    expect(plan.accentHue).not.toBe(210);
  });

  it("repair keeps the brief's warm theme over a model ocean plan", () => {
    const plan = { ...planFor(BRIEF), theme: "ocean", accentHue: 210 };
    const repaired = repairSitePlan(plan, PETS_ANIMALS_PACK as never, { userBrief: BRIEF } as never) as Record<string, unknown>;
    expect(repaired.theme).toBe("warm");
    expect(repaired.accentHue).not.toBe(210);
  });

  it("repair keeps on-topic plan gallery subjects instead of swapping in vet/agility/walker/adoption", () => {
    const repaired = repairSitePlan(planFor(BRIEF), PETS_ANIMALS_PACK as never, { userBrief: BRIEF } as never) as Record<string, unknown>;
    const gallery = (repaired.sections as Array<Record<string, unknown>>).find((s) => s.kind === "gallery");
    const images = gallery?.images as string[];
    expect(images.length).toBeGreaterThanOrEqual(4);
    expect(images.join(" ")).toMatch(/groom/);
    expect(images).not.toContain("veterinarian examining puppy");
    expect(images).not.toContain("dog agility training outdoors");
    expect(images).not.toContain("dog walker with group of dogs");
    expect(images).not.toContain("child hugging adopted dog");
  });

  it("composed head carries og title/description and a favicon", () => {
    const repaired = repairSitePlan(planFor(BRIEF), PETS_ANIMALS_PACK as never, { userBrief: BRIEF } as never);
    const html = composeSiteHtml(repaired as never);
    const kinds = findSiteCompletenessViolations(html).map((v) => v.kind);
    expect(kinds).not.toContain("missing-og-title");
    expect(kinds).not.toContain("missing-og-description");
    expect(kinds).not.toContain("missing-favicon");
    expect(html).toContain('property="og:title"');
    expect(html).toMatch(/rel="icon"/);
    // No LiTT branding on the customer site.
    expect(html.toLowerCase()).not.toContain("littree");
  });

  it("settlement never completes over a failed quality verdict", () => {
    const settled = settleRunOutcome({
      cancelled: false,
      modelFailed: false,
      failedHonestly: false,
      qualityVerdictOk: false,
      toolCalls: [{ success: true, mutating: true }],
    } as never);
    expect(settled.outcome).toBe("failed");
  });

  it("settlement still completes on a passed or absent verdict", () => {
    for (const qualityVerdictOk of [true, null]) {
      const settled = settleRunOutcome({
        cancelled: false,
        modelFailed: false,
        failedHonestly: false,
        qualityVerdictOk,
        toolCalls: [{ success: true, mutating: true }],
      } as never);
      expect(settled.outcome).toBe("completed");
    }
  });
});

import { validatePlanAgainstPack } from "./topic-packs/pack-validation";

describe("PR #1366 round-1 claims", () => {
  it("C1 explicit warm theme wins over blue accents; hue still blue", () => {
    const d = designFromBrief("Use a warm theme with blue accents for my dog grooming site.");
    expect(d.theme).toBe("warm");
    expect(d.accentHue).toBe(210);
  });

  it("C1 explicit ocean/cool theme still wins over warm wording", () => {
    expect(designFromBrief("Ocean theme, warm and friendly copy.").theme).toBe("ocean");
    expect(designFromBrief("Cool blue theme with warm photos.").theme).toBe("ocean");
  });

  it("C4 emoji/astral title composes without throwing", () => {
    const plan = { ...planFor(BRIEF), title: "🐶 Happy Paws" };
    const repaired = repairSitePlan(plan, PETS_ANIMALS_PACK as never, { userBrief: BRIEF } as never);
    expect(() => composeSiteHtml(repaired as never)).not.toThrow();
    const html = composeSiteHtml(repaired as never);
    expect(html).toContain("Happy Paws");
  });

  it("C5 function word is not topic evidence; astronaut subject fails validation", () => {
    const plan = repairSitePlan(planFor(BRIEF), PETS_ANIMALS_PACK as never, { userBrief: BRIEF } as never) as Record<string, unknown>;
    const gallery = (plan.sections as Array<Record<string, unknown>>).find((s) => s.kind === "gallery")!;
    gallery.images = ["astronaut with helmet", "dog grooming bath", "happy groomed dog", "groomer brushing fluffy dog"];
    const errors = validatePlanAgainstPack(plan as never, PETS_ANIMALS_PACK as never);
    expect(errors.join("\n")).toMatch(/astronaut with helmet/);
  });

  it("C5 repair drops off-topic subject instead of keeping it", () => {
    const base = planFor(BRIEF) as Record<string, unknown>;
    const sections = base.sections as Array<Record<string, unknown>>;
    const gallery = sections.find((s) => s.kind === "gallery");
    if (gallery) gallery.images = ["astronaut with helmet", "dog grooming bath"];
    const repaired = repairSitePlan(base, PETS_ANIMALS_PACK as never, { userBrief: BRIEF } as never) as Record<string, unknown>;
    const images = ((repaired.sections as Array<Record<string, unknown>>).find((s) => s.kind === "gallery")?.images ?? []) as string[];
    expect(images).not.toContain("astronaut with helmet");
  });

  it("C6 duplicate subjects do not satisfy required coverage", () => {
    const plan = repairSitePlan(planFor(BRIEF), PETS_ANIMALS_PACK as never, { userBrief: BRIEF } as never) as Record<string, unknown>;
    const gallery = (plan.sections as Array<Record<string, unknown>>).find((s) => s.kind === "gallery")!;
    gallery.images = ["dog grooming bath", "dog grooming bath", "dog grooming bath", "dog grooming bath"];
    const errors = validatePlanAgainstPack(plan as never, PETS_ANIMALS_PACK as never);
    expect(errors.join("\n")).toMatch(/required subject/);
  });

  it("C3 ensureKind gallery fill is relevance-ranked, no veterinarian on grooming brief", () => {
    const repaired = repairSitePlan(planFor(BRIEF), PETS_ANIMALS_PACK as never, { userBrief: BRIEF } as never) as Record<string, unknown>;
    const images = ((repaired.sections as Array<Record<string, unknown>>).find((s) => s.kind === "gallery")?.images ?? []) as string[];
    expect(images).not.toContain("veterinarian examining puppy");
    expect(new Set(images.map((x) => x.toLowerCase())).size).toBe(images.length);
  });

  it("C7 og:image omitted when only a relative path is known; absolute kept and escaped", () => {
    const rel = repairSitePlan(planFor(BRIEF), PETS_ANIMALS_PACK as never, { userBrief: BRIEF } as never) as Record<string, unknown>;
    (rel.hero as Record<string, unknown>).image = "/images/hero.jpg?a=1&b=2";
    const relHtml = composeSiteHtml(rel as never);
    expect(relHtml).not.toMatch(/property="og:image" content="\//);

    const abs = repairSitePlan(planFor(BRIEF), PETS_ANIMALS_PACK as never, { userBrief: BRIEF } as never) as Record<string, unknown>;
    (abs.hero as Record<string, unknown>).image = "https://example.com/hero.jpg?a=1&b=2";
    const absHtml = composeSiteHtml(abs as never);
    expect(absHtml).toContain('property="og:image" content="https://example.com/hero.jpg?a=1&amp;b=2"');
  });
});

describe("PR #1366 round-2 claims", () => {
  it("R2-1 hero/other-section images do not inflate the full-gallery exception", () => {
    const plan = repairSitePlan(planFor(BRIEF), PETS_ANIMALS_PACK as never, { userBrief: BRIEF } as never) as Record<string, unknown>;
    const gallery = (plan.sections as Array<Record<string, unknown>>).find((s) => s.kind === "gallery")!;
    gallery.images = ["dog grooming bath", "happy groomed dog", "groomer brushing fluffy dog"];
    (plan.hero as Record<string, unknown>).image = "dog portrait studio";
    const errors = validatePlanAgainstPack(plan as never, PETS_ANIMALS_PACK as never);
    expect(errors.join("\n")).toMatch(/required subject/);
  });

  it("R2-1 four distinct gallery subjects still satisfy the exception without hero help", () => {
    const plan = repairSitePlan(planFor(BRIEF), PETS_ANIMALS_PACK as never, { userBrief: BRIEF } as never) as Record<string, unknown>;
    const gallery = (plan.sections as Array<Record<string, unknown>>).find((s) => s.kind === "gallery")!;
    gallery.images = ["dog grooming bath", "happy groomed dog", "groomer brushing fluffy dog", "puppy first groom"];
    (plan.hero as Record<string, unknown>).image = "dog portrait studio";
    const errors = validatePlanAgainstPack(plan as never, PETS_ANIMALS_PACK as never);
    expect(errors.join("\n")).not.toMatch(/required subject/);
  });

  it("R2-3 publish stamp writes absolute og:image from first placed local photo", async () => {
    const { stampOgImageForPublish } = await import("../deployments/deploy-service");
    const files = [
      { path: "index.html", content: '<html><head><title>Happy Paws</title></head><body><img src="assets/images/hero.jpg?a=1&b=2"></body></html>' },
      { path: "assets/images/hero.jpg", content: "binary" },
    ];
    const stamped = stampOgImageForPublish(files as never, "https://www.litlabs.net/sites/dep-1/");
    expect(stamped[0].content).toContain(
      'property="og:image" content="https://www.litlabs.net/sites/dep-1/assets/images/hero.jpg?a=1&amp;b=2"',
    );
    expect(stamped[1].content).toBe("binary");
  });

  it("R3-2 publish stamp does not double-escape a pre-escaped src", async () => {
    const { stampOgImageForPublish } = await import("../deployments/deploy-service");
    const files = [
      { path: "index.html", content: '<html><head><title>Happy Paws</title></head><body><img src="assets/images/photo.jpg?width=1200&amp;fit=crop"></body></html>' },
      { path: "sub/page.html", content: '<html><head></head><body><img src="https://cdn.example.com/photo.jpg?width=1200&amp;fit=crop&amp;auto=format"></body></html>' },
    ];
    const stamped = stampOgImageForPublish(files as never, "https://www.litlabs.net/sites/dep-1/");
    expect(stamped[0].content).toContain(
      'property="og:image" content="https://www.litlabs.net/sites/dep-1/assets/images/photo.jpg?width=1200&amp;fit=crop"',
    );
    expect(stamped[1].content).toContain(
      'property="og:image" content="https://cdn.example.com/photo.jpg?width=1200&amp;fit=crop&amp;auto=format"',
    );
    expect(stamped[0].content).not.toContain("&amp;amp;");
    expect(stamped[1].content).not.toContain("&amp;amp;");
  });

  it("R2-3 publish stamp never overwrites an existing og:image and never emits relative", async () => {
    const { stampOgImageForPublish } = await import("../deployments/deploy-service");
    const existing = [{ path: "index.html", content: '<html><head><meta property="og:image" content="https://example.com/x.jpg"></head><body><img src="assets/a.jpg"></body></html>' }];
    expect(stampOgImageForPublish(existing as never, "https://www.litlabs.net/sites/dep-1/")[0].content)
      .toContain("https://example.com/x.jpg");
    const noPhoto = [{ path: "index.html", content: "<html><head></head><body>hi</body></html>" }];
    expect(stampOgImageForPublish(noPhoto as never, "https://www.litlabs.net/sites/dep-1/")[0].content)
      .not.toContain("og:image");
  });
});
