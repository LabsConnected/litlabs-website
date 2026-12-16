/**
 * Project-scoped image blueprint — the contract every image slot must
 * satisfy before placement, and the rendered-screenshot check that
 * proves the placed image actually showed up as planned.
 *
 * Larry ruling (2026-12-12/13, restated 2026-12-16): generation,
 * relevance, placement and composition are four capabilities. Each
 * image names page / section / purpose / aspect / focal point /
 * source query / source BEFORE it is placed; no random distribution,
 * no reuse, no stretching, and no claiming a replacement worked
 * before the render confirms it. A slot inherited from another
 * project (foreign) or declared twice (duplicate) is a hard failure
 * at every path that touches it:
 *
 *   builder/generation  site-compose stamps + validates the plan
 *   placement           site-enrich refuses to materialize a page
 *                       whose blueprint is duplicate/foreign
 *   rendered            visual-judge requires a screenshot check per
 *                       slot per viewport before a pass verdict
 *   publish             build-quality gate re-validates the exact
 *                       artifact being published
 *
 * The blueprint travels in the markup as data-litt-blueprint-*
 * attributes on the slot element, so it survives placement (enrich
 * rewrites src / data-litt-image, never these), section patches, and
 * the publish snapshot — one record, judged identically everywhere.
 * Pure module (no server-only, no I/O) so every path can import it.
 */

export interface ImageBlueprintSlot {
  projectId: string;
  slotId: string;
  page: string;
  section: string;
  purpose: string;
  aspectRatio: string;
  focalPoint: string;
  sourceQuery: string;
  source: string;
  assetId?: string;
  renderedCheck?: string;
}

const REQUIRED_FIELDS = [
  "page",
  "section",
  "purpose",
  "aspectRatio",
  "focalPoint",
  "sourceQuery",
  "source",
] as const;

const PLACEHOLDER_SOURCE =
  /placeholder|placehold|dummyimage|fakeimg|via\.placeholder/i;
const ASPECT_RE = /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/;

/**
 * Validate a blueprint against the project that owns the build.
 * Duplicate slot ids, duplicate placed assets, foreign-project
 * slots, missing contract fields, placeholder sources and malformed
 * aspect ratios all fail. Empty return means clean.
 */
export function validateImageBlueprint(
  projectId: string,
  slots: ImageBlueprintSlot[],
): string[] {
  const errors: string[] = [];
  if (!projectId?.trim()) errors.push("blueprint: missing projectId");
  const seenSlots = new Set<string>();
  const seenAssets = new Set<string>();
  for (const s of slots) {
    const id = s.slotId?.trim() || "(unnamed slot)";
    if (!s.slotId?.trim()) errors.push(`${id}: missing slotId`);
    if (s.projectId !== projectId) errors.push(`${id}: foreign project`);
    if (seenSlots.has(s.slotId)) errors.push(`${id}: duplicate slot`);
    seenSlots.add(s.slotId);
    if (s.assetId) {
      if (seenAssets.has(s.assetId)) {
        errors.push(`${id}: duplicate asset ${s.assetId}`);
      }
      seenAssets.add(s.assetId);
    }
    for (const k of REQUIRED_FIELDS) {
      if (!s[k]?.trim()) errors.push(`${id}: missing ${k}`);
    }
    if (s.aspectRatio?.trim() && !ASPECT_RE.test(s.aspectRatio.trim())) {
      errors.push(`${id}: invalid aspectRatio ${s.aspectRatio}`);
    }
    if (s.source && PLACEHOLDER_SOURCE.test(s.source)) {
      errors.push(`${id}: placeholder source`);
    }
    if (s.sourceQuery && PLACEHOLDER_SOURCE.test(s.sourceQuery)) {
      errors.push(`${id}: placeholder sourceQuery`);
    }
  }
  return errors;
}

// ─── Markup encoding ─────────────────────────────────────────────────

