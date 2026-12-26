import { describe, expect, it } from "vitest";
import { BRAIN_V1_ACCEPTANCE_MATRIX } from "./brain-v1-acceptance-matrix";

describe("Brain V1 acceptance matrix", () => {
  it("covers A1-A15 exactly once", () => {
    const ids = BRAIN_V1_ACCEPTANCE_MATRIX.map((r) => r.id);
    expect(ids).toEqual(Array.from({ length: 15 }, (_, i) => `A${i + 1}`));
  });

  it("every row names at least one surface and an owning slice", () => {
    for (const row of BRAIN_V1_ACCEPTANCE_MATRIX) {
      expect(row.surfaces.length).toBeGreaterThan(0);
      expect(row.slice).toBeGreaterThanOrEqual(1);
      expect(row.slice).toBeLessThanOrEqual(6);
      expect(row.capability.length).toBeGreaterThan(20);
    }
  });

  it("all four interfaces appear across the matrix", () => {
    const surfaces = new Set(BRAIN_V1_ACCEPTANCE_MATRIX.flatMap((r) => r.surfaces));
    expect(surfaces).toEqual(new Set(["studio", "cli", "voice", "extension"]));
  });

  it("security and free-path rows are present and gated honestly", () => {
    const byId = new Map(BRAIN_V1_ACCEPTANCE_MATRIX.map((r) => [r.id, r]));
    expect(byId.get("A6")?.capability).toContain("Prompt injection");
    expect(byId.get("A12")?.gatedBy).toContain("provider");
    expect(byId.get("A14")?.slice).toBe(6);
  });
});
