/**
 * Image topic judge — the read-back half of image relevance
 * (FR-007, 2026-12-05).
 *
 * What already existed: pack validation (`pack-validation.ts`) checks
 * the PLAN's declared image subjects — hero on-subject, banned subjects
 * fail, off-list subjects fail, required subjects appear — and the
 * enrichment resolver scores stock candidates' metadata against the
 * slot topic before a photo may resolve (`site-enrich/relevance.ts`).
 * What nothing checked: the FINAL written page. The agent loop writes
 * and edits HTML directly, so an image slot keyword or an <img> alt
 * naming a wrong-topic subject could land on the finished page without
 * ever passing through plan validation — the plan was clean, the page
 * was not, and no judge ever read the page back for image topics.
 *
 * This judge closes that gap with the same evidence rules and the same
 * subject matcher the plan validator uses, so the bar cannot drift
 * between "what the plan promised" and "what the page carries":
 * - Slot keywords (`data-litt-image` / `data-litt-bg`) are authored
 *   subject strings, the exact shape plan validation judges: a banned
 *   subject fails, and a subject matching none of the pack's known
 *   subjects (required + allowed + hero subjects) fails as off-topic.
 * - <img> alt text is prose, so only the banned rule applies to it —
 *   an alt naming a banned subject ("car repair" on a salon page)
 *   fails; ordinary prose alts are never failed for being off-list.
 *
 * The pack comes from the project's persisted design spec
 * (`businessCategory`, recorded at spec derivation from the selected
 * topic pack). No spec or no known pack → the judge does not apply:
 * relevance without a recorded topic is an unknown, never a guess.
 * Only full pages are judged (same evidence rule as the sibling
 * judges); a truncated candidate set makes a clean result "unknown"
 * rather than proven.
 */

import { subjectMatches } from "./topic-packs/pack-validation";
import type { StructuredDiagnostic } from "./diagnostic-parser";
import type { TopicPack } from "./topic-packs/types";

// ─── Extraction ──────────────────────────────────────────────────────

export interface ImageDescriptor {
  /** The authored subject text: slot keywords or an <img> alt. */
  text: string;
  /** "slot" keywords carry plan-shaped subjects; "alt" is prose. */
  channel: "slot" | "alt";
}

const SLOT_ATTR_RE = /\bdata-litt-(?:image|bg)\s*=\s*"([^"]*)"|\bdata-litt-(?:image|bg)\s*=\s*'([^']*)'/gi;
const IMG_TAG_RE = /<img\b[^>]*>/gi;
const ALT_ATTR_RE = /\balt\s*=\s*"([^"]*)"|\balt\s*=\s*'([^']*)'/i;

export function extractImageDescriptors(html: string): ImageDescriptor[] {
  const out: ImageDescriptor[] = [];
  const seen = new Set<string>();
  const push = (text: string, channel: ImageDescriptor["channel"]) => {
    const cleaned = text.replace(/\s+/g, " ").trim();
    if (!cleaned) return;
    const key = `${channel}:${cleaned.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ text: cleaned, channel });
  };
  for (const m of html.matchAll(SLOT_ATTR_RE)) push(m[1] ?? m[2] ?? "", "slot");
  for (const m of html.matchAll(IMG_TAG_RE)) {
    const alt = ALT_ATTR_RE.exec(m[0]);
    if (alt) push(alt[1] ?? alt[2] ?? "", "alt");
  }
  return out;
}

// ─── The judge ───────────────────────────────────────────────────────

export type ImageTopicViolationKind =
  | "banned-image-subject"
  | "off-topic-image-subject";

export interface ImageTopicViolation {
  path: string;
  kind: ImageTopicViolationKind;
  /** The authored descriptor that failed, verbatim. */
  descriptor: string;
  detail: string;
}

export function findImageTopicViolations(
  html: string,
  pack: TopicPack,
): Array<Omit<ImageTopicViolation, "path">> {
  const violations: Array<Omit<ImageTopicViolation, "path">> = [];
  const knownSubjects = [
    ...pack.images.required,
    ...pack.images.allowed,
    ...pack.hero.imageSubjects,
  ];
  for (const descriptor of extractImageDescriptors(html)) {
    const banned = pack.images.banned.find((b) =>
      subjectMatches(descriptor.text, b),
    );
    if (banned) {
      violations.push({
        kind: "banned-image-subject",
        descriptor: descriptor.text,
        detail:
          `the image described as "${descriptor.text}" matches "${banned}", a subject the ${pack.id} ` +
          `pack bans for this topic — a wrong-topic photo reads as a mistake to every visitor`,
      });
      continue;
    }
    if (
      descriptor.channel === "slot" &&
      !knownSubjects.some((s) => subjectMatches(descriptor.text, s))
    ) {
      violations.push({
        kind: "off-topic-image-subject",
        descriptor: descriptor.text,
        detail:
          `the image slot "${descriptor.text}" matches none of the ${pack.id} pack's on-topic ` +
          `subjects (${knownSubjects.slice(0, 6).join("; ")}…) — pick an on-topic subject so the ` +
          `photo that resolves here belongs on this page`,
      });
    }
  }
  return violations;
}

