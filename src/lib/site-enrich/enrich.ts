import "server-only";

/**
 * Visual enrichment for generated static sites — the deterministic floor
 * under "premium" output.
 *
 * Models reliably write markup; they unreliably call image tools (each
 * image.generate call is an approval pause, and the 2026-11 golden run
 * shipped Ember Roast with zero images). This pass runs in code after a
 * static-site mutation and:
 *
 *   1. Materializes `<img data-litt-image="keywords">` slots and
 *      `data-litt-bg="keywords"` backgrounds into real project assets.
 *   2. Repairs broken relative refs, rehosts external hotlinks, and
 *      replaces placeholder services with real photography.
 *   3. Falls back to a generated local SVG placeholder (honest, never a
 *      broken <img>) when every provider is unavailable.
 *   4. Registers every materialized image as a real project asset
 *      (Media Tranche 1, when project context is supplied) and stamps
 *      the canonical asset id onto the tag as data-litt-asset, so the
 *      Media panel sees build imagery and each image keeps its slot
 *      identity + placement record.
 *
 * Image sourcing is free-only REAL PHOTOGRAPHY (Pexels free tier →
 * Openverse → loremflickr). AI-generated imagery is out entirely
 * (Larry ruling 2026-12-12). No paid API is ever called from here.
 */

import { createHash } from "crypto";
import { parse } from "parse5";
import { insertAssetFromUrl, type InsertAssetResult } from "@/lib/litt-intelligence/tool-handlers-v2";
import {
  BRIEF_GALLERY_MIN_PHOTOS,
  inspectBriefGallery,
  isGallerySection,
  stripRefusedSectionsFromHtml,
} from "@/lib/litt-intelligence/brief-sections";
import type { WorkspaceTransport } from "@/lib/litt-intelligence/workspace-transport";
import { inspectAssetBuffer } from "@/lib/visual-builds/security";
import type { AssetInspection, AssetPlacement } from "@/lib/visual-builds/types";
import { createProjectImageRegistrar, type ProjectImageRegistrar } from "./registration";
import { resolveSlotCandidates, resolveSlotImage, type ProviderAttempt, type ResolvedImage } from "./resolver";
import {
  descriptionDomainConflict,
  stripPlaceTokens,
  verifyImageForSubject,
} from "./gallery-verification";
import { tokenize } from "./relevance";
import {
  stampImageBlueprint,
  validateHtmlImageBlueprint,
} from "@/lib/studio/image-blueprint";
import {
  auditStaticSiteHtml,
  extractImageRefs,
  refExistsInFileSet,
  resolveRefAgainstDir,
  type VisualAudit,
} from "./audit";

export interface EnrichReport {
  filesScanned: number;
  imagesResolved: number;
  imagesFailed: number;
  placeholdersUsed: number;
  providersUsed: string[];
  /** Providers that were attempted but did not produce an image —
   *  "unconfigured" means the provider's credential env is absent. Lets
   *  run evidence name exactly which lane failed instead of guessing. */
  providersFailed: string[];
  /** Deterministic responsive repairs applied by the floor in phase 0
   *  (viewport meta insertion, fixed-grid collapse, fixed-width
   *  container conversion, flex-wrap fix, media-element rules). Count
   *  of individual repairs across all files — see applyResponsiveFloor. */
  responsiveRepairs: number;
  filesChanged: string[];
  audit: VisualAudit | null;
  /**
   * Placeholder image references still present in the entry page after
   * every repair phase — slots that fell back to the local SVG and
   * model-authored placeholder refs that could not be repaired. Empty
   * means visually complete. The caller feeds this into the quality
   * loop: a build whose report names unresolved placeholders must not
   * be declared a clean success (production defect 2026-11-11).
   */
  unresolvedPlaceholders: string[];
  /**
   * Media Tranche 1: images registered as real project_assets rows this
   * run (Media panel visibility). Registration is best-effort — a
   * failure never breaks the build — but every failure is NAMED here so
   * the gap is visible in run evidence instead of silent.
   */
  assetsRegistered: number;
  registrationFailures: string[];
  /**
   * Gallery verification (2026-12-19): placements rejected because
   * the provider's own description of the photo did not match the
   * label the slot carries on the page — one entry per rejected
   * candidate ("<slot subject>: <reason>"). A slot whose candidates
   * all mismatch resolves to nothing and is ALSO named in
   * unresolvedPlaceholders by the existing slot handling.
   */
  galleryRejections: string[];
  /**
   * Placements REFUSED because the candidate carried NO provider
   * description (the LoremFlickr lane), so the gallery check could
   * not verify it against its label. Before run 8 repeat these were
   * placed anyway and merely named here; the repeat proved that
   * lane ships unchecked photos (a desert landscape for the place
   * token "lake"), so the entries now record non-placements — the
   * slot failed honestly instead of carrying an unchecked photo.
   */
  galleryUnverified: string[];
  /**
   * Photos the placement-scope guard (run 8 repeat) kept OUT of an
   * existing page: when a run's scope is "authored" (an edit run
   * whose request does not ask for image changes), the phases that
   * INVENT placements — gallery fill/top-up and the real-photo
   * floor — do not run, and this counts how many photos they would
   * have sought (the entry page's shortfall below the photo
   * minimum). Zero in full scope. The caller surfaces the number so
   * the closing can state plainly that the edit added no photos.
   */
  suppressedPlacements: number;
  /**
   * Gallery sections removed by the gallery-integrity phase
   * (run 7, 2026-12-20): a section the page authored as a gallery
   * whose photos could not be filled ships as a heading over an
   * empty band — run 7's exact defect. When no verified photo can
   * be placed into such a section, the section is removed and its
   * heading is named here so the closing text can flag the removal
   * honestly instead of the page silently carrying a dead section.
   */
  removedEmptySections: string[];
  /**
   * sha256 of the final bytes enrichment wrote per file (2026-12-12
   * settlement read-back staleness): the agent loop records these as
   * the just-written truth, so settlement judges can prove their
   * read-back matches what was actually written instead of judging
   * a stale copy.
   */
  finalContentHashes: Record<string, string>;
  /**
   * Image-blueprint enforcement (2026-12-16): duplicate, foreign or
   * otherwise invalid blueprint slots found before placement. A file
   * named here was NOT materialized — its images were not placed
   * under a blueprint that failed — and each error is also named in
   * unresolvedPlaceholders so the quality loop cannot clean-pass.
   */
  blueprintErrors: string[];
  /**
   * Real-photo floor shortfall (run 9, 2026-12-20): set when the
   * floor owed photos (the entry page sat below MIN_REAL_PHOTOS in
   * full placement scope) and verified supply placed fewer than
   * owed. The caller surfaces it in the run's status so a short
   * page is named as short in the run's own evidence — run 9's
   * floor placed nothing and nothing anywhere said so.
   *
   * Run 11 (2026-12-21, Larry's approved package): the optional
   * `gallery` component carries the GALLERY-scoped shortfall.
   * The pair above is page-wide and can be fully satisfied while
   * the gallery itself sits short (run 10: hero + 2-in-gallery
   * = 3 page-wide, gallery at 2 of the 3 it should carry). It is
   * set when the entry page HAS a gallery section and the
   * gallery ended the pass below the in-gallery minimum:
   * `minimum` is that minimum (the judge's
   * BRIEF_GALLERY_MIN_PHOTOS, the same count as MIN_REAL_PHOTOS)
   * and `photos` is the distinct verified photos the gallery
   * actually carries, counted by the finale judge's own
   * inspection of the final page — so this record and the
   * closing's gallery verdict can never disagree. The caller
   * surfaces it in the run's status; the finale judge names it
   * in the closing.
   */
  floorShortfall?: {
    needed: number;
    placed: number;
    gallery?: { minimum: number; photos: number };
  };
}

const MAX_IMAGES_PER_RUN = 8;
// Golden acceptance requires ≥3 real photos >8 KB on the deployed entry
// page. Images persisted below this size (icons, tiny thumbs) are real
// assets but do not count toward the floor. This is also the
// IN-GALLERY minimum (run 11): the finale judge's
// BRIEF_GALLERY_MIN_PHOTOS is the same count, scoped to the
// gallery section — one number, two scopes, no drift.
const MIN_REAL_PHOTOS = 3;
const MIN_REAL_PHOTO_BYTES = 8000;

// AI-generated image hosts (Larry ruling 2026-12-12): generated imagery
// is out of site builds entirely. A model-authored reference to a
// generation host is placeholder-class — phase 3 replaces it through
// the real-photography chain or the honest labeled placeholder, and it
// is never rehosted into the project.
const GENERATED_IMAGE_HOST_RE = /(^|\.)pollinations\.ai$/i;

function isGeneratedImageUrl(url: string): boolean {
  try {
    return GENERATED_IMAGE_HOST_RE.test(new URL(url).hostname);
  } catch {
    return false;
  }
}
const BG_SLOT_RE = /<(\w+)([^>]*)\bdata-litt-bg\s*=\s*["']([^"']*)["']([^>]*)>/gi;
const SRC_ATTR_RE = /(\bsrc\s*=\s*["'])([^"']*)(["'])/i;
const STYLE_ATTR_RE = /\bstyle\s*=\s*["']([^"']*)["']/i;

// ─── Responsive floor (phase 0) ──────────────────────────────────────
//
// The deterministic floor under responsive output, sibling to the
// image floor below. The quality contract ASKS the model for a
// viewport meta and fluid layout, but nothing enforced it: a
// freeform page could ship with no viewport meta (a phone then lays
// it out at ~980px and shrinks the whole desktop page to fit — the
// "squishing" the founder reported 2026-11-29), a fixed 1100px
// container (760px of sideways overflow at phone width), a fixed
// repeat(3,1fr) grid (columns crushed/off-screen instead of
// stacking), a non-wrapping flex row of flex:1 cards (three ~110px
// text columns), or a fixed width+height image box (photos rendered
// at the wrong aspect ratio — literally squished). The composed
// path (site.compose) never produces these shapes; this phase
// repairs them in model-authored pages, deterministically, the same
// way phase 1–3 repair image refs. Repairs are overrides appended
// in ONE marked <style data-litt-responsive-floor> at the end of
// <head> (after author styles, so equal-specificity overrides win);
// author CSS is never rewritten. A page that needs nothing — the
// composed shape — comes out byte-identical.

const FLOOR_MARKER = "data-litt-responsive-floor";
const VIEWPORT_META_TAG = `<meta name="viewport" content="width=device-width, initial-scale=1">`;
/** Fixed page containers at or above this width get the fluid
 *  conversion; below it a fixed width is a component, not the page. */
const FLOOR_CONTAINER_MIN_PX = 600;
/** Phone breakpoint for the collapse overrides (matches the
 *  composed design system's 760px tier, rounded to the common
 *  small-tablet boundary the mobile gate renders around). */
const FLOOR_COLLAPSE_MAX_WIDTH = "700px";
/** Flex children repaired to this basis wrap instead of crushing. */
const FLOOR_FLEX_BASIS = "230px";

interface CssRuleLike {
  selector: string;
  decls: string;
  inMedia: boolean;
}

/** Find the index of the `}` matching the `{` at `open`, skipping
 *  quoted strings. Returns -1 when unbalanced. */
