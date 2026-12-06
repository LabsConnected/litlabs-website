/**
 * Design contract — the shared component design rules (Design
 * Intelligence Tranche 1, Priority 3).
 *
 * Root cause named by the 2026-11-29 audit: the generation path has
 * no token/component contract, so the model free-hands spacing, type
 * sizes, radii and shadows per run and output regresses to a generic
 * median. The contract has two halves that must agree by construction:
 * - GENERATION: `buildDesignContractPromptBlock()` states the rules
 *   the model builds against (also carried by the persisted design
 *   spec's prompt block).
 * - ENFORCEMENT: `checkDesignContract()` judges the written page
 *   against the same numbers, mirroring site-quality.ts's shape
 *   (applies / violations / failure message) so it plugs into the
 *   agent loop exactly where the other read-back judges sit.
 *
 * The rules are the machine-checkable "polish killers" from the
 * EFFECTS-AND-LOOKS research: spacing rhythm (4pt scale), type-scale
 * drift, radius/shadow anarchy, font-family count. Thresholds are set
 * generously — the judge fires on anarchy, not on a rich-but-orderly
 * page. Only full pages are judged (same evidence rule as the other
 * static judges).
 */

import { NAV_PATTERNS, type NavPatternId } from "@/lib/design-spec";
import type { StructuredDiagnostic } from "./diagnostic-parser";

export { NAV_PATTERNS };
export type { NavPatternId };

// ─── The contract numbers ────────────────────────────────────────────

/** Spacing is on-scale when it is a multiple of this many px. */
export const SPACING_STEP_PX = 4;
/** Hairlines at or below this size are exempt from the spacing rule. */
export const SPACING_EXEMPT_PX = 2;
/** Distinct off-scale spacing values tolerated before it is anarchy. */
export const MAX_OFF_SCALE_SPACING_VALUES = 2;
/** Distinct font sizes tolerated (the house scale has 11 steps). */
export const MAX_DISTINCT_FONT_SIZES = 8;
/** Distinct non-zero border-radius choices tolerated. */
export const MAX_DISTINCT_RADII = 3;
/** Distinct box-shadow choices tolerated (excluding `none`). */
export const MAX_DISTINCT_SHADOWS = 3;
/** Distinct font families tolerated (heading + body). */
export const MAX_FONT_FAMILIES = 2;

/** The house type scale (Tailwind's steps, px). */
export const TYPE_SCALE_PX = [12, 14, 16, 18, 20, 24, 30, 36, 48, 60, 72, 96] as const;

const TAILWIND_TEXT_PX: Record<string, number> = {
  xs: 12, sm: 14, base: 16, lg: 18, xl: 20, "2xl": 24, "3xl": 30,
  "4xl": 36, "5xl": 48, "6xl": 60, "7xl": 72, "8xl": 96, "9xl": 128,
};
/** Prompt text stating the contract (generation half). */
export function buildDesignContractPromptBlock(navPattern?: NavPatternId): string {
  const lines = [
    "## Design contract (shared component rules — follow exactly)",
    "",
    `- Spacing: use ONLY multiples of ${SPACING_STEP_PX}px for margins, padding and gaps (4, 8, 12, 16, 24, 32, 48, 64…). No off-scale values like 13px or 22px.`,
    `- Type scale: pick font sizes ONLY from the shared scale (${TYPE_SCALE_PX.join(", ")}px). Do not invent in-between sizes.`,
    `- Corners: at most ${MAX_DISTINCT_RADII} distinct border-radius values on the page (e.g. 8px cards, 16px panels, 999px pills).`,
    `- Shadows: at most ${MAX_DISTINCT_SHADOWS} distinct box-shadow styles on the page. Related elements share one shadow.`,
    `- Fonts: at most ${MAX_FONT_FAMILIES} font families (one heading, one body).`,
    "- Images inside one gallery or grid share one aspect ratio and one corner radius — no mixed shapes.",
    "- Buttons of the same kind look identical everywhere: same radius, padding, colors and hover state.",
  ];
  if (navPattern) {
    const pattern = NAV_PATTERNS[navPattern];
    lines.push("", `Navigation pattern for this project: ${pattern.label} (${pattern.id}).`);
    for (const req of pattern.requirements) lines.push(`- ${req}`);
  }
  return lines.join("\n");
}

