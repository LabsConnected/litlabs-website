import { describe, it, expect } from "vitest";
import { approvalReasonWithTarget } from "./approval-target";

/**
 * Approval reasons must name the run's target project before the user
 * decides (Larry's standing rule; incident 2026-12-05, where build
 * approval cards silently targeted the wrong project).
 */
describe("approvalReasonWithTarget", () => {
  it("prefixes the reason with the target project name", () => {
    expect(
      approvalReasonWithTarget("Approval required", "Benchmark Roofing Test Dec 5"),
    ).toBe('Project target: "Benchmark Roofing Test Dec 5" — Approval required');
  });

  it("leaves the reason unchanged when no project name is known", () => {
    expect(approvalReasonWithTarget("Approval required")).toBe("Approval required");
    expect(approvalReasonWithTarget("Approval required", null)).toBe("Approval required");
    expect(approvalReasonWithTarget("Approval required", "  ")).toBe("Approval required");
  });

  it("does not stack the prefix when the reason already names the project", () => {
    const reason = 'Delete all files in "Benchmark Roofing Test Dec 5"';
    expect(approvalReasonWithTarget(reason, "Benchmark Roofing Test Dec 5")).toBe(reason);
  });

  it("trims the project name before using it", () => {
    expect(approvalReasonWithTarget("Writes 2 files", "  QA Site  ")).toBe(
      'Project target: "QA Site" — Writes 2 files',
    );
  });
});
