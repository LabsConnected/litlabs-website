import { describe, it, expect } from "vitest";
import { displayProjectName } from "./project-name-display";

describe("displayProjectName", () => {
  it("decodes the literal &mdash; staging defect", () => {
    expect(displayProjectName("LiTT Studio &mdash; New Project")).toBe(
      "LiTT Studio — New Project",
    );
  });

  it("decodes common named and numeric entities", () => {
    expect(displayProjectName("Tom &amp; Jerry &#8212; &#x201C;hi&#x201D;")).toBe(
      "Tom & Jerry — “hi”",
    );
  });

  it("leaves plain and unknown-entity names untouched", () => {
    expect(displayProjectName("Sudsy Paws")).toBe("Sudsy Paws");
    expect(displayProjectName("A &bogus; B")).toBe("A &bogus; B");
    expect(displayProjectName(null)).toBe("");
    expect(displayProjectName(undefined)).toBe("");
  });
});
