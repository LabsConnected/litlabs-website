import { describe, it, expect } from "vitest";
import {
  isProtectedHomeProject,
  isProtectedHomeProjectRepoFullName,
  PROTECTED_HOME_PROJECT_DELETE_ERROR,
  PROTECTED_HOME_PROJECT_LABEL,
  PROTECTED_HOME_PROJECT_REPO_FULL_NAME,
} from "./protected-project";

describe("protected home project identification", () => {
  it("identifies the home project by its stored repository full name", () => {
    expect(
      isProtectedHomeProjectRepoFullName("LabsConnected/litlabs-website"),
    ).toBe(true);
    expect(
      isProtectedHomeProject({ githubFullName: "LabsConnected/litlabs-website" }),
    ).toBe(true);
  });

  it("matches case-insensitively, like GitHub repository names", () => {
    expect(
      isProtectedHomeProjectRepoFullName("labsconnected/LITLABS-WEBSITE"),
    ).toBe(true);
    expect(
      isProtectedHomeProjectRepoFullName("  LabsConnected/litlabs-website  "),
    ).toBe(true);
  });

  it("does not match any other project identity", () => {
    expect(isProtectedHomeProjectRepoFullName("LabsConnected/other-repo")).toBe(false);
    expect(isProtectedHomeProjectRepoFullName("someone/litlabs-website")).toBe(false);
    expect(isProtectedHomeProjectRepoFullName("LabsConnected/litlabs-website-2")).toBe(false);
    expect(isProtectedHomeProjectRepoFullName(null)).toBe(false);
    expect(isProtectedHomeProjectRepoFullName(undefined)).toBe(false);
    expect(isProtectedHomeProjectRepoFullName("")).toBe(false);
    expect(isProtectedHomeProject({ githubFullName: null })).toBe(false);
    expect(isProtectedHomeProject({})).toBe(false);
  });

  it("pins the protected identity and the plain-words wording", () => {
    expect(PROTECTED_HOME_PROJECT_REPO_FULL_NAME).toBe(
      "LabsConnected/litlabs-website",
    );
    expect(PROTECTED_HOME_PROJECT_LABEL).toBe("Home project · Protected");
    expect(PROTECTED_HOME_PROJECT_DELETE_ERROR).toBe(
      "This is the protected home project and can't be deleted.",
    );
  });
});
