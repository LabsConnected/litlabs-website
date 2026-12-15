// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  buildDesignSpecPromptBlock,
  deriveDesignSpec,
  isDesignSpec,
  renderNavPatternGuidance,
  validateDesignSpec,
  NAV_PATTERNS,
} from "../design-spec";
import { getPack } from "../litt-intelligence/topic-packs/index";

/**
 * Project Design Spec (Design Intelligence Tranche 1, Priority 1):
 * the persistent per-project design record. These tests pin the
 * sanitize/derive/render contract — the server store and the agent
 * loop both consume exactly these shapes.
 */

describe("validateDesignSpec", () => {
  it("keeps known fields and drops unknown ones", () => {
    const { spec, errors } = validateDesignSpec({
      version: 1,
      businessCategory: "restaurant-food",
      navPattern: "solid-sticky",
      pageStructure: ["hero", "menu", "contact"],
      somethingElse: "drop me",
    });
    expect(errors).toEqual([]);
    expect(spec.businessCategory).toBe("restaurant-food");
    expect(spec.navPattern).toBe("solid-sticky");
    expect(spec.pageStructure).toEqual(["hero", "menu", "contact"]);
    expect((spec as unknown as Record<string, unknown>).somethingElse).toBeUndefined();
  });

  it("reports and drops an unknown nav pattern", () => {
    const { spec, errors } = validateDesignSpec({ navPattern: "sideways" });
    expect(spec.navPattern).toBeUndefined();
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain("navPattern");
  });

  it("sanitizes image placements and drops incomplete ones", () => {
    const { spec } = validateDesignSpec({
      imagePlacements: [
        { page: "index.html", section: "Hero", component: "hero picture", purpose: "hero", aspectRatio: "16:9", focalPoint: "center" },
        { page: "index.html", section: "Gallery" },
        "not an object",
      ],
    });
    expect(spec.imagePlacements).toHaveLength(1);
    expect(spec.imagePlacements?.[0]).toMatchObject({
      page: "index.html",
      section: "Hero",
      component: "hero picture",
      purpose: "hero",
      aspectRatio: "16:9",
      focalPoint: "center",
    });
  });

  it("rejects non-objects honestly", () => {
    const { errors } = validateDesignSpec("nope");
    expect(errors).toContain("Design spec must be an object");
  });
});

describe("isDesignSpec", () => {
  it("accepts a validated spec and rejects junk", () => {
    const { spec } = validateDesignSpec({ businessCategory: "roofing", navPattern: "centered" });
    expect(isDesignSpec(spec)).toBe(true);
    expect(isDesignSpec(null)).toBe(false);
    expect(isDesignSpec({ version: 2 })).toBe(false);
    expect(isDesignSpec({ version: 1, navPattern: "sideways" })).toBe(false);
  });
});

describe("deriveDesignSpec", () => {
  it("derives a full spec from the restaurant pack", () => {
    const pack = getPack("restaurant-food");
    expect(pack).toBeDefined();
    const spec = deriveDesignSpec({ pack });
    expect(spec.businessCategory).toBe("restaurant-food");
    expect(spec.visualDirection).toBe("warm-editorial");
    expect(spec.navPattern).toBe("solid-sticky");
    expect(spec.palette).toMatchObject({ theme: pack!.themeDefaults.theme, accentHue: pack!.themeDefaults.accentHue });
    expect(spec.pageStructure).toEqual(pack!.requiredSections.map((s) => s.kind));
    expect(spec.conversionGoals).toEqual([pack!.hero.cta]);
    expect(spec.spacingSystem).toBe("4pt");
    expect(spec.source).toBe("topic-pack");
  });

  it("varies by business: a SaaS site does not get the restaurant design", () => {
    const saas = deriveDesignSpec({ pack: getPack("saas-tech") });
    const restaurant = deriveDesignSpec({ pack: getPack("restaurant-food") });
    expect(saas.navPattern).toBe("floating-glass");
    expect(saas.visualDirection).not.toBe(restaurant.visualDirection);
    expect(saas.pageStructure).not.toEqual(restaurant.pageStructure);
  });

  it("falls back to an honest minimal spec with no pack and no profile", () => {
    const spec = deriveDesignSpec({});
    expect(spec.businessCategory).toBeUndefined();
    expect(spec.visualDirection).toBe("modern-minimal");
    expect(spec.navPattern).toBe("solid-sticky");
    expect(spec.pageStructure).toBeUndefined();
  });
});

describe("buildDesignSpecPromptBlock", () => {
  it("renders the decisions plus the nav pattern rules", () => {
    const spec = deriveDesignSpec({ pack: getPack("restaurant-food") });
    const block = buildDesignSpecPromptBlock(spec);
    expect(block).not.toBeNull();
    expect(block).toContain("persisted for this project");
    expect(block).toContain("warm-editorial");
    expect(block).toContain(NAV_PATTERNS["solid-sticky"].label);
    expect(block).toContain("exactly ONE primary call-to-action");
  });

  it("includes recorded image placements so edits keep images home", () => {
    const { spec } = validateDesignSpec({
      businessCategory: "automotive",
      imagePlacements: [
        { page: "index.html", section: "Hero", component: "hero picture", purpose: "hero", aspectRatio: "16:9" },
      ],
    });
    const block = buildDesignSpecPromptBlock(spec);
    expect(block).toContain("Image placements");
    expect(block).toContain("hero picture");
  });

  it("returns null for an empty spec", () => {
    expect(buildDesignSpecPromptBlock(null)).toBeNull();
    expect(buildDesignSpecPromptBlock({ version: 1 })).toBeNull();
  });
});

describe("renderNavPatternGuidance", () => {
  it("gives concrete build rules for every pattern", () => {
    for (const id of Object.keys(NAV_PATTERNS) as Array<keyof typeof NAV_PATTERNS>) {
      const guidance = renderNavPatternGuidance(id);
      expect(guidance).toContain(NAV_PATTERNS[id].label);
      expect(guidance).toContain("menu button");
    }
  });
});
