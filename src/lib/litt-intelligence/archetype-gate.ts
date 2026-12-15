/**
 * Archetype gate — the demo-standard bar for a new business page
 * (Larry, 2026-12-11: "that whole archetype web is what we need to
 * master... Compare it what you got to mine").
 *
 * The agent-made demos (AAA Roofing et al.) set the archetype:
 * photo-led hero with a real on-topic image, clean header with one
 * CTA, services with prices, about, gallery, booking/contact,
 * footer, disciplined type/spacing/color, clean mobile collapse.
 * site.compose + the topic packs already encode that archetype —
 * the dog-grooming build came out "blah" because the model bypassed
 * both: topic packs were behind an env flag that was never set, and
 * site.compose was not even enabled in the cloud lane, so the model
 * hand-wrote a thin dark page with no photo.
 *
 * This gate is the deterministic backstop: when a topic pack is
 * attached to the run, a raw full-page HTML files.write is refused
 * pre-approval and steered to ONE site.compose call that satisfies
 * the pack. Hand-written HTML stays available for edits (apply_patch
 * / site.patch) and for non-pack work.
 */

export interface ArchetypeAssessment {
  isFullPage: boolean;
  gaps: string[];
}

import { assessFullLoveHtml } from "./full-love";
const SECTION_RE = /<section[\s>]/gi;

export function assessArchetypeHtml(content: string): ArchetypeAssessment {
  const html = String(content ?? "");
  const lower = html.toLowerCase();
  const isFullPage =
    /<!doctype\s+html/i.test(html) || /<html[\s>]/i.test(html);
  if (!isFullPage) return { isFullPage: false, gaps: [] };

  const gaps: string[] = [];
  const head = lower.slice(0, 9000);
  const heroHasImage =
    /<img[\s>]/.test(head) ||
    head.includes("data-litt-bg") ||
    /background(-image)?\s*:[^;}]*url\(/.test(head);
  if (!heroHasImage) gaps.push("no photo-led hero image");
  const sections = (html.match(SECTION_RE) ?? []).length;
  if (sections < 5) gaps.push(`only ${sections} section(s), archetype needs 5+`);
  if (!/<footer[\s>]/.test(lower)) gaps.push("no footer");
  if (!/(services|pricing|menu|packages)/.test(lower)) {
    gaps.push("no services/pricing section");
  }
  const depthMarkers = ["gallery", "about", "book", "contact", "hours", "reviews", "faq"]
    .filter((m) => lower.includes(m)).length;
  if (depthMarkers < 3) gaps.push("thin section depth (gallery/about/booking/contact)");
  for (const g of assessFullLoveHtml(html)) if (!gaps.includes(g)) gaps.push(g);
  return { isFullPage: true, gaps };
}

/**
 * Refusal text for a pack-attached raw-HTML page write, or null when
 * the write may proceed. Checklist-only (Next.js) runs are exempt —
 * there the pack is a content checklist, not a compose plan.
 */
export function archetypeGateError(input: {
  toolId: string;
  path?: unknown;
  content?: unknown;
  packId?: string | null;
  checklistOnly?: boolean;
}): string | null {
  if (input.toolId !== "files.write") return null;
  if (!input.packId || input.checklistOnly) return null;
  const path = typeof input.path === "string" ? input.path.trim() : "";
  if (!/\.html?$/i.test(path)) return null;
  const assessment = assessArchetypeHtml(String(input.content ?? ""));
  if (!assessment.isFullPage) return null;
  const gapText = assessment.gaps.length
    ? ` This draft also misses the archetype: ${assessment.gaps.join("; ")}.`
    : "";
  return (
    `files.write refused: this run has the "${input.packId}" topic pack attached, and a new ` +
    `business page must be built with ONE site.compose call satisfying that pack — photo-led ` +
    `hero, 6+ services, gallery, how-it-works, why-choose-us, service area, FAQ, quote form, footer (full-love standard) — not hand-written ` +
    `HTML.${gapText} Emit site.compose with "pack": "${input.packId}" and the full plan now. ` +
    `Edits to an existing page still go through apply_patch or site.patch.`
  );
}
