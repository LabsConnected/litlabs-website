/**
 * Run-scope evidence — before/after file diffs (independent review
 * of round 3, 2026-12-20).
 *
 * Round 3 gave enrichment a placement scope (full vs authored) —
 * prevention. What it lacked was the evidence layer behind the
 * guard: a run that changed things its request never asked for
 * (the repeat's headline edit quietly gaining a gallery photo)
 * should be NAMED in the run's own closing, from file evidence,
 * not absorbed silently and not left for an outside walk to find.
 * This module is that layer, in the same shape as the other
 * deterministic judges (headline-edit.ts, brief-services.ts):
 *
 * - captureRunStartSnapshot inventories the workspace BEFORE the
 *   run's mutations: every file's content hash (bounded walk),
 *   the HTML pages' contents, and each page's service-card
 *   inventory (names + fingerprints) — the provenance record the
 *   brief-services judge uses to tell a card this run introduced
 *   from one that was already the user's (items: never delete a
 *   pre-existing service; remove only demonstrably AI-invented
 *   ones).
 * - settleRunScopeDiff re-inventories at the finale and diffs:
 *   created / deleted / changed files, and for each changed HTML
 *   page the region-level changes (photos, sections, services).
 *   A build run (full scope) reports its full change set as
 *   expected scope. A targeted run (authored scope) names every
 *   change outside its own mutation paths and every page-region
 *   change its request did not ask for as an unrelated change.
 *
 * Everything here is evidence and reporting: nothing in this
 * module mutates the workspace, and every failure degrades to
 * "no evidence" (null / empty) rather than breaking the run.
 */

import { createHash } from "node:crypto";

import { extractPageServiceCards, extractPageServices } from "./brief-services";
import { pageHeadlineText, pageTitleText, visibleText } from "./headline-edit";

/** The slice of the workspace transport the snapshot needs —
 *  structural, so tests can fake it without the full interface. */
export interface SnapshotTransport {
  listFiles(path: string): Promise<{ entries: Array<{ name: string; type: string }> }>;
  readFile(path: string): Promise<{ content: string; size: number }>;
}

export interface ServiceCardProvenance {
  name: string;
  fingerprint: string;
}

export interface RunStartSnapshot {
  /** True when the start walk completed without hitting a cap or
   *  a listing error — provenance by ABSENCE (a page not in the
   *  inventory did not exist) is only trusted when this is true. */
  complete: boolean;
  /** path → sha256 of content ("present" for files whose content
   *  is not text-hashable here — created/deleted still diff). */
  fileHashes: Map<string, string>;
  /** True when a readable HTML page with real page structure
   *  existed at run start — the project-state signal the
   *  placement-scope classifier consumes (existing projects
   *  default to targeted edits). */
  hadBuiltPage: boolean;
  /** Per HTML page: the service cards it carried at run start. */
  pageServices: Map<string, ServiceCardProvenance[]>;
  /** HTML pages the walk saw but could not read — provenance for
   *  them is unknown, never assumed. */
  unreadablePages: Set<string>;
  /** HTML page contents at run start (bounded), for region diffs. */
  htmlContents: Map<string, string>;
}

const TEXT_HASHABLE = /\.(html?|css|m?js|tsx?|jsx|json|md|txt|svg|xml|csv|webmanifest)$/i;
const MAX_WALK_ENTRIES = 2000;
const MAX_FILES_READ = 400;
const MAX_HTML_CONTENT = 512_000;

export function normalizeWorkspacePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.?\//, "").replace(/^\/+/, "");
}

function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function looksLikeBuiltPage(html: string): boolean {
  return html.length > 200 && /<(h1|section|main)\b/i.test(html);
}

/**
 * Inventory the workspace as it stands BEFORE a run mutates it.
 * Never throws: a transport failure degrades to a partial
 * snapshot (complete=false) or null, and callers stand down on
 * missing evidence rather than guess.
 */
