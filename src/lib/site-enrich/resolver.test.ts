import { describe, expect, it } from "vitest";

import { queryVariants } from "./resolver";

describe("queryVariants — real-photo recall widening (2026-12-13 dog proof)", () => {
  it("substitutes stock vocabulary for the veterinarian subject", () => {
    const variants = queryVariants("veterinarian examining puppy");
    expect(variants[0]).toBe("veterinarian examining puppy");
    expect(variants).toContain("vet checkup dog");
    expect(variants).toContain("dog");
  });

  it("drops framing/temporal filler for the grooming-portrait subject", () => {
    const variants = queryVariants("dog after grooming portrait");
    expect(variants).toContain("dog grooming");
    expect(variants).toContain("dog");
  });

  it("never returns duplicates or empties", () => {
    const variants = queryVariants("dog dog dog");
    expect(new Set(variants).size).toBe(variants.length);
    expect(variants.every(Boolean)).toBe(true);
  });
});