const ATTR = {
  project: "data-litt-blueprint-project",
  slot: "data-litt-blueprint-slot",
  page: "data-litt-blueprint-page",
  section: "data-litt-blueprint-section",
  purpose: "data-litt-blueprint-purpose",
  aspect: "data-litt-blueprint-aspect",
  focal: "data-litt-blueprint-focal",
  query: "data-litt-blueprint-query",
  source: "data-litt-blueprint-source",
  rendered: "data-litt-rendered-check",
} as const;

function escAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .slice(0, 200);
}

function unescAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** The data-litt-blueprint-* attribute string for one slot. */
export function imageBlueprintAttrs(slot: ImageBlueprintSlot): string {
  const pairs: Array<[string, string]> = [
    [ATTR.project, slot.projectId],
    [ATTR.slot, slot.slotId],
    [ATTR.page, slot.page],
    [ATTR.section, slot.section],
    [ATTR.purpose, slot.purpose],
    [ATTR.aspect, slot.aspectRatio],
    [ATTR.focal, slot.focalPoint],
    [ATTR.query, slot.sourceQuery],
    [ATTR.source, slot.source],
  ];
  if (slot.renderedCheck) pairs.push([ATTR.rendered, slot.renderedCheck]);
  return pairs.map(([k, v]) => `${k}="${escAttr(v)}"`).join(" ");
}

function tagAttr(tag: string, name: string): string | null {
  const m =
    tag.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, "i")) ??
    tag.match(new RegExp(`\\b${name}\\s*=\\s*'([^']*)'`, "i"));
  return m ? unescAttr(m[1]) : null;
}

/** Every opening tag that can carry an image: <img> or a bg slot. */
const IMAGE_TAG_RE = /<(?:img|section|header|div|figure|span|a)\b[^>]*>/gi;

function isImageTag(tag: string): boolean {
  return /^<img\b/i.test(tag) || /\bdata-litt-bg\s*=/i.test(tag);
}

/** Parse every blueprinted slot out of a page, in document order. */
export function parseImageBlueprintSlots(html: string): ImageBlueprintSlot[] {
  const slots: ImageBlueprintSlot[] = [];
  for (const m of html.matchAll(IMAGE_TAG_RE)) {
    const tag = m[0];
    if (!isImageTag(tag)) continue;
    const slotId = tagAttr(tag, ATTR.slot);
    if (slotId === null) continue;
    slots.push({
      projectId: tagAttr(tag, ATTR.project) ?? "",
      slotId,
      page: tagAttr(tag, ATTR.page) ?? "",
      section: tagAttr(tag, ATTR.section) ?? "",
      purpose: tagAttr(tag, ATTR.purpose) ?? "",
      aspectRatio: tagAttr(tag, ATTR.aspect) ?? "",
      focalPoint: tagAttr(tag, ATTR.focal) ?? "",
      sourceQuery: tagAttr(tag, ATTR.query) ?? "",
      source: tagAttr(tag, ATTR.source) ?? "",
      assetId: tagAttr(tag, "data-litt-asset") ?? undefined,
      renderedCheck: tagAttr(tag, ATTR.rendered) ?? undefined,
    });
  }
  return slots;
}

/**
 * Validate the blueprint carried by a page's markup. When the page
 * carries any blueprint (or the caller requires one), EVERY image
 * element must be blueprinted — a partial blueprint is exactly how a
 * foreign or duplicate image slips in beside the checked ones. A
 * page with no blueprint renders no opinion unless
 * `requireBlueprint` is set (legacy pages stay publishable; new
 * builder/placement output always stamps).
 */