// ─── Extraction ──────────────────────────────────────────────────────

interface ExtractedDesign {
  radii: Set<string>;
  shadows: Set<string>;
  fontSizesPx: Set<number>;
  fontFamilies: Set<string>;
  offScaleSpacingPx: Set<number>;
}

function pxValue(token: string): number | null {
  const m = /^(-?\d+(?:\.\d+)?)(px|rem|em)$/.exec(token.trim());
  if (!m) return null;
  const n = parseFloat(m[1]);
  return m[2] === "px" ? n : n * 16;
}

function noteSpacing(rawValue: string, out: Set<number>): void {
  for (const token of rawValue.split(/\s+/)) {
    const px = pxValue(token);
    if (px === null) continue;
    const abs = Math.abs(px);
    if (abs <= SPACING_EXEMPT_PX) continue;
    if (Math.round(abs) % SPACING_STEP_PX !== 0) out.add(Math.round(abs * 10) / 10);
  }
}

function noteRadius(rawValue: string, out: Set<string>): void {
  for (const token of rawValue.split(/[\s/]+/)) {
    if (token === "0" || token === "0px") continue;
    const px = pxValue(token);
    if (px !== null) {
      if (px > 0) out.add(`${Math.round(px)}px`);
      continue;
    }
    if (/^\d+(?:\.\d+)?%$/.test(token)) out.add(token);
  }
}

function extractFromCss(css: string, out: ExtractedDesign): void {
  const declRe = /([a-z-]+)\s*:\s*([^;{}]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(css)) !== null) {
    const prop = m[1].toLowerCase();
    const value = m[2].trim();
    if (prop === "border-radius") noteRadius(value, out.radii);
    else if (prop === "box-shadow") {
      const norm = value.toLowerCase().replace(/\s+/g, " ");
      if (norm !== "none") out.shadows.add(norm);
    } else if (prop === "font-size") {
      const px = pxValue(value);
      if (px !== null && px > 0) out.fontSizesPx.add(Math.round(px));
    } else if (prop === "font-family") {
      const first = value.split(",")[0]?.trim().replace(/^["']|["']$/g, "").toLowerCase();
      if (first) out.fontFamilies.add(first);
    } else if (
      prop === "margin" || prop.startsWith("margin-") ||
      prop === "padding" || prop.startsWith("padding-") ||
      prop === "gap" || prop === "row-gap" || prop === "column-gap"
    ) {
      noteSpacing(value, out.offScaleSpacingPx);
    }
  }
}

function extractFromClasses(classAttr: string, out: ExtractedDesign): void {
  for (const token of classAttr.split(/\s+/)) {
    // Strip responsive/state variants (md:, hover:) — the base utility counts.
    const base = token.split(":").pop() ?? token;
    let m: RegExpExecArray | null;
    if ((m = /^rounded(?:-(sm|md|lg|xl|2xl|3xl|full))?$/.exec(base))) {
      out.radii.add(m[1] ?? "base");
    } else if ((m = /^rounded-\[(.+)\]$/.exec(base))) {
      noteRadius(m[1], out.radii);
    } else if ((m = /^shadow(?:-(sm|md|lg|xl|2xl|inner))?$/.exec(base))) {
      out.shadows.add(m[1] ?? "base");
    } else if ((m = /^shadow-\[(.+)\]$/.exec(base))) {
      out.shadows.add(m[1].toLowerCase());
    } else if ((m = /^text-(xs|sm|base|lg|xl|2xl|3xl|4xl|5xl|6xl|7xl|8xl|9xl)$/.exec(base))) {
      out.fontSizesPx.add(TAILWIND_TEXT_PX[m[1]]);
    } else if ((m = /^text-\[(\d+(?:\.\d+)?)px\]$/.exec(base))) {
      out.fontSizesPx.add(Math.round(parseFloat(m[1])));
    } else if ((m = /^font-(sans|serif|mono)$/.exec(base))) {
      out.fontFamilies.add(m[1]);
    } else if ((m = /^[mp][trblxyse]?-\[(.+)\]$/.exec(base)) || (m = /^gap-\[(.+)\]$/.exec(base))) {
      noteSpacing(m[1], out.offScaleSpacingPx);
    }
    // font-<weight> utilities (font-bold…) are weights, not families —
    // the family regex above only matches sans/serif/mono, so they are
    // ignored by construction.
  }
}

export function extractDesignTokens(html: string): ExtractedDesign {
  const out: ExtractedDesign = {
    radii: new Set(),
    shadows: new Set(),
    fontSizesPx: new Set(),
    fontFamilies: new Set(),
    offScaleSpacingPx: new Set(),
  };
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    extractFromCss(m[1], out);
  }
  for (const m of html.matchAll(/\bstyle\s*=\s*"([^"]*)"/gi)) {
    extractFromCss(m[1], out);
  }
  for (const m of html.matchAll(/\bclass\s*=\s*"([^"]*)"/gi)) {
    extractFromClasses(m[1], out);
  }
  return out;
}