export async function captureRunStartSnapshot(
  transport: SnapshotTransport,
): Promise<RunStartSnapshot | null> {
  const fileHashes = new Map<string, string>();
  const pageServices = new Map<string, ServiceCardProvenance[]>();
  const unreadablePages = new Set<string>();
  const htmlContents = new Map<string, string>();
  let hadBuiltPage = false;
  let complete = true;
  let entriesSeen = 0;
  let filesRead = 0;

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) {
      complete = false;
      return;
    }
    let entries: Array<{ name: string; type: string }>;
    try {
      entries = (await transport.listFiles(dir)).entries ?? [];
    } catch {
      complete = false;
      return;
    }
    for (const entry of entries) {
      entriesSeen++;
      if (entriesSeen > MAX_WALK_ENTRIES) {
        complete = false;
        return;
      }
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.type === "directory" || entry.type === "folder") {
        await walk(path, depth + 1);
        continue;
      }
      if (entry.type !== "file") continue;
      const isHtml = /\.html?$/i.test(path);
      if (!TEXT_HASHABLE.test(path)) {
        fileHashes.set(path, "present");
        continue;
      }
      if (filesRead >= MAX_FILES_READ) {
        complete = false;
        fileHashes.set(path, "present");
        continue;
      }
      filesRead++;
      let content: string;
      try {
        content = (await transport.readFile(path)).content;
      } catch {
        if (isHtml) unreadablePages.add(path);
        fileHashes.set(path, "present");
        continue;
      }
      fileHashes.set(path, hashContent(content));
      if (isHtml) {
        if (looksLikeBuiltPage(content)) hadBuiltPage = true;
        if (content.length <= MAX_HTML_CONTENT) htmlContents.set(path, content);
        const cards = extractPageServiceCards(content);
        pageServices.set(
          path,
          (cards ?? []).map((c) => ({ name: c.name, fingerprint: c.fingerprint })),
        );
      }
    }
  };

  try {
    await walk("", 0);
  } catch {
    return null;
  }
  if (fileHashes.size === 0 && !complete) return null;
  return { complete, fileHashes, hadBuiltPage, pageServices, unreadablePages, htmlContents };
}

/**
 * The removal judge's provenance verdict for one page: known
 * (with the pre-existing inventory, possibly empty) or unknown.
 * Known-empty happens exactly when the snapshot is complete and
 * the page is absent from it — the page was created by this run,
 * so every card on it is this run's. A page the walk saw but
 * could not read, a page missing from an incomplete snapshot,
 * or no snapshot at all: unknown, and unknown means the judge
 * keeps and reports — never removes.
 */
export function serviceProvenanceForPage(
  snapshot: RunStartSnapshot | null | undefined,
  path: string,
): {
  known: boolean;
  preExistingNames: Set<string>;
  preExistingFingerprints: Set<string>;
} {
  const empty = {
    known: false,
    preExistingNames: new Set<string>(),
    preExistingFingerprints: new Set<string>(),
  };
  if (!snapshot) return empty;
  const key = normalizeWorkspacePath(path);
  const inventory =
    snapshot.pageServices.get(key) ??
    snapshot.pageServices.get(path) ??
    [...snapshot.pageServices.entries()].find(
      ([k]) => normalizeWorkspacePath(k) === key,
    )?.[1];
  if (inventory) {
    return {
      known: true,
      preExistingNames: new Set(inventory.map((c) => c.name)),
      preExistingFingerprints: new Set(inventory.map((c) => c.fingerprint)),
    };
  }
  const unreadable =
    snapshot.unreadablePages.has(key) ||
    [...snapshot.unreadablePages].some((k) => normalizeWorkspacePath(k) === key);
  if (unreadable) return empty;
  if (snapshot.complete) {
    return { known: true, preExistingNames: new Set(), preExistingFingerprints: new Set() };
  }
  return empty;
}

