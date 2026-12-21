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
 * - Description completeness (run 11, 2026-12-21): presence by
 *   name was not the whole judgement — run 10's Flea Baths card
 *   was a heading plus a price placeholder, "present" on three
 *   builds while saying nothing. inspectBriefServices now also
 *   reports description-less cards (PageServiceCard.description),
 *   and applyServiceDescriptionRepairs writes a plain, general
 *   description of what the service IS into brief-covered cards
 *   that lack one — generic service terms only, never an
 *   invented fact about the business (genericServiceDescription).
 *   A card that cannot be repaired is named in the closing.
 *
 * The agent loop runs the judge at the finale against the persisted
 * page (read back fresh), completes what it can, re-reads, and the
 * verified note joins the closing facts: services are reported as
 * actually present, and any brief item that still did not make the
 * page is NAMED in the closing instead of silently omitted.
 */

import { createHash } from "node:crypto";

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

/** A stable fingerprint of one service card's markup: whitespace
 *  is collapsed so reflow alone does not change the identity, but
 *  any content edit does. Used for run-start provenance (below):
 *  a card whose fingerprint matches a card that existed before
 *  the run started is the same card, whatever the run did around
 *  it. */
export function serviceCardFingerprint(cardHtml: string): string {
  return createHash("sha256").update(cardHtml.replace(/\s+/g, " ").trim()).digest("hex");
}

export interface PageServiceCard {
  /** The card's heading text, as displayed. */
  name: string;
  /** The card element's outer HTML (the heading element itself
   *  when the heading sits in no isolable card element). */
  cardHtml: string;
  /** serviceCardFingerprint(cardHtml). */
  fingerprint: string;
  /** The card's descriptive text: visible text inside the card
   *  outside the heading, with price furniture removed — a
   *  "[Your price]" placeholder or a bare price is not a
   *  description. "" when the card carries no descriptive text
   *  (run 11, 2026-12-21: run 10's Flea Baths card was a heading
   *  plus a price placeholder and nothing anywhere judged it). */
  description: string;
}

/** A card's descriptive text, or "" when it has none: the
 *  card's visible text outside its heading element, minus
 *  bracketed placeholders and bare prices — the furniture a
 *  heading-only card hides behind. Two or more real words make
 *  a description; anything less is a label, not a description. */
function cardDescriptionText(cardHtml: string, headingHtml: string): string {
  const body = cardHtml.replace(headingHtml, " ");
  const text = visibleText(body)
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\$\s?\d[\d.,]*/g, " ")
    .replace(/\byour price\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const words = text.split(/\s+/).filter((w) => /[a-z]/i.test(w));
  return words.length >= 2 ? text : "";
}

interface DetailedServiceCard extends PageServiceCard {
  /** True when the heading sits inside an isolable card element
   *  (div/li/article) — false when the card IS the bare heading
   *  element, the shape no automatic edit may restructure. */
  isolable: boolean;
  /** Offset (in services-container inner-HTML space) just past
   *  the heading element — where a repaired description goes. */
  headingEnd: number;
}

/** Span-aware card extraction over the services container, the
 *  one walk behind extractPageServiceCards (public shape) and
 *  applyServiceDescriptionRepairs (which needs the spans). */
function extractDetailedServiceCards(html: string): {
  container: ServicesContainer;
  cards: DetailedServiceCard[];
} | null {
  const container = findServicesContainer(html);
  if (!container) return null;
  const inner = html.slice(container.innerStart, container.innerEnd);
  const headings = [...inner.matchAll(/<h[34]\b[^>]*>([\s\S]*?)<\/h[34]>/gi)];
  const spans = elementSpans(inner).filter(
    (s) => s.tag === "div" || s.tag === "li" || s.tag === "article",
  );
  const headingCountIn = (span: TagSpan) =>
    headings.filter((h) => (h.index ?? 0) >= span.start && (h.index ?? 0) < span.end)
      .length;
  const cards: DetailedServiceCard[] = [];
  for (const h of headings) {
    const name = visibleText(h[1]);
    if (!name) continue;
    const at = h.index ?? 0;
    const card = spans
      .filter((s) => s.start <= at && at < s.end)
      .filter((s) => headingCountIn(s) === 1)
      .sort((a, b) => a.end - a.start - (b.end - b.start))[0];
    const cardHtml = card ? inner.slice(card.start, card.end) : h[0];
    cards.push({
      name,
      cardHtml,
      fingerprint: serviceCardFingerprint(cardHtml),
      description: cardDescriptionText(cardHtml, h[0]),
      isolable: !!card,
      headingEnd: at + h[0].length,
    });
  }
  return { container, cards };
}