export function validateHtmlImageBlueprint(
  projectId: string,
  html: string,
  opts: { requireBlueprint?: boolean } = {},
): string[] {
  const slots = parseImageBlueprintSlots(html);
  if (slots.length === 0 && !opts.requireBlueprint) return [];
  const errors = validateImageBlueprint(projectId, slots);
  let imageIndex = 0;
  for (const m of html.matchAll(IMAGE_TAG_RE)) {
    const tag = m[0];
    if (!isImageTag(tag)) continue;
    imageIndex += 1;
    if (tagAttr(tag, ATTR.slot) === null) {
      const label =
        tagAttr(tag, "data-litt-image") ??
        tagAttr(tag, "data-litt-bg") ??
        tagAttr(tag, "alt") ??
        tagAttr(tag, "src") ??
        `image ${imageIndex}`;
      errors.push(`${label}: missing blueprint`);
    }
  }
  return errors;
}

// ─── Stamping (builder / placement) ──────────────────────────────────

function slug(value: string, fallback: string): string {
  const s = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return s || fallback;
}

/** Nearest preceding section/header id or class, else nearest heading. */
function sectionHintBefore(html: string, index: number): string {
  const prefix = html.slice(0, index);
  let hint: string | null = null;
  for (const m of prefix.matchAll(/<(section|header|footer|main)\b([^>]*)>/gi)) {
    const id = m[2].match(/\bid\s*=\s*"([^"]+)"/i)?.[1];
    const cls = m[2]
      .match(/\bclass\s*=\s*"([^"]+)"/i)?.[1]
      ?.trim()
      .split(/\s+/)[0];
    hint = slug(id ?? cls ?? m[1], "section");
  }
  if (hint) return hint;
  for (const m of prefix.matchAll(/<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/gi)) {
    hint = slug(m[1].replace(/<[^>]*>/g, " "), "section");
  }
  return hint ?? "page";
}

export interface StampResult {
  html: string;
  slots: ImageBlueprintSlot[];
  errors: string[];
}

/**
 * Stamp a complete blueprint onto every image element that lacks one
 * and validate the whole page. Existing blueprints are never
 * rewritten: a duplicate or foreign slot already in the markup fails
 * (errors non-empty, html returned unchanged) instead of being
 * quietly re-owned by this project. Derived fields come from the
 * element itself — section from its container, purpose from
 * data-litt-slot/section, query from the slot keywords — so the
 * record describes the placement that actually exists.
 */
export function stampImageBlueprint(
  html: string,
  opts: { projectId: string; page: string; source?: string; fallbackQuery?: string },
): StampResult {
  const existing = parseImageBlueprintSlots(html);
  const preErrors = validateImageBlueprint(opts.projectId, existing);
  if (preErrors.length > 0) return { html, slots: existing, errors: preErrors };

  const usedIds = new Set(existing.map((s) => s.slotId));
  const counters = new Map<string, number>();
  const stamped: ImageBlueprintSlot[] = [...existing];
  const pageSlug = slug(opts.page.replace(/\.html?$/i, ""), "page");
  let out = "";
  let last = 0;
  for (const m of html.matchAll(IMAGE_TAG_RE)) {
    const tag = m[0];
    const index = m.index ?? 0;
    if (!isImageTag(tag) || tagAttr(tag, ATTR.slot) !== null) continue;
    const section = sectionHintBefore(html, index);
    const isBg = /\bdata-litt-bg\s*=/i.test(tag);
    const kind = tagAttr(tag, "data-litt-slot") ?? (isBg ? "hero-background" : section);
    let n = (counters.get(section) ?? 0) + 1;
    while (usedIds.has(`${pageSlug}-${section}-${n}`)) n += 1;
    counters.set(section, n);
    const slotId = `${pageSlug}-${section}-${n}`;
    usedIds.add(slotId);
    const keywords = tagAttr(tag, "data-litt-image") ?? tagAttr(tag, "data-litt-bg");
    const src = tagAttr(tag, "src") ?? "";
    const slot: ImageBlueprintSlot = {
      projectId: opts.projectId,
      slotId,
      page: opts.page,
      section,
      purpose: kind,
      aspectRatio:
        tagAttr(tag, "data-litt-aspect") ??
        (/hero|banner/.test(section) || isBg ? "16:9" : "4:3"),
      focalPoint: tagAttr(tag, "data-litt-focal") ?? "center",
      sourceQuery: (() => {
        const derived =
          keywords ??
          tagAttr(tag, "alt") ??
          slug(
            src.split("/").pop()?.replace(/\.[a-z0-9]+$/i, "") ?? "",
            "site photo",
          ).replace(/-/g, " ");
        // A placeholder slot is placement's job to repair, not a
        // blueprint failure: derive its query from the build topic
        // instead of laundering "placeholder" into the record. An
        // explicitly DECLARED placeholder blueprint still fails in
        // validateImageBlueprint above.
        return PLACEHOLDER_SOURCE.test(derived)
          ? opts.fallbackQuery?.trim() || `${section} photo`
          : derived;
      })(),
      source: opts.source ?? (keywords ? "real-photo" : "existing-asset"),
      assetId: tagAttr(tag, "data-litt-asset") ?? undefined,
    };
    stamped.push(slot);
    const insertAt = tag.endsWith("/>") ? tag.length - 2 : tag.length - 1;
    const newTag = `${tag.slice(0, insertAt)} ${imageBlueprintAttrs(slot)}${tag.slice(insertAt)}`;
    out += html.slice(last, index) + newTag;
    last = index + tag.length;
  }
  out += html.slice(last);
  const errors = validateImageBlueprint(opts.projectId, stamped);
  // A derived slot that still fails (e.g. placeholder source) must not
  // be laundered into the page as if checked.
  if (errors.length > 0) return { html, slots: existing, errors };
  return { html: out, slots: stamped, errors: [] };
}