export interface WorkspaceDiff {
  created: string[];
  deleted: string[];
  changed: string[];
}

export function diffSnapshots(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): WorkspaceDiff {
  const created: string[] = [];
  const deleted: string[] = [];
  const changed: string[] = [];
  for (const [path, hash] of after) {
    if (!before.has(path)) created.push(path);
    else if (before.get(path) !== hash) changed.push(path);
  }
  for (const path of before.keys()) {
    if (!after.has(path)) deleted.push(path);
  }
  created.sort();
  deleted.sort();
  changed.sort();
  return { created, deleted, changed };
}

export interface PageRegionChanges {
  imagesAdded: string[];
  imagesRemoved: string[];
  imageCountBefore: number;
  imageCountAfter: number;
  sectionsAdded: string[];
  sectionsRemoved: string[];
  servicesAdded: string[];
  servicesRemoved: string[];
}

function imgSrcs(html: string): string[] {
  const srcs: string[] = [];
  for (const m of html.matchAll(/<img\b[^>]*?\bsrc\s*=\s*["']([^"']*)["']/gi)) {
    srcs.push(m[1]);
  }
  return srcs;
}

function sectionLabels(html: string): string[] {
  const labels: string[] = [];
  for (const m of html.matchAll(/<section\b([^>]*)>([\s\S]*?)<\/section>/gi)) {
    // Identity before label: a section carrying a class/id IS
    // that section whatever its heading says — a headline edit
    // inside a classed hero section is a heading change, not a
    // section swap (run 9: the region diff read the h1's old and
    // new text as a section removed and a section appeared, so a
    // plain headline edit could never prove confinement). The
    // heading is the label only for sections with no class/id.
    const attrLabel = m[1].match(/\b(?:id|class)\s*=\s*["']([^"']+)["']/i)?.[1] ?? "";
    if (attrLabel) {
      labels.push(attrLabel);
      continue;
    }
    const head = m[2].match(/<h[1-4]\b[^>]*>([\s\S]*?)<\/h[1-4]>/i);
    const label = head ? visibleText(head[1]) : "";
    if (label) labels.push(label);
  }
  return labels;
}

function setDiff(before: string[], after: string[]): { added: string[]; removed: string[] } {
  const b = new Set(before);
  const a = new Set(after);
  return {
    added: [...a].filter((x) => !b.has(x)),
    removed: [...b].filter((x) => !a.has(x)),
  };
}

/** Region-level changes between two states of one page: photos,
 *  sections, and services — the regions a targeted edit has no
 *  business rearranging behind its own closing text. */
export function pageRegionChanges(beforeHtml: string, afterHtml: string): PageRegionChanges {
  const beforeImgs = imgSrcs(beforeHtml);
  const afterImgs = imgSrcs(afterHtml);
  const imgs = setDiff(beforeImgs, afterImgs);
  const sections = setDiff(sectionLabels(beforeHtml), sectionLabels(afterHtml));
  const services = setDiff(
    extractPageServices(beforeHtml) ?? [],
    extractPageServices(afterHtml) ?? [],
  );
  return {
    imagesAdded: imgs.added,
    imagesRemoved: imgs.removed,
    imageCountBefore: beforeImgs.length,
    imageCountAfter: afterImgs.length,
    sectionsAdded: sections.added,
    sectionsRemoved: sections.removed,
    servicesAdded: services.added,
    servicesRemoved: services.removed,
  };
}

/**
 * The findings a targeted (authored-scope) run must answer for,
 * as plain phrases. Photo reference changes are findings when
 * the photo COUNT moved (a placement was invented or dropped)
 * or when the starting page carried no authored image slots
 * whose materialization could explain a same-count swap; a
 * same-count swap on a page WITH authored slots is the authored
 * pass doing its own job and is not named. Section and service
 * changes are always findings on a targeted run.
 */