function matchingBrace(css: string, open: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < css.length; i++) {
    const ch = css[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Tolerant top-level CSS rule scan: (selector, declarations) pairs,
 *  with rules nested in @media/@supports flagged inMedia. Comments
 *  are stripped; @keyframes/@font-face blocks are skipped. */
function parseCssRules(css: string, inMedia = false, out: CssRuleLike[] = []): CssRuleLike[] {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  let i = 0;
  while (i < clean.length) {
    const open = clean.indexOf("{", i);
    if (open === -1) break;
    const close = matchingBrace(clean, open);
    if (close === -1) break;
    const prelude = clean.slice(i, open).trim();
    const block = clean.slice(open + 1, close);
    if (/^@(media|supports)\b/i.test(prelude)) {
      parseCssRules(block, true, out);
    } else if (prelude.startsWith("@")) {
      // @font-face/@keyframes/etc — not layout rules.
    } else if (prelude) {
      out.push({ selector: prelude.replace(/\s+/g, " "), decls: block, inMedia });
    }
    i = close + 1;
  }
  return out;
}

function declValue(decls: string, prop: string): string | null {
  const m = decls.match(new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, "i"));
  return m ? m[1].trim() : null;
}

// ─── Minimal DOM check for the flex repair ───────────────────────────
// Models write the card-row shape two ways: a descendant selector
// (.plans .plan) or sibling class names (.plans wrapping .plan
// elements). The second is invisible to selector algebra, so verify
// it against the parsed document: an element matching the parent
// compound must actually contain an element matching the child
// compound. Only simple tag/class compounds are verified this way.

interface FloorP5Node {
  tagName?: string;
  attrs?: Array<{ name: string; value: string }>;
  childNodes?: FloorP5Node[];
}

function parseClassCompound(selector: string): { tag: string | null; classes: string[] } | null {
  const m = selector.trim().match(/^([a-z][a-z0-9]*)?((?:\.[a-z0-9_-]+)+)$/i);
  if (!m) return null;
  return { tag: m[1]?.toLowerCase() ?? null, classes: m[2].split(".").filter(Boolean) };
}

function nodeMatchesCompound(node: FloorP5Node, c: { tag: string | null; classes: string[] }): boolean {
  if (!node.tagName) return false;
  if (c.tag && node.tagName !== c.tag) return false;
  const cls = node.attrs?.find((a) => a.name === "class")?.value ?? "";
  const have = new Set(cls.split(/\s+/).filter(Boolean));
  return c.classes.every((k) => have.has(k));
}

function hasDescendantMatching(node: FloorP5Node, c: { tag: string | null; classes: string[] }): boolean {
  for (const child of node.childNodes ?? []) {
    if (nodeMatchesCompound(child, c) || hasDescendantMatching(child, c)) return true;
  }
  return false;
}

function flexPairInDocument(
  html: string,
  parentSelector: string,
  childSelector: string,
): boolean {
  const parent = parseClassCompound(parentSelector);
  const child = parseClassCompound(childSelector);
  if (!parent || !child) return false;
  const doc = parse(html) as FloorP5Node;
  let found = false;
  const walk = (node: FloorP5Node) => {
    if (found) return;
    if (nodeMatchesCompound(node, parent) && hasDescendantMatching(node, child)) {
      found = true;
      return;
    }
    for (const c of node.childNodes ?? []) walk(c);
  };
  walk(doc);
  return found;
}

/** True when a grid-template-columns value is a FIXED track list:
 *  repeat(N≥2, 1fr/length) or ≥2 explicit 1fr/length tracks. Anything
 *  with minmax()/auto-fit/auto-fill is already fluid. */
function isFixedGridTracks(value: string): boolean {
  const v = value.replace(/\s+/g, " ").trim();
  if (/minmax\(|auto-fit|auto-fill/i.test(v)) return false;
  const rep = v.match(/^repeat\(\s*(\d+)\s*,\s*(.+)\)$/i);
  if (rep) {
    const n = parseInt(rep[1], 10);
    const track = rep[2].trim();
    return n >= 2 && /^(1fr|[\d.]+(px|rem|em|%))$/i.test(track);
  }
  const tracks = v.split(" ");
  return (
    tracks.length >= 2 &&
    tracks.every((t) => /^(1fr|[\d.]+(px|rem|em|%))$/i.test(t))
  );
}

/** True when the rule's margins centre it horizontally (the
 *  page-container signature when combined with a fixed px width). */
function hasAutoInlineMargins(decls: string): boolean {
  const margin = declValue(decls, "margin");
  if (margin) {
    const parts = margin.split(/\s+/);
    if (parts.length === 1 && parts[0] === "auto") return true;
    if (parts.length >= 2 && parts[1] === "auto") return true;
  }
  const inline = declValue(decls, "margin-inline");
  if (inline && /(^|\s)auto(\s|$)/.test(inline)) return true;
  const left = declValue(decls, "margin-left");
  const right = declValue(decls, "margin-right");
  return left === "auto" && right === "auto";
}

/**
 * Apply the responsive floor to one HTML document. Returns the
 * (possibly unchanged) document and the repair labels applied.
 * Idempotent: the floor marker short-circuits a second pass, and
 * every transform removes the pattern it repairs.
 */
export function applyResponsiveFloor(html: string): { html: string; repairs: string[] } {
  const repairs: string[] = [];
  if (!/<head\b[^>]*>/i.test(html)) return { html, repairs };
  if (html.includes(FLOOR_MARKER)) return { html, repairs };
  let out = html;

  // 1. Viewport meta — without it a phone lays the page out at
  // ~980px and scales the result down to fit: the whole page
  // renders as a shrunken desktop site.
  if (!/<meta\b[^>]*\bname\s*=\s*["']viewport["']/i.test(out)) {
    out = out.replace(/<head\b[^>]*>/i, (m) => `${m}\n${VIEWPORT_META_TAG}`);
    repairs.push("viewport");
  }

  // Gather author CSS (style blocks only — inline style attributes
  // are per-element components, not page layout, and are left alone).
  const styleBlocks = [...out.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]);
  const rules = parseCssRules(styleBlocks.join("\n"));
  // Selectors the author already handles inside a media query,
  // split per list member (".a,.b{...}" covers both .a and .b).
  const mediaSelectors = new Set(
    rules
      .filter((r) => r.inMedia)
      .flatMap((r) => r.selector.split(",").map((s) => s.trim())),
  );
  const mediaCovered = (selector: string) =>
    selector
      .split(",")
      .map((s) => s.trim())
      .every((s) => mediaSelectors.has(s));
  const topRules = rules.filter((r) => !r.inMedia);

  const baseParts: string[] = [];
  const collapseParts: string[] = [];

  // 2. Media elements: the standard responsive-images floor, only
  // when the page carries media and no author rule already gives
  // img a max-width (the composed design system does — it is left
  // completely untouched).
  const hasMedia = /<(img|video|iframe)\b/i.test(out);
  const imgCovered = rules.some(
    (r) =>
      r.selector.split(",").map((s) => s.trim()).includes("img") &&
      declValue(r.decls, "max-width") !== null,
  );
  if (hasMedia && !imgCovered) {
    baseParts.push("img,video,iframe{max-width:100%}", "img,video{height:auto}");
    repairs.push("media-fluid");
  }

  // 2b. Fixed image boxes: a rule pinning BOTH width and height on
  // an img selector renders every photo at the box's aspect ratio —
  // a 4:3 photo under a 320x200 rule comes out vertically squished.
  // Override under the author's own selector (equal specificity,
  // and the floor is appended later, so it wins): height returns to
  // the natural ratio and width caps at the container.
  for (const rule of topRules) {
    const lastCompound = rule.selector.split(/[\s>+~]/).pop() ?? "";
    if (!/^img\b/i.test(lastCompound)) continue;
    const w = declValue(rule.decls, "width");
    const h = declValue(rule.decls, "height");
    if (!w || !h || !/px|%/.test(w) || !/px/.test(h)) continue;
    baseParts.push(`${rule.selector}{height:auto;max-width:100%}`);
    repairs.push(`imgbox:${rule.selector}`);
  }

  // 3. Fixed-width centred containers: width:1100px + margin auto
  // is a desktop-only page shell. Convert to fluid-with-cap —
  // pixel-identical at desktop widths, fluid below the cap.
  for (const rule of topRules) {
    const width = declValue(rule.decls, "width");
    if (!width) continue;
    const px = width.match(/^(\d+(?:\.\d+)?)px$/i);
    if (!px || parseFloat(px[1]) < FLOOR_CONTAINER_MIN_PX) continue;
    if (declValue(rule.decls, "max-width") !== null) continue;
    if (!hasAutoInlineMargins(rule.decls)) continue;
    baseParts.push(`${rule.selector}{width:100%;max-width:${px[1]}px}`);
    repairs.push(`container:${rule.selector}`);
  }

  // 4. Fixed-track grids: repeat(3,1fr) and friends keep their
  // column count at phone width, so cards crush or run off-screen
  // instead of stacking. Collapse to one column on small screens —
  // unless the author already collapses this selector in a media
  // query of their own.
  for (const rule of topRules) {
    if (!/grid/i.test(declValue(rule.decls, "display") ?? "")) continue;
    const tracks = declValue(rule.decls, "grid-template-columns");
    if (!tracks || !isFixedGridTracks(tracks)) continue;
    if (mediaCovered(rule.selector)) continue;
    collapseParts.push(`${rule.selector}{grid-template-columns:1fr}`);
    repairs.push(`grid:${rule.selector}`);
  }

  // 5. Flex card rows: a display:flex parent whose descendant rule
  // gives children flex:1 (the .plans/.plan shape) squeezes every
  // card into an equal slice of a phone screen. Wrap the row and
  // give children a floor basis so they stack instead of crushing.
  for (const parent of topRules) {
    if (!/flex/i.test(declValue(parent.decls, "display") ?? "")) continue;
    if (declValue(parent.decls, "flex-wrap") === "wrap") continue;
    if (mediaCovered(parent.selector)) continue;
    for (const child of topRules) {
      if (child === parent) continue;
      // Two author shapes: a descendant selector (.plans .plan), or
      // sibling class names (.plans wrapping .plan elements) — the
      // second is verified against the document tree.
      const descendantForm =
        child.selector.startsWith(parent.selector) &&
        /^[\s>+~]/.test(child.selector.slice(parent.selector.length));
      if (!descendantForm && !flexPairInDocument(out, parent.selector, child.selector)) {
        continue;
      }
      const flex = declValue(child.decls, "flex");
      const grow = declValue(child.decls, "flex-grow");
      const grows =
        (flex !== null && /^1(\s|$)/.test(flex)) ||
        (grow !== null && parseFloat(grow) >= 1);
      if (!grows) continue;
      // Card-like children only: a lone growing FILLER (the dotted
      // leader in a menu row — flex:1, no padding/background/border
      // box) is doing its job by stretching and must not be wrapped.
      const cardLike =
        declValue(child.decls, "padding") !== null ||
        declValue(child.decls, "background") !== null ||
        declValue(child.decls, "background-color") !== null ||
        /(?:^|;)\s*border\s*:/.test(child.decls);
      if (!cardLike) continue;
      collapseParts.push(`${parent.selector}{flex-wrap:wrap}`);
      collapseParts.push(`${child.selector}{flex:1 1 ${FLOOR_FLEX_BASIS}}`);
      repairs.push(`flex:${parent.selector}`);
      break;
    }
  }

  if (baseParts.length > 0 || collapseParts.length > 0) {
    const css =
      baseParts.join("") +
      (collapseParts.length > 0
        ? `@media (max-width:${FLOOR_COLLAPSE_MAX_WIDTH}){${collapseParts.join("")}}`
        : "");
    const styleTag = `<style ${FLOOR_MARKER}>${css}</style>`;
    if (/<\/head\s*>/i.test(out)) {
      out = out.replace(/<\/head\s*>/i, (m) => `${styleTag}\n${m}`);
    } else {
      out = out.replace(/<head\b[^>]*>/i, (m) => `${m}\n${styleTag}`);
    }
  }
  return { html: out, repairs };
}

const PLACEHOLDER_SVG_PATH = "assets/images/placeholder.svg";
const PLACEHOLDER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900" viewBox="0 0 1600 900"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1a1a22"/><stop offset="1" stop-color="#2c2c38"/></linearGradient></defs><rect width="1600" height="900" fill="url(#g)"/><circle cx="800" cy="400" r="90" fill="none" stroke="#5a5a6e" stroke-width="3" opacity="0.6"/><rect x="770" y="470" width="60" height="8" rx="4" fill="#5a5a6e" opacity="0.6"/></svg>`;
/**
 * Last-resort inline placeholder (2026-12-12 dog proof): when every
 * provider fails AND the placeholder file cannot be written, slots
 * were left src-less — a broken <img> showing alt text only, hero
 * included. A data-URI always loads, so a slot NEVER ships src-less;
 * the slot is still counted unresolved so the run cannot claim a
 * visually complete build.
 */
export const PLACEHOLDER_DATA_URI = `data:image/svg+xml;utf8,${encodeURIComponent(PLACEHOLDER_SVG)}`;

function slotKeywords(attr: string, fallback: string): string {
  const kw = attr.trim();
  return kw || fallback;
}

// ─── Placement records (Media Tranche 1) ─────────────────────────────
// A materialized image keeps its identity: the placement says which
// page, which section, and what the slot was for, and the page itself
// carries the canonical asset id (data-litt-asset) instead of having
// the slot label stripped. Purpose/aspect/focal are read from authored
// attributes when the markup declares them (data-litt-slot,
// data-litt-aspect, data-litt-focal="x,y"); focal defaults to center.

function slugifyHint(text: string): string | null {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || null;
}

const SECTION_TAG_RE = /<(section|header|footer|main|article)\b([^>]*)>/gi;
const HEADING_TAG_RE = /<h[1-3]\b[^>]*>([\s\S]{0,160}?)<\/h[1-3]>/gi;

/** Nearest preceding section/heading hint for a position in the page. */
export function sectionHintBefore(html: string, index: number): string | null {
  const prefix = html.slice(0, Math.max(0, index));
  let sectionHint: string | null = null;
  for (const m of prefix.matchAll(SECTION_TAG_RE)) {
    const attrs = m[2] ?? "";
    const id = attrs.match(/\bid\s*=\s*["']([^"']+)["']/i)?.[1];
    const cls = attrs.match(/\bclass\s*=\s*["']([^"']+)["']/i)?.[1]?.trim().split(/\s+/)[0];
    sectionHint = slugifyHint(id ?? cls ?? m[1]);
  }
  let headingHint: string | null = null;
  for (const m of prefix.matchAll(HEADING_TAG_RE)) {
    const text = (m[1] ?? "").replace(/<[^>]*>/g, " ").trim();
    headingHint = slugifyHint(text);
  }
  // The structural section wins when one precedes the slot — section_key
  // names the page section the asset belongs to; the nearest heading is
  // the fallback for markup without section containers.
  return sectionHint ?? headingHint;
}

function tagAttr(raw: string, name: string): string | null {
  const m = raw.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, "i"));
  return m ? m[1] : null;
}

function focalFromTag(raw: string): { focalX: number; focalY: number } {
  const clamp = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5);
  const pair = tagAttr(raw, "data-litt-focal");
  if (pair) {
    const [x, y] = pair.split(",").map((s) => Number.parseFloat(s.trim()));
    return { focalX: clamp(x), focalY: clamp(y) };
  }
  return { focalX: 0.5, focalY: 0.5 };
}

/** Measured dimensions as a reduced "W:H" ratio string, when known. */
function measuredRatio(inspection: AssetInspection | undefined): string | null {
  const w = inspection?.width ?? null;
  const h = inspection?.height ?? null;
  if (!w || !h) return null;
  let a = w;
  let b = h;
  while (b) {
    const t = a % b;
    a = b;
    b = t;
  }
  const gcd = a || 1;
  return `${Math.round(w / gcd)}:${Math.round(h / gcd)}`;
}

interface SlotPlacementInput {
  page: string;
  slotKind: AssetPlacement["slotKind"];
  sectionKey: string | null;
  purpose: string | null;
  aspectRatio: string | null;
  focalX: number;
  focalY: number;
}

function placementFromTag(
  raw: string,
  page: string,
  slotKind: AssetPlacement["slotKind"],
  htmlSnapshot: string,
  index: number,
): SlotPlacementInput {
  return {
    page,
    slotKind,
    sectionKey: sectionHintBefore(htmlSnapshot, index),
    purpose:
      tagAttr(raw, "data-litt-blueprint-purpose") ?? tagAttr(raw, "data-litt-slot"),
    // Aspect stays authored-or-measured: the blueprint aspect is the
    // plan the rendered check judges against, not a claim about the
    // placed file's real ratio.
    aspectRatio: tagAttr(raw, "data-litt-aspect"),
    ...focalFromTag(raw),
  };
}

/** Site-chrome vocabulary: frequent on every page, never describes the
 *  subject, and dilutes provider-side relevance matching. */
const FLOOR_CHROME_TOKENS = new Set([
  "menu", "contact", "home", "about", "shop", "blog", "cart", "search",
  "login", "signup", "signin", "register", "account", "copyright",
  "rights", "reserved", "follow", "share", "read", "more", "learn",
  "welcome", "hello", "skip", "content",
]);

/**
 * Stock-photo-friendly keywords for the real-photo floor: the page's
 * most frequent BODY-content tokens. Title/h1 strings lead with the
 * site's brand name ("Ember Roast — Premium Coffee Roastery"), which
 * stock providers can never match — the relevance gate then rejects
 * every candidate and the floor ships short. Body copy repeats the
 * actual subject matter, so its frequent tokens are what stock
 * metadata can satisfy. Returns "" when the page carries too little
 * text to measure — the caller falls back to the title/h1 base.
 */
/** Decode the HTML entities generated pages actually carry, so
 *  "&amp;" in a title does not tokenize into a stock keyword —
 *  run 7's floor distilled the label "dog gentle groom lake spring
 *  amp" from "Gentle Grooming &amp; Spa…", a string no provider
 *  description could ever cover. */
function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&(?:[a-z][a-z0-9]+|#\d+|#x[0-9a-f]+);/gi, " ")
    .replace(/&/g, " ");
}

/** Exported for the image.stock tool handler (tool-handlers-v2.ts),
 *  which derives the project's page subject from the persisted
 *  page exactly the way enrichment does — one distillation, one
 *  gate, on every placement path. */
export function stockKeywordsFromHtml(html: string, limit = 6): string {
  const text = decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      // Bracketed placeholders ("[Your price]", "[Your opening
      // hours]") are furniture, not subject matter — run 7's floor
      // distilled "dog your groom gentle price brush" from them and
      // the subject "dog your" verified against nothing.
      .replace(/\[[^\]]*\]/g, " "),
  );
  const freq = new Map<string, number>();
  for (const token of tokenize(text)) {
    freq.set(token, (freq.get(token) ?? 0) + 1);
  }
  const picked = [...freq.entries()]
    .filter(([token, n]) => n >= 2 && !FLOOR_CHROME_TOKENS.has(token))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([token]) => token);
  // Fewer than three measurable content tokens means the page is too
  // sparse to distill — the caller's title/h1 base carries more signal.
  return picked.length >= 3 ? picked.join(" ") : "";
}

/** Animal tokens that anchor a photo subject (mirrors the anchor
 *  vocabulary in relevance.ts / gallery-verification.ts). */
const PHOTO_SUBJECT_ANIMALS = new Set([
  "dog", "puppy", "cat", "kitten", "pet", "horse", "bird", "fish",
]);

/**
 * The distilled two-token photo subject for the gallery fill and
 * the real-photo floor — ONE distillation for every placement the
 * pipeline invents (run 9, 2026-12-20). Place-name tokens are
 * stripped first (run 8 repeat: "groom lake" chased the scenery
 * word), then the subject is cut to two tokens a real provider
 * description can actually cover at the placement bar. The cut
 * prefers ACTIVITY + ANIMAL: raw frequency alone paired "groom"
 * with "bath" on run 9's page (the services list repeats bath
 * words), and a subject whose two tokens rarely co-occur in one
 * alt text ("groom" AND "bath") starves verification even with
 * healthy providers — while the page's animal is the anchor the
 * placement rule itself demands in every photo. When an animal
 * token is among the distilled keywords but outside the first
 * two, it takes the second seat.
 */
/** Quantifiers, possessives and function words that survive the
 *  frequency tokenizer but can never be a photo subject — the
 *  coffee-roastery page distilled "coffee all" ("all coffee, all
 *  roasted fresh"), a label no stock description covers. Filtered
 *  only here, where tokens become a verification label; the
 *  shared keyword string keeps its existing shape for its other
 *  callers. */
const SUBJECT_FILLER_TOKENS = new Set([
  "all", "our", "your", "their", "every", "each", "any", "both",
  "more", "most", "other", "another", "such", "own", "same",
  "per", "via", "also", "just",
]);

/** Section/chrome words that can flood a page-frequency distillation
 *  (nav + heading + brand repetition) but never describe what a photo
 *  shows. "gallery" is already a tokenizer stopword; the rest ride
 *  along in service/hours copy. Filtered only for subject labels. */
const SUBJECT_CHROME_TOKENS = new Set([
  "gallery", "photo", "photos", "image", "images", "picture", "pictures",
  "section", "service", "services", "hour", "hours", "contact", "menu",
  "home", "about", "welcome", "quality", "care", "local", "area",
  "price", "prices", "visit", "book", "booking", "appointment",
]);

/** The page's OWN authored image subjects: blueprint queries stamped
 *  on PLACED slots. Unmaterialized slot keywords are deliberately
 *  excluded — those captions may be exactly what just failed
 *  verification (run 7's specific gallery captions), and retrying
 *  them as top-up labels burns the candidate pool the floor needs.
 *  Placed-slot queries are proven vocabulary — the composer chose
 *  them for this page and the landed photos verified against
 *  them — while body-frequency
 *  distillation can be flooded by the brand name repeated in the
 *  title/nav/hero/footer (2026-12-30 staging: "Paws Gallery Austin"
 *  distilled the top-up subject "paw austin", a label no provider
 *  description can cover, so the requested fourth gallery photo
 *  never placed even though three gallery slots had landed under
 *  "dog grooming bath" / "happy groomed dog" / "puppy grooming"). */
function authoredImageSubjects(html: string): string[] {
  const subjects: string[] = [];
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    const query = tag.match(
      /\bdata-litt-blueprint-query\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
    );
    if (!query) continue;
    // Gallery placements only: a hero slot's subject anchoring the
    // gallery top-up re-aims it at a label the pool was not tuned
    // against (run 7's hero "dog grooming" vs the gallery fill's
    // body-distilled subject). Unstamped-purpose tags (older pages)
    // still count — absence of the stamp is not evidence of hero.
    const purpose = tag.match(
      /\bdata-litt-blueprint-purpose\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
    );
    const slot = tag.match(/\bdata-litt-slot\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const purposeValue = (purpose?.[1] ?? purpose?.[2] ?? "").toLowerCase();
    const slotValue = (slot?.[1] ?? slot?.[2] ?? "").toLowerCase();
    if (
      (purposeValue && purposeValue !== "gallery") ||
      (slotValue && slotValue !== "gallery")
    ) {
      continue;
    }
    const value = decodeHtmlEntities(query[1] ?? query[2] ?? "").trim();
    if (value && !subjects.includes(value)) subjects.push(value);
  }
  return subjects;
}

/** Authored subjects that actually belong to THIS page: a subject
 *  sharing no token with the page copy, the brief/fallback, or the
 *  animal anchors is a failed/off-topic slot label (run 13's page
 *  carried seven nonsense slots whose subjects must not become the
 *  floor's vocabulary). Landed gallery subjects share their animal/
 *  activity tokens with the page by construction. */
function authoredSubjectsForPage(html: string, fallback: string): string[] {
  const pageTokens = new Set([
    ...stockKeywordsFromHtml(html, 24).split(/\s+/).filter(Boolean),
    ...tokenize(fallback),
  ]);
  return authoredImageSubjects(html).filter((subject) =>
    tokenize(subject).some(
      (token) => pageTokens.has(token) || PHOTO_SUBJECT_ANIMALS.has(token),
    ),
  );
}

/** Brand tokens from the title's first segment and the h1: the
 *  business name ("Paws Gallery Austin") is WHERE/WHO, never WHAT a
 *  photo shows — the same rule stripPlaceTokens applies to towns,
 *  extended to the brand itself. A brand token that is also an
 *  authored image subject or an animal anchor survives (a business
 *  literally named "Dog Grooming" keeps its subject words). */
function brandSubjectTokens(html: string, authoredTokens: Set<string>): Set<string> {
  const brand = new Set<string>();
  const title = decodeHtmlEntities(
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "",
  ).split(/\s+[—–|-]\s+/)[0] ?? "";
  const h1 = decodeHtmlEntities(
    html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]*>/g, " ") ?? "",
  );
  for (const token of tokenize(`${title} ${h1}`)) {
    if (!authoredTokens.has(token) && !PHOTO_SUBJECT_ANIMALS.has(token)) {
      brand.add(token);
    }
  }
  return brand;
}

function subjectTokenPool(html: string, fallback: string): string[] {
  const authored = authoredSubjectsForPage(html, fallback);
  const authoredFreq = new Map<string, number>();
  for (const token of tokenize(authored.join(" "))) {
    authoredFreq.set(token, (authoredFreq.get(token) ?? 0) + 1);
  }
  // Brand stripping must not eat the subject itself: a token the
  // brief/fallback or an authored subject names ("groom" in
  // "Spring Lake Dog Grooming") is WHAT the photo shows even when
  // it also rides in the business name.
  const protectedTokens = new Set([
    ...authoredFreq.keys(),
    ...tokenize(fallback),
  ]);
  // Placed-slot vocabulary anchors the subject only when it
  // collectively repeats an animal + activity ("dog grooming
  // bath" / "happy groomed dog" / "puppy grooming" on the
  // 2026-12-30 staging page). A single specific caption that
  // happened to land ("puppy's first haircut", run 7) must not
  // re-aim the top-up at "first puppy" — body frequency carries
  // the subject there, exactly as before.
  const authoredAnchors =
    [...authoredFreq.entries()].some(
      ([token, n]) => n >= 2 && PHOTO_SUBJECT_ANIMALS.has(token),
    ) &&
    [...authoredFreq.entries()].some(
      ([token, n]) => n >= 2 && !PHOTO_SUBJECT_ANIMALS.has(token),
    );
  // Brand stripping only once placed-slot vocabulary anchors the
  // subject: without it, the old body-frequency head ("dog
  // gentle" on run 7's page) is the label the pool was tuned
  // against, and stripping brand words re-aims every resolve at
  // a stricter label the same pool cannot cover.
  const brand = authoredAnchors
    ? brandSubjectTokens(html, protectedTokens)
    : new Set<string>();
  const usable = (token: string): boolean =>
    !SUBJECT_FILLER_TOKENS.has(token) &&
    !SUBJECT_CHROME_TOKENS.has(token) &&
    !brand.has(token) &&
    stripPlaceTokens(token) === token;
  const pool: string[] = [];
  const push = (token: string) => {
    if (usable(token) && !pool.includes(token)) pool.push(token);
  };
  // Anchoring authored subjects first, most-repeated token first:
  // the page's own placed-slot vocabulary outranks body frequency
  // (which the repeated brand name can flood).
  if (authoredAnchors) {
    for (const [token] of [...authoredFreq.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    )) {
      push(token);
    }
  }
  for (const token of stockKeywordsFromHtml(html, 12).split(/\s+/)) push(token);
  for (const token of tokenize(fallback)) push(token);
  return pool;
}

export function distilledPhotoSubject(html: string, fallback: string): string {
  const pool = subjectTokenPool(html, fallback);
  if (pool.length === 0) return fallback;
  const animal = pool.find((t) => PHOTO_SUBJECT_ANIMALS.has(t));
  if (animal) {
    // Preserve pool order when the animal already heads the pool
    // ("dog groom", the phrasing providers index) — reversing to
    // "groom dog" changes the resolver's head noun and starves
    // candidate selection against the same pool (run 7 shape).
    if (pool[0] === animal && pool[1]) return `${animal} ${pool[1]}`;
    const companion = pool.find((t) => t !== animal);
    return companion ? `${companion} ${animal}` : animal;
  }
  return pool.slice(0, 2).join(" ") || fallback;
}

/**
 * Ordered subject candidates for placements the pipeline invents
 * (gallery fill/top-up, real-photo floor): the distilled subject
 * first, then each authored slot subject on the page. One subject
 * starving verification (brand-flooded distillation, a thin provider
 * pool for that phrasing) must not end the attempt — the next
 * candidate is vocabulary this same page already placed photos
 * under. Every candidate is still a full verification label:
 * verified-or-nothing is unchanged, only the label rotates.
 */
export function galleryPhotoSubjects(html: string, fallback: string): string[] {
  const subjects: string[] = [];
  const push = (subject: string) => {
    const normalized = tokenize(subject).slice(0, 3).join(" ");
    if (normalized && !subjects.includes(normalized)) subjects.push(normalized);
  };
  const distilled = distilledPhotoSubject(html, fallback);
  push(distilled);
  // Authored alternates must cover the distilled subject's tokens:
  // a specific caption ("groomer brushing fluffy dog") verifies
  // hardest and rotating onto it burns the candidate pool the
  // floor needs (run 7), while a placed subject covering the same
  // animal+activity ("dog grooming bath", "puppy grooming") is
  // proven vocabulary for this page.
  const distilledTokens = tokenize(distilled);
  const covers = (authoredTokens: string[], token: string): boolean =>
    authoredTokens.some(
      (t) =>
        t === token ||
        t.startsWith(token) ||
        token.startsWith(t) ||
        (token === "dog" && t === "puppy") ||
        (token === "puppy" && t === "dog") ||
        (token === "cat" && t === "kitten") ||
        (token === "kitten" && t === "cat"),
    );
  for (const authored of authoredSubjectsForPage(html, fallback)) {
    const authoredTokens = tokenize(authored);
    if (distilledTokens.every((token) => covers(authoredTokens, token))) {
      push(authored);
    }
  }
  if (subjects.length === 0) push(fallback);
  return subjects;
}

// ─── Gallery sections (run-7 gallery integrity) ─────────────────────
//
// Run 7 shipped a Gallery section as a heading over an EMPTY band:
// the section's slots carried specific captions no provider
// description could cover, the slots dropped (correctly — run 5's
// rule), and nothing anywhere asked whether the SECTION that
// survived still contained a photo. The floor appended a second
// gallery elsewhere instead of filling the authored one, and when
// its own resolves failed there was no gallery at all. These helpers
// locate authored gallery sections so the integrity phase can fill
// them in place — or remove them, named on the report, when no
// verified photo can be placed.

export interface GallerySectionSpan {
  /** Byte offset of the section's opening tag. */
  start: number;
  /** Byte offset just past the section's closing tag. */
  end: number;
  /** The section's first heading text ("Gallery"), for reporting. */
  heading: string;
  /** Distinct local raster photos the section currently carries. */
  photoCount: number;
}

function sectionHeadingText(inner: string): string {
  const m = inner.match(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i);
  if (!m) return "";
  return decodeHtmlEntities(m[1].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

// Gallery-section IDENTIFICATION is the finale judge's
// isGallerySection (brief-sections.ts), imported above — one
// shared definition since run 11 (2026-12-21). This module used
// to carry its own copy (class and id tested together, the
// judge's class-or-id); the copies could disagree about edge
// shapes, so the section the floor filled was not provably the
// section the judge counted. findGallerySections below supplies
// the spans; the predicate that decides "is a gallery" is the
// judge's.

/**
 * Every gallery section in the document, with its photo count as
 * judged by the caller's counter (which knows the workspace file
 * set). Nested sections are matched by depth; an unbalanced
 * document yields the sections that did close.
 */
export function findGallerySections(
  html: string,
  countPhotos: (inner: string) => number,
): GallerySectionSpan[] {
  const out: GallerySectionSpan[] = [];
  const stack: Array<{ start: number; openTag: string; innerStart: number }> = [];
  const tagRe = /<section\b[^>]*>|<\/section\s*>/gi;
  for (const m of html.matchAll(tagRe)) {
    const tag = m[0];
    if (tag.startsWith("</")) {
      const open = stack.pop();
      if (!open) continue;
      const inner = html.slice(open.innerStart, m.index ?? 0);
      if (isGallerySection(open.openTag, inner)) {
        out.push({
          start: open.start,
          end: (m.index ?? 0) + tag.length,
          heading: sectionHeadingText(inner),
          photoCount: countPhotos(inner),
        });
      }
    } else if (!tag.endsWith("/>")) {
      stack.push({ start: m.index ?? 0, openTag: tag, innerStart: (m.index ?? 0) + tag.length });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Insert photo markup into a gallery section: inside its grid
 *  container when one exists, otherwise in a new grid div just
 *  before the section closes. */
export function insertIntoGallerySection(
  html: string,
  section: GallerySectionSpan,
  imgsHtml: string,
): string {
  const sectionHtml = html.slice(section.start, section.end);
  const grid = sectionHtml.match(
    /<div\b[^>]*\bclass\s*=\s*["'][^"']*(?:grid|gallery)[^"']*["'][^>]*>/i,
  );
  let next: string;
  if (grid && grid.index !== undefined) {
    const at = grid.index + grid[0].length;
    next = sectionHtml.slice(0, at) + imgsHtml + sectionHtml.slice(at);
  } else {
    next = sectionHtml.replace(
      /<\/section\s*>\s*$/i,
      (m) =>
        `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px;">${imgsHtml}</div>${m}`,
    );
  }
  return html.slice(0, section.start) + next + html.slice(section.end);
}

