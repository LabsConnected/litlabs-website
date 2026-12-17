// @vitest-environment node
import { describe, it, expect } from "vitest";
import { deriveProjectNameFromBrief } from "./project-name-from-brief";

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
