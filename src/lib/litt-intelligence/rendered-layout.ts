/**
 * Rendered-layout verification — ACC-08 Defect 2b (static judge).
 *
 * Acceptance Run 1 on ba16d435 shipped a generated site that rendered
 * in a ~230px centred column at desktop width — hero clipped, cards
 * overlapping — while looking correct at phone width. No stage judged
 * layout at all: the seven project checks are workspace commands and
 * the contrast verifier judges declared colors only.
 *
 * This module mirrors text-contrast.ts's shape (applies / violations /
 * unverifiableFiles + failure-message and repair-prompt builders) so
 * it plugs into the agent loop exactly where contrast does.
 *
 * HOSTING STATE: the full judge renders the page in headless Chromium
 * at 1440×900 and 390×844 and measures the laid-out boxes (content
 * width ratio, sibling overlap, overflow, clipping). No Chromium is
 * hosted in the production shell image or verified on the terminal
 * server yet, so that gate is designed but NOT wired — it lands when
 * the renderer-hosting decision is made (terminal-server exec channel
 * vs a pinned Chromium in the shell image).
 *
 * What ships now is the static heuristic the scope calls for: it
 * flags the exact failure shape from source — a page-level wrapper
 * whose declared max-width caps the page under ~40rem, or whose fixed
 * width is under ~600px. It judges only POSITIVE evidence (a declared
 * absolute cap on the wrapper chain that holds the page's content);
 * absence of a resolvable declaration is never a violation (F9's
 * rule), and section-level cards with narrow caps are not the page
 * collapsing, so they are not flagged.
 *
 * A second judge lives at the bottom of this module (Design
 * Intelligence item 1, 2026-11-27): the header/nav judge, checking
 * the page's top bar against Larry's whole-page looks standard —
 * one row, even link spacing, exactly one primary CTA in the logo's
 * green family, readable links, and a phone-width collapse to a
 * menu button. It shares this module's static machinery and the
 * same positive-evidence discipline.
 */

import { parse } from "parse5";
import { contrastRatio, parseCssColor } from "./text-contrast";
import type { StructuredDiagnostic } from "./diagnostic-parser";
import type { NavPatternId } from "@/lib/design-spec";

// ─── Public shapes ───────────────────────────────────────────────────

export interface LayoutViolation {
  /** Workspace-relative path of the HTML file. */
  path: string;
  /** Element descriptor, e.g. `div.page-wrap` or `main#content`. */
  element: string;
  /** The CSS property carrying the cap: "max-width" or "width". */
  property: "max-width" | "width";
  /** The declared value as written, e.g. "24rem" or "480px". */
  declared: string;
  /** The declared value converted to CSS pixels. */
  declaredPx: number;
  /** The minimum a page-level container may cap at, in CSS pixels. */
  thresholdPx: number;
}

export interface RenderedLayoutCheck {
  /** True when at least one mutated HTML file could be read back and
   *  the evidence is complete (same rule as the contrast check: a
   *  candidate set truncated by the read-back cap with no violation
   *  found is unknown, not clean). */
  applies: boolean;
  /** Proven desktop-collapse shapes found in the checked files. */
  violations: LayoutViolation[];
  /** Files actually read and checked. */
  checkedFiles: string[];
  /** Reserved for the headless-render gate: files whose layout only
   *  exists after runtime compilation and cannot be judged from
   *  source. The static judge never produces unverifiable files — it
   *  either proves a declared cap or stays silent. */
  unverifiableFiles: string[];
}

/** A page-level max-width below this (40rem) is a phone-width cap on
 *  the whole page — the Run 1 collapse shape. */
export const LAYOUT_MAX_WIDTH_FLOOR_PX = 640;
/** A page-level fixed width below this is a fixed narrow column. */
export const LAYOUT_FIXED_WIDTH_FLOOR_PX = 600;

const MAX_CHECKED_FILES = 8;

// ─── parse5 tree helpers ─────────────────────────────────────────────

interface P5Node {
  nodeName: string;
  tagName?: string;
  attrs?: Array<{ name: string; value: string }>;
  childNodes?: P5Node[];
  value?: string;
  parentNode?: P5Node;
}

const NON_RENDERED_TAGS = new Set(["script", "style", "template", "noscript"]);

function attr(node: P5Node, name: string): string | null {
  const found = node.attrs?.find((a) => a.name === name);
  return found ? found.value : null;
}

function elementChildren(node: P5Node): P5Node[] {
  return (node.childNodes ?? []).filter((c) => typeof c.tagName === "string");
}

function findFirst(node: P5Node, tagName: string): P5Node | null {
  if (node.tagName === tagName) return node;
  for (const child of node.childNodes ?? []) {
    const found = findFirst(child, tagName);
    if (found) return found;
  }
  return null;
}

function collectText(node: P5Node, into: string[]): void {
  if (node.tagName && NON_RENDERED_TAGS.has(node.tagName)) return;
  if (node.nodeName === "#text") {
    into.push(node.value ?? "");
    return;
  }
  for (const child of node.childNodes ?? []) collectText(child, into);
}

function textLength(node: P5Node, cache: Map<P5Node, number>): number {
  const cached = cache.get(node);
  if (cached !== undefined) return cached;
  const parts: string[] = [];
  collectText(node, parts);
  const length = parts.join(" ").replace(/\s+/g, " ").trim().length;
  cache.set(node, length);
  return length;
}

function describeElement(node: P5Node): string {
  const tag = node.tagName ?? "element";
  const id = attr(node, "id");
  const classes = (attr(node, "class") ?? "").split(/\s+/).filter(Boolean).slice(0, 2);
  return `${tag}${id ? `#${id}` : ""}${classes.length > 0 ? `.${classes.join(".")}` : ""}`;
}

/**
 * The wrapper chain that holds the page: starting at <body>, descend
 * into the single element child carrying ≥80% of the current node's
 * text, repeatedly. Every element on this chain wraps substantially
 * the whole page, so a narrow cap on any of them collapses the page.
 * A narrow cap on anything OFF this chain (a card, a sidebar, a form)
 * is a section-level choice, not the collapse shape.
 */
function pageLevelChain(body: P5Node, cache: Map<P5Node, number>): P5Node[] {
  const chain: P5Node[] = [body];
  let current = body;
  for (let depth = 0; depth < 12; depth++) {
    const total = textLength(current, cache);
    if (total === 0) break;
    const dominant = elementChildren(current).find(
      (child) => !NON_RENDERED_TAGS.has(child.tagName ?? "") && textLength(child, cache) / total >= 0.8,
    );
    if (!dominant) break;
    chain.push(dominant);
    current = dominant;
  }
  return chain;
}

// ─── Declared-length resolution ──────────────────────────────────────

/** An absolute CSS length in px, or null when the value is relative
 *  (%, vw, auto…), unparseable, or carries no absolute component.
 *  For functional values (min/clamp) the largest absolute component
 *  is the operative desktop size/ceiling. */
function absoluteLengthPx(raw: string): number | null {
  const value = raw.trim().toLowerCase().replace(/\s*!important\s*$/, "");
  if (value === "0") return 0;
  const direct = /^(-?\d*\.?\d+)(px|rem|em)$/.exec(value);
  if (direct) {
    const amount = Number.parseFloat(direct[1]);
    return direct[2] === "px" ? amount : amount * 16;
  }
  if (value.includes("(")) {
    const parts = [...value.matchAll(/(-?\d*\.?\d+)(px|rem|em)\b/g)].map((m) =>
      m[2] === "px" ? Number.parseFloat(m[1]) : Number.parseFloat(m[1]) * 16,
    );
    return parts.length > 0 ? Math.max(...parts) : null;
  }
  return null;
}

// ─── Author stylesheet rules ─────────────────────────────────────────

interface CssRule {
  selectors: string[];
  declarations: Map<string, string>;
  order: number;
}

function parseDeclarations(body: string): Map<string, string> {
  const declarations = new Map<string, string>();
  for (const part of body.split(";")) {
    const colon = part.indexOf(":");
    if (colon < 0) continue;
    const property = part.slice(0, colon).trim().toLowerCase();
    const value = part.slice(colon + 1).trim();
    if (property && value) declarations.set(property, value);
  }
  return declarations;
}

/** Whether a media query can apply at desktop width. Phone-targeted
 *  queries (any max-width constraint) never describe the desktop
 *  layout, so their rules are excluded — a narrow cap inside a phone
 *  media query is correct behavior, not the collapse shape. */
function mediaAppliesAtDesktop(query: string): boolean {
  return !/max-width/i.test(query);
}