// ─── Rendered screenshot check contract ──────────────────────────────

export type RenderedViewport = "desktop" | "tablet" | "mobile";

/** Viewports a rendered check must cover before a build can pass. */
export const REQUIRED_RENDERED_VIEWPORTS: RenderedViewport[] = [
  "desktop",
  "mobile",
];

export interface RenderedScreenshotCheck {
  projectId: string;
  slotId: string;
  viewport: RenderedViewport;
  /** Reference to the captured screenshot (URL, path, or evidence id). */
  screenshotRef: string;
  /** The slot's image was visible in the capture — not broken/blank. */
  visible: boolean;
  /** Rendered box matches the blueprint aspect (no stretching). */
  aspectOk: boolean;
  /** The blueprint focal point survived the crop. */
  focalOk: boolean;
  checkedAt?: string;
}

/**
 * The rendered contract: every blueprint slot needs a passing
 * screenshot check at every required viewport, from this project,
 * with a real capture reference. Missing, duplicate, foreign,
 * unknown-slot, invisible, stretched or focal-lost checks all fail —
 * "placed" is never claimed as "rendered" without this evidence.
 */
export function validateRenderedScreenshotChecks(
  projectId: string,
  slots: ImageBlueprintSlot[],
  checks: RenderedScreenshotCheck[],
  opts: { requiredViewports?: RenderedViewport[] } = {},
): string[] {
  const errors = validateImageBlueprint(projectId, slots);
  const required = opts.requiredViewports ?? REQUIRED_RENDERED_VIEWPORTS;
  const known = new Set(slots.map((s) => s.slotId));
  const seen = new Set<string>();
  for (const c of checks) {
    const key = `${c.slotId}:${c.viewport}`;
    if (c.projectId !== projectId) {
      errors.push(`${c.slotId}: foreign rendered check`);
    }
    if (!known.has(c.slotId)) {
      errors.push(`${c.slotId}: rendered check for unknown slot`);
    }
    if (seen.has(key)) {
      errors.push(`${c.slotId}: duplicate rendered check (${c.viewport})`);
    }
    seen.add(key);
    if (!c.screenshotRef?.trim()) {
      errors.push(`${c.slotId}: rendered check missing screenshotRef (${c.viewport})`);
    }
    if (!c.visible) {
      errors.push(`${c.slotId}: not visible in ${c.viewport} screenshot`);
    }
    if (!c.aspectOk) {
      errors.push(`${c.slotId}: aspect mismatch in ${c.viewport} screenshot`);
    }
    if (!c.focalOk) {
      errors.push(`${c.slotId}: focal point lost in ${c.viewport} screenshot`);
    }
  }
  for (const s of slots) {
    for (const viewport of required) {
      if (!seen.has(`${s.slotId}:${viewport}`)) {
        errors.push(`${s.slotId}: missing rendered check (${viewport})`);
      }
    }
  }
  return errors;
}