export interface ImageTopicCheck {
  applies: boolean;
  violations: ImageTopicViolation[];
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
 * Read back the run's mutated HTML files and judge each full page's
 * image descriptors against the project's topic pack. Same evidence
 * rules as the sibling read-back judges: unreadable files are skipped;
 * a truncated candidate set makes a clean result "unknown" rather
 * than proven; a page with no image descriptors at all cannot prove
 * relevance, so a descriptor-free run does not apply either.
 */
export async function checkImageTopics(opts: {
  candidatePaths: ReadonlyArray<string>;
  readFile: (path: string) => Promise<{ content: string }>;
  pack: TopicPack | null;
}): Promise<ImageTopicCheck> {
  if (!opts.pack) return { applies: false, violations: [], checkedFiles: [] };
  const pack = opts.pack;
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
  const violations: ImageTopicViolation[] = [];
  let descriptorsSeen = 0;
  for (const path of candidates) {
    try {
      const { content } = await opts.readFile(path);
      if (typeof content !== "string") continue;
      if (!isFullPage(content)) continue;
      checkedFiles.push(path);
      descriptorsSeen += extractImageDescriptors(content).length;
      for (const v of findImageTopicViolations(content, pack)) {
        violations.push({ path, ...v });
      }
    } catch {
      // Not readable — not checked. Other candidates may still answer.
    }
  }

  return {
    applies:
      checkedFiles.length > 0 &&
      descriptorsSeen > 0 &&
      (violations.length > 0 || !truncated),
    violations,
    checkedFiles,
  };
}

/**
 * FR-072 — the customer-facing words for each image-topic violation
 * kind. The judge's `detail` strings name the topic pack and its
 * internals; those stay in the run record via
 * `imageTopicDiagnostics`. The customer hears the offending image's
 * own label — their content, in plain words — and what it means.
 */
function plainImageTopicIssue(violation: ImageTopicViolation): string {
  return violation.kind === "banned-image-subject"
    ? `one of the images is labelled "${violation.descriptor}" — a subject that doesn't belong on a page for this business`
    : `one of the image slots is labelled "${violation.descriptor}", which doesn't fit this business's topic`;
}

/**
 * The honest user-facing sentence for a build whose images broke
 * topic.
 *
 * FR-072: the write LANDED — this judge only runs over files already
 * written — so the sentence says so, and never asks the customer to
 * "try again" as if nothing happened. The wording is a past-tense
 * record of this run, so a re-attached failure reason still reads as
 * history on later loads.
 */
export function imageTopicFailureMessage(violations: ImageTopicViolation[]): string {
  const first = violations[0];
  if (!first) {
    return (
      "The page was written with your change in it, but one of its images doesn't belong to this business's topic. " +
      "The page stays in your project exactly as written — ask me to swap in a photo that fits and I'll put it right."
    );
  }
  const more =
    violations.length > 1 ? ` There are ${violations.length} image problems in total.` : "";
  return (
    `The page was written with your change in it, but one of its images is wrong for this business — ` +
    `in ${first.path}, ${plainImageTopicIssue(first)}.${more} ` +
    `The page stays in your project exactly as written — ask me to swap in a photo that fits and I'll put it right.`
  );
}

/** The judge's raw output for the run record (FR-072) — see
 *  `designContractDiagnostics` for the channel this rides. */
export function imageTopicDiagnostics(
  violations: ImageTopicViolation[],
): StructuredDiagnostic[] {
  return violations.map((v) => ({
    file: v.path,
    severity: "error",
    message: v.detail,
    source: "image-topic-check",
  }));
}
