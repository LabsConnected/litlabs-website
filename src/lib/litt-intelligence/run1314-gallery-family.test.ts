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
