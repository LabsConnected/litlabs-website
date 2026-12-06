/**
 * litt-tree — brand art invariants.
 *
 * The bug this guards against: the previous mark was authored as ragged
 * rows, so each line was a different width and the silhouette sheared /
 * lost its trunk in a real terminal. These assertions are about geometry
 * and color mapping, not snapshots: any future edit that breaks the grid
 * fails here instead of shipping a broken logo.
 */
import { describe, it, expect } from "vitest";
import {
  TREE_ART,
  TREE_COMPACT,
  TREE_HERO,
  TREE_MARK,
  TREE_NANO,
  isRectangular,
  treeHeight,
  treeSegments,
  treeWidth,
} from "../ink/litt-tree.js";
import { prefersCompactArt, supportsUnicodeArt, surfaceBackground } from "../ink/terminal-capability.js";
import { COLORS } from "../ink/colors.js";

describe("tree art geometry", () => {
  const variants = Object.entries(TREE_ART) as Array<[keyof typeof TREE_ART, readonly string[]]>;

  it.each(variants)("%s is rectangular", (_name, rows) => {
    expect(rows.length).toBeGreaterThan(0);
    expect(isRectangular(rows)).toBe(true);
  });

  it.each(variants)("%s uses only known cell characters", (_name, rows) => {
    for (const row of rows) {
      expect(row).toMatch(/^[#o T.+]+$/);
    }
  });

  it("hero keeps a roughly square on-screen proportion (cells are 2:1)", () => {
    const width = treeWidth(TREE_HERO);
    const height = treeHeight(TREE_HERO);
    // width / (height * 2) should be near 1 for a square-looking mark
    expect(width / (height * 2)).toBeGreaterThan(0.75);
    expect(width / (height * 2)).toBeLessThan(1.25);
  });

  it("every variant has a trunk below the canopy", () => {
    for (const [, rows] of variants) {
      const trunkRows = rows.filter((r) => r.includes("T"));
      expect(trunkRows.length).toBeGreaterThan(0);
      // The trunk sits in the lower half, otherwise it reads as a hole.
      const firstTrunk = rows.findIndex((r) => r.includes("T"));
      expect(firstTrunk).toBeGreaterThanOrEqual(Math.floor(rows.length / 2) - 1);
    }
  });

  it("the hero carries lime circuit nodes", () => {
    expect(TREE_HERO.join("")).toContain("o");
  });

  it("compact, mark and nano stay inside the widths they advertise", () => {
    expect(treeWidth(TREE_COMPACT)).toBe(15);
    expect(treeWidth(TREE_MARK)).toBe(5);
    expect(treeWidth(TREE_NANO)).toBe(7);
  });
});

describe("treeSegments", () => {
  it("reconstructs every row at its full width (no dropped or duplicated cells)", () => {
    for (const row of TREE_HERO) {
      const painted = treeSegments(row).map((s) => s.text).join("");
      expect(painted).toHaveLength(row.length);
      // Authoring letters must never leak as glyphs (the "TTTTT trunk" bug).
      expect(painted).not.toMatch(/[#oT]/);
    }
  });

  it("maps cells to purple canopy, lime node and deep trunk", () => {
    const segs = treeSegments("#o T.", false);
    expect(segs.map((s) => s.color)).toEqual([
      COLORS.brand, // #
      COLORS.lime,  // o
      null,         // space
      COLORS.deep,  // T
      null,         // .
    ]);
    // A lime node keeps the CANOPY background — the light sits inside the
    // tree instead of punching a hole in it.
    expect(segs.map((s) => s.background)).toEqual([
      COLORS.brand, COLORS.brand, null, COLORS.deep, null,
    ]);
  });

  it("merges adjacent cells of the same tone into one span", () => {
    const segs = treeSegments("###", false);
    expect(segs).toEqual([{ text: "███", color: COLORS.brand, background: COLORS.brand }]);
  });

  it("paints a cell background so the silhouette stays solid in any font", () => {
    const [seg] = treeSegments("o", false);
    expect(seg.color).toBe(COLORS.lime);
    expect(seg.background).toBe(COLORS.brand);
    // ASCII fallback paints no background — only glyphs.
    const [asciiSeg] = treeSegments("o", true);
    expect(asciiSeg.background).toBeNull();
  });

  it("ASCII mode keeps the silhouette using # / * / |", () => {
    // '.' and ' ' are empty cells — the grid keeps its width, the glyph
    // set only changes for the painted ones.
    expect(treeSegments("#o T.", true).map((s) => s.text).join("")).toBe("#* | ");
  });
});

describe("terminal capability", () => {
  it("uses unicode art on a normal UTF-8 terminal", () => {
    expect(supportsUnicodeArt({ TERM: "xterm-256color", LANG: "en_US.UTF-8" })).toBe(true);
  });

  it("falls back to ASCII for a dumb terminal", () => {
    expect(supportsUnicodeArt({ TERM: "dumb" })).toBe(false);
  });

  it("falls back to ASCII for a non-UTF-8 locale", () => {
    expect(supportsUnicodeArt({ TERM: "xterm", LANG: "en_US.ISO-8859-1" })).toBe(false);
  });

  it("honors the explicit LITT_ASCII opt-in", () => {
    expect(supportsUnicodeArt({ TERM: "xterm-256color", LANG: "en_US.UTF-8", LITT_ASCII: "1" })).toBe(false);
  });

  it("paints the near-black surface by default, transparent on request", () => {
    expect(surfaceBackground(COLORS, { LANG: "en_US.UTF-8" })).toBe(COLORS.background);
    expect(surfaceBackground(COLORS, { LITT_BG: "transparent" })).toBeUndefined();
    expect(surfaceBackground(COLORS, { NO_COLOR: "1" })).toBeUndefined();
  });

  it("treats phone-width terminals as compact", () => {
    expect(prefersCompactArt(40)).toBe(true);
    expect(prefersCompactArt(59)).toBe(true);
    expect(prefersCompactArt(60)).toBe(false);
  });
});