export function regionFindings(rc: PageRegionChanges, beforeHtml: string): string[] {
  const findings: string[] = [];
  const hadAuthoredSlots = /data-litt-image\s*=/i.test(beforeHtml);
  const countMoved = rc.imageCountBefore !== rc.imageCountAfter;
  if ((rc.imagesAdded.length > 0 || rc.imagesRemoved.length > 0) && (countMoved || !hadAuthoredSlots)) {
    for (const src of rc.imagesAdded.slice(0, 3)) findings.push(`a photo was added (${src})`);
    for (const src of rc.imagesRemoved.slice(0, 3)) findings.push(`a photo was removed (${src})`);
    if (rc.imagesAdded.length > 3) findings.push(`${rc.imagesAdded.length - 3} more photo(s) added`);
    if (rc.imagesRemoved.length > 3) findings.push(`${rc.imagesRemoved.length - 3} more photo(s) removed`);
  }
  for (const s of rc.sectionsAdded) findings.push(`section "${s}" appeared`);
  for (const s of rc.sectionsRemoved) findings.push(`section "${s}" was removed`);
  for (const s of rc.servicesAdded) findings.push(`service "${s}" appeared on the page`);
  for (const s of rc.servicesRemoved) findings.push(`service "${s}" was taken off the page`);
  return findings;
}

function capList(names: string[], cap = 8): string {
  if (names.length <= cap) return names.join(", ");
  return `${names.slice(0, cap).join(", ")} and ${names.length - cap} more`;
}

/**
 * The named page elements whose VISIBLE text changed between two
 * states of one page — the granularity a closing may truthfully
 * claim for a targeted edit (run 9's edit defect, 2026-12-20):
 * the model's prose claimed its patch had replaced the headline
 * "across the file" / "throughout the file" while the verified
 * diff showed the change confined to the <h1> (and the <title>
 * that mirrors it). Region findings (photos/sections/services)
 * do not see a text change inside an element; this does.
 */
export function pageElementChanges(beforeHtml: string, afterHtml: string): string[] {
  const changed: string[] = [];
  if (pageHeadlineText(beforeHtml) !== pageHeadlineText(afterHtml)) {
    changed.push("the main heading");
  }
  if (pageTitleText(beforeHtml) !== pageTitleText(afterHtml)) {
    changed.push("the page title");
  }
  return changed;
}

/** Phrases that claim a change landed file-wide / page-wide. A
 *  targeted edit's closing may use them only when the scope data
 *  shows a change of that breadth — a single search/replace patch
 *  physically replaces one occurrence (apply-patch-content.ts),
 *  so the claim is false for the confined edits it usually
 *  decorates. */
const FILE_WIDE_CLAIM =
  /\b(?:across|throughout|all\s+through|everywhere\s+in)\s+the\s+(?:file|page|site)\b|\b(?:the\s+)?(?:whole|entire)\s+(?:file|page)\b|\bfile-wide\b|\bpage-wide\b|\b(?:every|all)\s+occurrences?\b/i;
const CHANGE_VERB = /\b(?:replac|chang|updat|edit|modif|rewrit|reword)/i;

/**
 * Make a closing's claims match the verified change set: when
 * the run's scope evidence proves the change was confined to
 * named elements, any sentence claiming a file-wide replacement
 * is replaced with the verified fact. Sentences without a
 * file-wide claim are untouched, and when the evidence does not
 * prove confinement the text is returned unchanged — the
 * correction never fires on evidence it does not hold.
 */
export function confineFileWideClaims(text: string, confinedElements: string[]): string {
  if (!text || confinedElements.length === 0) return text;
  if (!FILE_WIDE_CLAIM.test(text)) return text;
  const verified =
    `The verified change was confined to ${confinedElements.join(" and ")} — ` +
    `the rest of the file is unchanged.`;
  const sentences = text.split(/(?<=[.!?])\s+/);
  let replaced = false;
  const out = sentences.map((sentence) => {
    if (FILE_WIDE_CLAIM.test(sentence) && CHANGE_VERB.test(sentence)) {
      replaced = true;
      return verified;
    }
    return sentence;
  });
  return replaced ? out.join(" ") : text;
}