/**
 * Encode passing checks onto their slots as
 * data-litt-rendered-check="desktop:<ref>;mobile:<ref>" so the
 * publish gate can re-validate the evidence from the artifact alone.
 * Refuses (errors, html unchanged) when the contract does not pass.
 */
export function stampRenderedScreenshotChecks(
  html: string,
  projectId: string,
  checks: RenderedScreenshotCheck[],
): StampResult {
  const slots = parseImageBlueprintSlots(html);
  const errors = validateRenderedScreenshotChecks(projectId, slots, checks);
  if (errors.length > 0) return { html, slots, errors };
  const bySlot = new Map<string, string>();
  for (const s of slots) {
    bySlot.set(
      s.slotId,
      checks
        .filter((c) => c.slotId === s.slotId)
        .map((c) => `${c.viewport}:${c.screenshotRef}`)
        .join(";"),
    );
  }
  const out = html.replace(IMAGE_TAG_RE, (tag) => {
    if (!isImageTag(tag)) return tag;
    const slotId = tagAttr(tag, ATTR.slot);
    if (!slotId || !bySlot.has(slotId)) return tag;
    const cleaned = tag.replace(
      new RegExp(`\\s*${ATTR.rendered}\\s*=\\s*"[^"]*"`, "i"),
      "",
    );
    const insertAt = cleaned.endsWith("/>") ? cleaned.length - 2 : cleaned.length - 1;
    return `${cleaned.slice(0, insertAt)} ${ATTR.rendered}="${escAttr(bySlot.get(slotId)!)}"${cleaned.slice(insertAt)}`;
  });
  return { html: out, slots: parseImageBlueprintSlots(out), errors: [] };
}

/**
 * Re-validate rendered evidence stamped into markup. No stamped
 * evidence renders no opinion (the screenshot verdict is not yet
 * persisted per project — see build-quality-gate); stamped evidence
 * that is partial, duplicate or malformed fails.
 */
export function validateStampedRenderedChecks(
  projectId: string,
  html: string,
): string[] {
  const slots = parseImageBlueprintSlots(html);
  if (!slots.some((s) => s.renderedCheck)) return [];
  const checks: RenderedScreenshotCheck[] = [];
  const errors: string[] = [];
  for (const s of slots) {
    if (!s.renderedCheck) {
      errors.push(`${s.slotId}: missing rendered check`);
      continue;
    }
    for (const part of s.renderedCheck.split(";").filter(Boolean)) {
      const sep = part.indexOf(":");
      const viewport = part.slice(0, sep) as RenderedViewport;
      const ref = part.slice(sep + 1);
      if (
        sep < 0 ||
        !["desktop", "tablet", "mobile"].includes(viewport) ||
        !ref.trim()
      ) {
        errors.push(`${s.slotId}: malformed rendered check "${part}"`);
        continue;
      }
      checks.push({
        projectId,
        slotId: s.slotId,
        viewport,
        screenshotRef: ref,
        visible: true,
        aspectOk: true,
        focalOk: true,
      });
    }
  }
  return [
    ...errors,
    ...validateRenderedScreenshotChecks(projectId, slots, checks),
  ];
}
