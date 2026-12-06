/**
 * litt-tree — the LiTT Tree: the original pixel-art mark, repaired.
 *
 * The Tree is the brand. It is NOT a lightning bolt, not a robot, and not
 * a generic ◬ shard. Every surface that shows an identity mark draws from
 * this file so Windows and Termux cannot drift apart.
 *
 * The art is authored as a character grid rather than raw escape codes,
 * which is what makes it reliable:
 *
 *   '#'  canopy      purple      (COLORS.brand)
 *   '+'  highlight   light purple(COLORS.brandBright)
 *   'o'  circuit dot lime green  (COLORS.lime)
 *   'T'  trunk       deep purple (COLORS.deep)
 *   '.'  empty
 *
 * Every row of every grid is the SAME width, so the silhouette can never
 * shear — the defect this file exists to fix: the previous artwork had
 * ragged rows, so the canopy slid one column per line and the trunk was
 * cut off. Rows are painted as per-color runs inside one <Text> per row,
 * which keeps Ink's layout math exact (no nested boxes, no wrapping).
 *
 * Proportion: terminal cells are roughly twice as tall as they are wide,
 * so the hero is 27 columns × 14 rows — about square on screen. The
 * compact and mark variants keep that ~2:1 cell ratio instead of being
 * squashed to fit a header.
 *
 * All three variants (plus an ASCII fallback) come from the same grid
 * format, so a terminal that cannot draw blocks still gets the same
 * silhouette out of '#' / '*' / '|'.
 */

import React from "react";
import { Box, Text } from "ink";
import { COLORS } from "./colors.js";
import { supportsUnicodeArt } from "./terminal-capability.js";

// ─── Art ───────────────────────────────────────────────────────────
// Hand-authored, every row exactly 27 columns. A cyberpunk conifer:
// three stepped triangular foliage tiers separated by narrow circuit
// branches, lime nodes as power cells, '+' as bright edge accents, and
// a short straight trunk — no pedestal flare, no bulb silhouette.

export const TREE_HERO: readonly string[] = [
  "............#o#............",
  "..........#+###+#..........",
  "........##o####o###........",
  "...........##o##...........",
  ".........##o###o##.........",
  ".......###o#####o###.......",
  ".....####o#######o####.....",
  "...........##o##...........",
  "......##o#########o##......",
  "....#####o#######o#####....",
  "..#######o#######o#######..",
  "............TTT............",
  "...........TTTTT...........",
  "..........TTTTTTT..........",
];

/** 15 columns × 7 rows — standard terminals (80–119 cols). */
export const TREE_COMPACT: readonly string[] = [
  ".......#.......",
  ".....##o##.....",
  "...##o###o##...",
  "......###......",
  "..##o#####o##..",
  "......TTT......",
  ".....TTTTT.....",
];

/** 5 columns × 2 rows — the header mark: canopy over a trunk, so it still
 *  reads as a Tree at two rows instead of as a filled block. */
export const TREE_MARK: readonly string[] = [
  "##o##",
  " TTT ",
];

/** 7 columns × 2 rows — phones and other < 60 column terminals. */
export const TREE_NANO: readonly string[] = [
  "###o###",
  "  TTT  ",
];

export type TreeVariant = "hero" | "compact" | "mark" | "nano";

export const TREE_ART: Record<TreeVariant, readonly string[]> = {
  hero: TREE_HERO,
  compact: TREE_COMPACT,
  mark: TREE_MARK,
  nano: TREE_NANO,
};

// ─── Palette ───────────────────────────────────────────────────────

export type TreeTone = "canopy" | "bright" | "node" | "trunk";

const TONE_COLOR: Record<TreeTone, string> = {
  canopy: COLORS.brand,
  bright: COLORS.brandBright,
  node: COLORS.lime,
  trunk: COLORS.deep,
};

/** What each tone is PAINTED as.
 *
 * The grid letters are authoring symbols, not glyphs. Rendering the raw
 * letter was the visible defect in the first capture: the trunk printed as
 * "TTTTT" and the canopy as "##o##". Canopy and trunk are full blocks;
 * a circuit node is a small square so it reads as a light inside the
 * canopy instead of a hole. */
const TONE_GLYPH: Record<TreeTone, string> = {
  canopy: "█",
  bright: "█",
  node: "▪",
  trunk: "█",
};

/** ASCII fallback — same silhouette, no block glyphs at all. */
const TONE_ASCII: Record<TreeTone, string> = {
  canopy: "#",
  bright: "+",
  node: "*",
  trunk: "|",
};

