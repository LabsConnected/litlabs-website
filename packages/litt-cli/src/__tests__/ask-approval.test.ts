import { describe, it, expect } from "vitest";
import { headlessApproves, HEADLESS_APPROVED_TOOLS } from "../lib/ask-approval.js";

const risk = (level: string) => ({ level }) as never;

describe("headless --yes approval policy", () => {
  it("approves public browser navigation, screenshot and cleanup", () => {
    for (const toolId of ["browser.navigate", "browser.screenshot", "browser.close"]) {
      expect(headlessApproves({ toolId }, null), toolId).toBe(true);
    }
  });

  it("keeps form interaction gated", () => {
    expect(headlessApproves({ toolId: "browser.click" }, null)).toBe(false);
    expect(headlessApproves({ toolId: "browser.type" }, null)).toBe(false);
  });

  it("keeps project.write_file/build/check/test approved", () => {
    for (const toolId of ["project.write_file", "project.build", "project.check", "project.test"]) {
      expect(headlessApproves({ toolId }, null), toolId).toBe(true);
    }
  });

  it("never approves a dangerous risk, even with --yes", () => {
    expect(headlessApproves({ toolId: "project.write_file" }, risk("dangerous"))).toBe(false);
  });

  it("still refuses arbitrary project.run argv (no assessment)", () => {
    expect(headlessApproves({ toolId: "project.run" }, null)).toBe(false);
  });

  it("documents the allowlist is read-only navigation + project verification", () => {
    expect([...HEADLESS_APPROVED_TOOLS].sort()).toEqual(
      [
        "browser.close",
        "browser.navigate",
        "browser.screenshot",
        "project.build",
        "project.check",
        "project.test",
        "project.write_file",
      ].sort(),
    );
  });
});
