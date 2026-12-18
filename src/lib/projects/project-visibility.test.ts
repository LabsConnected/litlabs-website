import { describe, expect, it } from "vitest";
import {
  isGenericProjectName,
  pickLatestFallbackProject,
} from "./project-visibility";

describe("project visibility — honest fallback picking", () => {
  it("recognizes generic shells case-insensitively", () => {
    expect(isGenericProjectName("LiTT Chat")).toBe(true);
    expect(isGenericProjectName(" global litt ")).toBe(true);
    expect(isGenericProjectName("Dog Grooming")).toBe(false);
    expect(isGenericProjectName(null)).toBe(false);
  });

  it("explicit fallback skips system and generic rows to the newest real project", () => {
    const rows = [
      { id: "sys", name: "Global LiTT", is_system: true },
      { id: "chat", name: "LiTT Chat", is_system: false },
      { id: "real", name: "Roofing", is_system: false },
      { id: "older", name: "Bakery", is_system: false },
    ];
    expect(pickLatestFallbackProject(rows)?.id).toBe("real");
  });

  it("returns null when only generic/system history exists", () => {
    expect(
      pickLatestFallbackProject([
        { name: "LiTT Chat" },
        { name: "Global LiTT", isSystem: true },
        { name: "Untitled Project" },
      ]),
    ).toBeNull();
    expect(pickLatestFallbackProject([])).toBeNull();
  });
});