// ─── The judge ───────────────────────────────────────────────────────

export type DesignContractViolationKind =
  | "radius-anarchy"
  | "shadow-anarchy"
  | "type-scale-drift"
  | "spacing-off-scale"
  | "font-family-anarchy";

export interface DesignContractViolation {
  path: string;
  kind: DesignContractViolationKind;
  detail: string;
}

export function findDesignContractViolations(html: string): Array<Omit<DesignContractViolation, "path">> {
  const tokens = extractDesignTokens(html);
  const violations: Array<Omit<DesignContractViolation, "path">> = [];

  if (tokens.radii.size > MAX_DISTINCT_RADII) {
    violations.push({
      kind: "radius-anarchy",
      detail: `the page uses ${tokens.radii.size} different corner radii (${[...tokens.radii].slice(0, 8).join(", ")}) — related elements stop looking related; the contract allows at most ${MAX_DISTINCT_RADII}`,
    });
  }
  if (tokens.shadows.size > MAX_DISTINCT_SHADOWS) {
    violations.push({
      kind: "shadow-anarchy",
      detail: `the page uses ${tokens.shadows.size} different box shadows — pick at most ${MAX_DISTINCT_SHADOWS} and share them across related elements`,
    });
  }
  if (tokens.fontSizesPx.size > MAX_DISTINCT_FONT_SIZES) {
    violations.push({
      kind: "type-scale-drift",
      detail: `the page uses ${tokens.fontSizesPx.size} different font sizes (${[...tokens.fontSizesPx].sort((a, b) => a - b).join(", ")}px) — the shared type scale allows at most ${MAX_DISTINCT_FONT_SIZES} steps per page`,
    });
  }
  if (tokens.offScaleSpacingPx.size > MAX_OFF_SCALE_SPACING_VALUES) {
    violations.push({
      kind: "spacing-off-scale",
      detail: `spacing values off the ${SPACING_STEP_PX}px scale: ${[...tokens.offScaleSpacingPx].sort((a, b) => a - b).join(", ")}px — margins, padding and gaps must be multiples of ${SPACING_STEP_PX}`,
    });
  }
  if (tokens.fontFamilies.size > MAX_FONT_FAMILIES) {
    violations.push({
      kind: "font-family-anarchy",
      detail: `the page loads ${tokens.fontFamilies.size} font families (${[...tokens.fontFamilies].join(", ")}) — the contract allows one heading family and one body family`,
    });
  }
  return violations;
}

export interface DesignContractCheck {
  applies: boolean;
  violations: DesignContractViolation[];
  checkedFiles: string[];
}

const MAX_CHECKED_FILES = 8;
const MIN_VISIBLE_TEXT_CHARS = 200;

