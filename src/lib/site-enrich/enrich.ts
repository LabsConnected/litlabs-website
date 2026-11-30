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
 * Image sourcing is free-only (Pexels free tier → pollinations →
 * loremflickr → picsum). No paid API is ever called from here.
 */

import { createHash } from "crypto";
import { insertAssetFromUrl, type InsertAssetResult } from "@/lib/litt-intelligence/tool-handlers-v2";
import type { WorkspaceTransport } from "@/lib/litt-intelligence/workspace-transport";
import { inspectAssetBuffer } from "@/lib/visual-builds/security";
import type { AssetInspection, AssetPlacement } from "@/lib/visual-builds/types";
import { createProjectImageRegistrar, type ProjectImageRegistrar } from "./registration";
import { resolveSlotImage, type ProviderAttempt, type ResolvedImage } from "./resolver";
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
}

const MAX_IMAGES_PER_RUN = 8;
// Golden acceptance requires ≥3 real photos >8 KB on the deployed entry
// page. Images persisted below this size (icons, tiny thumbs) are real
// assets but do not count toward the floor.
const MIN_REAL_PHOTOS = 3;
const MIN_REAL_PHOTO_BYTES = 8000;
const BG_SLOT_RE = /<(\w+)([^>]*)\bdata-litt-bg\s*=\s*["']([^"']*)["']([^>]*)>/gi;
const SRC_ATTR_RE = /(\bsrc\s*=\s*["'])([^"']*)(["'])/i;
const STYLE_ATTR_RE = /\bstyle\s*=\s*["']([^"']*)["']/i;

