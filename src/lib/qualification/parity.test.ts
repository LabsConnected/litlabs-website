import { describe, expect, it } from "vitest";
import {
  checkDeploymentGate,
  checkEnvNames,
  checkHealth,
  checkMigrations,
  checkReleaseSha,
  shaMatches,
  summarize,
} from "./parity";

const MAIN = "2195ac2f1a9de86c32d28c019cbfe8f22ddf582a";

describe("qualification parity", () => {
  it("matches short health SHA against full authoritative SHA", () => {
    expect(shaMatches(MAIN, "2195ac2f")).toBe(true);
    expect(shaMatches(MAIN, "64afd489")).toBe(false);
    expect(shaMatches("not-a-sha", MAIN)).toBe(false);
  });

  it("fails when live commit drifted from authoritative SHA", () => {
    expect(
      checkReleaseSha({ expectedSha: MAIN, healthCommit: "64afd489" }).verdict,
    ).toBe("FAIL");
    expect(checkReleaseSha({ expectedSha: MAIN, healthCommit: "2195ac2f" }).verdict).toBe("PASS");
    expect(checkReleaseSha({ healthCommit: "2195ac2f" }).verdict).toBe("BLOCKED");
  });

  it("deployment gate fails closed while autodeploy is enabled", () => {
    expect(checkDeploymentGate({ autodeploy: "enabled" }).verdict).toBe("FAIL");
    expect(checkDeploymentGate({ autodeploy: "unknown" }).verdict).toBe("BLOCKED");
    expect(checkDeploymentGate({ autodeploy: "disabled" }).verdict).toBe("PASS");
    expect(
      checkDeploymentGate({ autodeploy: "enabled", approvalRequired: true }).verdict,
    ).toBe("PASS");
  });

  it("env check reports names only and treats empty as missing", () => {
    const result = checkEnvNames({
      required: ["GROQ_API_KEY", "BYOK_CREDENTIAL_ENCRYPTION_KEY"],
      present: { GROQ_API_KEY: "present", BYOK_CREDENTIAL_ENCRYPTION_KEY: "  " },
    });
    expect(result.verdict).toBe("FAIL");
    expect(result.detail).toContain("BYOK_CREDENTIAL_ENCRYPTION_KEY");
    expect(result.detail).not.toContain("present");
  });

  it("migration drift is detected both directions", () => {
    expect(
      checkMigrations({
        repoMigrations: ["20261215160000", "20261215170000"],
        appliedMigrations: ["20261215160000"],
      }).verdict,
    ).toBe("FAIL");
    expect(checkMigrations({ repoMigrations: ["a"] }).verdict).toBe("BLOCKED");
    expect(
      checkMigrations({ repoMigrations: ["a"], appliedMigrations: ["a"] }).verdict,
    ).toBe("PASS");
  });

  it("health waivers must be explicit", () => {
    const checks = { env: { status: "ok" }, terminal: { status: "degraded" } };
    expect(checkHealth({ checks }).verdict).toBe("FAIL");
    expect(checkHealth({ checks, allowedDegraded: ["terminal"] }).verdict).toBe("PASS");
  });

  it("summary never upgrades BLOCKED or FAIL to PASS", () => {
    expect(summarize([{ id: "a", verdict: "PASS", detail: "" }]).verdict).toBe("PASS");
    expect(
      summarize([
        { id: "a", verdict: "PASS", detail: "" },
        { id: "b", verdict: "BLOCKED", detail: "" },
      ]).verdict,
    ).toBe("BLOCKED");
    expect(
      summarize([
        { id: "a", verdict: "BLOCKED", detail: "" },
        { id: "b", verdict: "FAIL", detail: "" },
      ]).verdict,
    ).toBe("FAIL");
  });
});
