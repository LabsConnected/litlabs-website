/**
 * Brief-services verification — the run-8 services judge (2026-12-20).
 *
 * Runs 7 AND 8 shipped the same silent omission: the brief listed
 * six services ("baths, haircuts, nail trims, de-shedding, puppy
 * grooms, and flea baths") and the page carried five — "flea baths"
 * never made it — plus an unlisted extra ("Teeth brushing add-on").
 * Run 8's closing then claimed: "Added the services you listed:
 * baths, full grooms, puppy first visits, de-shedding, and nail
 * care" — presenting the page's five as the brief's list and
 * silently dropping the sixth. Nothing in the pipeline ever
 * compared the page's services against the BRIEF's own list; the
 * page was only ever checked against itself.
 *
 * This module is the deterministic core of the fix, mirroring the
 * headline judge (headline-edit.ts):
 *
 * - extractBriefServices pulls the offered-services list out of the
 *   user's message — conservatively, only from clear offer-list
 *   shapes ("We offer X, Y, and Z."), so the judge stands down
 *   (returns null) whenever the message does not plainly enumerate
 *   services.
 * - inspectBriefServices judges the PERSISTED page against that
 *   list: which brief items are present (a page service whose name
 *   covers every word of the brief item, synonyms included), which
 *   are missing, and which page services are additions the brief
 *   never named. Additions are reported AS additions — never
 *   presented as brief items.
 * - applyServicesCompletion performs the completion the build
 *   should have made: for each missing brief item, clone the
 *   section's own first service card, retitle it with the brief
 *   item's own words, and keep only the "[Your price]" placeholder
 *   line when the sibling cards carry one — no invented copy beyond
 *   the brief's own words, no duplicated photos or blueprint slots.
 *
 * The agent loop runs the judge at the finale against the persisted
 * page (read back fresh), completes what it can, re-reads, and the
 * verified note joins the closing facts: services are reported as
 * actually present, and any brief item that still did not make the
 * page is NAMED in the closing instead of silently omitted.
 */

import { visibleText } from "./headline-edit";

export interface BriefService {
  /** The brief item's own words, lightly capitalized for display. */
  name: string;
  /** Stemmed content tokens of the item (matching vocabulary). */
  tokens: string[];
}

/** Stopwords that carry no service identity. */
const SERVICE_STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "of", "for", "with", "your", "our",
  "all", "any", "per", "in", "on", "at", "to",
]);

/** Stemming mirrors the relevance scorer's rules (relevance.ts):
 *  ies→y, long -ing/-er trimming, plural -s. Kept local so this
 *  module stays self-contained like headline-edit.ts. */
function stem(word: string): string {
  let w = word;
  if (w.length > 4 && w.endsWith("ies")) w = `${w.slice(0, -3)}y`;
  else if (w.length > 6 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 6 && w.endsWith("er")) w = w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  return w;
}

/** Content tokens of a service name: lowercase, split on any
 *  non-alphanumeric (hyphens included — "de-shedding" is de+shedding),
 *  stemmed, stopwords and fragments dropped. */
export function serviceTokens(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .map(stem)
    .filter((t) => t.length > 1 && !SERVICE_STOPWORDS.has(t));
}

/** Token pairs that count as covering each other. The load-bearing
 *  pair is haircut↔groom: a brief that says "haircuts" is satisfied
 *  by a page service named "Full Groom" — groomers use the words
 *  interchangeably, and runs 7/8 both named the same service both
 *  ways. Kept tiny and explicit. */
const SERVICE_SYNONYMS: Record<string, string[]> = {
  haircut: ["groom", "cut"],
  groom: ["haircut", "cut"],
  cut: ["haircut", "groom"],
  bath: ["wash"],
  wash: ["bath"],
};

function tokenCovered(token: string, pageTokens: ReadonlySet<string>): boolean {
  if (pageTokens.has(token)) return true;
  return (SERVICE_SYNONYMS[token] ?? []).some((syn) => pageTokens.has(syn));
}

/** A brief item is present when ONE page service's name covers
 *  every content token of the item — "flea baths" needs a service
 *  naming both flea and bath; "Bath & Brush" does not satisfy it. */
