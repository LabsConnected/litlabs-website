/**
 * Design intent stated in the user's own brief (Larry, 2026-12-18).
 *
 * The approval-plan defect: a brief saying "Dark design with green
 * accents" produced a plan with theme "ocean" / accentHue 210 on two
 * live runs (Dec 17 and Dec 18), because the deterministic plan
 * generator mapped any dog/groom ask to ocean and never read the
 * brief's design words at all. This parser is the one place that
 * reads them: explicit dark/light wording and explicit color words
 * in the brief determine the plan's theme and accent hue. When the
 * brief states no design, it returns {} and callers keep their
 * existing defaults untouched.
 */

export interface BriefDesign {
  /** Theme the brief's design words point to, when they name one. */
  theme?: "dark" | "light" | "forest" | "ocean" | "warm";
  /** Accent hue (0-360) for the brief's explicit accent color. */
  accentHue?: number;
}

/** Color words a customer actually types, mapped to HSL hues. */
const COLOR_HUES: ReadonlyArray<readonly [string, number]> = [
  ["green", 150],
  ["emerald", 155],
  ["mint", 160],
  ["teal", 175],
  ["turquoise", 182],
  ["lime", 95],
  ["blue", 210],
  ["navy", 222],
  ["red", 0],
  ["burgundy", 345],
  ["maroon", 348],
  ["coral", 12],
  ["orange", 28],
  ["amber", 42],
  ["gold", 45],
  ["yellow", 52],
  ["pink", 330],
  ["magenta", 300],
  ["purple", 272],
  ["violet", 262],
  ["lavender", 255],
  ["brown", 25],
];

const COLOR_WORDS = COLOR_HUES.map(([word]) => word).join("|");
const DESIGN_CUE = "(?:accents?|colou?rs?|palette|theme|design|background|tones?|shades?)";

function hueOf(word: string): number | undefined {
  return COLOR_HUES.find(([w]) => w === word)?.[1];
}

function briefAccentHue(lowered: string): number | undefined {
  // Prefer a color named as part of the design ("green accents",
  // "accent color: teal", "dark blue design") over a color that
  // merely appears somewhere in the brief (a breed, a product).
  const designFirst =
    lowered.match(new RegExp(`\\b(${COLOR_WORDS})\\b[^.]{0,24}?\\b${DESIGN_CUE}\\b`)) ??
    lowered.match(new RegExp(`\\b${DESIGN_CUE}\\b[^.]{0,40}?\\b(${COLOR_WORDS})\\b`));
  if (designFirst) return hueOf(designFirst[1]);
  const any = lowered.match(new RegExp(`\\b(${COLOR_WORDS})\\b`));
  return any ? hueOf(any[1]) : undefined;
}

/**
 * Read the design the brief itself states. Dark/light wording wins
 * the theme; a green-family color with no dark/light wording points
 * at the forest theme and a blue-family color at ocean (the same
 * families the plan generator already defaults into). Any other
 * explicit color sets the accent hue and leaves the theme to the
 * caller's default.
 */
export function designFromBrief(text: string): BriefDesign {
  if (!text) return {};
  const lowered = text.toLowerCase();
  let accentHue = briefAccentHue(lowered);
  let theme: BriefDesign["theme"];
  // Explicit theme words outrank accent-color families (PR #1366
  // round 1: "warm theme with blue accents" returned ocean because
  // the blue hue set the theme before the warm check ran). The
  // accent color still adjusts the hue; it only chooses the theme
  // family when the brief states no theme of its own. An explicit
  // cool/ocean/forest theme likewise outranks warm wording.
  if (/\bdark\b/.test(lowered)) theme = "dark";
  else if (/\blight\b/.test(lowered)) theme = "light";
  else if (/\b(ocean|cool|coastal|nautical)\b/.test(lowered)) theme = "ocean";
  else if (/\b(forest|woodland)\b/.test(lowered)) theme = "forest";
  else if (/\b(warm|cozy|cosy)\b/.test(lowered)) {
    theme = "warm";
    if (accentHue === undefined) accentHue = 35;
  }
  else if (accentHue !== undefined && accentHue >= 130 && accentHue <= 190) theme = "forest";
  else if (accentHue !== undefined && accentHue >= 195 && accentHue <= 230) theme = "ocean";
  const out: BriefDesign = {};
  if (theme) out.theme = theme;
  if (accentHue !== undefined) out.accentHue = accentHue;
  return out;
}