const PLACEHOLDER_SVG_PATH = "assets/images/placeholder.svg";
const PLACEHOLDER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900" viewBox="0 0 1600 900"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1a1a22"/><stop offset="1" stop-color="#2c2c38"/></linearGradient></defs><rect width="1600" height="900" fill="url(#g)"/><circle cx="800" cy="400" r="90" fill="none" stroke="#5a5a6e" stroke-width="3" opacity="0.6"/><rect x="770" y="470" width="60" height="8" rx="4" fill="#5a5a6e" opacity="0.6"/></svg>`;

interface TransportLike {
  listFiles(path: string): Promise<{ entries: Array<{ name: string; type: string }> }>;
  readFile(path: string): Promise<{ content: string; size: number }>;
  writeFile(path: string, content: string): Promise<{ saved: boolean }>;
}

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
    purpose: tagAttr(raw, "data-litt-slot"),
    aspectRatio: tagAttr(raw, "data-litt-aspect"),
    ...focalFromTag(raw),
  };
}

async function ensurePlaceholderSvg(transport: TransportLike): Promise<string | null> {
  try {
    const existing = await transport.listFiles("assets/images").catch(() => null);
    if (existing?.entries?.some((e) => e.name === "placeholder.svg")) {
      return PLACEHOLDER_SVG_PATH;
    }
    await transport.writeFile(PLACEHOLDER_SVG_PATH, PLACEHOLDER_SVG);
    return PLACEHOLDER_SVG_PATH;
  } catch {
    return null;
  }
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
  } = {},
): Promise<EnrichReport> {
  const report: EnrichReport = {
    filesScanned: 0,
    imagesResolved: 0,
    imagesFailed: 0,
    placeholdersUsed: 0,
    providersUsed: [],
    providersFailed: [],
    filesChanged: [],
    audit: null,
    unresolvedPlaceholders: [],
    assetsRegistered: 0,
    registrationFailures: [],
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
  // One overall deadline for every network call in this run. Enrichment
  // is additive — it must never stall the build, but the budget must
  // still fit the real-photo floor: each resolve is provider probes plus
  // a full image download, and the floor can need three of them. The
  // 2026-11-08 staging run proved 3s is physically incapable — a single
  // resolve consumed it and the floor shipped 1/3 photos. 30s still
  // bounds pathological providers (each probe keeps its own 12s timeout)
  // while giving the floor room to do its job. Override with
  // ENRICH_TOTAL_TIMEOUT_MS to tune.
  const totalTimeoutMs = Number(process.env.ENRICH_TOTAL_TIMEOUT_MS) || 30_000;
  const overallSignal = AbortSignal.timeout(totalTimeoutMs);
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
    // shipping a second copy. Bounded — at most 60 image files hashed.
    const IMAGE_EXT = /\.(png|jpe?g|webp|gif|avif)$/i;
    let hashedExisting = 0;
    for (const p of fileSet) {
      if (hashedExisting >= 60) break;
      if (!IMAGE_EXT.test(p)) continue;
      const h = await contentHash(p);
      if (h) {
        usedHashes.add(h);
        hashedExisting += 1;
      }
    }
    // Source URLs already resolved this run — providers skip them so two
    // slots never embed the same photo.
    const usedImageUrls = new Set<string>();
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
      for (let round = 0; round < 4 && !signal.aborted; round++) {
        const resolved = await resolveSlotImage(kw, seed + round, signal, providerAttempts, excluded, usedImageUrls);
        if (!resolved) return null;
        if (usedImageUrls.has(resolved.url)) {
          seed += 1;
          continue;
        }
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
        excluded.add(resolved.provider);
        seed += 1;
      }
      return null;
    };
    const resolveImage = async (
      keywords: string,
      signal: AbortSignal = overallSignal,
      placement?: SlotPlacementInput,
    ): Promise<{ sitePath: string; url: string; assetId: string | null } | null> => {
      if (signal.aborted) return null;
      if (report.imagesResolved + report.imagesFailed >= budget) return null;
      // Dedupe: distinct keywords can still resolve to the same photo
      // (provider seed collisions shipped visibly duplicated gallery
      // images) — hash the saved bytes and retry once with a bumped seed
      // and varied keywords; a still-identical image counts as a failure
      // so the slot falls back to the honest placeholder.
      let attempt = await downloadViaProviders(keywords, keywords.slice(0, 30), signal);
      let hash = attempt?.hash ?? null;
      if (hash && usedHashes.has(hash)) {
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
        const varied = `${keywords} scene`;
        attempt = await downloadViaProviders(varied, varied.slice(0, 30), signal);
        hash = attempt?.hash ?? null;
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
      }
      seed += 1;
      if (!attempt) {
        report.imagesFailed += 1;
        return null;
      }
      const { resolved, saved, sitePath } = attempt;
      if (hash) usedHashes.add(hash);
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
      return { sitePath, url: resolved.url, assetId };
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

      // Tags this pass itself just fell back to the placeholder SVG for.
      // Phase 3 must not re-process them as model-authored placeholder
      // refs — the slot already spent its resolve attempt here, and a
      // second failed attempt would double-count the fallback.
      const phase1FallbackTags = new Set<string>();

      // 1. Materialize <img data-litt-image="kw"> slots.
      const phase1Snapshot = html;
      const slots = extractImageRefs(html).filter((r) => r.kind === "img" && r.keywords !== null);
      for (const slot of slots) {
        const placed = await resolveImage(
          slotKeywords(slot.keywords ?? "", topic),
          overallSignal,
          placementFromTag(slot.raw, file, "img", phase1Snapshot, slot.index),
        );
        const sitePath = placed?.sitePath ?? null;
        const finalSrc = sitePath ?? (await ensurePlaceholderSvg(transport));
        if (!finalSrc) continue;
        if (!sitePath) {
          report.placeholdersUsed += 1;
          fileSet.add(PLACEHOLDER_SVG_PATH);
        }
        // The slot label is REPLACED by the permanent asset identity
        // (data-litt-asset="<canonical id>") when registration produced
        // one — never left as a bare keyword slot, never silently
        // stripped without a successor. Placeholder fallbacks carry no
        // asset id (nothing real was persisted for them).
        const newTag = slot.raw
          .replace(/ src\s*=\s*["'][^"']*["']/i, ` src="${finalSrc}"`)
          .replace(
            /\s*data-litt-image\s*=\s*["'][^"']*["']/i,
            placed?.assetId ? ` data-litt-asset="${placed.assetId}"` : "",
          );
        const withSrc = / src\s*=/i.test(newTag) ? newTag : newTag.replace(/<img\b/i, `<img src="${finalSrc}"`);
        if (!sitePath) phase1FallbackTags.add(withSrc);
        html = html.replace(slot.raw, withSrc);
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
        );
        const sitePath = placed?.sitePath ?? null;
        if (!sitePath) continue;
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
        const isPlaceholder = /via\.placeholder|placehold\.|dummyimage|fakeimg/i.test(src);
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
        if (isExternal && !isPlaceholder) {
          // Rehost the hotlink into the project — persists in deploys.
          const saved = await insertAssetFromUrl(src, { nameHint: "external-image" }, transport)
            .catch(() => null);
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
            const placed = await resolveImage(alt || topic, overallSignal, refPlacement);
            const sitePath = placed?.sitePath ?? null;
            const finalSrc = sitePath ?? (await ensurePlaceholderSvg(transport));
            if (!finalSrc) continue;
            if (!sitePath) {
              report.placeholdersUsed += 1;
              fileSet.add(PLACEHOLDER_SVG_PATH);
            }
            html = html.replace(ref.raw, rewritePlaced(finalSrc, placed?.assetId ?? null));
            changed = true;
          }
        } else if (isPlaceholder || isLocalPlaceholder || relMissing) {
          const alt = ref.raw.match(/\balt\s*=\s*["']([^"']*)["']/i)?.[1] ?? "";
          const placed = await resolveImage(alt || topic, overallSignal, refPlacement);
          const sitePath = placed?.sitePath ?? null;
          const finalSrc = sitePath ?? (await ensurePlaceholderSvg(transport));
          if (!finalSrc) continue;
          if (!sitePath) {
            report.placeholdersUsed += 1;
            fileSet.add(PLACEHOLDER_SVG_PATH);
          }
          html = html.replace(ref.raw, rewritePlaced(finalSrc, placed?.assetId ?? null));
          changed = true;
        }
      }

      if (changed) {
        await transport.writeFile(file, html);
        report.filesChanged.push(file);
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
    const entry =
      htmlFiles.find((f) => /^index\.html?$/i.test(f)) ??
      htmlFiles.find((f) => /(^|\/)index\.html?$/i.test(f)) ??
      htmlFiles[0];
    {
      const { content: entryHtml } = await transport.readFile(entry);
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
      const needed = MIN_REAL_PHOTOS - countPhotos(html);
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
        const title = html.match(/<title[^>]*>([^<]{3,120})<\/title>/i)?.[1] ?? "";
        const h1 = html.match(/<h1[^>]*>([^<]{3,120})<\/h1>/i)?.[1] ?? "";
        const base = `${title} ${h1}`.trim() || topic;
        const vary = ["", " detail", " texture", " interior"];
        const imgs: string[] = [];
        const galleryImg = (sitePath: string, n: number, assetId?: string | null) => {
          const alt = `${title || h1 || "Site"} — photo ${n}`.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
          const assetAttr = assetId ? ` data-litt-asset="${assetId}"` : "";
          return `<img src="${sitePath}"${assetAttr} alt="${alt}" style="width:100%;height:220px;object-fit:cover;border-radius:12px;display:block;" loading="lazy">`;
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
          if (imgs.length >= needed) break;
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
        //     loop), so total resolve entries across the whole pass can
        //     never exceed the budget. resolveImage's own entry check
        //     remains as a backstop.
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
        const maxFloorAttempts = needed * 4;
        const writtenPaths = new Set<string>();
        while (imgs.length < needed && floorAttempts < maxFloorAttempts && !floorSignal.aborted) {
          const owed = needed - imgs.length;
          const budgetRoom = budget - (report.imagesResolved + report.imagesFailed);
          const batchSize = Math.min(owed, maxFloorAttempts - floorAttempts, budgetRoom);
          if (batchSize <= 0) break;
          const batchBase = floorAttempts;
          const batch: Array<Promise<{ sitePath: string; url: string; assetId: string | null } | null>> = [];
          for (let k = 0; k < batchSize; k++) {
            floorAttempts += 1;
            const attemptIndex = batchBase + k;
            batch.push(
              resolveImage(`${base}${vary[attemptIndex % vary.length]}`.trim(), floorSignal, {
                page: entry,
                slotKind: "gallery",
                sectionKey: "gallery",
                purpose: null,
                aspectRatio: null,
                focalX: 0.5,
                focalY: 0.5,
              }),
            );
          }
          const results = await Promise.all(batch);
          for (const result of results) {
            if (!result || writtenPaths.has(result.url)) continue;
            writtenPaths.add(result.url);
            imgs.push(galleryImg(result.sitePath, imgs.length + 1, result.assetId));
          }
        }
        if (imgs.length > 0) {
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
          await transport.writeFile(entry, html);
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
    // Whatever placeholder references survive every repair phase are
    // named on the report: the artifact is honest (the placeholder
    // renders, never a broken <img>), but the run must not be able to
    // claim a visually complete build while they remain.
    report.unresolvedPlaceholders = report.audit
      ? [...new Set(report.audit.placeholderRefs)]
      : [];
    return report;
  } catch (err) {
    console.warn("[enrich] enrichStaticSiteVisuals aborted:", err instanceof Error ? err.message : err);
    return report;
  }
}
