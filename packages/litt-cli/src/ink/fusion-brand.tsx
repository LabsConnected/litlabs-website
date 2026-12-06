/**
 * fusion-brand — the LiTT Fusion wordmark and signature activity diamond.
 *
 * Replaces the pixel-art Tree mark (litt-tree.tsx) in the shell header.
 * The wordmark is authored ASCII, painted with true-color ANSI:
 *
 *   '▄' '█'      letterforms   electric purple gradient (deep → brand → bright)
 *   '▪'          i-dot         neon lime (COLORS.lime)
 *   '╰' '─' '╼'  underline     purple → lime gradient
 *   '◆'          activity dial signature diamond — color/animation follows
 *                the agent state (idle/thinking/generating/executing/
 *                completed/failed)
 *   tagline      "T H I N K . B U I L D ." muted silver
 *
 * Rows are painted as per-color runs inside one <Text> per row — no
 * nested boxes — so Ink's layout math stays exact and the silhouette
 * can never shear. Every art row is the same width (FUSION_ART invariant,
 * unit-tested).
 *
 * Animation is deliberately cheap: a single 700 ms interval that runs
 * ONLY while the diamond is in an animated state (thinking/generating),
 * and it lives inside FusionLockup so idle shells burn zero timers.
 */

import React, { useEffect, useState } from "react";
import { Box, Text, useStdout } from "ink";
import { COLORS } from "./colors.js";
import { supportsUnicodeArt } from "./terminal-capability.js";
import { classifyWidth } from "./ui-primitives.js";

// ─── Art ───────────────────────────────────────────────────────────
// The approved LiTT Fusion lockup. Rows 0–3 are the wordmark + activity
// underline; row 4 is the spaced tagline. Every row is 27 columns wide
// (the tagline is centered under it with leading spaces to match).

export const FUSION_ART: readonly string[] = [
  "  ▄       ▪  ▄▄▄▄▄▄  ▄▄▄▄▄▄",
  "  █       █    █       █   ",
  "  █▄▄▄▄   █    █       █   ",
  "  ╰─────────────────────╼ ◆",
  "  T H I N K . B U I L D .  ",
];

/** Narrow-terminal lockup (< 60 cols, e.g. Termux): wordmark text +
 *  diamond + tagline, two rows instead of five. */
export const FUSION_COMPACT: readonly string[] = [
  "LiTT ◆",
  "T H I N K . B U I L D .",
];

export type FusionVariant = "full" | "compact";

// ─── Palette ───────────────────────────────────────────────────────

/** Multi-stop purple gradient for the letterforms: deep → brand → bright,
 *  sampled left-to-right across the row width. */
const LETTER_GRADIENT = [COLORS.deep, COLORS.brand, COLORS.brandBright] as const;

/** Underline gradient: brand purple → neon lime, left-to-right. */
const UNDERLINE_FROM = COLORS.brand;
const UNDERLINE_TO = COLORS.lime;

const TAGLINE_COLOR = COLORS.secondary;
const IDOT_COLOR = COLORS.lime;

// ─── Activity diamond ──────────────────────────────────────────────

export type FusionActivity =
  | "idle"
  | "thinking"
  | "generating"
  | "executing"
  | "completed"
  | "failed";

const ANIMATED_STATES: ReadonlySet<FusionActivity> = new Set(["thinking", "generating"]);

/**
 * Map the shell's real agent state onto the diamond. Kept pure and
 * exported so the mapping is unit-tested without an Ink render.
 *
 *   UNDERSTANDING/PLANNING/READING/EDITING/VERIFYING/APPROVAL → thinking
 *   RUNNING/TESTING                                          → executing
 *   isProcessing with holoState IDLE (chat streaming)        → generating
 *   COMPLETE                                                 → completed
 *   FAILED/TIMEOUT                                           → failed
 *   IDLE/CANCELLED                                           → idle
 */
export function fusionActivityFor(
  holoState: string,
  isProcessing: boolean,
): FusionActivity {
  switch (holoState) {
    case "FAILED":
    case "TIMEOUT":
      return "failed";
    case "COMPLETE":
      return "completed";
    case "RUNNING":
    case "TESTING":
      return "executing";
    case "UNDERSTANDING":
    case "PLANNING":
    case "READING":
    case "EDITING":
    case "VERIFYING":
    case "APPROVAL":
      return "thinking";
    default:
      return isProcessing ? "generating" : "idle";
  }
}

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(r: number, g: number, b: number): string {
  const c = (v: number) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0").toUpperCase();
  return `#${c(r)}${c(g)}${c(b)}`;
}

/** Linear interpolation between two #RRGGBB colors. */
export function mixHex(from: string, to: string, t: number): string {
  const a = hexToRgb(from);
  const b = hexToRgb(to);
  return rgbToHex(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);
}

/** Sample a multi-stop gradient at t ∈ [0,1]. */
function gradientAt(stops: readonly string[], t: number): string {
  const x = Math.max(0, Math.min(1, t)) * (stops.length - 1);
  const i = Math.min(Math.floor(x), stops.length - 2);
  return mixHex(stops[i], stops[i + 1], x - i);
}

