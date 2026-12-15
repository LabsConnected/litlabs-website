/**
 * Site completeness — deterministic checks (Design Intelligence
 * Tranche 1, Priority 8 — checks only).
 *
 * Two families the audit found completely unchecked in the build
 * pipeline:
 * - SEO / social metadata: generated pages carried no verified
 *   <title>, meta description, Open Graph tags or favicon. The topic
 *   packs already declare the SEO shape (title/description patterns);
 *   nothing verified the written page honoured it.
 * - Forms that deliver nowhere: a generated contact/booking form with
 *   no action and no endpoint wiring silently drops every customer
 *   message. This check does NOT build delivery plumbing (that is a
 *   separate product decision) — it flags any form with no configured
 *   delivery target so the gap is stated honestly instead of shipped
 *   silently.
 *
 * Shape mirrors site-quality.ts (applies / violations / message) so
 * it plugs into the agent loop beside the other read-back judges.
 * Only full pages are judged.
 */

export type SiteCompletenessViolationKind =
  | "missing-title"
  | "missing-meta-description"
  | "missing-og-title"
  | "missing-og-description"
  | "missing-og-image"
  | "missing-favicon"
  | "form-no-delivery";

export interface SiteCompletenessViolation {
  path: string;
  kind: SiteCompletenessViolationKind;
  detail: string;
}

function hasMeta(html: string, attr: "name" | "property", value: string): boolean {
  const re = new RegExp(
    `<meta\\b[^>]*\\b${attr}\\s*=\\s*["']${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'][^>]*>`,
    "i",
  );
  const tag = re.exec(html)?.[0];
  if (!tag) return false;
  // A meta tag with an empty content attribute is not evidence.
  return /\bcontent\s*=\s*["'][^"']+["']/i.test(tag);
}

/**
 * True when a <form> has a configured delivery target: a real action
 * URL (http(s), mailto:, or a site-relative endpoint), or an explicit
 * endpoint attribute the delivery layer reads. A missing action, an
 * empty action, or action="#" means submissions go nowhere.
 */
export function formHasDeliveryTarget(formTag: string): boolean {
  const action = /\baction\s*=\s*["']([^"']*)["']/i.exec(formTag)?.[1]?.trim();
  if (action && action !== "#" && !/^javascript:/i.test(action)) return true;
  if (/\bdata-(?:litt-)?form-endpoint\s*=\s*["'][^"']+["']/i.test(formTag)) return true;
  if (/\bdata-netlify\b/i.test(formTag)) return true;
  return false;
}

/** Script-level wiring also counts: a submit handler posting to an endpoint. */
function pageHasFormScriptWiring(html: string): boolean {
  return (
    /fetch\s*\(\s*["'][^"']*(?:\/api\/|formspree|web3forms|getform)/i.test(html) ||
    (/addEventListener\s*\(\s*["']submit["']/i.test(html) && /fetch\s*\(/i.test(html))
  );
}

export function findSiteCompletenessViolations(
  html: string,
): Array<Omit<SiteCompletenessViolation, "path">> {
  const violations: Array<Omit<SiteCompletenessViolation, "path">> = [];

  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim();
  if (!title) {
    violations.push({
      kind: "missing-title",
      detail: "the page has no <title> — search results and browser tabs show the raw URL instead of the business name",
    });
  }
  if (!hasMeta(html, "name", "description")) {
    violations.push({
      kind: "missing-meta-description",
      detail: "the page has no meta description — search engines will invent the snippet from random page text",
    });
  }
  if (!hasMeta(html, "property", "og:title")) {
    violations.push({
      kind: "missing-og-title",
      detail: "the page has no og:title — links shared to social media and chat apps show no headline",
    });
  }
  if (!hasMeta(html, "property", "og:description")) {
    violations.push({
      kind: "missing-og-description",
      detail: "the page has no og:description — shared links show no summary text",
    });
  }
  if (!hasMeta(html, "property", "og:image")) {
    violations.push({
      kind: "missing-og-image",
      detail: "the page has no og:image — shared links show no picture, which is the part people actually look at",
    });
  }
  if (!/<link\b[^>]*\brel\s*=\s*["'][^"']*icon[^"']*["']/i.test(html)) {
    violations.push({
      kind: "missing-favicon",
      detail: "the page declares no favicon — browser tabs show the generic globe instead of the brand",
    });
  }

  const formTags = [...html.matchAll(/<form\b[^>]*>/gi)].map((m) => m[0]);
  if (formTags.length > 0 && !pageHasFormScriptWiring(html)) {
    const undeliverable = formTags.filter((tag) => !formHasDeliveryTarget(tag));
    if (undeliverable.length > 0) {
      violations.push({
        kind: "form-no-delivery",
        detail:
          `${undeliverable.length} form(s) on this page have no delivery target — no action URL and no endpoint wiring — ` +
          `so anything a visitor types into them goes nowhere. The form must be connected to a delivery endpoint or removed; ` +
          `it must not be presented as a working way to reach the business until it is connected.`,
      });
    }
  }

  return violations;
}

export interface SiteCompletenessCheck {
  applies: boolean;
  violations: SiteCompletenessViolation[];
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
 * Read back the run's mutated HTML files and judge each full page for
 * metadata completeness and form delivery. Same evidence rules as the
 * sibling judges.
 */
export async function checkSiteCompleteness(opts: {
  candidatePaths: ReadonlyArray<string>;
  readFile: (path: string) => Promise<{ content: string }>;
}): Promise<SiteCompletenessCheck> {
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
  const violations: SiteCompletenessViolation[] = [];
  for (const path of candidates) {
    try {
      const { content } = await opts.readFile(path);
      if (typeof content !== "string") continue;
      if (!isFullPage(content)) continue;
      checkedFiles.push(path);
      for (const v of findSiteCompletenessViolations(content)) {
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
 * The loud note that rides the closing text when a build lands with
 * completeness gaps (Larry's checks ruling: the build still counts,
 * but the gaps are stated, never silent).
 */
export function siteCompletenessNote(violations: SiteCompletenessViolation[]): string {
  const items = violations.map((v) => `- ${v.path}: ${v.detail}`);
  return (
    `Completeness gaps in this build (the site works, but these are not finished):\n${items.join("\n")}`
  );
}