function briefItemCoveredBy(item: BriefService, pageServiceName: string): boolean {
  if (item.tokens.length === 0) return false;
  const pageTokens = new Set(serviceTokens(pageServiceName));
  return item.tokens.every((t) => tokenCovered(t, pageTokens));
}

const OFFER_LIST_PATTERNS: RegExp[] = [
  /\bwe\s+(?:offer|provide)\b\s*:?\s*([^.!?;]+)/i,
  /\bour\s+services\s+(?:are|include|includes)\b\s*:?\s*([^.!?;]+)/i,
  /\bservices?\s+(?:include|includes|offered)\b\s*:?\s*([^.!?;]+)/i,
  /\boffering\b\s*:?\s*([^.!?;]+)/i,
  /\bspeciali[sz]e\s+in\b\s*:?\s*([^.!?;]+)/i,
];

/** Page features that ride along in briefs but are not services —
 *  an extracted item naming one is sentence bleed, not a service. */
const NON_SERVICE_ITEMS = new Set([
  "booking form", "contact form", "website", "web site", "site",
  "gallery", "photo", "photos", "photography", "review", "reviews",
]);

function cleanBriefItem(raw: string): string | null {
  let item = raw.replace(/\s+/g, " ").trim();
  item = item.replace(/^(a|an|the)\s+/i, "").trim();
  item = item.replace(/[.\s]+$/, "").trim();
  if (!item) return null;
  if (NON_SERVICE_ITEMS.has(item.toLowerCase())) return null;
  const words = item.split(/\s+/);
  if (words.length > 5 || item.length > 40) return null;
  if (serviceTokens(item).length === 0) return null;
  return item;
}

function displayName(item: string): string {
  return item.charAt(0).toUpperCase() + item.slice(1);
}

/**
 * The services the user's message plainly enumerates, or null when
 * the message carries no clear offer list (the judge stands down).
 * Requires at least two plausible items — a single phrase is not a
 * list to hold the page against.
 */
export function extractBriefServices(userMessage: string): BriefService[] | null {
  const message = (userMessage ?? "").replace(/\s+/g, " ").trim();
  if (!message) return null;
  let listText: string | null = null;
  for (const pattern of OFFER_LIST_PATTERNS) {
    const m = message.match(pattern);
    if (m) {
      listText = m[1];
      break;
    }
  }
  if (!listText) return null;
  // The list ends where the sentence turns to other requests
  // ("…, and flea baths, with photos of …" / "— make it warm").
  listText = listText.split(/\s+with\s+/i)[0].split(/\s+featuring\s+/i)[0];
  listText = listText.split(/\s+[—–]\s+/)[0];
  const items: BriefService[] = [];
  const seen = new Set<string>();
  for (const piece of listText.replace(/\s+and\s+/gi, ",").split(",")) {
    const cleaned = cleanBriefItem(piece);
    if (!cleaned) continue;
    const tokens = serviceTokens(cleaned);
    const key = [...tokens].sort().join(" ");
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ name: displayName(cleaned), tokens });
  }
  return items.length >= 2 ? items : null;
}

export interface ServicesContainer {
  /** Span of the whole container element in the page HTML. */
  start: number;
  end: number;
  /** Span of the container's inner HTML. */
  innerStart: number;
  innerEnd: number;
}

interface TagSpan {
  tag: string;
  start: number;
  end: number;
  innerStart: number;
  innerEnd: number;
}

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "source", "track", "wbr",
]);

/** Tolerant element-span scan over a fragment: every non-void
 *  element's outer and inner spans, via a tag stack. Malformed
 *  fragments simply yield fewer spans — callers stand down. */
function elementSpans(fragment: string): TagSpan[] {
  const spans: TagSpan[] = [];
  const stack: { tag: string; start: number; innerStart: number }[] = [];
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*?(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(fragment)) !== null) {
    const [, closing, rawTag, selfClosing] = m;
    const tag = rawTag.toLowerCase();
    if (VOID_TAGS.has(tag) || selfClosing === "/") continue;
    if (closing !== "/") {
      stack.push({ tag, start: m.index, innerStart: m.index + m[0].length });
      continue;
    }
    // Closing tag: pop to the nearest matching open element.
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i].tag === tag) {
        const open = stack[i];
        spans.push({
          tag,
          start: open.start,
          end: m.index + m[0].length,
          innerStart: open.innerStart,
          innerEnd: m.index,
        });
        stack.length = i;
        break;
      }
    }
  }
  return spans;
}