function extractRules(css: string, into: CssRule[], orderStart: number): number {
  let order = orderStart;
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("{", i);
    if (open < 0) break;
    const prelude = text.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < text.length && depth > 0) {
      if (text[j] === "{") depth++;
      else if (text[j] === "}") depth--;
      j++;
    }
    const body = text.slice(open + 1, j - 1);
    i = j;
    if (!prelude) continue;
    const lower = prelude.toLowerCase();
    if (lower.startsWith("@media")) {
      if (mediaAppliesAtDesktop(prelude.slice(6))) order = extractRules(body, into, order);
    } else if (lower.startsWith("@layer")) {
      order = extractRules(body, into, order);
    } else if (lower.startsWith("@")) {
      // @theme, @keyframes, @font-face… carry no element selectors.
      continue;
    } else {
      into.push({
        selectors: prelude.split(",").map((s) => s.trim()).filter(Boolean),
        declarations: parseDeclarations(body),
        order: order++,
      });
    }
  }
  return order;
}

interface Compound {
  tag?: string;
  id?: string;
  classes: string[];
}

function parseCompound(raw: string): Compound | null {
  const match = /^([a-zA-Z][\w-]*)?((?:[.#][\w-]+)*)$/.exec(raw);
  if (!match) return null;
  const compound: Compound = { tag: match[1]?.toLowerCase(), classes: [] };
  for (const token of match[2]?.match(/[.#][\w-]+/g) ?? []) {
    if (token.startsWith("#")) compound.id = token.slice(1);
    else compound.classes.push(token.slice(1));
  }
  return compound;
}

interface SelectorPart {
  compound: Compound;
  /** Combinator joining this part to the previous one. */
  combinator: "descendant" | "child";
}

function parseSelector(selector: string): SelectorPart[] | null {
  if (/[:[*+~]/.test(selector)) return null; // pseudo/attribute/sibling — not statically matched
  const tokens = selector.replace(/>/g, " > ").split(/\s+/).filter(Boolean);
  const parts: SelectorPart[] = [];
  let combinator: "descendant" | "child" = "descendant";
  for (const token of tokens) {
    if (token === ">") {
      combinator = "child";
      continue;
    }
    const compound = parseCompound(token);
    if (!compound) return null;
    parts.push({ compound, combinator });
    combinator = "descendant";
  }
  return parts.length > 0 ? parts : null;
}

function compoundMatches(node: P5Node, compound: Compound): boolean {
  if (compound.tag && node.tagName !== compound.tag) return false;
  if (compound.id && attr(node, "id") !== compound.id) return false;
  if (compound.classes.length > 0) {
    const present = new Set((attr(node, "class") ?? "").split(/\s+/).filter(Boolean));
    if (!compound.classes.every((c) => present.has(c))) return false;
  }
  return true;
}

function selectorMatches(node: P5Node, parts: SelectorPart[]): boolean {
  let index = parts.length - 1;
  if (!compoundMatches(node, parts[index].compound)) return false;
  let current: P5Node | undefined = node;
  while (index > 0) {
    const combinator = parts[index].combinator;
    index--;
    if (combinator === "child") {
      current = current.parentNode;
      if (!current || !current.tagName || !compoundMatches(current, parts[index].compound)) return false;
    } else {
      let ancestor: P5Node | undefined = current.parentNode;
      let found: P5Node | undefined;
      while (ancestor) {
        if (ancestor.tagName && compoundMatches(ancestor, parts[index].compound)) {
          found = ancestor;
          break;
        }
        ancestor = ancestor.parentNode;
      }
      if (!found) return false;
      current = found;
    }
  }
  return true;
}

function specificity(parts: SelectorPart[]): [number, number, number] {
  let ids = 0;
  let classes = 0;
  let tags = 0;
  for (const part of parts) {
    if (part.compound.id) ids++;
    classes += part.compound.classes.length;
    if (part.compound.tag) tags++;
  }
  return [ids, classes, tags];
}

/** The winning declared value for one property on one element from
 *  the author stylesheet, by (specificity, source order). */
function stylesheetValue(node: P5Node, rules: CssRule[], property: string): string | null {
  let best: { value: string; spec: [number, number, number]; order: number } | null = null;
  for (const rule of rules) {
    const value = rule.declarations.get(property);
    if (value === undefined) continue;
    for (const selector of rule.selectors) {
      const parts = parseSelector(selector);
      if (!parts || !selectorMatches(node, parts)) continue;
      const spec = specificity(parts);
      if (
        !best ||
        spec[0] > best.spec[0] ||
        (spec[0] === best.spec[0] && spec[1] > best.spec[1]) ||
        (spec[0] === best.spec[0] && spec[1] === best.spec[1] && spec[2] > best.spec[2]) ||
        (spec[0] === best.spec[0] && spec[1] === best.spec[1] && spec[2] === best.spec[2] && rule.order > best.order)
      ) {
        best = { value, spec, order: rule.order };
      }
    }
  }
  return best?.value ?? null;
}

// ─── Tailwind utility resolution ─────────────────────────────────────

const TAILWIND_MAX_W_SCALE: Record<string, number> = {
  "0": 0,
  xs: 320,
  sm: 384,
  md: 448,
  lg: 512,
  xl: 576,
  "2xl": 672,
  "3xl": 768,
  "4xl": 896,
  "5xl": 1024,
  "6xl": 1152,
  "7xl": 1280,
};

const BREAKPOINT_RANK: Record<string, number> = { sm: 1, md: 2, lg: 3, xl: 4, "2xl": 5 };

/**
 * The desktop-effective absolute length a Tailwind utility channel
 * declares for one property, or null when the channel declares
 * nothing absolute (relative values, an explicit no-cap, or no token
 * at all). Min-width variants cascade upward, so the token with the
 * largest breakpoint rank is the one in force at desktop width;
 * state variants (hover, dark…) do not describe the resting layout
 * and are ignored.
 */
function tailwindValue(node: P5Node, property: "max-width" | "width"): number | null {
  const prefix = property === "max-width" ? "max-w-" : "w-";
  const tokens = (attr(node, "class") ?? "").split(/\s+/).filter(Boolean);
  let winner: { rank: number; px: number | null } | null = null;
  for (const token of tokens) {
    const segments = token.split(":");
    const utility = segments[segments.length - 1];
    if (!utility.startsWith(prefix)) continue;
    const variants = segments.slice(0, -1);
    if (variants.some((v) => !(v in BREAKPOINT_RANK))) continue;
    const rank = variants.reduce((max, v) => Math.max(max, BREAKPOINT_RANK[v] ?? 0), 0);
    const key = utility.slice(prefix.length);
    let px: number | null = null;
    if (key.startsWith("[") && key.endsWith("]")) {
      px = absoluteLengthPx(key.slice(1, -1));
    } else if (property === "max-width") {
      if (key === "none") px = Number.POSITIVE_INFINITY;
      else if (key in TAILWIND_MAX_W_SCALE) px = TAILWIND_MAX_W_SCALE[key];
    } else if (/^\d+(\.\d+)?$/.test(key)) {
      px = Number.parseFloat(key) * 4; // spacing scale: 0.25rem per step
    } else if (key === "px") {
      px = 1;
    }
    if (!winner || rank >= winner.rank) winner = { rank, px };
  }
  if (!winner || winner.px === null || !Number.isFinite(winner.px)) return null;
  return winner.px;
}

// ─── The judge ───────────────────────────────────────────────────────

/** Resolve one property on one element across the declaration
 *  channels, in cascade order: inline style, then the author
 *  stylesheet, then Tailwind utilities. Returns the declared string
 *  and its absolute px, or null when the winning channel declares
 *  nothing absolute. */
function resolvedDeclaredLength(
  node: P5Node,
  rules: CssRule[],
  property: "max-width" | "width",
): { declared: string; px: number } | null {
  const inline = parseDeclarations(attr(node, "style") ?? "").get(property);
  if (inline !== undefined) {
    const px = absoluteLengthPx(inline);
    return px === null ? null : { declared: inline, px };
  }
  const fromSheet = stylesheetValue(node, rules, property);
  if (fromSheet !== null) {
    const px = absoluteLengthPx(fromSheet);
    return px === null ? null : { declared: fromSheet, px };
  }
  const fromTailwind = tailwindValue(node, property);
  return fromTailwind === null ? null : { declared: `${fromTailwind}px`, px: fromTailwind };
}

/** Proven desktop-collapse shapes in one HTML document (path-less —
 *  checkRenderedLayout stamps the path). */
export function findLayoutViolations(html: string): Array<Omit<LayoutViolation, "path">> {
  let doc: P5Node;
  try {
    doc = parse(html) as unknown as P5Node;
  } catch {
    return [];
  }
  const body = findFirst(doc, "body");
  if (!body) return [];

  const rules: CssRule[] = [];
  let order = 0;
  const collectStyles = (node: P5Node): void => {
    if (node.tagName === "style") {
      const text = (node.childNodes ?? []).map((c) => c.value ?? "").join("");
      order = extractRules(text, rules, order);
    }
    for (const child of node.childNodes ?? []) collectStyles(child);
  };
  collectStyles(doc);

  const cache = new Map<P5Node, number>();
  const violations: Array<Omit<LayoutViolation, "path">> = [];
  for (const element of pageLevelChain(body, cache)) {
    const maxWidth = resolvedDeclaredLength(element, rules, "max-width");
    if (maxWidth && maxWidth.px < LAYOUT_MAX_WIDTH_FLOOR_PX) {
      violations.push({
        element: describeElement(element),
        property: "max-width",
        declared: maxWidth.declared,
        declaredPx: maxWidth.px,
        thresholdPx: LAYOUT_MAX_WIDTH_FLOOR_PX,
      });
    }
    const width = resolvedDeclaredLength(element, rules, "width");
    if (width && width.px < LAYOUT_FIXED_WIDTH_FLOOR_PX) {
      violations.push({
        element: describeElement(element),
        property: "width",
        declared: width.declared,
        declaredPx: width.px,
        thresholdPx: LAYOUT_FIXED_WIDTH_FLOOR_PX,
      });
    }
  }
  return violations;
}

function isHtmlFilePath(path: string): boolean {
  return /\.html?$/i.test(path.trim());
}

/**
 * Read back the run's mutated HTML files and judge each one for the
 * desktop-collapse shape. Mirrors checkTextContrast's evidence rules:
 * unreadable files are skipped, and a candidate set truncated by the
 * read-back cap makes a clean result "unknown" rather than proven.
 */
export async function checkRenderedLayout(opts: {
  candidatePaths: ReadonlyArray<string>;
  readFile: (path: string) => Promise<{ content: string }>;
}): Promise<RenderedLayoutCheck> {
  const allCandidates = [
    ...new Set(
      opts.candidatePaths
        .map((p) => p.replace(/\\/g, "/").replace(/^\/+/, ""))
        .filter((p) => p.length > 0 && isHtmlFilePath(p)),
    ),
  ];
  if (allCandidates.length === 0) {
    return { applies: false, violations: [], checkedFiles: [], unverifiableFiles: [] };
  }
  const truncated = allCandidates.length > MAX_CHECKED_FILES;
  const candidates = allCandidates.slice(0, MAX_CHECKED_FILES);

  const checkedFiles: string[] = [];
  const violations: LayoutViolation[] = [];
  for (const path of candidates) {
    try {
      const { content } = await opts.readFile(path);
      if (typeof content !== "string") continue;
      checkedFiles.push(path);
      for (const violation of findLayoutViolations(content)) {
        violations.push({ path, ...violation });
      }
    } catch {
      // Not readable — not checked. Other candidates may still answer.
    }
  }

  return {
    applies: checkedFiles.length > 0 && (violations.length > 0 || !truncated),
    violations,
    checkedFiles,
    unverifiableFiles: [],
  };
}

/**
 * The honest user-facing sentence for a page that collapses at
 * desktop width.
 *
 * FR-072: the write LANDED — this judge only runs over files already
 * written — so the sentence says so, in plain words: no element names,
 * no CSS properties, no pixel values (those stay in the run record
 * via `renderedLayoutDiagnostics`). The wording is a past-tense record
 * of this run, so a re-attached failure reason still reads as history
 * on later loads, never as a current failure or a "try again".
 */
export function renderedLayoutFailureMessage(violations: LayoutViolation[]): string {
  const first = violations[0];
  if (!first) {
    return (
      "The page was written with your change in it, but it didn't pass the layout check — " +
      "on a desktop screen it would be squeezed into a narrow column. " +
      "The page stays in your project exactly as written — ask me to widen the layout and I'll put it right."
    );
  }
  const more = violations.length > 1 ? ` There are ${violations.length} spots like this.` : "";
  return (
    `The page was written with your change in it, but it didn't pass the layout check — ` +
    `in ${first.path}, the whole page sits inside a narrow strip, so on a desktop screen it ` +
    `would collapse into a narrow column no matter how wide the screen is.${more} ` +
    `The page stays in your project exactly as written — ask me to widen the layout and I'll put it right.`
  );
}

/** The judge's raw output for the run record (FR-072) — see
 *  `designContractDiagnostics` for the channel this rides. */
export function renderedLayoutDiagnostics(
  violations: LayoutViolation[],
): StructuredDiagnostic[] {
  return violations.map((v) => ({
    file: v.path,
    severity: "error",
    message:
      `<${v.element}> declares ${v.property}: ${v.declared} (${v.declaredPx}px) ` +
      `around the whole page — page containers must allow at least ${v.thresholdPx}px`,
    source: "rendered-layout",
  }));
}

/** The mid-loop feedback fed back for the ONE automatic repair attempt. */
export function renderedLayoutRepairPrompt(violations: LayoutViolation[]): string {
  const lines = violations
    .slice(0, 5)
    .map(
      (v) =>
        `- ${v.path}: <${v.element}> declares ${v.property}: ${v.declared} (${v.declaredPx}px) around the whole page`,
    )
    .join("\n");
  return (
    `Verification failed: the page you just wrote would COLLAPSE INTO A NARROW COLUMN on a desktop ` +
    `screen — a wrapper around the whole page caps its width at phone size:\n${lines}\n` +
    `Fix the file now: page content lives in a full-width shell, and sections centre their content ` +
    `in a WIDE container (w-full max-w-6xl or max-w-7xl, mx-auto, px-4 or px-6) — the container caps ` +
    `at desktop content width (about 64rem or more), never at phone width. Remove any fixed pixel ` +
    `width from layout containers, and make card/item grids expand with the screen (1 column on ` +
    `phones, 2–4 columns at md/lg). Then finish.`
  );
}

// ─── Header/nav judge — Design Intelligence item 1 ───────────────────
//
// Larry's whole-page looks standard (2026-11-27), item 1: the header
// is ONE row — logo left, links in the middle with even spacing, ONE
// button on the right in the same green as the logo accent, links at
// a readable size with real contrast — and on a phone it collapses
// to one menu button instead of wrapping or squeezing. Until now
// nothing judged the header at all, so generated pages shipped with
// wrapped navs, mismatched accent colors and unreadable links
// whenever the model happened to write them.
//
// This section is a second judge in the same module because it needs
// the same static machinery (parse5 tree, author-stylesheet cascade,
// Tailwind utility resolution) and the same evidence discipline:
// POSITIVE evidence only — a violation is a shape the document
// itself declares, never the absence of a declaration this judge
// cannot resolve (var() colors, gradient paints, runtime-compiled
// classes stay silent). Colors and contrast ratios come from
// text-contrast.ts (parseCssColor / contrastRatio); this section
// adds only the header-scoped cascade walk and a Tailwind palette
// table (data, not machinery).
//
// WHAT THE STATIC SNAPSHOT CANNOT EXPRESS (stated plainly, per the
// design brief): true rendered geometry. Whether links that fit on
// one line at 1440px would squeeze or overflow at 390px without
// wrapping, and whether flex items sit on one pixel-exact baseline,
// are measurements only the headless-render gate can take; they are
// NOT judged here. What IS judged from source: declared wrapping
// (flex-wrap), declared stacking (flex-direction: column), declared
// per-link margin differences, CTA count, declared accent colors,
// declared link size/contrast, and the declared phone-collapse
// pattern (links hidden at phone width with a menu button present,
// links hidden with NO menu button, or wrapping at phone width).

export type HeaderNavViolationKind =
  | "missing-header"
  | "nav-wrapped"
  | "nav-stacked"
  | "uneven-link-spacing"
  | "cta-count"
  | "accent-mismatch"
  | "link-too-small"
  | "link-low-contrast"
  | "phone-nav-wraps"
  | "phone-nav-unreachable"
  | "nav-pattern-mismatch";

export interface HeaderNavViolation {
  /** Workspace-relative path of the HTML file. */
  path: string;
  kind: HeaderNavViolationKind;
  /** Element descriptor, e.g. `header.site-header` or `nav.main-nav`. */
  element: string;
  /** The proven evidence, in plain words with the measured values. */
  detail: string;
}

export interface HeaderNavCheck {
  /** Same evidence rule as the layout judge: at least one mutated
   *  HTML file read back, and a candidate set truncated by the
   *  read-back cap with no violation found is unknown, not clean. */
  applies: boolean;
  violations: HeaderNavViolation[];
  checkedFiles: string[];
  /** The static judge never produces unverifiable files — it either
   *  proves a declared shape or stays silent. */
  unverifiableFiles: string[];
}

/** Nav links smaller than this are not "readable size" (standard
 *  item 1). 14px is the floor common UI practice uses for nav text. */
export const NAV_LINK_MIN_FONT_SIZE_PX = 14;
/** WCAG AA for normal text — the bar ACC-07 set for readability. */
const NAV_LINK_MIN_CONTRAST = 4.5;
/** The phone viewport the standard names: 390px wide. */
const PHONE_WIDTH_PX = 390;

// ─── Header-scoped tree helpers ──────────────────────────────────────

function walkElements(node: P5Node, into: P5Node[]): void {
  if (node.tagName) into.push(node);
  for (const child of node.childNodes ?? []) walkElements(child, into);
}

function isDescendantOf(node: P5Node, ancestor: P5Node): boolean {
  let current: P5Node | undefined = node.parentNode;
  while (current) {
    if (current === ancestor) return true;
    current = current.parentNode;
  }
  return false;
}

function elementText(node: P5Node): string {
  const parts: string[] = [];
  collectText(node, parts);
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

// ─── Phone-view stylesheet rules ─────────────────────────────────────

/** Whether a media query applies at the 390px phone viewport: it
 *  must carry a max-width constraint at or above 390px and no
 *  min-width constraint above 390px. */
function mediaAppliesAtPhone(query: string): boolean {
  const widths = [...query.matchAll(/(min|max)-width\s*:\s*(-?\d*\.?\d+)(px|em|rem)/gi)].map(
    (m) => ({ kind: m[1].toLowerCase(), px: Number.parseFloat(m[2]) * (m[3].toLowerCase() === "px" ? 1 : 16) }),
  );
  const maxes = widths.filter((w) => w.kind === "max");
  if (maxes.length === 0) return false;
  if (maxes.some((w) => w.px < PHONE_WIDTH_PX)) return false;
  if (widths.some((w) => w.kind === "min" && w.px > PHONE_WIDTH_PX)) return false;
  return true;
}

/** Base rules plus phone-applicable @media rules, in source order —
 *  the cascade stylesheetValue expects, for the phone view. Mirrors
 *  extractRules' walk with the opposite media filter. */
function extractPhoneRules(css: string, into: CssRule[], orderStart: number): number {
  let order = orderStart;
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("{", i);
    if (open < 0) break;
    const prelude = text.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < text.length && depth > 0) {
      if (text[j] === "{") depth++;
      else if (text[j] === "}") depth--;
      j++;
    }
    const body = text.slice(open + 1, j - 1);
    i = j;
    if (!prelude) continue;
    const lower = prelude.toLowerCase();
    if (lower.startsWith("@media")) {
      if (mediaAppliesAtPhone(prelude.slice(6))) order = extractPhoneRules(body, into, order);
    } else if (lower.startsWith("@layer")) {
      order = extractPhoneRules(body, into, order);
    } else if (lower.startsWith("@")) {
      continue;
    } else {
      into.push({
        selectors: prelude.split(",").map((s) => s.trim()).filter(Boolean),
        declarations: parseDeclarations(body),
        order: order++,
      });
    }
  }
  return order;
}

function collectStyleTexts(doc: P5Node): string[] {
  const texts: string[] = [];
  const walk = (node: P5Node): void => {
    if (node.tagName === "style") {
      texts.push((node.childNodes ?? []).map((c) => c.value ?? "").join(""));
    }
    for (const child of node.childNodes ?? []) walk(child);
  };
  walk(doc);
  return texts;
}

// ─── Tailwind view resolution (desktop / phone) ──────────────────────

/**
 * Resolve a Tailwind utility channel for one view. Tokens whose
 * variants are not all breakpoint names (hover, dark…) do not
 * describe the resting layout and are ignored. Desktop takes the
 * token with the largest breakpoint rank (min-width variants cascade
 * upward); phone (390px, below the sm breakpoint) takes only
 * unprefixed base tokens. `test` maps a utility to its value or null
 * when the token is not in this channel.
 */
function tailwindViewValue(
  node: P5Node,
  view: "desktop" | "phone",
  test: (utility: string) => string | null,
): string | null {
  const tokens = (attr(node, "class") ?? "").split(/\s+/).filter(Boolean);
  let winner: { rank: number; value: string } | null = null;
  for (const token of tokens) {
    const segments = token.split(":");
    const utility = segments[segments.length - 1];
    const value = test(utility);
    if (value === null) continue;
    const variants = segments.slice(0, -1);
    if (variants.some((v) => !(v in BREAKPOINT_RANK))) continue;
    const rank = variants.reduce((max, v) => Math.max(max, BREAKPOINT_RANK[v] ?? 0), 0);
    if (view === "phone" && rank !== 0) continue;
    if (!winner || rank >= winner.rank) winner = { rank, value };
  }
  return winner?.value ?? null;
}

const TW_DISPLAY: Record<string, string> = {
  hidden: "none",
  block: "block",
  "inline-block": "inline-block",
  inline: "inline",
  flex: "flex",
  "inline-flex": "inline-flex",
  grid: "grid",
  "inline-grid": "inline-grid",
  contents: "contents",
};

function tailwindDisplay(node: P5Node, view: "desktop" | "phone"): string | null {
  return tailwindViewValue(node, view, (u) => TW_DISPLAY[u] ?? null);
}

function tailwindFlexWrap(node: P5Node, view: "desktop" | "phone"): string | null {
  return tailwindViewValue(node, view, (u) =>
    u === "flex-wrap" ? "wrap" : u === "flex-wrap-reverse" ? "wrap-reverse" : u === "flex-nowrap" ? "nowrap" : null,
  );
}

function tailwindFlexDirection(node: P5Node, view: "desktop" | "phone"): string | null {
  return tailwindViewValue(node, view, (u) =>
    u === "flex-row"
      ? "row"
      : u === "flex-row-reverse"
        ? "row-reverse"
        : u === "flex-col"
          ? "column"
          : u === "flex-col-reverse"
            ? "column-reverse"
            : null,
  );
}

/** Tailwind spacing-scale px for gap and margin utilities
 *  (0.25rem per step), arbitrary values resolved as absolute
 *  lengths. */
function tailwindSpacingPx(utility: string, prefix: string): number | null {
  if (!utility.startsWith(prefix)) return null;
  const key = utility.slice(prefix.length);
  if (key.startsWith("[") && key.endsWith("]")) return absoluteLengthPx(key.slice(1, -1));
  if (/^\d+(\.\d+)?$/.test(key)) return Number.parseFloat(key) * 4;
  if (key === "px") return 1;
  return null;
}

function tailwindGap(node: P5Node, view: "desktop" | "phone"): number | null {
  const raw = tailwindViewValue(node, view, (u) => {
    const px = tailwindSpacingPx(u, "gap-");
    return px === null ? null : String(px);
  });
  return raw === null ? null : Number(raw);
}

// ─── Tailwind palette (data for the color channels) ──────────────────
// The default Tailwind palette hex values for the shades generated
// pages actually use for accents, CTAs and text (400–700, plus the
// dark neutrals). Color PARSING and contrast math stay in
// text-contrast.ts; this table only names what a utility declares.

const TW_COLORS: Record<string, string> = {
  "red-400": "#f87171", "red-500": "#ef4444", "red-600": "#dc2626", "red-700": "#b91c1c",
  "orange-400": "#fb923c", "orange-500": "#f97316", "orange-600": "#ea580c", "orange-700": "#c2410c",
  "amber-400": "#fbbf24", "amber-500": "#f59e0b", "amber-600": "#d97706", "amber-700": "#b45309",
  "yellow-400": "#facc15", "yellow-500": "#eab308", "yellow-600": "#ca8a04", "yellow-700": "#a16207",
  "lime-400": "#a3e635", "lime-500": "#84cc16", "lime-600": "#65a30d", "lime-700": "#4d7c0f",
  "green-400": "#4ade80", "green-500": "#22c55e", "green-600": "#16a34a", "green-700": "#15803d",
  "emerald-400": "#34d399", "emerald-500": "#10b981", "emerald-600": "#059669", "emerald-700": "#047857",
  "teal-400": "#2dd4bf", "teal-500": "#14b8a6", "teal-600": "#0d9488", "teal-700": "#0f766e",
  "cyan-400": "#22d3ee", "cyan-500": "#06b6d4", "cyan-600": "#0891b2", "cyan-700": "#0e7490",
  "sky-400": "#38bdf8", "sky-500": "#0ea5e9", "sky-600": "#0284c7", "sky-700": "#0369a1",
  "blue-400": "#60a5fa", "blue-500": "#3b82f6", "blue-600": "#2563eb", "blue-700": "#1d4ed8",
  "indigo-400": "#818cf8", "indigo-500": "#6366f1", "indigo-600": "#4f46e5", "indigo-700": "#4338ca",
  "violet-400": "#a78bfa", "violet-500": "#8b5cf6", "violet-600": "#7c3aed", "violet-700": "#6d28d9",
  "purple-400": "#c084fc", "purple-500": "#a855f7", "purple-600": "#9333ea", "purple-700": "#7e22ce",
  "fuchsia-400": "#e879f9", "fuchsia-500": "#d946ef", "fuchsia-600": "#c026d3", "fuchsia-700": "#a21caf",
  "pink-400": "#f472b6", "pink-500": "#ec4899", "pink-600": "#db2777", "pink-700": "#be185d",
  "rose-400": "#fb7185", "rose-500": "#f43f5e", "rose-600": "#e11d48", "rose-700": "#be123c",
  "slate-400": "#94a3b8", "slate-500": "#64748b", "slate-600": "#475569", "slate-700": "#334155", "slate-800": "#1e293b", "slate-900": "#0f172a",
  "gray-400": "#9ca3af", "gray-500": "#6b7280", "gray-600": "#4b5563", "gray-700": "#374151", "gray-800": "#1f2937", "gray-900": "#111827",
  "zinc-400": "#a1a1aa", "zinc-500": "#71717a", "zinc-600": "#52525b", "zinc-700": "#3f3f46", "zinc-800": "#27272a", "zinc-900": "#18181b",
  "neutral-400": "#a3a3a3", "neutral-500": "#737373", "neutral-600": "#525252", "neutral-700": "#404040", "neutral-800": "#262626", "neutral-900": "#171717",
  "stone-400": "#a8a29e", "stone-500": "#78716c", "stone-600": "#57534e", "stone-700": "#44403c", "stone-800": "#292524", "stone-900": "#1c1917",
  white: "#ffffff",
  black: "#000000",
};

/** A Tailwind color utility's declared color: bg-* for backgrounds,
 *  text-* for text. Arbitrary hex values resolve; var() references
 *  and palette shades outside the table stay unresolved (null). */
function tailwindColor(
  node: P5Node,
  view: "desktop" | "phone",
  kind: "bg" | "text",
): { r: number; g: number; b: number; a: number } | null {
  const prefix = kind === "bg" ? "bg-" : "text-";
  const raw = tailwindViewValue(node, view, (u) => {
    if (!u.startsWith(prefix)) return null;
    const body = u.slice(prefix.length).replace(/\/\d{1,3}$/, "");
    if (body.startsWith("[") && body.endsWith("]")) {
      const inner = body.slice(1, -1);
      return inner.startsWith("#") ? inner : null;
    }
    return TW_COLORS[body] ?? null;
  });
  return raw === null ? null : parseCssColor(raw);
}

const TW_TEXT_SIZE_PX: Record<string, number> = {
  xs: 12, sm: 14, base: 16, lg: 18, xl: 20, "2xl": 24, "3xl": 30, "4xl": 36, "5xl": 48, "6xl": 60,
};

function tailwindFontSizePx(node: P5Node, view: "desktop" | "phone"): number | null {
  const raw = tailwindViewValue(node, view, (u) => {
    if (!u.startsWith("text-")) return null;
    const body = u.slice(5);
    if (TW_TEXT_SIZE_PX[body] !== undefined) return String(TW_TEXT_SIZE_PX[body]);
    if (body.startsWith("[") && body.endsWith("]")) {
      const px = absoluteLengthPx(body.slice(1, -1));
      return px === null ? null : String(px);
    }
    return null;
  });
  return raw === null ? null : Number(raw);
}

// ─── Header-scoped declared-value resolution ─────────────────────────

/** One property on one element: inline style, then the author
 *  stylesheet (the view's rule set), mirroring the cascade order
 *  resolvedDeclaredLength uses. */
function declaredValue(node: P5Node, rules: CssRule[], property: string): string | null {
  const inline = parseDeclarations(attr(node, "style") ?? "").get(property);
  if (inline !== undefined) return inline;
  return stylesheetValue(node, rules, property);
}

/** The element's own chain, itself first, up to the document root. */
function selfAndAncestors(node: P5Node): P5Node[] {
  const chain: P5Node[] = [];
  let current: P5Node | undefined = node;
  while (current && current.tagName) {
    chain.push(current);
    current = current.parentNode;
  }
  return chain;
}

/** A color for an element, resolved with inheritance: the nearest
 *  declared value up the ancestor chain, across the CSS channels
 *  then the Tailwind channel at each level. Null when no level
 *  declares a resolvable color (var(), gradients, images…). */
function inheritedColor(
  node: P5Node,
  rules: CssRule[],
  view: "desktop" | "phone",
  property: "color" | "background-color",
): { r: number; g: number; b: number; a: number } | null {
  for (const el of selfAndAncestors(node)) {
    const declared = declaredValue(el, rules, property);
    if (declared !== null) {
      const parsed = parseCssColor(declared);
      if (parsed) return parsed;
      // A declared but unresolvable value (var(), currentColor)
      // shadows inheritance in the real cascade too — stay silent.
      return null;
    }
    const tw = tailwindColor(el, view, property === "color" ? "text" : "bg");
    if (tw) return tw;
  }
  return null;
}

type PaintResult =
  | { kind: "value"; color: { r: number; g: number; b: number; a: number } }
  | { kind: "unknown" }
  | { kind: "none" };

/** One element's own background paint, tri-state: a resolvable
 *  color, no paint declared, or paint declared in a shape this
 *  judge cannot resolve (var(), gradient, image, an off-table
 *  Tailwind shade) — "unknown" must never be read as "no paint",
 *  or contrast would be judged against the wrong background. */
function paintOf(node: P5Node, rules: CssRule[], view: "desktop" | "phone"): PaintResult {
  const bgColor = declaredValue(node, rules, "background-color");
  if (bgColor !== null) {
    const parsed = parseCssColor(bgColor);
    return parsed ? { kind: "value", color: parsed } : { kind: "unknown" };
  }
  const shorthand = declaredValue(node, rules, "background");
  if (shorthand !== null) {
    if (/url\(|gradient\(/i.test(shorthand)) return { kind: "unknown" };
    for (const token of shorthand.split(/\s+/)) {
      const parsed = parseCssColor(token);
      if (parsed) return { kind: "value", color: parsed };
    }
    return { kind: "none" }; // shorthand without a color resets to transparent
  }
  const tw = tailwindColor(node, view, "bg");
  if (tw) return { kind: "value", color: tw };
  const hasBgUtility = (attr(node, "class") ?? "")
    .split(/\s+/)
    .some((t) => (t.split(":").pop() ?? "").startsWith("bg-"));
  return hasBgUtility ? { kind: "unknown" } : { kind: "none" };
}

/** Own (non-inherited) background color of an element, or null when
 *  it declares no resolvable paint. */
function ownBackgroundColor(
  node: P5Node,
  rules: CssRule[],
  view: "desktop" | "phone",
): { r: number; g: number; b: number; a: number } | null {
  const paint = paintOf(node, rules, view);
  return paint.kind === "value" ? paint.color : null;
}

/** Display for an element in one view: CSS channels, then Tailwind. */
function resolvedDisplay(node: P5Node, rules: CssRule[], view: "desktop" | "phone"): string | null {
  const declared = declaredValue(node, rules, "display");
  if (declared !== null) return declared.trim().toLowerCase();
  return tailwindDisplay(node, view);
}

function resolvedFlexWrap(node: P5Node, rules: CssRule[], view: "desktop" | "phone"): string | null {
  const declared = declaredValue(node, rules, "flex-wrap");
  if (declared !== null) return declared.trim().toLowerCase();
  return tailwindFlexWrap(node, view);
}

function resolvedFlexDirection(node: P5Node, rules: CssRule[], view: "desktop" | "phone"): string | null {
  const declared = declaredValue(node, rules, "flex-direction");
  if (declared !== null) return declared.trim().toLowerCase();
  return tailwindFlexDirection(node, view);
}

function resolvedGapPx(node: P5Node, rules: CssRule[], view: "desktop" | "phone"): number | null {
  const declared = declaredValue(node, rules, "gap");
  if (declared !== null) {
    const first = declared.split(/\s+/)[0];
    return first ? absoluteLengthPx(first) : null;
  }
  return tailwindGap(node, view);
}

function resolvedFontSizePx(node: P5Node, rules: CssRule[], view: "desktop" | "phone"): number | null {
  for (const el of selfAndAncestors(node)) {
    const declared = declaredValue(el, rules, "font-size");
    if (declared !== null) {
      const px = absoluteLengthPx(declared);
      if (px !== null) return px;
    }
    const tw = tailwindFontSizePx(el, view);
    if (tw !== null) return tw;
  }
  return null;
}

/** Horizontal margins (px) declared on one element, CSS then
 *  Tailwind. A side is null when nothing absolute is declared. */
function resolvedHorizontalMargins(
  node: P5Node,
  rules: CssRule[],
  view: "desktop" | "phone",
): { left: number | null; right: number | null } {
  const fromCss = (property: string): number | null => {
    const declared = declaredValue(node, rules, property);
    return declared === null ? null : absoluteLengthPx(declared);
  };
  const shorthand = declaredValue(node, rules, "margin");
  let shortLeft: number | null = null;
  let shortRight: number | null = null;
  if (shorthand !== null) {
    const parts = shorthand.split(/\s+/).filter(Boolean).map((p) => absoluteLengthPx(p));
    if (parts.length === 1) {
      shortLeft = parts[0];
      shortRight = parts[0];
    } else if (parts.length === 2 || parts.length === 3) {
      shortLeft = parts[1];
      shortRight = parts[1];
    } else if (parts.length === 4) {
      shortRight = parts[1];
      shortLeft = parts[3];
    }
  }
  const tw = (prefix: string): number | null => {
    const raw = tailwindViewValue(node, view, (u) => {
      const px = tailwindSpacingPx(u, prefix);
      return px === null ? null : String(px);
    });
    return raw === null ? null : Number(raw);
  };
  const mx = tw("mx-");
  return {
    left: fromCss("margin-left") ?? shortLeft ?? tw("ml-") ?? mx,
    right: fromCss("margin-right") ?? shortRight ?? tw("mr-") ?? mx,
  };
}

// ─── Header parts ────────────────────────────────────────────────────

const HEADER_CLASS_PATTERN = /(^|[-_\s])(site-)?header|navbar|nav-bar|topbar/i;

function findHeaderElement(doc: P5Node, body: P5Node): P5Node | null {
  const header = findFirst(doc, "header");
  if (header) return header;
  const nav = findFirst(doc, "nav");
  if (nav) return nav;
  const all: P5Node[] = [];
  walkElements(body, all);
  return (
    all.find((el) => {
      const role = (attr(el, "role") ?? "").toLowerCase();
      if (role === "banner" || role === "navigation") return true;
      const marker = `${attr(el, "id") ?? ""} ${attr(el, "class") ?? ""}`;
      return HEADER_CLASS_PATTERN.test(marker);
    }) ?? null
  );
}

interface HeaderParts {
  header: P5Node;
  logo: P5Node | null;
  navLinks: P5Node[];
  ctas: P5Node[];
  menuButtons: P5Node[];
  /** The element holding the header's parts in one row: the deepest
   *  element whose subtree still contains every part found. */
  rowContainer: P5Node;
  /** The element the nav links hang from (their shared parent). */
  linksContainer: P5Node | null;
}

function hasMenuSignal(el: P5Node): boolean {
  const label = `${attr(el, "aria-label") ?? ""} ${attr(el, "id") ?? ""} ${attr(el, "class") ?? ""}`;
  if (/menu|burger|hamburger|nav-toggle/i.test(label)) return true;
  // A button with no readable text (an icon button) in a header is
  // the menu-button shape; a button WITH text is a CTA.
  return elementText(el).length === 0;
}

function isButtonStyledAnchor(el: P5Node, rules: CssRule[], view: "desktop" | "phone"): boolean {
  const classes = attr(el, "class") ?? "";
  if (/(^|[-_\s])(btn|button|cta)([-_\s]|$)/i.test(classes)) return true;
  if (tailwindColor(el, view, "bg")) return true;
  const bg = declaredValue(el, rules, "background-color") ?? declaredValue(el, rules, "background");
  return bg !== null && parseCssColor(bg) !== null;
}

function identifyHeaderParts(header: P5Node, rules: CssRule[]): HeaderParts {
  const all: P5Node[] = [];
  walkElements(header, all);
  const descendants = all.filter((el) => el !== header);
  const navEl = descendants.find((el) => el.tagName === "nav") ?? null;

  const buttons = descendants.filter((el) => el.tagName === "button");
  const menuButtons = buttons.filter((el) => hasMenuSignal(el));
  const ctas: P5Node[] = buttons.filter((el) => !menuButtons.includes(el));
  for (const anchor of descendants.filter((el) => el.tagName === "a")) {
    if (isButtonStyledAnchor(anchor, rules, "desktop")) ctas.push(anchor);
  }

  // Logo: an element naming itself logo/brand, else the first anchor
  // outside the nav that is not the CTA.
  let logo: P5Node | null =
    descendants.find((el) => /logo|brand/i.test(`${attr(el, "id") ?? ""} ${attr(el, "class") ?? ""}`)) ?? null;
  if (!logo) {
    logo =
      descendants.find(
        (el) =>
          el.tagName === "a" &&
          !ctas.includes(el) &&
          !(navEl && (el === navEl || isDescendantOf(el, navEl))),
      ) ?? null;
  }
  const logoAnchor =
    logo && logo.tagName === "a" ? logo : descendants.find((el) => el.tagName === "a" && logo !== null && isDescendantOf(el, logo)) ?? null;
  // A logo that names itself (logo/brand class) is the logo even
  // when it is painted like a button (a badge logo) — it never
  // counts toward the one-CTA rule.
  const finalCtas = logo ? ctas.filter((c) => c !== logo) : ctas;

  const navLinks = descendants.filter(
    (el) =>
      el.tagName === "a" &&
      !finalCtas.includes(el) &&
      el !== logo &&
      el !== logoAnchor &&
      (!navEl || isDescendantOf(el, navEl)),
  );

  // Row container: descend while one child still holds every part.
  const signature = (node: P5Node): string => {
    const sub: P5Node[] = [];
    walkElements(node, sub);
    const has = (el: P5Node | null) => el !== null && sub.includes(el);
    return [
      has(logo) ? "L" : "",
      navLinks.some((l) => sub.includes(l)) ? "N" : "",
      finalCtas.some((c) => sub.includes(c)) ? "C" : "",
    ].join("");
  };
  let rowContainer = header;
  const target = signature(header);
  for (let depth = 0; depth < 6; depth++) {
    const child = elementChildren(rowContainer).find((c) => signature(c) === target);
    if (!child) break;
    rowContainer = child;
  }

  const linksContainer = navLinks.length > 0 ? (navLinks[0].parentNode ?? null) : null;
  return { header, logo, navLinks, ctas: finalCtas, menuButtons, rowContainer, linksContainer };
}

// ─── Color families (the one-green rule) ─────────────────────────────

function hueFamily(color: { r: number; g: number; b: number }): string {
  const r = color.r / 255;
  const g = color.g / 255;
  const b = color.b / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (delta === 0 || (max + min) / 2 === 0) return "neutral";
  const saturation = delta / (1 - Math.abs(2 * ((max + min) / 2) - 1) || 1);
  if (saturation < 0.12) return "neutral";
  let hue: number;
  if (max === r) hue = 60 * (((g - b) / delta) % 6);
  else if (max === g) hue = 60 * ((b - r) / delta + 2);
  else hue = 60 * ((r - g) / delta + 4);
  if (hue < 0) hue += 360;
  if (hue < 15 || hue >= 345) return "red";
  if (hue < 45) return "orange";
  if (hue < 70) return "yellow";
  if (hue < 180) return "green";
  if (hue < 200) return "cyan";
  if (hue < 255) return "blue";
  if (hue < 290) return "purple";
  return "pink";
}

function toHexColor(color: { r: number; g: number; b: number }): string {
  const part = (n: number) => Math.min(255, Math.max(0, Math.round(n))).toString(16).padStart(2, "0");
  return `#${part(color.r)}${part(color.g)}${part(color.b)}`;
}

// ─── The header judge ────────────────────────────────────────────────

/** Proven header/nav failures in one HTML document (path-less —
 *  checkHeaderNav stamps the path). When the project's design spec
 *  names a navigation pattern, the pattern's own declared evidence is
 *  judged too (nav-pattern-mismatch) — the contract the generation
 *  path was given and the judge stay in agreement by construction. */
export function findHeaderNavViolations(
  html: string,
  opts?: { navPattern?: NavPatternId },
): Array<Omit<HeaderNavViolation, "path">> {
  let doc: P5Node;
  try {
    doc = parse(html) as unknown as P5Node;
  } catch {
    return [];
  }
  const body = findFirst(doc, "body");
  if (!body) return [];

  const styleTexts = collectStyleTexts(doc);
  const desktopRules: CssRule[] = [];
  const phoneRules: CssRule[] = [];
  let order = 0;
  let phoneOrder = 0;
  for (const text of styleTexts) {
    order = extractRules(text, desktopRules, order);
    phoneOrder = extractPhoneRules(text, phoneRules, phoneOrder);
  }

  const cache = new Map<P5Node, number>();
  const header = findHeaderElement(doc, body);
  if (!header) {
    // A fragment or stub is not judged; a full page with no header
    // or nav at all is positive evidence the standard is unmet.
    if (textLength(body, cache) >= 200) {
      return [
        {
          kind: "missing-header",
          element: "body",
          detail: "the page has no header or navigation element at all — no top bar with a logo, links and one action button",
        },
      ];
    }
    return [];
  }

  const parts = identifyHeaderParts(header, desktopRules);
  const violations: Array<Omit<HeaderNavViolation, "path">> = [];
  const headerEl = describeElement(header);
  const containers = [
    ...new Set(
      [parts.rowContainer, parts.linksContainer, ...parts.navLinks.map((l) => l.parentNode ?? null)].filter(
        (el): el is P5Node => el !== null,
      ),
    ),
  ];

  // ── Desktop: one row, no wrapping, no stacking ──
  for (const container of containers) {
    const wrap = resolvedFlexWrap(container, desktopRules, "desktop");
    if (wrap === "wrap" || wrap === "wrap-reverse") {
      violations.push({
        kind: "nav-wrapped",
        element: describeElement(container),
        detail: `<${describeElement(container)}> declares flex-wrap: ${wrap} — the header's links can wrap onto a second line instead of holding one row`,
      });
      break;
    }
  }
  for (const container of containers) {
    const direction = resolvedFlexDirection(container, desktopRules, "desktop");
    if (direction === "column" || direction === "column-reverse") {
      violations.push({
        kind: "nav-stacked",
        element: describeElement(container),
        detail: `<${describeElement(container)}> declares flex-direction: ${direction} — the header's parts stack vertically instead of sitting in one row`,
      });
      break;
    }
  }

  // ── Desktop: even link spacing ──
  // In a flex row, spacing is even by construction when a gap is
  // declared; without a gap it comes from per-link margins, and
  // differing declared margins are provably uneven.
  if (parts.linksContainer && parts.navLinks.length >= 2) {
    const gap = resolvedGapPx(parts.linksContainer, desktopRules, "desktop");
    if (gap === null) {
      const patterns = new Set(
        parts.navLinks.map((link) => {
          const m = resolvedHorizontalMargins(link, desktopRules, "desktop");
          return `${m.left ?? "–"}|${m.right ?? "–"}`;
        }),
      );
      if (patterns.size > 1) {
        violations.push({
          kind: "uneven-link-spacing",
          element: describeElement(parts.linksContainer),
          detail: `the nav links declare different horizontal margins (${[...patterns].join(" vs ")}) with no shared gap — the spacing between links is uneven`,
        });
      }
    }
  }

  // ── Desktop: exactly one primary CTA ──
  if (parts.ctas.length !== 1) {
    violations.push({
      kind: "cta-count",
      element: headerEl,
      detail:
        parts.ctas.length === 0
          ? "the header has no primary action button — the standard is exactly one"
          : `the header has ${parts.ctas.length} primary action buttons (${parts.ctas.map((c) => describeElement(c)).join(", ")}) — the standard is exactly one`,
    });
  }

  // ── Desktop: logo accent and CTA share one color family ──
  // A painted logo (a badge) carries its accent in its background
  // paint; a wordmark carries it in its text color. A NEUTRAL color
  // (a dark-ink wordmark, a white button) is not an accent at all —
  // that side does not take part in the comparison.
  if (parts.logo && parts.ctas.length >= 1) {
    let logoColor = ownBackgroundColor(parts.logo, desktopRules, "desktop");
    if (!logoColor || logoColor.a === 0) {
      logoColor = inheritedColor(parts.logo, desktopRules, "desktop", "color");
    }
    if (!logoColor) {
      const inner: P5Node[] = [];
      walkElements(parts.logo, inner);
      for (const el of inner) {
        if (el === parts.logo) continue;
        logoColor =
          inheritedColor(el, desktopRules, "desktop", "color") ??
          ownBackgroundColor(el, desktopRules, "desktop");
        if (logoColor) break;
      }
    }
    if (!logoColor && parts.logo.tagName !== "img") {
      logoColor = ownBackgroundColor(parts.logo, desktopRules, "desktop");
    }
    const cta = parts.ctas[0];
    const ctaColor =
      ownBackgroundColor(cta, desktopRules, "desktop") ??
      inheritedColor(cta, desktopRules, "desktop", "color");
    if (logoColor && ctaColor) {
      const logoFamily = hueFamily(logoColor);
      const ctaFamily = hueFamily(ctaColor);
      if (logoFamily !== "neutral" && ctaFamily !== "neutral" && logoFamily !== ctaFamily) {
        violations.push({
          kind: "accent-mismatch",
          element: headerEl,
          detail: `the logo accent is ${toHexColor(logoColor)} (${logoFamily} family) but the header button is ${toHexColor(ctaColor)} (${ctaFamily} family) — the standard is one green family for both`,
        });
      }
    }
  }

  // ── Desktop: nav link size and contrast ──
  // The background behind the links: the nearest painted element on
  // the header's own chain. Declared-but-unresolvable paint anywhere
  // on that chain makes the background unknown (null) and the
  // contrast judgment stays silent; nothing painted anywhere means
  // the white canvas.
  let headerBackground: { r: number; g: number; b: number; a: number } | null = null;
  {
    let resolved: { r: number; g: number; b: number; a: number } | null = null;
    let unknown = false;
    for (const el of selfAndAncestors(header)) {
      const paint = paintOf(el, desktopRules, "desktop");
      if (paint.kind === "value" && paint.color.a > 0) {
        resolved = paint.color;
        break;
      }
      if (paint.kind === "unknown") {
        unknown = true;
        break;
      }
    }
    headerBackground = unknown ? null : (resolved ?? { r: 255, g: 255, b: 255, a: 1 });
  }
  for (const link of parts.navLinks) {
    const size = resolvedFontSizePx(link, desktopRules, "desktop");
    if (size !== null && size < NAV_LINK_MIN_FONT_SIZE_PX) {
      violations.push({
        kind: "link-too-small",
        element: describeElement(link),
        detail: `nav link "${elementText(link)}" is declared at ${size}px — below the ${NAV_LINK_MIN_FONT_SIZE_PX}px readable floor`,
      });
    }
  }
  for (const link of parts.navLinks) {
    if (!headerBackground) break;
    const color = inheritedColor(link, desktopRules, "desktop", "color");
    if (!color) continue;
    const ratio = contrastRatio(color, headerBackground);
    if (ratio < NAV_LINK_MIN_CONTRAST) {
      violations.push({
        kind: "link-low-contrast",
        element: describeElement(link),
        detail: `nav link "${elementText(link)}" is ${toHexColor(color)} on the header's ${toHexColor(headerBackground)} — contrast ${ratio.toFixed(2)}:1, below the ${NAV_LINK_MIN_CONTRAST}:1 AA bar`,
      });
    }
  }

  // ── Phone (390px): collapse to a menu button, never wrap ──
  // An element is hidden at phone width when it or any ancestor up
  // to the header resolves to display:none in the phone view — the
  // collapse class may sit on the nav, the links wrapper, or the
  // links' parent.
  const hiddenAtPhone = (el: P5Node): boolean => {
    let current: P5Node | undefined = el;
    while (current && current.tagName) {
      if (resolvedDisplay(current, phoneRules, "phone") === "none") return true;
      if (current === header) break;
      current = current.parentNode;
    }
    return false;
  };
  if (parts.linksContainer) {
    const linksHiddenAtPhone = hiddenAtPhone(parts.linksContainer);
    if (linksHiddenAtPhone) {
      const menuVisible = parts.menuButtons.some((button) => !hiddenAtPhone(button));
      if (!menuVisible) {
        violations.push({
          kind: "phone-nav-unreachable",
          element: describeElement(parts.linksContainer),
          detail: "at phone width the nav links are hidden and the header has no visible menu button — the navigation disappears with no way to open it",
        });
      }
    } else {
      for (const container of containers) {
        const wrap = resolvedFlexWrap(container, phoneRules, "phone");
        if (wrap === "wrap" || wrap === "wrap-reverse") {
          violations.push({
            kind: "phone-nav-wraps",
            element: describeElement(container),
            detail: `at phone width <${describeElement(container)}> still declares flex-wrap: ${wrap} and the nav does not collapse to a menu button — the links wrap instead of collapsing`,
          });
          break;
        }
      }
    }
  }

  // ── Design-spec navigation pattern (Tranche 1) ──
  // Only judged when the project recorded a pattern. Each check is
  // positive evidence only, matching the module's discipline: the
  // pattern's defining declaration is either present or it is not.
  if (opts?.navPattern) {
    const pattern = opts.navPattern;
    const position = declaredValue(header, desktopRules, "position");
    const headerClasses = (attr(header, "class") ?? "").split(/\s+/);
    if (pattern === "solid-sticky") {
      const sticky =
        position === "sticky" || position === "fixed" ||
        headerClasses.includes("sticky") || headerClasses.includes("fixed");
      if (!sticky) {
        violations.push({
          kind: "nav-pattern-mismatch",
          element: headerEl,
          detail: "the project design spec chose the solid-sticky navigation pattern, but the header declares no sticky or fixed positioning — the bar scrolls away instead of staying at the top",
        });
      }
    } else if (pattern === "floating-glass") {
      const backdrop = declaredValue(header, desktopRules, "backdrop-filter") ??
        declaredValue(header, desktopRules, "-webkit-backdrop-filter");
      const bg = ownBackgroundColor(header, desktopRules, "desktop");
      const tailwindGlassy = headerClasses.some(
        (c) => c === "backdrop-blur" || c.startsWith("backdrop-blur-") || /^bg-[a-z]+(?:-\d+)?\/\d+$/.test(c),
      );
      const glassy =
        (backdrop !== null && backdrop.includes("blur")) ||
        (bg !== null && bg.a > 0 && bg.a < 1) ||
        tailwindGlassy;
      if (!glassy) {
        violations.push({
          kind: "nav-pattern-mismatch",
          element: headerEl,
          detail: "the project design spec chose the floating-glass navigation pattern, but the header has no glass evidence — no backdrop-filter blur and no translucent background — so it renders as an ordinary solid bar",
        });
      }
    } else if (pattern === "centered") {
      const centeredContainers = [header, parts.rowContainer, parts.linksContainer].filter(
        (el): el is P5Node => el !== null,
      );
      const centered = centeredContainers.some((el) => {
        if (declaredValue(el, desktopRules, "justify-content") === "center") return true;
        if (declaredValue(el, desktopRules, "text-align") === "center") return true;
        const classes = (attr(el, "class") ?? "").split(/\s+/);
        return classes.includes("justify-center") || classes.includes("text-center");
      });
      if (!centered) {
        violations.push({
          kind: "nav-pattern-mismatch",
          element: headerEl,
          detail: "the project design spec chose the centered navigation pattern, but nothing in the header declares centering (no justify-content: center, text-align: center, or centering utility class) — the brand does not lead from the center",
        });
      }
    }
  }

  return violations;
}

/**
 * Read back the run's mutated HTML files and judge each header
 * against Larry's standard. Same evidence rules as
 * checkRenderedLayout: unreadable files are skipped, and a
 * candidate set truncated by the read-back cap makes a clean
 * result "unknown" rather than proven.
 */
export async function checkHeaderNav(opts: {
  candidatePaths: ReadonlyArray<string>;
  readFile: (path: string) => Promise<{ content: string }>;
  /** The nav pattern recorded in the project's design spec, if any. */
  navPattern?: NavPatternId;
}): Promise<HeaderNavCheck> {
  const allCandidates = [
    ...new Set(
      opts.candidatePaths
        .map((p) => p.replace(/\\/g, "/").replace(/^\/+/, ""))
        .filter((p) => p.length > 0 && isHtmlFilePath(p)),
    ),
  ];
  if (allCandidates.length === 0) {
    return { applies: false, violations: [], checkedFiles: [], unverifiableFiles: [] };
  }
  const truncated = allCandidates.length > MAX_CHECKED_FILES;
  const candidates = allCandidates.slice(0, MAX_CHECKED_FILES);

  const checkedFiles: string[] = [];
  const violations: HeaderNavViolation[] = [];
  for (const path of candidates) {
    try {
      const { content } = await opts.readFile(path);
      if (typeof content !== "string") continue;
      checkedFiles.push(path);
      for (const violation of findHeaderNavViolations(content, { navPattern: opts.navPattern })) {
        violations.push({ path, ...violation });
      }
    } catch {
      // Not readable — not checked. Other candidates may still answer.
    }
  }

  return {
    applies: checkedFiles.length > 0 && (violations.length > 0 || !truncated),
    violations,
    checkedFiles,
    unverifiableFiles: [],
  };
}

/**
 * FR-072 — the customer-facing words for each header violation kind.
 * The judge's `detail` strings carry the measured evidence (hex
 * colours, pixel sizes, contrast ratios) for the run record via
 * `headerNavDiagnostics`; the customer hears what the problem means
 * for their page, in plain words.
 */
const PLAIN_HEADER_NAV_ISSUES: Record<HeaderNavViolationKind, string> = {
  "missing-header":
    "the page has no top bar at all — no logo, links and button along the top",
  "nav-wrapped":
    "the top bar's links wrap onto a second line instead of holding one row",
  "nav-stacked":
    "the top bar's parts stack on top of each other instead of sitting in one row",
  "uneven-link-spacing": "the top bar's links are spaced unevenly",
  "cta-count": "the top bar doesn't have exactly one main button",
  "accent-mismatch":
    "the logo and the top bar's button use different colours — they should share one green",
  "link-too-small": "some of the top bar's links are too small to read comfortably",
  "link-low-contrast":
    "some of the top bar's links are hard to read against the bar behind them",
  "phone-nav-wraps":
    "on a phone the top bar's links wrap onto extra lines instead of tucking behind a menu button",
  "phone-nav-unreachable":
    "on a phone the navigation is hidden with no menu button to open it",
  "nav-pattern-mismatch": "the top bar doesn't follow the style chosen for this site",
};

/**
 * The honest user-facing sentence for a header that breaks the
 * standard.
 *
 * FR-072: the write LANDED — this judge only runs over files already
 * written — so the sentence says so, in plain words, and never asks
 * the customer to "try again" as if nothing happened. The wording is
 * a past-tense record of this run, so a re-attached failure reason
 * still reads as history on later loads.
 */
export function headerNavFailureMessage(violations: HeaderNavViolation[]): string {
  const first = violations[0];
  if (!first) {
    return (
      "The page was written with your change in it, but its top bar didn't pass the header check. " +
      "The page stays in your project exactly as written — ask me to fix the top bar and I'll put it right."
    );
  }
  const more =
    violations.length > 1 ? ` There are ${violations.length} header problems in total.` : "";
  return (
    `The page was written with your change in it, but its top bar didn't pass the header check — ` +
    `in ${first.path}, ${PLAIN_HEADER_NAV_ISSUES[first.kind]}.${more} ` +
    `The page stays in your project exactly as written — ask me to fix the top bar and I'll put it right.`
  );
}

/** The judge's raw output for the run record (FR-072) — see
 *  `designContractDiagnostics` for the channel this rides. */
export function headerNavDiagnostics(
  violations: HeaderNavViolation[],
): StructuredDiagnostic[] {
  return violations.map((v) => ({
    file: v.path,
    severity: "error",
    message: v.detail,
    source: "header-nav",
  }));
}

/** The mid-loop feedback fed back for the ONE automatic repair
 *  attempt — the same slot the layout judge's prompt uses. */
export function headerNavRepairPrompt(violations: HeaderNavViolation[]): string {
  const lines = violations
    .slice(0, 5)
    .map((v) => `- ${v.path}: ${v.detail}`)
    .join("\n");
  return (
    `Verification failed: the page's HEADER breaks the header standard:\n${lines}\n` +
    `Fix the header now: one single row — logo on the left, nav links in the middle with even ` +
    `spacing (one flex row with a shared gap, no per-link margins, no flex-wrap), exactly ONE ` +
    `primary button on the right, and the logo accent and that button in the SAME green. Nav ` +
    `links at 14px or larger with AA contrast against the header background. On phone widths ` +
    `(390px) the links collapse behind one visible menu button (hidden below the md breakpoint, ` +
    `menu button shown) — they never wrap or squeeze. Then finish.`
  );
}