/**
 * The finale scope settlement: re-inventory the workspace, diff
 * against the run-start snapshot, and compose the closing note.
 * Full scope (a build) reports its full change set as expected
 * scope. Authored scope (a targeted change) names — as unrelated
 * changes — any file outside the run's own mutation paths that
 * changed, and any page-region change on a page that changed.
 * Returns no note when nothing changed, and never throws.
 */
export async function settleRunScopeDiff(opts: {
  snapshot: RunStartSnapshot;
  transport: SnapshotTransport;
  scope: "full" | "authored";
  mutationPaths: string[];
}): Promise<{ note?: string; unrelated: boolean; confinedElements?: string[] }> {
  let after: RunStartSnapshot | null = null;
  try {
    after = await captureRunStartSnapshot(opts.transport);
  } catch {
    return { unrelated: false };
  }
  if (!after) return { unrelated: false };
  const diff = diffSnapshots(opts.snapshot.fileHashes, after.fileHashes);
  const totalChanges = diff.created.length + diff.deleted.length + diff.changed.length;
  if (totalChanges === 0) return { unrelated: false };

  if (opts.scope === "full") {
    const parts: string[] = [];
    if (diff.created.length > 0) parts.push(`created ${capList(diff.created)}`);
    if (diff.changed.length > 0) parts.push(`updated ${capList(diff.changed)}`);
    if (diff.deleted.length > 0) parts.push(`deleted ${capList(diff.deleted)}`);
    return {
      note: `Files changed by this run: ${parts.join("; ")}.`,
      unrelated: false,
    };
  }

  const mutationSet = new Set(opts.mutationPaths.map(normalizeWorkspacePath));
  const findings: string[] = [];
  const changedFiles = [...diff.created, ...diff.deleted, ...diff.changed];
  for (const path of changedFiles) {
    if (!mutationSet.has(normalizeWorkspacePath(path))) {
      const verb = diff.created.includes(path)
        ? "was created"
        : diff.deleted.includes(path)
          ? "was deleted"
          : "changed";
      findings.push(`file ${path} ${verb}`);
    }
  }
  const elementChanges: string[] = [];
  for (const path of diff.changed) {
    if (!/\.html?$/i.test(path)) continue;
    const beforeHtml = opts.snapshot.htmlContents.get(path);
    const afterHtml = after.htmlContents.get(path);
    if (beforeHtml === undefined || afterHtml === undefined) continue;
    for (const finding of regionFindings(pageRegionChanges(beforeHtml, afterHtml), beforeHtml)) {
      findings.push(`${path}: ${finding}`);
    }
    for (const element of pageElementChanges(beforeHtml, afterHtml)) {
      if (!elementChanges.includes(element)) elementChanges.push(element);
    }
  }
  if (findings.length === 0) {
    // Confinement evidence (run 9's edit defect): no unrelated
    // file changed, no page region moved, and the visible-text
    // change is confined to named elements — the evidence the
    // finale uses to correct any file-wide claim in the closing
    // prose (confineFileWideClaims). Absent that proof, no
    // confinement is claimed.
    const confinedElements =
      changedFiles.length > 0 &&
      changedFiles.every((p) => mutationSet.has(normalizeWorkspacePath(p))) &&
      elementChanges.length > 0
        ? elementChanges
        : undefined;
    return { unrelated: false, ...(confinedElements ? { confinedElements } : {}) };
  }
  return {
    note:
      `Change-scope check: this run was a targeted change, but the saved files changed beyond what was asked — ` +
      `${findings.join("; ")}. Those changes are named here rather than absorbed silently.`,
    unrelated: true,
  };
}