/**
 * The page's services container: the first <section> or <div> that
 * identifies itself as the services area — by a class/id naming
 * services, or (sections only) by a services heading at its head.
 * Null when the page has no identifiable services area (the judge
 * stands down rather than guess where services live).
 */
export function findServicesContainer(html: string): ServicesContainer | null {
  const spans = elementSpans(html).filter(
    (s) => s.tag === "section" || s.tag === "div",
  );
  // Outermost-first: elementSpans completes inner elements before
  // their parents, so sort by start to walk the document in order.
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  for (const span of spans) {
    const openTag = html.slice(span.start, span.innerStart);
    const inner = html.slice(span.innerStart, span.innerEnd);
    const namedByAttr = /\b(?:class|id)\s*=\s*["'][^"']*service/i.test(openTag);
    const namedByHeading =
      span.tag === "section" &&
      (() => {
        const head = inner.slice(0, 600).match(/<h[1-4]\b[^>]*>([\s\S]*?)<\/h[1-4]>/i);
        return head ? /service/i.test(visibleText(head[1])) : false;
      })();
    if (!namedByAttr && !namedByHeading) continue;
    // A wrapper that merely CONTAINS the services area (its own
    // heading is something else and it holds several sections) is
    // not the container — the container's own service headings are
    // the direct evidence. Require at least one service-card
    // heading (h3/h4) inside before accepting.
    if (!/<h[34]\b/i.test(inner)) continue;
    return {
      start: span.start,
      end: span.end,
      innerStart: span.innerStart,
      innerEnd: span.innerEnd,
    };
  }
  return null;
}

/** The service names a page presents: the h3/h4 headings inside
 *  its services container. Null when no services container exists
 *  (stand down); otherwise the names as displayed. */
export function extractPageServices(html: string): string[] | null {
  const container = findServicesContainer(html);
  if (!container) return null;
  const inner = html.slice(container.innerStart, container.innerEnd);
  const names: string[] = [];
  const headingRe = /<h[34]\b[^>]*>([\s\S]*?)<\/h[34]>/gi;
  let m: RegExpExecArray | null;
  while ((m = headingRe.exec(inner)) !== null) {
    const name = visibleText(m[1]);
    if (name) names.push(name);
  }
  return names;
}

export interface BriefServicesInspection {
  /** False when the page has no identifiable services container —
   *  the judge renders no opinion for this page. */
  applies: boolean;
  briefNames: string[];
  presentNames: string[];
  missing: BriefService[];
  /** Page services no brief item accounts for — additions, which
   *  reporting must name as additions, never as brief items. */
  additions: string[];
}

/** Judge a persisted page against the brief's own service list. */
export function inspectBriefServices(
  html: string,
  brief: BriefService[],
): BriefServicesInspection {
  const pageServices = extractPageServices(html);
  const briefNames = brief.map((b) => b.name);
  if (pageServices === null) {
    return { applies: false, briefNames, presentNames: [], missing: [...brief], additions: [] };
  }
  const presentNames: string[] = [];
  const missing: BriefService[] = [];
  for (const item of brief) {
    if (pageServices.some((name) => briefItemCoveredBy(item, name))) {
      presentNames.push(item.name);
    } else {
      missing.push(item);
    }
  }
  const additions = pageServices.filter(
    (name) => !brief.some((item) => briefItemCoveredBy(item, name)),
  );
  return { applies: true, briefNames, presentNames, missing, additions };
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Complete the services section from the brief: for each missing
 * brief item, clone the section's own first service card, retitle
 * it with the brief item's own words, and reduce its description
 * to the "[Your price]" placeholder line when the sibling card
 * carried one (otherwise drop the description — the clone must not
 * inherit another service's copy). Photos and blueprint slot
 * attributes are stripped from clones: a cloned card must not
 * duplicate another card's photo or asset identity. Returns null
 * when there is no services container or no cloneable card.
 */
export function applyServicesCompletion(
  html: string,
  missing: BriefService[],
): string | null {
  if (missing.length === 0) return null;
  const container = findServicesContainer(html);
  if (!container) return null;
  const inner = html.slice(container.innerStart, container.innerEnd);
  const headings = [...inner.matchAll(/<h[34]\b[^>]*>[\s\S]*?<\/h[34]>/gi)];
  if (headings.length === 0) return null;
  const firstHeadingAt = headings[0].index ?? 0;
  // The card: the smallest div/li/article element that contains
  // the first service heading and exactly one service heading.
  // Both heading offsets and element spans are in `inner` space.
  const headingCountIn = (span: TagSpan) =>
    headings.filter((h) => (h.index ?? 0) >= span.start && (h.index ?? 0) < span.end)
      .length;
  const cards = elementSpans(inner)
    .filter((s) => s.tag === "div" || s.tag === "li" || s.tag === "article")
    .filter((s) => s.start <= firstHeadingAt && firstHeadingAt < s.end)
    .filter((s) => headingCountIn(s) === 1)
    .sort((a, b) => a.end - a.start - (b.end - b.start));
  const card = cards[0];
  if (!card) return null;
  const template = inner.slice(card.start, card.end);
  const clones = missing.map((item) => {
    let clone = template;
    // No duplicated photos or blueprint/asset identity.
    clone = clone.replace(/<img\b[^>]*>/gi, "");
    clone = clone.replace(/\s+data-litt-[a-z0-9-]*\s*=\s*"[^"]*"/gi, "");
    clone = clone.replace(/\s+data-litt-[a-z0-9-]*\s*=\s*'[^']*'/gi, "");
    // The heading becomes the brief item's own words.
    clone = clone.replace(
      /(<h[34]\b[^>]*>)[\s\S]*?(<\/h[34]>)/i,
      (_m, open: string, close: string) => `${open}${escapeHtmlText(item.name)}${close}`,
    );
    // The description: keep only the price placeholder the sibling
    // cards carry; another service's descriptive copy never rides
    // into the new card.
    clone = clone.replace(/(<p\b[^>]*>)([\s\S]*?)(<\/p>)/i, (_m, open: string, body: string, close: string) =>
      /\[Your price\]/i.test(visibleText(body)) ? `${open}[Your price]${close}` : "",
    );
    return clone;
  });
  const nextInner =
    inner.slice(0, card.end) + clones.join("") + inner.slice(card.end);
  const out = html.slice(0, container.innerStart) + nextInner + html.slice(container.innerEnd);
  return out === html ? null : out;
}

/**
 * The loop-verified closing note for the services check. Services
 * are reported as actually present on the re-read page; a brief
 * item that did not make the page is NAMED, never silently
 * omitted; additions are named as additions, never presented as
 * items from the brief. `completedNames` marks the loop's own
 * repair: the build dropped those items and the finale added them
 * from the brief's list — stated plainly, not dressed as the
 * model's work.
 */
export function briefServicesNote(args: {
  briefNames: string[];
  stillMissing: BriefService[];
  additions: string[];
  completedNames: string[];
}): string {
  const parts: string[] = [];
  if (args.completedNames.length > 0) {
    parts.push(
      `Services check: the build left ${args.completedNames.join(", ")} off the page even though your brief ` +
        `listed ${args.completedNames.length === 1 ? "it" : "them"}; ${args.completedNames.length === 1 ? "it was" : "they were"} ` +
        `added to the services section from your brief's own list (with a [Your price] placeholder where the ` +
        `other services show one) and confirmed by re-reading the saved page.`,
    );
  }
  if (args.stillMissing.length === 0) {
    if (args.completedNames.length === 0) {
      parts.push(
        `Services check: all ${args.briefNames.length} services from your brief are on the saved page ` +
          `(${args.briefNames.join(", ")}) — verified by re-reading the saved page.`,
      );
    }
  } else {
    const missingNames = args.stillMissing.map((m) => m.name);
    parts.push(
      `Services check: your brief listed ${args.briefNames.join(", ")}, but the saved page is missing ` +
        `${missingNames.join(", ")}. ${missingNames.length === 1 ? "That service is" : "Those services are"} named here ` +
        `because the page does not have ${missingNames.length === 1 ? "it" : "them"} — the gap is stated, not passed over.`,
    );
  }
  if (args.additions.length > 0) {
    parts.push(
      `Also on the page, beyond your brief's list: ${args.additions.join(", ")} — ` +
        `${args.additions.length === 1 ? "an addition" : "additions"}, not items from your brief.`,
    );
  }
  return parts.join(" ");
}
