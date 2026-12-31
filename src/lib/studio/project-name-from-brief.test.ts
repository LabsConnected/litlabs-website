// @vitest-environment node
import { describe, it, expect } from "vitest";
import { deriveProjectNameFromBrief, shouldAutoNameProjectFromBrief } from "./project-name-from-brief";

describe("deriveProjectNameFromBrief", () => {
  it("names the project from the business in a build brief", () => {
    expect(
      deriveProjectNameFromBrief("Build a website for Sunrise Bakery, open Tue to Sun 7 to 2"),
    ).toBe("Sunrise Bakery");
  });

  it("prefers an explicitly quoted name", () => {
    expect(
      deriveProjectNameFromBrief('Make a site for my shop "Lakefront Coffee" please'),
    ).toBe("Lakefront Coffee");
  });

  it("keeps connectors inside a proper name", () => {
    expect(
      deriveProjectNameFromBrief("Build a website for Smith & Sons Plumbing in Grand Haven"),
    ).toBe("Smith & Sons Plumbing");
  });

  it("names from a leading proper name", () => {
    expect(
      deriveProjectNameFromBrief("Harbor Lights Salon needs a new website with prices"),
    ).toBe("Harbor Lights Salon");
  });

  it("returns null for a generic brief with no business name", () => {
    expect(deriveProjectNameFromBrief("Build me a website for a coffee shop")).toBeNull();
    expect(deriveProjectNameFromBrief("Make a landing page for my business")).toBeNull();
    expect(deriveProjectNameFromBrief("hello, what can you do?")).toBeNull();
    expect(deriveProjectNameFromBrief("")).toBeNull();
    expect(deriveProjectNameFromBrief(null)).toBeNull();
    expect(deriveProjectNameFromBrief(undefined)).toBeNull();
  });
});

// Auto-naming gate (Larry, 2026-12-19): a headline EDIT in the
// still-unnamed dog grooming project renamed the project to "Gentle
// Grooming for Spring Lake Dogs" instead of changing the headline.
// The derivation reads edit text as a naming brief (proven below) —
// so the gate, not the derivation, is what protects edits.
describe("shouldAutoNameProjectFromBrief", () => {
  it("allows the first build brief on a still-unnamed project", () => {
    expect(shouldAutoNameProjectFromBrief({ projectName: "New Project", isEditTurn: false })).toBe(true);
  });

  it("never renames on an edit turn, even when the project is still unnamed", () => {
    expect(shouldAutoNameProjectFromBrief({ projectName: "New Project", isEditTurn: true })).toBe(false);
  });

  it("never renames a project that already has a real name", () => {
    expect(shouldAutoNameProjectFromBrief({ projectName: "Dog Grooming", isEditTurn: false })).toBe(false);
    expect(shouldAutoNameProjectFromBrief({ projectName: null, isEditTurn: false })).toBe(false);
  });

  it("edit text CAN derive a business name — which is why the gate must stop it", () => {
    const derived = deriveProjectNameFromBrief(
      "Change the headline to Gentle Grooming for Spring Lake Dogs",
    );
    expect(derived).not.toBeNull();
  });
});


describe("shouldAutoNameProjectFromBrief — 2026-12-29 qualification", () => {
  it("the front-door LiTT Chat placeholder can still be named from the brief", () => {
    expect(shouldAutoNameProjectFromBrief({ projectName: "LiTT Chat", isEditTurn: false })).toBe(true);
    expect(shouldAutoNameProjectFromBrief({ projectName: "LiTT Chat", isEditTurn: true })).toBe(false);
  });
});