const CELL_TONE: Record<string, TreeTone> = {
  "#": "canopy",
  "+": "bright",
  o: "node",
  T: "trunk",
};

export interface TreeSegment {
  text: string;
  /** null for empty cells — nothing is painted there. */
  color: string | null;
  /**
   * Background for the painted cells, when the terminal can do it.
   *
   * Block glyphs do not fill their cell in every font — the first capture
   * showed the canopy as separate stripes with a gap between rows. Painting
   * the cell's background as well makes the silhouette solid in any
   * renderer, and the glyph stays underneath as the fallback for terminals
   * with no background support.
   */
  background: string | null;
}

/**
 * Split one art row into colored runs. Pure and exported so the art can
 * be unit-tested without rendering Ink: joining the segment text must
 * reproduce the row exactly, at the row's declared width.
 */
export function treeSegments(row: string, ascii = false): TreeSegment[] {
  const segments: TreeSegment[] = [];
  for (const cell of row) {
    const tone = CELL_TONE[cell];
    const color = tone ? TONE_COLOR[tone] : null;
    const text = !tone ? " " : ascii ? TONE_ASCII[tone] : TONE_GLYPH[tone];
    // ASCII mode is for terminals we do not trust with color fills either.
    // A circuit node sits INSIDE the canopy: its cell keeps the canopy
    // background so it reads as a lime light in the tree, not as a window
    // punched through it.
    const background = tone && !ascii
      ? (tone === "node" ? TONE_COLOR.canopy : color)
      : null;
    const last = segments[segments.length - 1];
    if (last && last.color === color && last.background === background) last.text += text;
    else segments.push({ text, color, background });
  }
  return segments;
}

/** Width of the widest row — the grid's own width, never the terminal's. */
export function treeWidth(rows: readonly string[] = TREE_HERO): number {
  return rows.reduce((max, row) => Math.max(max, row.length), 0);
}

/** Rendered height in rows. */
export function treeHeight(rows: readonly string[] = TREE_HERO): number {
  return rows.length;
}

/**
 * True when the grid is rectangular. Exported as the invariant test for
 * the art: a ragged grid is exactly the bug that produced the sheared
 * mark, so a future edit that breaks this fails a test instead of
 * shipping.
 */
export function isRectangular(rows: readonly string[] = TREE_HERO): boolean {
  const width = rows[0]?.length ?? 0;
  return rows.every((r) => r.length === width);
}

// ─── Rendering ─────────────────────────────────────────────────────

export interface TreeArtProps {
  variant?: TreeVariant;
  /** Override the terminal-capability decision (tests, explicit callers). */
  ascii?: boolean;
  /** Dim the whole mark — used for inactive/pending presentation. */
  dim?: boolean;
}

/**
 * Render a tree variant. One <Text> per row with inline colored spans —
 * no nested boxes, so Ink cannot reflow or wrap the silhouette.
 */
export function TreeArt({ variant = "hero", ascii, dim = false }: TreeArtProps): React.ReactElement {
  const rows = TREE_ART[variant];
  const useAscii = ascii ?? !supportsUnicodeArt();
  return (
    <Box flexDirection="column">
      {rows.map((row, i) => (
        <Text key={i} dimColor={dim}>
          {treeSegments(row, useAscii).map((seg, j) =>
            seg.color
              ? <Text key={j} color={seg.color} backgroundColor={seg.background ?? undefined}>{seg.text}</Text>
              : <Text key={j}>{seg.text}</Text>,
          )}
        </Text>
      ))}
    </Box>
  );
}

// ─── Brand lockup ──────────────────────────────────────────────────

export interface TreeLockupProps {
  /** Show the "AI DEVELOPMENT OS" tagline (wide/standard only). */
  showTagline?: boolean;
  variant?: "mark" | "nano";
  ascii?: boolean;
}

/**
 * The identity lockup: tree + "LiTT" wordmark (+ tagline). The tree keeps
 * its own colors; the wordmark stays purple so the two never compete.
 */
export function TreeLockup({ showTagline = true, variant = "mark", ascii }: TreeLockupProps): React.ReactElement {
  return (
    <Box flexDirection="row">
      <TreeArt variant={variant} ascii={ascii} />
      <Box flexDirection="column" marginLeft={1}>
        <Text bold color={COLORS.brand}>LiTT</Text>
        {showTagline && <Text color={COLORS.lime}>AI DEVELOPMENT OS</Text>}
      </Box>
    </Box>
  );
}