function visibleText(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isFullPage(html: string): boolean {
  if (!/<html\b/i.test(html) || !/<body\b/i.test(html)) return false;
  return visibleText(html).length >= MIN_VISIBLE_TEXT_CHARS;
}

function isHtmlFilePath(path: string): boolean {
  return /\.html?$/i.test(path.trim());
}

/**
 * Read back the run's mutated HTML files and judge each full page
 * against the design contract. Same evidence rules as the sibling
 * judges: unreadable files are skipped; a truncated candidate set
 * makes a clean result "unknown" rather than proven.
 */
export async function checkDesignContract(opts: {
  candidatePaths: ReadonlyArray<string>;
  readFile: (path: string) => Promise<{ content: string }>;
}): Promise<DesignContractCheck> {
  const allCandidates = [
    ...new Set(
      opts.candidatePaths
        .map((p) => p.replace(/\\/g, "/").replace(/^\/+/, ""))
        .filter((p) => p.length > 0 && isHtmlFilePath(p)),
    ),
  ];
  if (allCandidates.length === 0) {
    return { applies: false, violations: [], checkedFiles: [] };
  }
  const truncated = allCandidates.length > MAX_CHECKED_FILES;
  const candidates = allCandidates.slice(0, MAX_CHECKED_FILES);

  const checkedFiles: string[] = [];
  const violations: DesignContractViolation[] = [];
  for (const path of candidates) {
    try {
      const { content } = await opts.readFile(path);
      if (typeof content !== "string") continue;
      if (!isFullPage(content)) continue;
      checkedFiles.push(path);
      for (const v of findDesignContractViolations(content)) {
        violations.push({ path, ...v });
      }
    } catch {
      // Not readable — not checked. Other candidates may still answer.
    }
  }

  return {
    applies: checkedFiles.length > 0 && (violations.length > 0 || !truncated),
    violations,
    checkedFiles,
  };
}

/**
 * FR-072 — the customer-facing words for each contract violation kind.
 *
 * The judge's `detail` strings are engineer diagnostics (radii counts,
 * the contract's numeric limits) and stay in the run record via
 * `designContractDiagnostics`; the customer hears what the problem
 * means for their page, in plain words, with no contract internals.
 */
const PLAIN_DESIGN_CONTRACT_ISSUES: Record<DesignContractViolationKind, string> = {
  "radius-anarchy":
    "the corners use too many different roundings, so parts of the page that should look related don't",
  "shadow-anarchy":
    "the page uses too many different shadows, so it looks patchy instead of designed",
  "type-scale-drift":
    "the page uses too many different text sizes, so it reads unevenly",
  "spacing-off-scale":
    "some of the spacing falls between the standard steps, so the layout looks slightly off",
  "font-family-anarchy":
    "the page loads too many different fonts, so it doesn't read as one design",
};

/**
 * The honest user-facing sentence for a build that broke the contract.
 *
 * FR-072: the write LANDED — these judges only run over files already
 * written — so the sentence says so: the change is in the page, the
 * page stays in the project exactly as written, and only the design
 * check failed. It never claims the build may not have landed and
 * never asks the customer to "try again" as if nothing happened. The
 * wording is a past-tense record of this run, so when the run's
 * failure reason is re-attached on later loads it still reads as
 * history, not as a current failure.
 */
export function designContractFailureMessage(violations: DesignContractViolation[]): string {
  const first = violations[0];
  if (!first) {
    return (
      "The page was written with your change in it, but it didn't pass the design checks. " +
      "The page stays in your project exactly as written — ask me to fix the design consistency and I'll put it right."
    );
  }
  const more =
    violations.length > 1 ? ` There are ${violations.length} design problems in total.` : "";
  return (
    `The page was written with your change in it, but it didn't pass the design checks — ` +
    `in ${first.path}, ${PLAIN_DESIGN_CONTRACT_ISSUES[first.kind]}.${more} ` +
    `The page stays in your project exactly as written — ask me to fix the design consistency and I'll put it right.`
  );
}

/**
 * The judge's raw output for the run record (FR-072): the detailed
 * violations ride the run's build_result event into the durable
 * action-events record, so the diagnosis survives even though the
 * customer-facing message above speaks plainly.
 */
export function designContractDiagnostics(
  violations: DesignContractViolation[],
): StructuredDiagnostic[] {
  return violations.map((v) => ({
    file: v.path,
    severity: "error",
    message: v.detail,
    source: "design-contract",
  }));
}