/** Escape a provider description for use inside an alt attribute. */
function escapeAltText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/** One gallery-fill photo: verified against the section's subject
 *  before placement. Its alt is the placed photo's OWN provider
 *  description when the provider returned one (run 13, 2026-12-21:
 *  the synthetic `${subject} — photo ${n}` alt described the query,
 *  not the photo, so alts did not match the rendered images); the
 *  subject form remains only for placements whose provider returned
 *  no description at all. */
function galleryFillImg(sitePath: string, subject: string, n: number, assetId?: string | null, description?: string | null): string {
  const alt = escapeAltText(description?.trim() ? description.trim() : `${subject} — photo ${n}`);
  const assetAttr = assetId ? ` data-litt-asset="${assetId}"` : "";
  return `<img src="${sitePath}"${assetAttr} alt="${alt}" style="width:100%;height:220px;object-fit:cover;border-radius:12px;display:block;" loading="lazy">`;
}

/** Rewrite an <img> tag's alt with the placed photo's own provider
 *  description (quote-aware, mirroring the src replacement in the
 *  phase-1 slot materialization). Inserts the attribute when the tag
 *  carries none. */
function setImgAltText(tag: string, description: string): string {
  const alt = escapeAltText(description);
  if (/\salt\s*=\s*("[^"]*"|'[^']*')/i.test(tag)) {
    return tag.replace(/\salt\s*=\s*("[^"]*"|'[^']*')/i, ` alt="${alt}"`);
  }
  return tag.replace(/<img\b/i, `<img alt="${alt}"`);
}

/**
 * Enrich the static site in a workspace. Runs server-side; returns a
 * report describing exactly what was materialized — the caller surfaces
 * it (progress event / run evidence). Never throws: enrichment failure
 * must degrade to the unenriched artifact, not break the run.
 */
export async function enrichStaticSiteVisuals(
  transport: WorkspaceTransport,
  opts: {
    topicKeywords?: string;
    maxImages?: number;
    /** Project context for asset registration (Media Tranche 1). When
     *  absent, enrichment behaves exactly as before: files only. */
    projectId?: string;
    userId?: string;
    workspaceId?: string;
    /**
     * Placement scope (run 8 repeat, 2026-12-20): "full" (default)
     * runs every phase as before. "authored" confines the pass to
     * the page's OWN authored markup — slot materialization and ref
     * repair still run, but the phases that INVENT placements
     * (gallery fill/top-up, the real-photo floor) are skipped, so a
     * run that did not ask for image changes (a headline edit, a
     * copy tweak) cannot add, remove, or replace photos on an
     * existing page. The repeat's desert-road photo materialized
     * exactly that way: the headline edit's own closing claimed a
     * text-only change while a re-triggered enrichment topped the
     * gallery up behind it.
     */
    placementScope?: "full" | "authored";
    /**
     * Section kinds the brief explicitly refused (2026-12-29 Paws
     * staging): enrichment is generation too — its real-photo floor
     * appended a litt-gallery section to a page whose brief said
     * "no gallery section", and the verifier then failed the build
     * generation itself had dirtied. Refused sections are stripped
     * as repair and never re-invented by fill/top-up/floor; the
     * photo floor yields to the user's constraint.
     */
    refusedSections?: Iterable<string>;
    /**
     * Gallery photo count the brief explicitly requested
     * (2026-12-30 staging: "at least four photos" shipped 3 and
     * closed unqualified). When set above the floor minimum, the
     * gallery fill/top-up/floor buy to THIS count and the final
     * shortfall record judges against it — the customer's number
     * outranks the 3-photo floor. Absent: floor minimum, as
     * before. A refused gallery still suppresses every phase.
     */
    galleryMinPhotos?: number;
    /** Public origin of the site when known (e.g. https://example.com).
     *  og:image is stamped only as an absolute URL: a placed local
     *  photo joined to this origin, or an already-absolute ref.
     *  Without an origin the stamp is honestly absent — scrapers
     *  cannot use a relative og:image (PR #1366 round 1). */
    siteOrigin?: string;
  } = {},
): Promise<EnrichReport> {
  const report: EnrichReport = {
    filesScanned: 0,
    imagesResolved: 0,
    imagesFailed: 0,
    placeholdersUsed: 0,
    providersUsed: [],
    providersFailed: [],
    responsiveRepairs: 0,
    filesChanged: [],
    audit: null,
    unresolvedPlaceholders: [],
    assetsRegistered: 0,
    registrationFailures: [],
    galleryRejections: [],
    galleryUnverified: [],
    suppressedPlacements: 0,
    removedEmptySections: [],
    finalContentHashes: {},
    blueprintErrors: [],
  };
  // One registrar per run: the anchor mission/build resolves once and
  // every materialized image in the run registers against it.
  const registrar: ProjectImageRegistrar | null =
    opts.projectId && opts.userId
      ? createProjectImageRegistrar({
          projectId: opts.projectId,
          userId: opts.userId,
          workspaceId: opts.workspaceId,
        })
      : null;
  const noteRegistration = (assetId: string | null, error: string | null) => {
    if (assetId) {
      report.assetsRegistered += 1;
    } else if (error && !report.registrationFailures.includes(error)) {
      report.registrationFailures.push(error);
    }
  };
  const budget = opts.maxImages ?? MAX_IMAGES_PER_RUN;
  const topic = opts.topicKeywords ?? "professional photography";
  const refusedSections = new Set(
    [...(opts.refusedSections ?? [])].map((k) => String(k).trim().toLowerCase()).filter(Boolean),
  );
  const galleryRefused = refusedSections.has("gallery");
  const galleryMinPhotos = Math.max(
    BRIEF_GALLERY_MIN_PHOTOS,
    Math.floor(opts.galleryMinPhotos ?? 0) || 0,
  );
  // One overall deadline for every network call in this run. Enrichment
  // is additive — it must never stall the build, but the budget must
  // still fit the real-photo floor: each resolve is provider probes plus
  // a full image download, and the floor can need three of them. The
  // 2026-11-08 staging run proved 3s is physically incapable — a single
  // resolve consumed it and the floor shipped 1/3 photos. 30s still
  // bounds pathological providers (each probe keeps its own 12s timeout)
  // while giving the floor room to do its job. Override with
  // ENRICH_TOTAL_TIMEOUT_MS to tune.
  // 120s (2026-12-12 dog proof): pollinations' free lane is serialized
  // at 50s spacing, so a 30s clock physically cannot materialize more
  // than one generated slot — hero + gallery shipped placeholders while
  // loremflickr was down (500) and Openverse relevance-rejected the
  // topic. The run stall watchdog is 12 minutes; 120s stays well inside.
  const totalTimeoutMs = Number(process.env.ENRICH_TOTAL_TIMEOUT_MS) || 120_000;
  // The resolve deadline starts AFTER workspace collection + dedupe
  // seeding (2026-12-12 dog proof): those transport round-trips ate
  // the clock before the first slot resolve, so every slot aborted
  // and shipped src-less. Assigned below, before any resolve closure
  // can run.
  let overallSignal: AbortSignal = AbortSignal.timeout(totalTimeoutMs);
  try {
    const fileSet = new Set<string>();
    // P0 R3 (audit D4): HTML pages are gathered during the same
    // recursive collection that builds the file set — previously only
    // ROOT-level pages were scanned, so a page in a subdirectory was
    // never audited or repaired. Root pages sort first: the entry
    // page and the real-photo floor keep their established priority.
    const htmlFiles: string[] = [];
    const collect = async (dir: string, prefix: string, depth: number) => {
      if (depth > 3) return;
      const res = await transport.listFiles(dir).catch(() => null);
      for (const e of res?.entries ?? []) {
        const p = prefix ? `${prefix}/${e.name}` : e.name;
        if (e.type === "file") {
          fileSet.add(p);
          if (/\.html?$/i.test(e.name)) htmlFiles.push(p);
        } else if (e.type === "directory" || e.type === "folder") {
          // Terminal /ws-files labels directories "folder" — accepting
          // only "directory" skipped every subdirectory (same fix as
          // verifyStaticSiteAssetReferences in agent-loop-v2).
          await collect(p, p, depth + 1);
        }
      }
    };
    await collect("", "", 0);
    htmlFiles.sort(
      (a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b),
    );
    if (htmlFiles.length === 0) return report;

    // The entry page, selected with the same rule the phase-4 floor
    // uses below. Phase 3.5 needs to know it up front: the entry
    // page's empty gallery is NOT removed there anymore (run 13
    // follow-up, 2026-12-22 — see the removal site), so the floor
    // must be able to find the page it may still have to save.
    const entryFile =
      htmlFiles.find((f) => /^index\.html?$/i.test(f)) ??
      htmlFiles.find((f) => /(^|\/)index\.html?$/i.test(f)) ??
      htmlFiles[0];

    let seed = 1;
    // Site-relative paths of persisted images known to be too small to
    // satisfy the real-photo floor — they are kept (real content) but do
    // not count toward MIN_REAL_PHOTOS.
    const smallImages = new Set<string>();
    const trackSize = (sitePath: string | undefined, path: string | undefined, sizeBytes: number | undefined) => {
      if (sizeBytes !== undefined && sizeBytes <= MIN_REAL_PHOTO_BYTES) {
        if (sitePath) smallImages.add(sitePath.replace(/^\//, ""));
        if (path) smallImages.add(path.replace(/^\//, ""));
      }
    };
    const usedHashes = new Set<string>();
    const contentHash = async (sitePath: string) => {
      try {
        const { content } = await transport.readFile(sitePath);
        return createHash("md5").update(content).digest("hex");
      } catch {
        return null;
      }
    };
    // Seed dedupe with images already in the workspace (e.g. materialized
    // by image.stock earlier in the same run): a slot/gallery resolve that
    // lands on identical bytes must retry for a different photo instead of
    // shipping a second copy. Bounded — at most 16 image files hashed
    // (each is a transport round-trip; 60 starved the resolve clock).
    const IMAGE_EXT = /\.(png|jpe?g|webp|gif|avif)$/i;
    let hashedExisting = 0;
    for (const p of fileSet) {
      if (hashedExisting >= 16) break;
      if (!IMAGE_EXT.test(p)) continue;
      const h = await contentHash(p);
      if (h) {
        usedHashes.add(h);
        hashedExisting += 1;
      }
    }
    // Resolve clock starts now — collection/seeding time is not
    // provider time (see overallSignal declaration).
    overallSignal = AbortSignal.timeout(totalTimeoutMs);
    // Source URLs already resolved this run — providers skip them so two
    // slots never embed the same photo.
    const usedImageUrls = new Set<string>();
    // URLs whose photos actually LANDED on a page this run. Distinct
    // from usedImageUrls, which also accumulates every downloaded-
    // then-REJECTED URL: a photo rejected under one slot's specific
    // label ("groomer brushing fluffy dog") may verify cleanly under
    // another label (the gallery subject), so the candidate stage
    // avoids only placed URLs — verification re-judges each offered
    // candidate against the new label anyway. Run 7's trace: by the
    // time the gallery fill ran, the burned-URL set covered nearly
    // the whole provider pool and the fill starved on an empty
    // candidate list.
    const placedImageUrls = new Set<string>();
    // URLs a resolve has picked and is downloading RIGHT NOW
    // (run 9): concurrent batch items resolving under one shared
    // query hold the same candidate list, and both picked its
    // first candidate before either recorded the pick — the
    // duplicate download burned budget and inflated the resolved
    // count past what was placed. Picks register here
    // synchronously (check-and-add with no await between), and a
    // failed download releases the URL so later retry batches can
    // pick it again — the registry arbitrates IN-FLIGHT picks
    // only, never permanent exclusion.
    const inFlightImageUrls = new Set<string>();
    const providerAttempts: ProviderAttempt[] = [];
    // One resolve = one persisted image. A provider can pass the URL probe
    // and still fail the download (HTTP 5xx, non-image payload, oversize),
    // and insertAssetFromUrl can throw on network errors — neither may
    // dead-end the slot or abort the whole pass: exclude that provider and
    // try the next, bounded by the provider count. (2026-11-09 staging:
    // picsum probes passed but downloads failed after the probe, the
    // remaining providers were never tried, and runs shipped 2/3 photos.)
    const downloadViaProviders = async (
      kw: string,
      nameHint: string,
      signal: AbortSignal = overallSignal,
    ): Promise<{ resolved: ResolvedImage; saved: InsertAssetResult; sitePath: string; hash: string | null } | null> => {
      const excluded = new Set<string>();
      // Real-photography only (Larry ruling 2026-12-12): with no
      // generator lane behind them, a transient download failure must
      // retry the SAME real-photo provider with a fresh seed/URL before
      // the provider is excluded — otherwise one 503 dead-ends the slot.
      const failedUrls = new Set<string>();
      const providerFailures = new Map<string, number>();
      for (let round = 0; round < 6 && !signal.aborted; round++) {
        const avoid = new Set([...usedImageUrls, ...failedUrls]);
        const resolved = await resolveSlotImage(kw, seed + round, signal, providerAttempts, excluded, avoid);
        if (!resolved) return null;
        if (usedImageUrls.has(resolved.url)) {
          seed += 1;
          continue;
        }
        // In-flight arbitration (run 9): a concurrent sibling may
        // hold this exact URL mid-download — skip to the next
        // candidate instead of downloading it twice. Register
        // synchronously before the download await; release on
        // failure so a later retry can pick the URL again.
        if (inFlightImageUrls.has(resolved.url)) {
          seed += 1;
          continue;
        }
        inFlightImageUrls.add(resolved.url);
        let saved: InsertAssetResult | null = null;
        try {
          saved = await insertAssetFromUrl(resolved.url, { nameHint, signal }, transport);
        } catch {
          saved = null;
        }
        if (saved?.success && saved.sitePath) {
          usedImageUrls.add(resolved.url);
          return { resolved, saved, sitePath: saved.sitePath, hash: await contentHash(saved.sitePath) };
        }
        inFlightImageUrls.delete(resolved.url);
        failedUrls.add(resolved.url);
        const failures = (providerFailures.get(resolved.provider) ?? 0) + 1;
        providerFailures.set(resolved.provider, failures);
        if (failures >= 2) excluded.add(resolved.provider);
        // The resolve-stage attempt already recorded "resolved" (probe or
        // selection succeeded) — record the download-stage failure too so
        // providersFailed names the lane that actually failed, not just
        // the lanes that never resolved.
        providerAttempts.push({ provider: resolved.provider, status: "failed" });
        seed += 1;
      }
      return null;
    };
    const resolveImage = async (
      keywords: string,
      signal: AbortSignal = overallSignal,
      placement?: SlotPlacementInput,
      verifySubject?: string,
      pageSubject?: string,
    ): Promise<{ sitePath: string; url: string; assetId: string | null; description: string | null } | null> => {
      if (signal.aborted) return null;
      // Failed resolves must not starve later slots (2026-12-12 dog
      // proof: two gallery slots shipped placeholder after earlier
      // provider misses consumed the budget).
      if (report.imagesResolved >= budget) return null;
      // The label the placed photo will actually carry. Callers that
      // resolve with a QUERY DEVICE (the floor's frequency string
      // plus vary suffixes — "dog gentle groom lake spring detail")
      // pass the distilled subject separately: no provider
      // description can cover a synthetic query string, so verifying
      // against it starved the floor onto the one unverifiable lane
      // (run 7). Slot resolves omit it — their keywords ARE the
      // label, and the run-5 placement bar applies unchanged.
      const verificationSubject = verifySubject?.trim() || keywords;
      // Dedupe: distinct keywords can still resolve to the same photo
      // (provider seed collisions shipped visibly duplicated gallery
      // images) — hash the saved bytes and retry once with a bumped seed
      // and varied keywords; a still-identical image counts as a failure
      // so the slot falls back to the honest placeholder.
      // Run-6 yield fix (2026-12-20): verify-then-download. The
      // resolver's candidate LIST (every recall-accepted photo, not
      // just its single pick) is checked against this slot's label
      // FIRST — verification reads metadata, so it costs no download
      // — and only a verified candidate is downloaded. The old flow
      // downloaded the resolver's one pick, verified it, and on a
      // mismatch re-resolved from scratch: at most three candidates
      // per slot ever faced the placement bar, and run 6's grooming
      // build starved on exactly that bound (one usable photo
      // total). Mismatches found here are recorded as gallery
      // rejections exactly as the post-download check records them;
      // when no candidate verifies, the legacy resolve flow below
      // runs unchanged (its broader/topic fallbacks and its own
      // placement check still apply — and since run 8 repeat an
      // unverifiable LoremFlickr photo is not placed at all: the
      // gate is verified-or-nothing on every path).
      let attempt: Awaited<ReturnType<typeof downloadViaProviders>> = null;
      const candidates = await resolveSlotCandidates(
        keywords,
        seed,
        signal,
        providerAttempts,
        new Set(placedImageUrls),
      ).catch(() => [] as ResolvedImage[]);
      if (candidates.length > 0 && !signal.aborted) {
        const verifiedList: ResolvedImage[] = [];
        for (const c of candidates) {
          const v = verifyImageForSubject(verificationSubject, c.signals, { pageSubject });
          if (v.verdict === "verified") {
            verifiedList.push(c);
          } else if (v.verdict === "mismatch") {
            const note = `${verificationSubject}: ${v.reasons[0] ?? "provider description did not match the label"}`;
            if (!report.galleryRejections.includes(note)) report.galleryRejections.push(note);
          }
        }
        for (const c of verifiedList.slice(0, 6)) {
          if (signal.aborted) break;
          if (placedImageUrls.has(c.url)) continue;
          // In-flight arbitration (run 9): register the pick
          // BEFORE the download await — concurrent batch items
          // resolving under one shared query (the floor's single
          // distilled subject) hold the SAME candidate list, and
          // both picked its first candidate before either
          // recorded the pick. The check-and-register is
          // synchronous, so a sibling reaching this loop skips
          // the held URL and takes the next verified candidate.
          // A failed download releases the URL: later retry
          // batches may pick it again.
          if (inFlightImageUrls.has(c.url)) continue;
          inFlightImageUrls.add(c.url);
          let saved: InsertAssetResult | null = null;
          try {
            saved = await insertAssetFromUrl(c.url, { nameHint: keywords.slice(0, 30), signal }, transport);
          } catch {
            saved = null;
          }
          if (!saved?.success) inFlightImageUrls.delete(c.url);
          if (saved?.success && saved.sitePath) {
            usedImageUrls.add(c.url);
            attempt = {
              resolved: c,
              saved,
              sitePath: saved.sitePath,
              hash: await contentHash(saved.sitePath),
            };
            break;
          }
          providerAttempts.push({ provider: c.provider, status: "failed" });
        }
      }
      if (!attempt) {
        attempt = await downloadViaProviders(keywords, keywords.slice(0, 30), signal);
      }
      if (!attempt) {
        // Broader retry: long slot subjects ("groomer brushing fluffy
        // dog in salon") relevance-reject everywhere; the head nouns
        // usually resolve a real relevant photo.
        const broad = keywords.split(/\s+/).filter((w) => w.length > 2).slice(0, 3).join(" ");
        if (broad && broad !== keywords) {
          seed += 3;
          attempt = await downloadViaProviders(broad, broad.slice(0, 30), signal);
        }
      }
      if (!attempt && topic && topic !== keywords) {
        // Slot-specific keywords missed every real-photo provider;
        // retry once with the site topic before honest placeholder.
        seed += 7;
        attempt = await downloadViaProviders(topic, topic.slice(0, 30), signal);
      }
      let hash = attempt?.hash ?? null;
      for (let dupRound = 0; hash && usedHashes.has(hash) && dupRound < 3; dupRound++) {
        // Duplicate bytes — remove the just-written copy so the workspace
        // never carries two identical images, then retry for a different
        // photo with a bumped seed and varied keywords.
        if (attempt?.saved.path) {
          try {
            await transport.deleteFile(attempt.saved.path);
          } catch {
            // Transport without deleteFile or a delete failure — the
            // duplicate stays unreferenced; dedupe still held.
          }
        }
        seed += 1000;
        const varied = dupRound === 0 ? `${keywords} scene` : topic;
        attempt = await downloadViaProviders(varied, varied.slice(0, 30), signal);
        hash = attempt?.hash ?? null;
        if (!attempt) break;
      }
      // Gallery verification (Larry ruling 2026-12-19, run 5): the
      // winning candidate is checked against the slot's ORIGINAL
      // subject — the label it will carry on the page — using the
      // provider's own description. The fallback acquisitions above
      // (broader keywords, bare topic) score against those degraded
      // strings inside the resolver, so a photo that merely matches
      // "dog grooming" in general could previously land in a slot
      // labelled "groomer brushing fluffy dog". A verified mismatch
      // is swapped for another candidate (bounded: two swaps, the
      // rejected URL is already in usedImageUrls so it cannot be
      // re-picked); a slot whose candidates all mismatch is left
      // out. A candidate with NO provider description (LoremFlickr)
      // cannot be checked — and since run 8 repeat (2026-12-20) it
      // is NOT placed either: the unverifiable lane was the one
      // path still shipping unchecked photos (a desert dirt-road
      // landscape served for the bare place token "lake"), so an
      // unverifiable candidate is swapped like a mismatch, named in
      // galleryUnverified as a non-placement, and the slot fails
      // honestly when nothing verifiable remains. The gate is now
      // the same on every placement path: verified, or not placed.
      for (let swap = 0; attempt && swap <= 2; swap++) {
        const verification = verifyImageForSubject(verificationSubject, attempt.resolved.signals, { pageSubject });
        if (verification.verdict === "verified") break;
        if (verification.verdict === "unverifiable") {
          const note = `${verificationSubject}: not placed — ${attempt.resolved.provider} returned no description, so the photo could not be verified against its label`;
          if (!report.galleryUnverified.includes(note)) report.galleryUnverified.push(note);
        } else {
          report.galleryRejections.push(
            `${verificationSubject}: ${verification.reasons[0] ?? "provider description did not match the label"}`,
          );
        }
        if (attempt.saved.path) {
          try {
            await transport.deleteFile(attempt.saved.path);
          } catch {
            // Transport without deleteFile — the rejected bytes stay
            // unreferenced; the slot still gets no mismatched photo.
          }
        }
        if (swap === 2) {
          attempt = null;
          hash = null;
          break;
        }
        seed += 31;
        attempt = await downloadViaProviders(keywords, keywords.slice(0, 30), signal);
        hash = attempt?.hash ?? null;
        if (hash && usedHashes.has(hash)) {
          // The swap landed on bytes already on the page — a repeat
          // is not a swap. Drop it and fail the slot honestly.
          if (attempt?.saved.path) {
            try {
              await transport.deleteFile(attempt.saved.path);
            } catch {
              // See above — unreferenced duplicate is acceptable.
            }
          }
          attempt = null;
          hash = null;
        }
      }
      if (hash && usedHashes.has(hash)) {
        seed += 1;
        report.imagesFailed += 1;
        if (attempt?.saved.path) {
          try {
            await transport.deleteFile(attempt.saved.path);
          } catch {
            // See above — unreferenced duplicate is acceptable.
          }
        }
        return null;
      }
      seed += 1;
      if (!attempt) {
        report.imagesFailed += 1;
        return null;
      }
      const { resolved, saved, sitePath } = attempt;
      if (hash) usedHashes.add(hash);
      placedImageUrls.add(resolved.url);
      report.imagesResolved += 1;
      if (!report.providersUsed.includes(resolved.provider)) {
        report.providersUsed.push(resolved.provider);
      }
      // Treat the just-materialized file as on-disk so the repair pass
      // below does not "fix" it as a missing relative ref.
      fileSet.add(sitePath.replace(/^\//, ""));
      if (saved.path) fileSet.add(saved.path.replace(/^\//, ""));
      trackSize(sitePath, saved.path, saved.sizeBytes);
      // Media Tranche 1: register the persisted image as a real project
      // asset and carry its canonical id back so the caller can stamp
      // it onto the tag (data-litt-asset) — the image keeps its slot
      // identity instead of the label being stripped. Registration is
      // best-effort: failure is named on the report, never fatal.
      let assetId: string | null = null;
      if (registrar && placement) {
        if (saved.inspection) {
          const reg = await registrar.register({
            sourceType: "stock",
            provider: resolved.provider,
            originalUrl: resolved.url,
            storedUrl: sitePath,
            attribution: resolved.attribution,
            query: keywords,
            inspection: saved.inspection,
            placement: {
              page: placement.page,
              sectionKey: placement.sectionKey,
              slotKind: placement.slotKind,
              purpose: placement.purpose,
              aspectRatio: placement.aspectRatio ?? measuredRatio(saved.inspection),
              focalX: placement.focalX,
              focalY: placement.focalY,
            },
          });
          assetId = reg.assetId;
          noteRegistration(reg.assetId, reg.error);
        } else {
          noteRegistration(null, "asset registration skipped: inspection unavailable");
        }
      }
      // Alt truth (run 13, 2026-12-21): the winning candidate's OWN
      // provider description rides back so placement can write the
      // alt the photo actually carries — the description verification
      // judged — instead of leaving the slot's search keywords in
      // the alt, which described the query, not the photo.
      const description =
        resolved.signals?.altText?.trim() || resolved.signals?.title?.trim() || null;
      return { sitePath, url: resolved.url, assetId, description };
    };

    // Gallery-integrity counters (run 7): distinct local raster
    // photos that resolve to real workspace files — the same
    // existence standard the floor and the completion gate use.
    const countLocalPhotos = (pageHtml: string, dir: string, excludeSmall: boolean) => {
      const seen = new Set<string>();
      for (const r of extractImageRefs(pageHtml)) {
        const src = r.src?.trim() ?? "";
        if (!src || /^(https?:|data:|blob:)/i.test(src) || /placeholder/i.test(src)) continue;
        const rel = src.replace(/^\.\//, "").replace(/^\//, "").split(/[?#]/)[0];
        if (!rel || /\.svg$/i.test(rel)) continue;
        if (excludeSmall && smallImages.has(rel)) continue;
        if (refExistsInFileSet(rel, dir, fileSet)) {
          seen.add(dir ? resolveRefAgainstDir(rel, dir) : rel);
        }
      }
      return seen.size;
    };

    // Gallery top-up (run 11, 2026-12-21 — Larry's approved
    // package): when the page HAS a gallery section, the gallery
    // ITSELF is topped up to the in-gallery minimum
    // (MIN_REAL_PHOTOS distinct verified photos inside it) — the
    // page-wide count no longer carries it. Run 10's page (hero
    // + 2 in the gallery = 3 page-wide) met every page-wide
    // count in the pipeline while the gallery the brief asked
    // for sat at 2, and the run-8 top-up this succeeds was gated
    // on the page-wide count, so it never fired. The target is
    // the union of distinct photos across the page's gallery
    // sections — the finale judge's own count (brief-sections)
    // over the shared section identification — and new photos
    // go into the gallery carrying the most photos.
    // Verified-or-nothing is unchanged: every photo resolves
    // through the same verified chain under the distilled
    // subject, a photo the gallery already carries is never
    // duplicated into it (resolveImage dedupes by URL and bytes
    // within the pass; the carried-paths guard covers photos
    // that were already on the page), and when verified supply
    // runs out the gallery keeps what it has — the shortfall is
    // recorded on the report from the final page (phase 4's
    // end) and named by the finale judge. An EMPTY gallery is
    // not topped up here: it is the integrity fill's business
    // (fill or remove, phase 3.5), and a section that survives
    // the fill non-empty is topped up by the caller's next pass
    // through this helper.
    const topUpGalleryToMinimum = async (
      pageHtml: string,
      file: string,
      dir: string,
      signal: AbortSignal,
    ): Promise<{ html: string; added: number }> => {
      const sections = findGallerySections(pageHtml, (inner) =>
        countLocalPhotos(inner, dir, false),
      );
      if (sections.length === 0) return { html: pageHtml, added: 0 };
      const galleryInners = sections.map((s) => pageHtml.slice(s.start, s.end));
      const inGallery = countLocalPhotos(galleryInners.join("\n"), dir, false);
      if (inGallery === 0 || inGallery >= galleryMinPhotos) {
        return { html: pageHtml, added: 0 };
      }
      const target = sections.reduce((a, b) => (b.photoCount > a.photoCount ? b : a));
      // Resolved paths the gallery already carries — a resolve
      // landing on one of them is a duplicate, refused.
      const carriedPaths = new Set<string>();
      for (const inner of galleryInners) {
        for (const r of extractImageRefs(inner)) {
          const src = r.src?.trim() ?? "";
          if (!src || /^(https?:|data:|blob:)/i.test(src)) continue;
          const rel = src.replace(/^\.\//, "").replace(/^\//, "").split(/[?#]/)[0];
          if (!rel || /\.svg$/i.test(rel)) continue;
          if (refExistsInFileSet(rel, dir, fileSet)) {
            carriedPaths.add(dir ? resolveRefAgainstDir(rel, dir) : rel);
          }
        }
      }
      // Subject candidates rotate (2026-12-30 staging): one label
      // starving verification — brand-flooded distillation, a thin
      // provider pool for that phrasing — must not end the top-up
      // while the page's own authored slot subjects remain untried.
      // A failed resolve is evidence about that label/lane, not a
      // content decision, so attempts continue across candidates
      // (bounded, signal-capped) instead of breaking on first null.
      const subjects = galleryPhotoSubjects(pageHtml, topic);
      const want = galleryMinPhotos - inGallery;
      const imgs: string[] = [];
      let attempts = 0;
      // Advance to the next candidate only when a label fails: a
      // subject that is placing photos keeps placing (rotating on
      // every attempt spends the allowance on specific authored
      // captions that verify hardest — run 7's shape).
      let subjectIndex = 0;
      // Stop once every candidate has failed consecutively: further
      // retries only burn the candidate pool the floor (fresh
      // clock, same pass) still needs — run 7's shape.
      let consecutiveFailures = 0;
      while (
        imgs.length < want &&
        attempts < want + 6 &&
        consecutiveFailures < subjects.length &&
        !signal.aborted
      ) {
        const subject = subjects[subjectIndex % subjects.length];
        attempts += 1;
        const placed = await resolveImage(
          subject,
          signal,
          {
            page: file,
            slotKind: "gallery",
            sectionKey: "gallery",
            purpose: null,
            aspectRatio: null,
            focalX: 0.5,
            focalY: 0.5,
          },
          subject,
          subject,
        );
        if (!placed) {
          subjectIndex += 1;
          consecutiveFailures += 1;
          continue;
        }
        consecutiveFailures = 0;
        const placedPath = placed.sitePath.replace(/^\//, "");
        if (carriedPaths.has(placedPath)) continue;
        carriedPaths.add(placedPath);
        imgs.push(
          galleryFillImg(
            placed.sitePath,
            subject,
            target.photoCount + imgs.length + 1,
            placed.assetId,
            placed.description,
          ),
        );
      }
      if (imgs.length === 0) return { html: pageHtml, added: 0 };
      return {
        html: insertIntoGallerySection(pageHtml, target, imgs.join("")),
        added: imgs.length,
      };
    };

    for (const file of htmlFiles) {
      // Directory of the page being repaired ("" at the root) — phase
      // 3 judges local refs against it as well as root-relative, so a
      // nested page's valid "../assets/…" reference is never rewritten.
      const fileDir = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
      const { content } = await transport.readFile(file);
      let html = content;
      let changed = false;
      report.filesScanned += 1;

      // 0. Responsive floor: viewport meta + deterministic repairs
      // for the fixed-layout shapes that render squished at phone
      // width (see applyResponsiveFloor). Runs before the image
      // phases so a repaired file is what they materialize into.
      const floor = applyResponsiveFloor(html);
      if (floor.repairs.length > 0) {
        html = floor.html;
        changed = true;
        report.responsiveRepairs += floor.repairs.length;
      }

      // Refused-section repair (2026-12-29): strip sections/forms
      // the brief refused and scrub booking promotion BEFORE any
      // slot materializes into them — a refused gallery's slots
      // must not buy photos, and the floor below must not re-add
      // what this removes.
      if (refusedSections.size > 0) {
        const stripped = stripRefusedSectionsFromHtml(html, refusedSections);
        if (stripped !== html) {
          html = stripped;
          changed = true;
        }
      }

      // Image blueprint gate (placement): stamp any slot the builder
      // left unblueprinted, then judge the whole page. Duplicate or
      // foreign slots fail BEFORE any image is materialized into
      // them — the file is left exactly as authored and the failure
      // is named, never silently re-owned or de-duplicated.
      if (opts.projectId) {
        const stamped = stampImageBlueprint(html, {
          projectId: opts.projectId,
          page: file,
          fallbackQuery: topic,
        });
        const blueprintErrors =
          stamped.errors.length > 0
            ? stamped.errors
            : validateHtmlImageBlueprint(opts.projectId, stamped.html, {
                requireBlueprint: true,
              }).filter(
                // A page with no image elements has nothing to place.
                (e) => !e.endsWith(": missing blueprint") || stamped.slots.length > 0,
              );
        if (blueprintErrors.length > 0) {
          for (const e of blueprintErrors) {
            const named = `${file}: image blueprint: ${e}`;
            if (!report.blueprintErrors.includes(named)) {
              report.blueprintErrors.push(named);
            }
            if (!report.unresolvedPlaceholders.includes(named)) {
              report.unresolvedPlaceholders.push(named);
            }
          }
          continue;
        }
        if (stamped.html !== html) {
          html = stamped.html;
          changed = true;
        }
      }

      // Tags this pass itself just fell back to the placeholder SVG for.
      // Phase 3 must not re-process them as model-authored placeholder
      // refs — the slot already spent its resolve attempt here, and a
      // second failed attempt would double-count the fallback.
      const phase1FallbackTags = new Set<string>();

      // The PAGE's actual subject, distilled from its own copy
      // with place-name tokens stripped (run 8 repeat): every
      // verification in this file's phases is arbitrated against
      // it, so a photo is judged against what the PAGE is about —
      // never only against a slot label the model happened to
      // write, which is how a vet-exam photo kept verifying under
      // its own vet label on a dog-grooming page.
      const pageSubject = stripPlaceTokens(stockKeywordsFromHtml(html) || topic);

      // 1. Materialize <img data-litt-image="kw"> slots.
      const phase1Snapshot = html;
      const slots = extractImageRefs(html).filter((r) => r.kind === "img" && r.keywords !== null);
      for (const slot of slots) {
        const placed = await resolveImage(
          slotKeywords(slot.keywords ?? "", topic),
          overallSignal,
          placementFromTag(slot.raw, file, "img", phase1Snapshot, slot.index),
          undefined,
          pageSubject,
        );
        const sitePath = placed?.sitePath ?? null;
        // NO REPEATS (Larry ruling 2026-12-13): a resolved photo is
        // never reused in a second slot — the groomer photo appearing
        // twice in one gallery reads as fake. An exhausted GALLERY
        // slot drops out entirely (fewer slots, quality over count);
        // hero/about slots keep the honest labeled placeholder and
        // stay named unresolved so the quality gate still sees them.
        if (!sitePath) {
          // Never ship placeholder.svg (Larry full-love): unresolved
          // hero/gallery/about slot drops, named unresolved so the
          // quality gate fails honestly instead of rendering fake.
          report.placeholdersUsed += 1;
          if (!report.unresolvedPlaceholders.includes(`image slot: ${slot.keywords ?? "photo"}`)) {
            report.unresolvedPlaceholders.push(`image slot: ${slot.keywords ?? "photo"}`);
          }
          html = html.replace(slot.raw, "");
          changed = true;
          continue;
        }
        const finalSrc = sitePath;
        // The slot label is REPLACED by the permanent asset identity
        // (data-litt-asset="<canonical id>") when registration produced
        // one — never left as a bare keyword slot, never silently
        // stripped without a successor. Placeholder fallbacks carry no
        // asset id (nothing real was persisted for them).
        // Quote-aware attribute matching: a slot keyword carrying
        // an apostrophe ("puppy's first haircut" — a run-7 gallery
        // slot) made the old [^"']* pattern stop at the apostrophe,
        // leaving half the attribute behind and mangling the tag
        // into "<imgs first haircut" — unparseable as an image by
        // every downstream check, blueprint included.
        const newTag = slot.raw
          .replace(/\ssrc\s*=\s*("[^"]*"|'[^']*')/i, ` src="${finalSrc}"`)
          .replace(
            /\sdata-litt-image\s*=\s*("[^"]*"|'[^']*')/i,
            placed?.assetId ? ` data-litt-asset="${placed.assetId}"` : "",
          );
        const withSrc = / src\s*=/i.test(newTag) ? newTag : newTag.replace(/<img\b/i, `<img src="${finalSrc}"`);
        if (!sitePath) phase1FallbackTags.add(withSrc);
        // Alt truth (run 13): the slot's alt was the search keywords
        // compose wrote — a description of the query, not of the
        // photo that landed. When the provider returned its own
        // description of the placed photo (the same text verification
        // judged), the alt becomes that description.
        const withAlt = placed?.description ? setImgAltText(withSrc, placed.description) : withSrc;
        html = html.replace(slot.raw, withAlt);
        changed = true;
      }

      // 2. Materialize data-litt-bg="kw" → real background-image.
      const phase2Snapshot = html;
      const bgMatches = [...html.matchAll(BG_SLOT_RE)];
      for (const m of bgMatches) {
        const [full, tagName, pre, kw, post] = m;
        const placed = await resolveImage(
          slotKeywords(String(kw), topic),
          overallSignal,
          placementFromTag(full, file, "bg", phase2Snapshot, m.index ?? 0),
          undefined,
          pageSubject,
        );
        const sitePath = placed?.sitePath ?? null;
        if (!sitePath) {
          // Hero/background failure must be named, not silent
          // (Larry 2026-12-13: hero shipped with no photo).
          report.placeholdersUsed += 1;
          const label = `background slot: ${String(kw)}`;
          if (!report.unresolvedPlaceholders.includes(label)) report.unresolvedPlaceholders.push(label);
          continue;
        }
        const styleM = (pre + post).match(STYLE_ATTR_RE);
        const bgDecl = `background-image:url('${sitePath}');background-size:cover;background-position:center;`;
        const inner = styleM
          ? (pre + post).replace(STYLE_ATTR_RE, (s) => `${s.slice(0, -1)} ${bgDecl}"`)
          : `${pre} style="${bgDecl}"${post}`;
        const assetAttr = placed?.assetId ? ` data-litt-asset="${placed.assetId}"` : "";
        html = html.replace(full, `<${tagName}${assetAttr}${inner}>`);
        changed = true;
      }

      // 3. Repair broken / external / placeholder refs — <img src> AND
      // CSS url() (inline background-image, <style> blocks). The golden
      // 41962554092 run shipped three hallucinated Unsplash photo-ids as
      // CSS background url()s: extractImageRefs already audits them, but
      // only img-kind refs were repaired, so the dead hotlinks went live.
      const phase3Snapshot = html;
      const refs = extractImageRefs(html).filter(
        (r) => (r.kind === "img" && r.src) || (r.kind === "css" && r.src),
      );
      for (const ref of refs) {
        const src = ref.src;
        const isExternal = /^https?:\/\//i.test(src);
        const isPlaceholder =
          /via\.placeholder|placehold\.|dummyimage|fakeimg/i.test(src) ||
          isGeneratedImageUrl(src);
        // A LOCAL placeholder reference (the model wrote the finished
        // page with <img src="assets/images/placeholder.svg"> slots
        // directly — the 2026-11-11 Food Court shape) is a slot to
        // fill, not an existing asset to keep: the file exists, so the
        // relMissing check alone would wave it through. Tags phase 1
        // just fell back to are exempt — they already spent their
        // resolve attempt in this pass.
        const isLocalPlaceholder =
          !isExternal && /placeholder/i.test(src) && !phase1FallbackTags.has(ref.raw);
        // CSS url() is not image-only space: @font-face srcs, SVG paint
        // servers (url(#id)) and other resources share the syntax. Only
        // refs that are actually image-shaped get the image pipeline —
        // everything else is left exactly as authored.
        const isImageRef =
          ref.kind === "img" ||
          /\.(png|jpe?g|webp|gif|avif|bmp|ico|svg)(\?|#|$)/i.test(src) ||
          /unsplash|pexels|picsum|pixabay|pollinations|loremflickr|placehold|dummyimage|fakeimg|images?\/|img\//i.test(src);
        if (ref.kind === "css" && (!isImageRef || src.startsWith("#"))) continue;
        const relMissing =
          !isExternal &&
          !/^(data:|blob:)/i.test(src) &&
          !refExistsInFileSet(
            src.split(/[?#]/)[0].replace(/^\.\//, "").replace(/^\//, ""),
            fileDir,
            fileSet,
          );
        // The rewrite differs by kind: an <img> carries src="…" inside the
        // matched tag (SRC_ATTR_RE), a css url() is just the bare URL —
        // replacing the src substring preserves the original quoting.
        const rewrite = (nextSrc: string) =>
          ref.kind === "img"
            ? ref.raw.replace(SRC_ATTR_RE, `$1${nextSrc}$3`)
            : ref.raw.replace(src, nextSrc);
        // Media Tranche 1: an <img> rewritten by this phase also gains
        // its permanent asset identity when registration produced one.
        const rewritePlaced = (nextSrc: string, assetId: string | null) => {
          const out = rewrite(nextSrc);
          return ref.kind === "img" && assetId
            ? out.replace(/<img\b/i, `<img data-litt-asset="${assetId}"`)
            : out;
        };
        const refPlacement = placementFromTag(ref.raw, file, "rehost", phase3Snapshot, ref.index);
        // Run 8 repeat: a ref whose OWN alt text announces a
        // different activity than the page's subject (a vet exam
        // on a grooming page) is a mismatched slot, whatever its
        // src state — external hotlinks were rehosted blind and
        // healthy local refs were waved through, so the conflict
        // was never judged at this layer. Replace it through the
        // verified chain under the PAGE's subject; drop it when
        // nothing verifies. The tag's label is the evidence: this
        // fires only when the alt itself names the foreign domain.
        const altText = ref.raw.match(/\balt\s*=\s*["']([^"']*)["']/i)?.[1] ?? "";
        const altConflict =
          ref.kind === "img" && !phase1FallbackTags.has(ref.raw)
            ? descriptionDomainConflict(altText, pageSubject)
            : null;
        if (altConflict) {
          const conflictLabel =
            pageSubject.split(/\s+/).filter(Boolean).slice(0, 2).join(" ") || topic;
          const note = `${conflictLabel}: a photo labelled "${altText}" signals a vet/medical exam ("${altConflict}") the page's subject does not name — replaced through the verified chain or removed`;
          if (!report.galleryRejections.includes(note)) report.galleryRejections.push(note);
          const placed = await resolveImage(conflictLabel, overallSignal, refPlacement, conflictLabel, pageSubject);
          const sitePath = placed?.sitePath ?? null;
          if (!sitePath) {
            report.placeholdersUsed += 1;
            if (!report.unresolvedPlaceholders.includes(src)) report.unresolvedPlaceholders.push(src);
            html = html.replace(ref.raw, "");
            changed = true;
            continue;
          }
          html = html.replace(ref.raw, rewritePlaced(sitePath, placed?.assetId ?? null));
          changed = true;
        } else if (isExternal && !isPlaceholder) {
          // Rehost the hotlink into the project — persists in deploys.
          const rehostDownload = () =>
            insertAssetFromUrl(src, { nameHint: "external-image" }, transport);
          const saved = await rehostDownload().catch(() => null);
          if (saved?.success && saved.sitePath) {
            // Register the rehosted bytes as a project asset too — a
            // rehost is a materialization like any other, and the Media
            // panel must see it. CSS url() rehosts register without an
            // in-page attribute (there is no element to stamp).
            let rehostAssetId: string | null = null;
            if (registrar) {
              if (saved.inspection) {
                const reg = await registrar.register({
                  sourceType: "project",
                  provider: "external-rehost",
                  originalUrl: src,
                  storedUrl: saved.sitePath,
                  inspection: saved.inspection,
                  placement: {
                    ...refPlacement,
                    aspectRatio: refPlacement.aspectRatio ?? measuredRatio(saved.inspection),
                  },
                });
                rehostAssetId = reg.assetId;
                noteRegistration(reg.assetId, reg.error);
              } else {
                noteRegistration(null, "asset registration skipped: inspection unavailable");
              }
            }
            html = html.replace(ref.raw, rewritePlaced(saved.sitePath, rehostAssetId));
            changed = true;
            fileSet.add(saved.sitePath.replace(/^\//, ""));
            if (saved.path) fileSet.add(saved.path.replace(/^\//, ""));
            trackSize(saved.sitePath, saved.path, saved.sizeBytes);
            if (!report.providersUsed.includes("external-rehost")) report.providersUsed.push("external-rehost");
          } else {
            // The hotlink is unreachable, forged, or non-image — a broken
            // external URL must never ship (golden 41948852260). Replace
            // it through the authorized stock chain, or fall back to the
            // honest local placeholder; the original src is always removed.
            report.imagesFailed += 1;
            const alt = ref.raw.match(/\balt\s*=\s*["']([^"']*)["']/i)?.[1] ?? "";
            const placed = await resolveImage(alt || topic, overallSignal, refPlacement, undefined, pageSubject);
            const sitePath = placed?.sitePath ?? null;
            if (!sitePath) {
              report.placeholdersUsed += 1;
              if (!report.unresolvedPlaceholders.includes(src)) report.unresolvedPlaceholders.push(src);
              html = html.replace(ref.raw, ref.kind === "img" ? "" : ref.raw.replace(src, ""));
              changed = true;
              continue;
            }
            html = html.replace(ref.raw, rewritePlaced(sitePath, placed?.assetId ?? null));
            changed = true;
          }
        } else if (isPlaceholder || isLocalPlaceholder || relMissing) {
          const alt = ref.raw.match(/\balt\s*=\s*["']([^"']*)["']/i)?.[1] ?? "";
          const placed = await resolveImage(alt || topic, overallSignal, refPlacement, undefined, pageSubject);
          const sitePath = placed?.sitePath ?? null;
          if (!sitePath && ref.kind === "img" && (isPlaceholder || isLocalPlaceholder)) {
            // Unresolved placeholder slot drops out (quality over
            // count) instead of shipping placeholder.svg and failing
            // the test-evidence stage.
            report.placeholdersUsed += 1;
            if (!report.unresolvedPlaceholders.includes(src)) report.unresolvedPlaceholders.push(src);
            html = html.replace(ref.raw, "");
            changed = true;
            continue;
          }
          if (!sitePath) {
            report.placeholdersUsed += 1;
            if (!report.unresolvedPlaceholders.includes(src)) report.unresolvedPlaceholders.push(src);
            html = html.replace(ref.raw, ref.kind === "img" ? "" : ref.raw.replace(src, ""));
            changed = true;
            continue;
          }
          html = html.replace(ref.raw, rewritePlaced(sitePath, placed?.assetId ?? null));
          changed = true;
        }
      }

      // 3.5 Gallery integrity (run 7, 2026-12-20): a gallery section
      // whose slots all dropped — or that never had slots — must not
      // ship as a heading over an empty band. Fill it IN PLACE with
      // photos verified against the page's distilled subject (the
      // standard the floor has always used; the dropped slots'
      // specific captions are gone with their tags, so no photo is
      // ever placed under a caption it does not match). When no
      // verified photo can be placed, REMOVE the section and name
      // it on the report — the closing text flags the removal
      // instead of the page silently carrying a dead section.
      {
        // The distilled two-token subject (distilledPhotoSubject:
        // place tokens stripped before the cut, activity + animal
        // preferred) — a verification label a real provider
        // description can actually cover (the placement bar then
        // requires BOTH tokens — coverage 1.0 of a 2-token label —
        // so this is not a lower bar, it is a coverable one). Run 8
        // repeat's subject was "groom lake" before the strip — the
        // business's town flooded the frequency distillation and
        // the fill chased the scenery word until an unverifiable
        // landscape landed in the gallery. "dog groom" is what the
        // page's photos are OF; the town is only where it sits.
        const gallerySubjects = () => galleryPhotoSubjects(html, topic);
        // Placement scope (run 8 repeat): in "authored" scope
        // neither the empty-gallery fill nor the top-up below runs
        // — both INVENT placements the page never asked for, and
        // an edit run must leave an existing page's photos exactly
        // as the edit left them. The phase-4 floor records the
        // shortfall as suppressed placements.
        const emptyGalleries = (
          galleryRefused || opts.placementScope === "authored"
            ? []
            : findGallerySections(html, (inner) =>
                countLocalPhotos(inner, fileDir, false),
              )
        ).filter((s) => s.photoCount === 0);
        let galleryFilled = false;
        // Last-to-first: edits below a section never shift the
        // spans of the sections above it.
        for (const section of [...emptyGalleries].reverse()) {
          const subjects = gallerySubjects();
          const want = Math.max(
            2,
            MIN_REAL_PHOTOS - countLocalPhotos(html, fileDir, true),
            // An explicitly requested gallery count fills the
            // empty section to that count, not the floor's.
            opts.galleryMinPhotos ? galleryMinPhotos : 0,
          );
          const fillImgs: string[] = [];
          // Advance subject candidates only on failure and keep
          // trying across a failed resolve (2026-12-30): one
          // starving label must not leave the section empty while
          // authored subjects from the same page remain untried,
          // and a label that is placing keeps placing.
          let subjectIndex = 0;
          let consecutiveFailures = 0;
          for (
            let attempt = 0;
            fillImgs.length < want &&
            attempt < want + 6 &&
            consecutiveFailures < subjects.length;
            attempt++
          ) {
            const subject = subjects[subjectIndex % subjects.length];
            const placed = await resolveImage(
              subject,
              overallSignal,
              {
                page: file,
                slotKind: "gallery",
                sectionKey: "gallery",
                purpose: null,
                aspectRatio: null,
                focalX: 0.5,
                focalY: 0.5,
              },
              subject,
              subject,
            );
            if (!placed) {
              subjectIndex += 1;
              consecutiveFailures += 1;
              continue;
            }
            consecutiveFailures = 0;
            fillImgs.push(
              galleryFillImg(placed.sitePath, subject, fillImgs.length + 1, placed.assetId, placed.description),
            );
          }
          if (fillImgs.length > 0) {
            html = insertIntoGallerySection(html, section, fillImgs.join(""));
            galleryFilled = true;
            changed = true;
          } else if (file === entryFile) {
            // Run 13 follow-up (2026-12-22): do NOT remove the
            // entry page's gallery here. This fill resolves under
            // the shared overallSignal, which phases 1–3 may have
            // already burned down (Run 13: six gallery slot
            // resolves failed first, and by the time this fill ran
            // there was nothing left to place with). The phase-4
            // floor runs on a FRESH clock and exists to fill "the
            // page's OWN gallery section when one exists" — removing
            // the section here deletes the very section the floor
            // is built to save, and Run 13 shipped a nav link to a
            // gallery anchor with no gallery on the page at all.
            // The section stays; the post-floor sweep below removes
            // it if it is STILL empty once the floor has had its
            // chance, and records the removal there — so the run-7
            // rule (no heading over an empty band) still holds on
            // the final page, judged at the end instead of midway.
          } else {
            html = html.slice(0, section.start) + html.slice(section.end);
            const label = section.heading || "Gallery";
            if (!report.removedEmptySections.includes(label)) {
              report.removedEmptySections.push(label);
            }
            changed = true;
          }
        }
        // Run 8 (2026-12-20) built the in-place top-up this call
        // succeeds: run 8's gallery was not empty — it carried ONE
        // photo while the page held exactly two photos total, and
        // nothing in the pipeline ADDED a slot (the phase-4 floor
        // appended its own gallery instead of growing the authored
        // one). Run 11 (2026-12-21, Larry's approved package)
        // re-scopes it: the run-8 top-up was gated on the
        // PAGE-WIDE count and sized by the page-wide deficit, so
        // run 10's page (hero + 2 in the gallery = 3 page-wide)
        // never triggered it and the gallery the brief asked for
        // stayed at 2. The helper now tops the GALLERY itself up
        // to the in-gallery minimum whenever the page has one —
        // page-wide state no longer gates or sizes it. A gallery
        // that cannot be topped up keeps its photos; the top-up
        // never removes anything, and the shortfall is recorded
        // on the report from the final page and named at the
        // finale by the brief-gallery judge.
        if (!galleryRefused && opts.placementScope !== "authored") {
          const topped = await topUpGalleryToMinimum(html, file, fileDir, overallSignal);
          if (topped.added > 0) {
            html = topped.html;
            galleryFilled = true;
            changed = true;
          }
        }
        if (galleryFilled && opts.projectId) {
          // Filled photos are placements too: they enter the page
          // under the same blueprint contract as builder slots.
          const stamped = stampImageBlueprint(html, {
            projectId: opts.projectId,
            page: file,
            fallbackQuery: topic,
          });
          if (stamped.errors.length === 0) {
            html = stamped.html;
          } else {
            for (const e of stamped.errors) {
              const named = `${file}: image blueprint: ${e}`;
              if (!report.blueprintErrors.includes(named)) {
                report.blueprintErrors.push(named);
              }
              if (!report.unresolvedPlaceholders.includes(named)) {
                report.unresolvedPlaceholders.push(named);
              }
            }
          }
        }
      }

      if (changed) {
        await transport.writeFile(file, html);
        report.filesChanged.push(file);
        report.finalContentHashes[file] = createHash("sha256").update(html).digest("hex");
      }
    }

    // 4. Real-photo floor. The deployed entry page is what acceptance
    // measures: a landing page with fewer than MIN_REAL_PHOTOS verifiable
    // photos is a failed visual build regardless of how tidy the markup
    // is. When the floor is short, append a small self-styled gallery of
    // provider-resolved images — on-topic (keywords come from the page's
    // own <title>/<h1>), real bytes persisted in the workspace. Images
    // that fail to resolve are honestly not faked; the post-audit then
    // still reports what actually shipped.
    const entry = entryFile;
    {
      const { content: entryHtml } = await transport.readFile(entry);
      // The floor is placement too: a page whose blueprint failed
      // (foreign/duplicate) gets no floor photos resolved into it.
      const entryBlueprintFailed =
        !!opts.projectId &&
        validateHtmlImageBlueprint(opts.projectId, entryHtml).length > 0;
      const countPhotos = (html: string) => {
        const seen = new Set<string>();
        for (const r of extractImageRefs(html)) {
          const src = r.src?.trim() ?? "";
          if (!src || /^(https?:|data:|blob:)/i.test(src)) continue;
          const rel = src.replace(/^\.\//, "").replace(/^\//, "").split(/[?#]/)[0];
          if (!rel || /\.svg$/i.test(rel) || smallImages.has(rel)) continue;
          if (fileSet.has(rel) || fileSet.has(`public/${rel}`)) seen.add(rel);
        }
        return seen.size;
      };
      let html = entryHtml;
      const rawNeeded = entryBlueprintFailed
        ? 0
        : MIN_REAL_PHOTOS - countPhotos(html);
      // Placement scope (run 8 repeat): in "authored" scope the
      // floor — a placement-inventing phase — does not run at all;
      // the shortfall it would have covered is reported as
      // suppressed placements so the caller can state plainly that
      // this run added no photos.
      if (opts.placementScope === "authored" && rawNeeded > 0) {
        report.suppressedPlacements += rawNeeded;
      }
      // A refused gallery suppresses the floor entirely: its only
      // vehicle is a gallery section, and the user's constraint
      // outranks the photo minimum. No shortfall is recorded —
      // the page is short by instruction, not by failure.
      const pageNeeded = galleryRefused || opts.placementScope === "authored" ? 0 : rawNeeded;
      // Run 11 (2026-12-21): the floor's photos all land in a
      // gallery — the page's own, or the one this phase appends —
      // and since fix 1 the brief's gallery is judged on the photos
      // INSIDE the section, not the page-wide count. Run 9's floor
      // created a gallery carrying only the page-wide deficit (2
      // photos under a satisfied 3-photo page) and the gallery sat
      // short while the run reported the floor met. So the buy goal
      // covers the in-gallery minimum too: when an authored gallery
      // exists, its current distinct count is credited; the created
      // case starts from zero. The extra photo is bought in the
      // same concurrent batches under the same single base budget —
      // never as a sequential afterthought against a second clock.
      const floorEntryDir = entry.includes("/") ? entry.slice(0, entry.lastIndexOf("/")) : "";
      const authoredGalleryForGoal = findGallerySections(html, (inner) =>
        countLocalPhotos(inner, floorEntryDir, false),
      )[0];
      // The span's photoCount is the caller's counter applied to
      // its inner HTML — the same count the insertion below acts
      // on (the floor fills the first gallery in document order).
      const galleryHave = authoredGalleryForGoal ? authoredGalleryForGoal.photoCount : 0;
      // An explicitly requested gallery count is owed even when
      // the page-wide photo floor is already met (2026-12-30:
      // hero + 3 gallery photos met every page-wide count while
      // the brief's four-photo gallery sat short). Without an
      // explicit count the floor's trigger is unchanged.
      const needed =
        pageNeeded > 0 || !opts.galleryMinPhotos || galleryRefused || opts.placementScope === "authored"
          ? pageNeeded
          : Math.max(0, galleryMinPhotos - galleryHave);
      const buyGoal = Math.max(needed, galleryMinPhotos - galleryHave);
      if (needed > 0) {
        // The floor runs under its OWN fresh deadline, not whatever is
        // left of overallSignal: phases 1–3 share that clock, and on
        // staging a slow-failing provider lane (LoremFlickr's probe
        // retries alone can burn ~24s of it) starved the floor before it
        // started — golden run 42726578836 shipped 2/3 photos with the
        // floor inheriting a nearly-dead signal. The floor is the phase
        // acceptance measures; it is budgeted like it. The budget stays
        // exactly one base timeout: owed photos are bought CONCURRENTLY
        // under it (below), not sequentially against a multiplied clock.
        // A deadline scaled by `needed` also multiplies how long a
        // resumed run can stay in flight — the agent loop's settle guard
        // (4000ms, tests pin a 3000ms enrich budget) tripped on it three
        // CI runs in a row on PR #861.
        const floorSignal = AbortSignal.timeout(totalTimeoutMs);
        const title = decodeHtmlEntities(html.match(/<title[^>]*>([^<]{3,120})<\/title>/i)?.[1] ?? "").trim();
        const h1 = decodeHtmlEntities(html.match(/<h1[^>]*>([^<]{3,120})<\/h1>/i)?.[1] ?? "").trim();
        const base = `${title} ${h1}`.trim() || topic;
        // The floor's subject: the distilled two-token subject
        // (distilledPhotoSubject — body-copy frequency with place
        // tokens stripped and the page's animal anchored in).
        // Title/h1 lead with the site's brand name, which stock
        // providers can never match ("Ember Roast — Premium Coffee
        // Roastery" relevance-rejected every Openverse candidate in
        // the 2026-11-30 golden runs); body copy repeats the actual
        // subject matter, and `base` (title/h1) is only the fallback
        // when the page carries too little text to distill.
        //
        // Run 9 (2026-12-20) — the floor resolved under the long
        // synthetic frequency string plus vary suffixes
        // ("dog groom bath haircut … detail"): a QUERY device the
        // resolver's relevance gate scores candidates AGAINST, so
        // the coverage denominator was every token in the string
        // and the head-noun rule keyed on the suffix word — every
        // metadata candidate was rejected at selection, only the
        // keyword-agnostic LoremFlickr lane ever returned a
        // candidate, and verified-or-nothing (run 8 repeat) refused
        // it. The floor placed nothing, created no gallery, and
        // said nothing. The gallery fill (phase 3.5) already
        // resolves under the clean subject; the floor now does the
        // same — the subject alone for every batch item, with the
        // avoid set diversifying candidates exactly as the fill
        // does. Query VARIANTS are poison here: a one-token
        // variant ("ember") resolves photos whose descriptions
        // cover only half the two-token verification label, so
        // they resolve, fail placement, and burn the budget the
        // floor needed (the pre-existing floor tests caught
        // exactly that regression in this lane).
        // Subject candidates rotate across attempts (2026-12-30
        // staging): the distilled subject first, then the page's
        // authored slot subjects. These are NOT query variants of
        // one label — each attempt verifies against its OWN
        // subject, so the run-9 poison (a variant resolving photos
        // that cover only half the label) does not apply. One
        // starving label no longer burns the floor's whole attempt
        // allowance while proven page vocabulary sits untried.
        const floorSubjects = galleryPhotoSubjects(
          html,
          opts.topicKeywords?.trim() ? topic : base,
        );
        const floorSubject = floorSubjects[0] ?? base;
        const imgs: string[] = [];
        const galleryImg = (sitePath: string, n: number, assetId?: string | null) => {
          const alt = `${title || h1 || "Site"} — photo ${n}`.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
          const assetAttr = assetId ? ` data-litt-asset="${assetId}"` : "";
          return `<img src="${sitePath}"${assetAttr} alt="${alt}" style="width:100%;height:220px;object-fit:cover;border-radius:12px;display:block;" loading="eager">`;
        };

        // Workspace top-up first. Images already persisted in the
        // workspace satisfy the floor at zero network cost and zero
        // clock: the generate path's auto-insert saves every generated
        // image under assets/images whether or not the model ever
        // references it, and countPhotos counts HTML refs only — so
        // those files are invisible to the floor until it references
        // them (run 42744941482: the floor owed 2 network photos while
        // on-topic generated assets sat unreferenced on disk). Disk
        // picks are not network resolves: they do not increment
        // imagesResolved and do not debit the shared image budget,
        // which meters network work (resolve/download calls).
        const referenced = new Set<string>();
        for (const r of extractImageRefs(html)) {
          const src = r.src?.trim() ?? "";
          if (!src || /^(https?:|data:|blob:)/i.test(src)) continue;
          const rel = src.replace(/^\.\//, "").replace(/^\//, "").split(/[?#]/)[0];
          if (rel) referenced.add(rel);
        }
        const spareAssets = await transport.listFiles("assets/images").catch(() => null);
        const spareNames = (spareAssets?.entries ?? [])
          .filter((e) => e.type === "file")
          .map((e) => e.name)
          .sort();
        for (const name of spareNames) {
          if (imgs.length >= buyGoal) break;
          const sitePath = `assets/images/${name}`;
          if (sitePath === PLACEHOLDER_SVG_PATH || /\.svg$/i.test(name)) continue;
          if (referenced.has(sitePath) || smallImages.has(sitePath)) continue;
          const { size } = await transport.readFile(sitePath).catch(() => ({ size: 0 }));
          if (size <= MIN_REAL_PHOTO_BYTES) continue;
          // Media Tranche 1: a workspace file the floor promotes into
          // the page registers as a project asset (idempotent — files
          // persisted by an earlier registered path return their
          // existing row). Registration never blocks the floor.
          let topUpAssetId: string | null = null;
          if (registrar && typeof transport.readBinaryFile === "function") {
            try {
              const { content } = await transport.readBinaryFile(sitePath);
              const bytes = Buffer.from(content, "base64");
              const ext = name.split(".").pop()?.toLowerCase() ?? "";
              const contentType =
                ext === "png" ? "image/png"
                : ext === "webp" ? "image/webp"
                : ext === "gif" ? "image/gif"
                : ext === "avif" ? "image/avif"
                : "image/jpeg";
              const inspection = await inspectAssetBuffer(bytes, contentType);
              const reg = await registrar.register({
                sourceType: "project",
                provider: "workspace",
                originalUrl: null,
                storedUrl: sitePath,
                inspection,
                placement: {
                  page: entry,
                  sectionKey: "gallery",
                  slotKind: "gallery",
                  purpose: null,
                  aspectRatio: measuredRatio(inspection),
                  focalX: 0.5,
                  focalY: 0.5,
                },
              });
              topUpAssetId = reg.assetId;
              noteRegistration(reg.assetId, reg.error);
            } catch (err) {
              noteRegistration(
                null,
                `asset registration failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
          imgs.push(galleryImg(sitePath, imgs.length + 1, topUpAssetId));
        }

        // A single failed resolve must not starve the floor: providers are
        // free-tier and flake, so keep trying with rotated keywords — the
        // shared image budget still bounds total work, and a null resolve
        // already counted itself against it. The attempt allowance is
        // generous (needed * 4, not * 2): a failed attempt is cheap
        // evidence of a flaky free provider, not a content decision, and
        // the * 2 cap turned 3 flaky misses into a shipped shortfall in
        // run 42726578836. The floor's own deadline above still bounds
        // the wall-clock cost. Only the remainder still owed after the
        // workspace top-up goes to the network.
        //
        // Owed photos are bought in CONCURRENT batches, not one at a
        // time: one worst-case resolution (the slow lane's probe
        // gauntlet, then a full download) can consume most of the floor's
        // single base budget by itself, so sequential buying starved the
        // second owed photo in run 42744941482 even with a fresh clock.
        // A batch launches up to `owed` resolves at once — each keyed by
        // the global attempt counter, exactly as the sequential loop
        // derived its rotated keywords, and each resolve downloads +
        // persists its own image — all sharing floorSignal.
        //
        // The concurrency is explicitly BOUNDED three ways:
        //   - Batch width never exceeds the photos still owed, and owed
        //     never exceeds MIN_REAL_PHOTOS (3): at most 3 resolves are
        //     ever in flight from this phase.
        //   - The shared image budget is claimed synchronously for the
        //     whole batch before launching: batchSize is capped by the
        //     budget room left (counters settle between batches, and no
        //     other resolve can interleave during the synchronous launch
        //     loop), so the batch can never push successful placements
        //     past the budget. resolveImage's own entry check (resolved
        //     count only) remains as a backstop.
        //   - No duplicates: attempt indices within a batch are
        //     distinct, so the vary keywords — and therefore every
        //     provider URL built from them — are distinct across the
        //     batch; and the writtenPaths guard below drops any result
        //     whose URL an earlier (lower-attempt-index) result in this
        //     phase already produced, so the same image is never
        //     inserted into the gallery twice. (URL dedupe via
        //     usedImageUrls inside the resolve path and content-hash
        //     dedupe inside resolveImage remain the other layers, as
        //     before.)
        let floorAttempts = 0;
        const maxFloorAttempts = buyGoal * 4;
        // One subject per concurrent batch (run 9's shared-pool
        // arbitration depends on it); the candidate advances only
        // when a whole batch places nothing — a starving label
        // yields to the page's authored subjects, a placing label
        // keeps placing.
        let floorSubjectIndex = 0;
        const writtenPaths = new Set<string>();
        while (imgs.length < buyGoal && floorAttempts < maxFloorAttempts && !floorSignal.aborted) {
          const owed = buyGoal - imgs.length;
          // Run 13 follow-up (2026-12-22): failures do NOT debit the
          // floor's room. A failed resolve is evidence about a flaky
          // or thin provider lane, not a placement — resolveImage's
          // own entry check has always counted only successes for
          // exactly this reason ("failed resolves must not starve
          // later slots", 2026-12-12). The old formula debited every
          // failure, so a page whose slots all failed arrived at the
          // floor with its room already spent: Run 13 had 1 resolved
          // + 6 failed = 7 of the 8 budget gone, leaving the floor a
          // single attempt for a 3-photo goal — it placed nothing
          // and the page shipped with one photo and no gallery.
          // Attempts stay bounded by maxFloorAttempts (buyGoal × 4)
          // and the floor's own deadline; successes stay bounded by
          // the budget via the entry check and this room.
          const budgetRoom = budget - report.imagesResolved;
          const batchSize = Math.min(owed, maxFloorAttempts - floorAttempts, budgetRoom);
          if (batchSize <= 0) break;
          const batchSubject =
            floorSubjects[floorSubjectIndex % floorSubjects.length] ?? floorSubject;
          const batch: Array<Promise<{ sitePath: string; url: string; assetId: string | null } | null>> = [];
          for (let k = 0; k < batchSize; k++) {
            floorAttempts += 1;
            batch.push(
              resolveImage(batchSubject, floorSignal, {
                page: entry,
                slotKind: "gallery",
                sectionKey: "gallery",
                purpose: null,
                aspectRatio: null,
                focalX: 0.5,
                focalY: 0.5,
              }, batchSubject, batchSubject),
            );
          }
          const results = await Promise.all(batch);
          const placedBeforeBatch = imgs.length;
          for (const result of results) {
            if (!result || writtenPaths.has(result.url)) continue;
            writtenPaths.add(result.url);
            imgs.push(galleryImg(result.sitePath, imgs.length + 1, result.assetId));
          }
          if (imgs.length === placedBeforeBatch) floorSubjectIndex += 1;
        }
        // Run 9: a short floor is a fact the run must carry, not a
        // silence — the finale's brief-sections judge names it in
        // the closing from the persisted page, and the caller
        // surfaces this count in the run's status as it happens.
        if (imgs.length < needed) {
          report.floorShortfall = { needed, placed: imgs.length };
        }
        if (imgs.length > 0) {
          // Fill the page's OWN gallery section when one exists
          // (run 7): appending a second gallery beside the authored
          // one left the authored section an empty band and put two
          // "Gallery" headings on the page. The authored section is
          // filled in place; a new section is appended only when
          // the page has no gallery of its own.
          const entryDir = entry.includes("/") ? entry.slice(0, entry.lastIndexOf("/")) : "";
          const authoredGallery = findGallerySections(html, (inner) =>
            countLocalPhotos(inner, entryDir, false),
          )[0];
          if (authoredGallery) {
            html = insertIntoGallerySection(html, authoredGallery, imgs.join(""));
          } else {
            const section =
              `<section class="litt-gallery" aria-label="Gallery" style="padding:64px 24px;max-width:1100px;margin:0 auto;">` +
              `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px;">` +
              imgs.join("") +
              `</div></section>`;
            // Above the footer when one exists — a trailing photo grid reads
            // as content; after the footer it reads as a rendering bug.
            html = /<footer[\s>]/i.test(html)
              ? html.replace(/<footer[\s>]/i, (m) => `${section}${m}`)
              : /<\/body>/i.test(html)
                ? html.replace(/<\/body>/i, `${section}</body>`)
                : html + section;
          }
          // Run 11 (2026-12-21): the floor's photos land in a
          // gallery — the page's own, or the one just appended —
          // and that gallery is held to the in-gallery minimum,
          // not merely the page-wide count this phase sized by.
          // Run 9's created gallery carried only the page-wide
          // deficit (2 photos under a satisfied 3-photo page)
          // and the brief's gallery sat short. Top the gallery
          // itself up while verified supply lasts; a shortfall
          // is recorded from the final page below and named by
          // the finale judge.
          const topped = await topUpGalleryToMinimum(html, entry, entryDir, floorSignal);
          if (topped.added > 0) html = topped.html;
          // Floor photos are placements too: they enter the page
          // under the same blueprint contract as builder slots.
          if (opts.projectId) {
            const stamped = stampImageBlueprint(html, {
              projectId: opts.projectId,
              page: entry,
              fallbackQuery: topic,
            });
            if (stamped.errors.length > 0) {
              for (const e of stamped.errors) {
                const named = `${entry}: image blueprint: ${e}`;
                if (!report.blueprintErrors.includes(named)) {
                  report.blueprintErrors.push(named);
                }
                if (!report.unresolvedPlaceholders.includes(named)) {
                  report.unresolvedPlaceholders.push(named);
                }
              }
              html = entryHtml;
            } else {
              html = stamped.html;
            }
          }
          if (html !== entryHtml) {
            await transport.writeFile(entry, html);
            report.finalContentHashes[entry] = createHash("sha256").update(html).digest("hex");
            if (!report.filesChanged.includes(entry)) report.filesChanged.push(entry);
          }
        }
      }
    }

    // Run 13 follow-up (2026-12-22): the deferred empty-gallery
    // sweep. Phase 3.5 no longer removes the ENTRY page's gallery
    // when its in-place fill places nothing — the phase-4 floor
    // (fresh clock) gets its chance to fill the page's own section
    // first. If the section is STILL empty now that the floor has
    // run, the run-7 rule applies at the end instead: no heading
    // over an empty band. Remove it here and record the removal on
    // the report exactly as phase 3.5 used to, so the closing can
    // still name what was taken out. Full placement scope only —
    // an authored-scope edit run never has sections removed.
    if (!galleryRefused && opts.placementScope !== "authored") {
      const { content: sweepHtml } = await transport.readFile(entry);
      // The blueprint refusal binds the sweep too: a page whose
      // image blueprint failed validation (foreign/duplicate slots)
      // gets NOTHING materialized by this pass — no placements and
      // no removals — and the failure is named on the report
      // instead (image-blueprint integration contract).
      const sweepBlueprintFailed =
        !!opts.projectId &&
        validateHtmlImageBlueprint(opts.projectId, sweepHtml).length > 0;
      const sweepDir = entry.includes("/") ? entry.slice(0, entry.lastIndexOf("/")) : "";
      const stillEmpty = sweepBlueprintFailed
        ? []
        : findGallerySections(sweepHtml, (inner) =>
            countLocalPhotos(inner, sweepDir, false),
          ).filter((s) => s.photoCount === 0);
      if (stillEmpty.length > 0) {
        let swept = sweepHtml;
        for (const section of [...stillEmpty].reverse()) {
          swept = swept.slice(0, section.start) + swept.slice(section.end);
          const label = section.heading || "Gallery";
          if (!report.removedEmptySections.includes(label)) {
            report.removedEmptySections.push(label);
          }
        }
        if (swept !== sweepHtml) {
          await transport.writeFile(entry, swept);
          report.finalContentHashes[entry] = createHash("sha256").update(swept).digest("hex");
          if (!report.filesChanged.includes(entry)) report.filesChanged.push(entry);
        }
      }
    }

    // Surface which provider lanes failed (or were never configured) —
    // run evidence must name the failing lane, not just the count.
    const seenFailed = new Set<string>();
    for (const a of providerAttempts) {
      if (a.status === "resolved") continue;
      const label = a.status === "unconfigured" ? `${a.provider}(unconfigured)` : a.provider;
      if (!seenFailed.has(label)) {
        seenFailed.add(label);
        report.providersFailed.push(label);
      }
    }

    // og:image stamp (Runs 13/14 completeness): the composer cannot
    // declare og:image before a real photo exists; once placement
    // has landed one, point og:image at the first placed local
    // photo so shared links carry the picture. No photo placed →
    // no stamp, and completeness keeps flagging it honestly.
    if (report.imagesResolved > 0 || report.filesChanged.includes(entry)) {
      const { content: preAuditHtml } = await transport.readFile(entry);
      if (!/property\s*=\s*["']og:image["']/i.test(preAuditHtml)) {
        const origin = (opts.siteOrigin ?? "").trim().replace(/\/+$/, "");
        // Decode one entity pass: a src copied out of HTML may
        // already carry "&amp;", and re-escaping it stamps
        // "&amp;amp;" — scrapers then request the wrong query
        // (PR #1366 round 3, sibling of the publish stamp).
        const decodeEntities = (value: string) =>
          value.replace(/&(amp|quot|apos|lt|gt|#39|#x27);/gi, (whole, name: string) => {
            switch (name.toLowerCase()) {
              case "amp": return "&";
              case "quot": return '"';
              case "apos": case "#39": case "#x27": return "'";
              case "lt": return "<";
              case "gt": return ">";
              default: return whole;
            }
          });
        const firstPlaced = extractImageRefs(preAuditHtml)
          .map((r) => decodeEntities(r.src?.trim() ?? ""))
          .find((src) => src && !/^(data:|blob:)/i.test(src) && !/\.svg($|[?#])/i.test(src));
        // Runs 15/16: with no known origin the stamp is root-relative
        // (completeness passes, preview shares resolve); publish
        // absolutizes it under the public URL. No stamp at all made
        // every pre-publish build fail completeness on og:image.
        const ogAbsolute = firstPlaced
          ? /^https?:\/\//i.test(firstPlaced)
            ? firstPlaced
            : /^https?:\/\//i.test(origin)
              ? `${origin}/${firstPlaced.replace(/^\/+/, "")}`
              : `/${firstPlaced.replace(/^\/+/, "").replace(/^\.\//, "")}`
          : undefined;
        if (ogAbsolute && /<\/head>/i.test(preAuditHtml)) {
          const escaped = ogAbsolute.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
          const stamped = preAuditHtml.replace(
            /<\/head>/i,
            `<meta property="og:image" content="${escaped}">\n</head>`,
          );
          await transport.writeFile(entry, stamped);
          report.finalContentHashes[entry] = createHash("sha256").update(stamped).digest("hex");
          if (!report.filesChanged.includes(entry)) report.filesChanged.push(entry);
        }
      }
    }

    // Final audit of the primary entry file after rewriting.
    const { content: finalHtml } = await transport.readFile(entry);
    const postFiles = new Set(fileSet);
    for (const p of report.filesChanged) postFiles.add(p);
    const assets = await transport.listFiles("assets/images").catch(() => null);
    for (const e of assets?.entries ?? []) if (e.type === "file") postFiles.add(`assets/images/${e.name}`);
    const rawAudit = auditStaticSiteHtml(finalHtml, postFiles);
    // A nested entry page's refs resolve against its own directory:
    // drop broken flags for refs that exist under either reading and
    // report survivors in their resolved (operative) form.
    const entryDir = entry.includes("/") ? entry.slice(0, entry.lastIndexOf("/")) : "";
    report.audit = entryDir
      ? {
          ...rawAudit,
          brokenRefs: rawAudit.brokenRefs
            .filter((r) => !refExistsInFileSet(r, entryDir, postFiles))
            .map((r) => resolveRefAgainstDir(r, entryDir)),
        }
      : rawAudit;
    // Run 11 (2026-12-21): the gallery-scoped shortfall record,
    // taken from the FINAL entry page by the finale judge's own
    // inspection — the same count the closing is judged by, so
    // the run's evidence and its closing can never disagree.
    // Recorded only in full placement scope (an authored-scope
    // edit run promised no photos and reports suppressed
    // placements instead) and only when a gallery section
    // exists and ended below the in-gallery minimum. A page-wide
    // floorShortfall already recorded keeps its pair; this
    // attaches the gallery component to it, or creates the
    // record to carry the component when the page-wide floor
    // owed nothing (run 10's shape exactly).
    if (!galleryRefused && opts.placementScope !== "authored") {
      const galleryFinal = inspectBriefGallery(finalHtml, postFiles, entryDir, galleryMinPhotos);
      if (galleryFinal.hasGallerySection && !galleryFinal.passed) {
        report.floorShortfall = {
          needed: report.floorShortfall?.needed ?? 0,
          placed: report.floorShortfall?.placed ?? 0,
          gallery: {
            minimum: galleryMinPhotos,
            photos: galleryFinal.distinctPhotos,
          },
        };
      }
    }
    // Whatever placeholder references survive every repair phase are
    // named on the report: the artifact is honest (the placeholder
    // renders, never a broken <img>), but the run must not be able to
    // claim a visually complete build while they remain.
    report.unresolvedPlaceholders = [
      ...new Set([
        ...report.unresolvedPlaceholders,
        ...(report.audit ? report.audit.placeholderRefs : []),
        // Any slot still carrying data-litt-image after every phase
        // is unresolved by definition (2026-12-12 dog proof shipped
        // five of them) — name it even if the audit missed it.
        ...[...finalHtml.matchAll(/data-litt-image\s*=\s*["']([^"']*)["']/gi)].map(
          (m) => `image slot: ${m[1]}`,
        ),
      ]),
    ];
    return report;
  } catch (err) {
    console.warn("[enrich] enrichStaticSiteVisuals aborted:", err instanceof Error ? err.message : err);
    return report;
  }
}