/**
 * The diamond's color for a state + animation phase. Pure — the component
 * only decides WHEN to advance the phase.
 *
 *   idle       dim purple (deep)
 *   thinking   pulsing purple (brand ↔ brandBright)
 *   generating animated purple ↔ lime
 *   executing  bright lime
 *   completed  solid lime
 *   failed     amber (warning)
 */
export function fusionDiamondColor(state: FusionActivity, phase: number): string {
  switch (state) {
    case "thinking":
      return phase % 2 === 0 ? COLORS.brand : COLORS.brandBright;
    case "generating":
      return phase % 2 === 0 ? COLORS.brand : COLORS.lime;
    case "executing":
    case "completed":
      return COLORS.lime;
    case "failed":
      return COLORS.warning;
    default:
      return COLORS.deep;
  }
}

// ─── Segmentation ──────────────────────────────────────────────────

export interface FusionSegment {
  text: string;
  color: string | null;
}

const UNDERLINE_CHARS = new Set(["╰", "─", "╼"]);
const LETTER_CHARS = new Set(["▄", "█"]);

/**
 * Split one art row into colored runs. Pure and exported so the art can
 * be unit-tested without rendering Ink: joining segment text must
 * reproduce the row exactly.
 *
 * `diamondColor` paints the '◆' cell; `tagline` rows are uniformly
 * silver. `ascii` maps block glyphs to ASCII-safe characters.
 */
export function fusionSegments(
  row: string,
  opts: { ascii?: boolean; diamondColor?: string; tagline?: boolean; width?: number } = {},
): FusionSegment[] {
  const { ascii = false, diamondColor = COLORS.deep, tagline = false, width = row.length } = opts;
  const segments: FusionSegment[] = [];
  const denom = Math.max(1, width - 1);

  const push = (ch: string, color: string | null) => {
    const last = segments[segments.length - 1];
    if (last && last.color === color) last.text += ch;
    else segments.push({ text: ch, color });
  };

  let col = 0;
  for (const cell of row) {
    const t = col / denom;
    let color: string | null = null;
    if (tagline) {
      color = cell === " " ? null : TAGLINE_COLOR;
    } else if (cell === " ") {
      color = null;
    } else if (cell === "◆") {
      color = diamondColor;
    } else if (cell === "▪") {
      color = IDOT_COLOR;
    } else if (UNDERLINE_CHARS.has(cell)) {
      color = mixHex(UNDERLINE_FROM, UNDERLINE_TO, t);
    } else if (LETTER_CHARS.has(cell)) {
      color = gradientAt(LETTER_GRADIENT, t);
    } else {
      color = gradientAt(LETTER_GRADIENT, t);
    }

    const glyph = ascii ? ASCII_GLYPH[cell] ?? cell : cell;
    push(glyph, color);
    col += 1;
  }
  return segments;
}

const ASCII_GLYPH: Record<string, string> = {
  "▄": "-",
  "█": "#",
  "▪": "*",
  "╰": "+",
  "─": "-",
  "╼": ">",
  "◆": "*",
};

// ─── Rendering ─────────────────────────────────────────────────────

export interface FusionLockupProps {
  variant?: FusionVariant;
  /** Agent activity state — drives the ◆ diamond. Default: idle. */
  activity?: FusionActivity;
  /** Override the terminal-capability decision (tests, explicit callers). */
  ascii?: boolean;
  /** Override the width classification (tests). */
  narrow?: boolean;
}

const ANIMATION_MS = 700;

/**
 * The identity lockup: Fusion wordmark + tagline + signature diamond.
 * The diamond animates only while `activity` is thinking/generating —
 * the interval is torn down the moment the state settles.
 */
export function FusionLockup({
  variant,
  activity = "idle",
  ascii,
  narrow,
}: FusionLockupProps): React.ReactElement {
  const { stdout } = useStdout();
  const columns = stdout?.columns ?? 80;
  const useNarrow = narrow ?? classifyWidth(columns) === "narrow";
  const useVariant: FusionVariant = variant ?? (useNarrow ? "compact" : "full");
  const useAscii = ascii ?? !supportsUnicodeArt();

  const animated = ANIMATED_STATES.has(activity);
  const [phase, setPhase] = useState(0);
  useEffect(() => {
    if (!animated) {
      setPhase(0);
      return;
    }
    const id = setInterval(() => setPhase((p) => p + 1), ANIMATION_MS);
    return () => clearInterval(id);
  }, [animated]);

  const diamondColor = fusionDiamondColor(activity, phase);
  const rows = useVariant === "compact" ? FUSION_COMPACT : FUSION_ART;
  const artWidth = rows[0]?.length ?? 0;

  return (
    <Box flexDirection="column" flexShrink={0}>
      {rows.map((row, i) => {
        const isTagline = useVariant === "full" ? i === FUSION_ART.length - 1 : i === 1;
        const segments = fusionSegments(row, {
          ascii: useAscii,
          diamondColor,
          tagline: isTagline,
          width: artWidth,
        });
        return (
          <Text key={i} bold={!isTagline}>
            {segments.map((seg, j) =>
              seg.color
                ? <Text key={j} color={seg.color}>{seg.text}</Text>
                : <Text key={j}>{seg.text}</Text>,
            )}
          </Text>
        );
      })}
    </Box>
  );
}