/**
 * The page's service cards with their markup: for each h3/h4
 * heading in the services container, the smallest div/li/article
 * holding exactly that heading — the same card isolation the
 * completion and removal passes use. Null when the page has no
 * identifiable services container (stand down); a heading with no
 * isolable card still appears, carrying its heading element as
 * its markup, so provenance inventories see every named service.
 * The run-scope snapshot (run-scope-diff.ts) inventories these at
 * run start so the removal judge can tell a card this run
 * introduced from one that was already the user's.
 */
export function extractPageServiceCards(html: string): PageServiceCard[] | null {
  const detailed = extractDetailedServiceCards(html);
  if (!detailed) return null;
  return detailed.cards.map(({ name, cardHtml, fingerprint, description }) => ({
    name,
    cardHtml,
    fingerprint,
    description,
  }));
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
  /** Page service cards (as displayed) whose body carries no
   *  descriptive text — a heading plus at most price furniture
   *  (run 11, 2026-12-21). Presence by name was the whole of the
   *  old judgement, so run 10's heading-only Flea Baths card
   *  passed as fully present on three separate builds. */
  emptyDescriptions: string[];
}

/** Judge a persisted page against the brief's own service list. */
export function inspectBriefServices(
  html: string,
  brief: BriefService[],
): BriefServicesInspection {
  const pageServices = extractPageServices(html);
  const briefNames = brief.map((b) => b.name);
  if (pageServices === null) {
    return {
      applies: false,
      briefNames,
      presentNames: [],
      missing: [...brief],
      additions: [],
      emptyDescriptions: [],
    };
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
  const cards = extractPageServiceCards(html) ?? [];
  const emptyDescriptions: string[] = [];
  for (const card of cards) {
    if (card.description === "" && !emptyDescriptions.includes(card.name)) {
      emptyDescriptions.push(card.name);
    }
  }
  return { applies: true, briefNames, presentNames, missing, additions, emptyDescriptions };
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * A plain, general description of what a service IS (run 11,
 * 2026-12-21, Larry's requirement): written only from the
 * service's own name and generic service terms — a flea bath is
 * a bath with flea-treatment shampoo; de-shedding removes loose
 * fur. NEVER a fact about THIS business: no prices, no
 * durations, no products or brands, no guarantees, no policies,
 * nothing the brief did not say. The templates are definitional
 * (what the named service is, in the trade's ordinary terms)
 * and the fallback merely restates the name as an offering.
 * Returns null when the name carries no service vocabulary at
 * all — the caller then leaves the card untouched and the
 * settlement names the gap instead of inventing copy.
 */
export function genericServiceDescription(name: string): string | null {
  const tokens = new Set(serviceTokens(name));
  if (tokens.size === 0) return null;
  const display = name.trim();
  if (tokens.has("flea") && tokens.has("bath")) {
    return "A flea bath is a bath with flea-treatment shampoo — it washes fleas away and leaves your dog's coat clean.";
  }
  if (tokens.has("shedd") || tokens.has("shed")) {
    return `${display} removes loose, shedding fur from your dog's coat.`;
  }
  if (tokens.has("nail")) {
    return `${display} keeps your dog's nails trimmed back to a comfortable length.`;
  }
  if (tokens.has("puppy") && tokens.has("groom")) {
    return "A puppy groom is a first groom for young dogs — a gentle bath, brush and tidy-up.";
  }
  if (tokens.has("haircut") || tokens.has("cut")) {
    return "A haircut trims and styles your dog's coat to a neat, even length.";
  }
  if (tokens.has("teeth") || tokens.has("tooth") || tokens.has("dental")) {
    return `${display} brushes your dog's teeth.`;
  }
  if (tokens.has("groom")) {
    return "A groom bathes, brushes and trims your dog's coat.";
  }
  if (tokens.has("bath")) {
    return "A bath washes your dog's coat with shampoo and warm water.";
  }
  if (tokens.has("brush")) {
    return "A brush-out works through your dog's coat, removing tangles and loose fur.";
  }
  if (tokens.has("wash")) {
    return `${display} washes your dog's coat with shampoo and warm water.`;
  }
  return `${display} for your dog.`;
}

/**
 * Repair description-less service cards in place (run 11,
 * 2026-12-21): for each named card whose body carries no
 * descriptive text, write genericServiceDescription's plain
 * definition in as a paragraph directly under the card's
 * heading. The repair is deliberately narrow — it only ADDS a
 * description paragraph inside an isolable card element, for a
 * card the caller named (the settlement names brief-covered
 * cards only: an addition's copy is not this run's to write).
 * A card whose heading sits in no isolable card element, or
 * whose name no generic description can be written for, is
 * left exactly as it is and reported in unrepairedNames — the
 * settlement names it in the closing rather than the page
 * being restructured around a bare heading. Returns null when
 * the page has no services container or no named card is
 * description-less.
 */
export function applyServiceDescriptionRepairs(
  html: string,
  names: ReadonlySet<string>,
): { html: string; repairedNames: string[]; unrepairedNames: string[] } | null {
  const detailed = extractDetailedServiceCards(html);
  if (!detailed) return null;
  const { container, cards } = detailed;
  const targets = cards.filter((c) => names.has(c.name) && c.description === "");
  if (targets.length === 0) return null;
  const repairedNames: string[] = [];
  const unrepairedNames: string[] = [];
  const edits: { at: number; insert: string }[] = [];
  for (const card of targets) {
    const description = card.isolable ? genericServiceDescription(card.name) : null;
    if (!description) {
      unrepairedNames.push(card.name);
      continue;
    }
    edits.push({
      at: card.headingEnd,
      insert: `<p>${escapeHtmlText(description)}</p>`,
    });
    repairedNames.push(card.name);
  }
  let inner = html.slice(container.innerStart, container.innerEnd);
  // Last-to-first: an insertion never shifts the offsets of the
  // insertions still to come above it.
  for (const e of [...edits].sort((a, b) => b.at - a.at)) {
    inner = inner.slice(0, e.at) + e.insert + inner.slice(e.at);
  }
  const out =
    html.slice(0, container.innerStart) + inner + html.slice(container.innerEnd);
  return { html: out, repairedNames, unrepairedNames };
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
 * Remove service cards the brief never listed (run 8 repeat,
 * 2026-12-20; Larry's acceptance bar): when the brief gives an
 * explicit offer list, an unlisted service card must not stay on
 * the page — reporting it as an "addition" was not enough when the
 * same invented card ("Teeth brushing add-on") survived a whole
 * fix round. A card is removed only when ALL of these hold: its
 * heading is an addition per inspectBriefServices on this same
 * HTML, no brief item covers the heading under the existing
 * synonym rules (rechecked here, so a card like "Full Groom" for
 * the brief's "haircuts" always survives), the heading sits inside
 * an identifiable card element (the smallest div/li/article
 * holding exactly that one heading, mirroring the completion
 * pass), and at least one card remains afterwards. Cards whose
 * headings cannot be isolated stay on the page and remain
 * reportable additions. Returns null when nothing was removed.
 *
 * PROVENANCE GATE (independent review of round 3; Larry's ruling:
 * never automatically delete a pre-existing user service, and
 * remove only demonstrably AI-invented ones): when the caller
 * supplies the run-start inventory — `preExistingNames` /
 * `preExistingFingerprints` from extractPageServiceCards over
 * the page as it stood BEFORE this run's mutations — a card
 * matching either is pre-existing (user-authored or left by an
 * earlier build) and is NEVER removed, whatever the brief says;
 * it stays a reportable addition. Only a card absent from that
 * inventory — demonstrably introduced during this run — is a
 * removal candidate, and it must still pass every check above.
 * The loop (settleBriefServices) calls for removal only when it
 * holds trustworthy run-start provenance for the page; the
 * burden of proof sits on removal, always.
 */
export function removeUnlistedServiceCards(
  html: string,
  brief: BriefService[],
  opts?: {
    preExistingNames?: ReadonlySet<string>;
    preExistingFingerprints?: ReadonlySet<string>;
  },
): { html: string; removedNames: string[] } | null {
  const inspection = inspectBriefServices(html, brief);
  if (!inspection.applies || inspection.additions.length === 0) return null;
  const container = findServicesContainer(html);
  if (!container) return null;
  const inner = html.slice(container.innerStart, container.innerEnd);
  const headings = [...inner.matchAll(/<h[34]\b[^>]*>([\s\S]*?)<\/h[34]>/gi)];
  if (headings.length <= 1) return null;
  const spans = elementSpans(inner).filter(
    (s) => s.tag === "div" || s.tag === "li" || s.tag === "article",
  );
  const headingCountIn = (span: TagSpan) =>
    headings.filter((h) => (h.index ?? 0) >= span.start && (h.index ?? 0) < span.end)
      .length;
  const additionSet = new Set(inspection.additions);
  const removals: { start: number; end: number; name: string }[] = [];
  const claimedSpans = new Set<string>();
  for (const h of headings) {
    const name = visibleText(h[1]);
    if (!name || !additionSet.has(name)) continue;
    // Provenance gate: a card that was already on the page when
    // the run started is the user's, not this run's invention —
    // never removed, whatever the brief lists. It stays on the
    // page as a reported addition.
    if (opts?.preExistingNames?.has(name)) continue;
    // Synonym safety recheck: never remove a card a brief item
    // plausibly names, even if the inspection's addition list was
    // computed from a different page state.
    if (brief.some((item) => briefItemCoveredBy(item, name))) continue;
    const at = h.index ?? 0;
    const card = spans
      .filter((s) => s.start <= at && at < s.end)
      .filter((s) => headingCountIn(s) === 1)
      .sort((a, b) => a.end - a.start - (b.end - b.start))[0];
    if (!card) continue;
    // Provenance gate, second form: the identical card markup
    // existed at run start (the heading may have been re-worded
    // since — the card itself is still the pre-existing one).
    if (
      opts?.preExistingFingerprints?.has(
        serviceCardFingerprint(inner.slice(card.start, card.end)),
      )
    ) {
      continue;
    }
    const key = `${card.start}:${card.end}`;
    if (claimedSpans.has(key)) continue;
    claimedSpans.add(key);
    removals.push({ start: card.start, end: card.end, name });
  }
  if (removals.length === 0) return null;
  // Never remove the last remaining card.
  const chosen = removals.slice(0, headings.length - 1);
  if (chosen.length === 0) return null;
  let nextInner = inner;
  for (const r of [...chosen].sort((a, b) => b.start - a.start)) {
    nextInner = nextInner.slice(0, r.start) + nextInner.slice(r.end);
  }
  const out =
    html.slice(0, container.innerStart) + nextInner + html.slice(container.innerEnd);
  if (out === html) return null;
  return { html: out, removedNames: chosen.map((r) => r.name) };
}

/**
 * The loop-verified closing note for the services check. Services
 * are reported as actually present on the re-read page; a brief
 * item that did not make the page is NAMED, never silently
 * omitted; additions are named as additions, never presented as
 * items from the brief. `completedNames` marks the loop's own
 * repair: the build dropped those items and the finale added them
 * from the brief's list — stated plainly, not dressed as the
 * model's work. `removedNames` marks the run 8 repeat removal pass:
 * unlisted cards the finale took OFF the page — reported plainly
 * as removals, while `additions` lists only additions still on the
 * page after removal.
 */
export function briefServicesNote(args: {
  briefNames: string[];
  stillMissing: BriefService[];
  additions: string[];
  completedNames: string[];
  removedNames?: string[];
  /** Additions that were already on the page before this run
   *  started (run-start provenance): reported as pre-existing
   *  and deliberately left in place — never removed, never
   *  lumped in with this run's own additions. */
  preExistingAdditions?: string[];
  /** Brief-covered cards that stood description-less on the
   *  saved page and were repaired by the loop with a plain,
   *  general description of the service (run 11, 2026-12-21) —
   *  stated plainly as the loop's repair, like completedNames. */
  repairedDescriptions?: string[];
  /** Cards STILL description-less on the final re-read —
   *  unrepaired (no isolable card, no definable name) or not
   *  this run's to write (additions). Named, never passed over:
   *  a closing that calls the services complete over a
   *  heading-only card is run 10's failure repeating. */
  emptyDescriptions?: string[];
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
  if (args.removedNames && args.removedNames.length > 0) {
    parts.push(
      `Removed from the page: ${args.removedNames.join(", ")} — your brief's service list does not include ` +
        `${args.removedNames.length === 1 ? "it" : "them"}, so ${args.removedNames.length === 1 ? "it was" : "they were"} ` +
        `taken off the services section and the removal confirmed by re-reading the saved page.`,
    );
  }
  if (args.additions.length > 0) {
    parts.push(
      `Also on the page, beyond your brief's list: ${args.additions.join(", ")} — ` +
        `${args.additions.length === 1 ? "an addition" : "additions"}, not items from your brief.`,
    );
  }
  if (args.preExistingAdditions && args.preExistingAdditions.length > 0) {
    parts.push(
      `Already on your page before this run and left in place: ${args.preExistingAdditions.join(", ")} — ` +
        `${args.preExistingAdditions.length === 1 ? "it is" : "they are"} not in your brief's list, but ` +
        `${args.preExistingAdditions.length === 1 ? "it" : "they"} did not come from this run, so ` +
        `${args.preExistingAdditions.length === 1 ? "it was" : "they were"} not removed.`,
    );
  }
  if (args.repairedDescriptions && args.repairedDescriptions.length > 0) {
    parts.push(
      `Description repair: ${args.repairedDescriptions.join(", ")} had a service heading with no ` +
        `description under it on the saved page; a plain description of what the service is was ` +
        `written in — general service terms only, no prices, times, products or promises about ` +
        `this business — and the repair was confirmed by re-reading the saved page.`,
    );
  }
  if (args.emptyDescriptions && args.emptyDescriptions.length > 0) {
    parts.push(
      `Still without a description: ${args.emptyDescriptions.join(", ")} — the saved page shows ` +
        `${args.emptyDescriptions.length === 1 ? "that service" : "those services"} with a heading ` +
        `and no description under it, and one could not be added automatically. The gap is ` +
        `stated, not passed over.`,
    );
  }
  return parts.join(" ");
}
