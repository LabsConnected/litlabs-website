import { describe, it, expect } from "vitest";
import { diffLines, diffLineArrays, toHunks } from "../lib/text-diff.js";

describe("diffLines", () => {
  it("identical text is all context", () => {
    const d = diffLines("a\nb\nc", "a\nb\nc");
    expect(d).toEqual([
      { type: "ctx", text: "a" },
      { type: "ctx", text: "b" },
      { type: "ctx", text: "c" },
    ]);
  });

  it("pure addition to empty old text", () => {
    const d = diffLines("", "a\nb");
    expect(d).toEqual([
      { type: "add", text: "a" },
      { type: "add", text: "b" },
    ]);
  });

  it("a single changed line in the middle produces ctx/del/add/ctx", () => {
    const d = diffLines("a\nb\nc", "a\nX\nc");
    expect(d).toEqual([
      { type: "ctx", text: "a" },
      { type: "del", text: "b" },
      { type: "add", text: "X" },
      { type: "ctx", text: "c" },
    ]);
  });

  it("appending a line keeps everything else as context", () => {
    const d = diffLines("a\nb", "a\nb\nc");
    expect(d).toEqual([
      { type: "ctx", text: "a" },
      { type: "ctx", text: "b" },
      { type: "add", text: "c" },
    ]);
  });
});

describe("diffLineArrays vs. diffLines — the blank-line/no-line distinction", () => {
  it("diffLines treats an empty STRING as zero lines (no content at all)", () => {
    expect(diffLines("", "x")).toEqual([{ type: "add", text: "x" }]);
  });

  it("diffLineArrays treats [\"\"] as ONE real blank line, never collapsing it away", () => {
    // This is exactly why approval-preview.ts uses diffLineArrays
    // directly instead of joining its already-split line arrays back
    // into a string: join([""]) === "", which diffLines would then
    // read as zero lines, silently losing a real blank line from the
    // diff.
    expect(diffLineArrays([""], ["x"])).toEqual([{ type: "del", text: "" }, { type: "add", text: "x" }]);
    expect(diffLineArrays([""], [""])).toEqual([{ type: "ctx", text: "" }]);
  });
});

describe("toHunks", () => {
  it("a short unchanged run (within the context window) is kept in full", () => {
    const d = diffLines("a\nb\nc", "a\nX\nc");
    const h = toHunks(d, 2);
    // "a" and "c" are each single-line ctx runs — never collapsed, no skip markers.
    expect(h.some((e) => e.type === "skip")).toBe(false);
  });

  it("a long unchanged run between two edits collapses to a skip marker", () => {
    const oldLines = ["EDIT1", ...Array.from({ length: 50 }, (_, i) => `ctx${i}`), "EDIT2"];
    const newLines = ["EDIT1-new", ...oldLines.slice(1, -1), "EDIT2-new"];
    const d = diffLines(oldLines.join("\n"), newLines.join("\n"));
    const h = toHunks(d, 2);
    const skip = h.find((e) => e.type === "skip");
    expect(skip).toBeDefined();
    if (skip && skip.type === "skip") {
      // 50 ctx lines, keep 2 at each edge of the run → 46 collapsed.
      expect(skip.count).toBe(46);
    }
  });

  it("a long LEADING unchanged run (no edit before it) keeps zero lines on that side", () => {
    const oldLines = [...Array.from({ length: 20 }, (_, i) => `ctx${i}`), "TAIL"];
    const newLines = [...oldLines.slice(0, -1), "TAIL-new"];
    const d = diffLines(oldLines.join("\n"), newLines.join("\n"));
    const h = toHunks(d, 2);
    // The run is the very first entries — isFirstRun means keepStart=0.
    expect(h[0]).toEqual({ type: "skip", count: 18 });
  });
});
