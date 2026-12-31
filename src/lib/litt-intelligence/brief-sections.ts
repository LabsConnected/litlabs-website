/**
 * Sections the user's own brief explicitly asks for (Larry,
 * 2026-12-18).
 *
 * The approval-plan defect, second half: the Dec 18 live scratch run
 * on the fixed theme code (PR #1305) produced a plan whose sections
 * were the topic pack's fixed list — the brief's "about section" and
 * "photo gallery" never appeared (the gallery wore the pack's
 * testimonial-flavoured heading "Happy guests", and the pack's
 * about-kind section is headed "How we care"), while "Reviews" rode
 * along unrequested. Nothing in the plan path read the brief's
 * section words at all: deterministicComposeResponse hardcoded its
 * section list, and repairSitePlan only ever tops up from the pack.
 *
 * This parser is the one place that reads them, the sections sibling
 * of brief-design.ts. Callers apply the same rule as design: what the
 * brief explicitly requests must be present and visible in the plan;
 * a brief that requests no sections leaves the caller's existing
 * defaults untouched.
 */

export interface BriefSections {
  services: boolean;
  about: boolean;
  gallery: boolean;
  hours: boolean;
  booking: boolean;
  contact: boolean;
  faq: boolean;
  menu: boolean;
  pricing: boolean;
  reviews: boolean;
}

const NONE: BriefSections = {
  services: false,
  about: false,
  gallery: false,
  hours: false,
  booking: false,
  contact: false,
  faq: false,
  menu: false,
  pricing: false,
  reviews: false,
};

/**
 * Read the sections a brief explicitly requests, in the vocabulary a
 * customer actually types. Deliberately literal: a section is only
 * "requested" when the brief names it (or an obvious synonym), so a
 * brief with no section words returns all-false and every caller
 * keeps its current behaviour byte for byte.
 */
export function sectionsFromBrief(text: string): BriefSections {
  if (!text) return { ...NONE };
  // Explicit negations are not requests (2026-12-29 qualification:
  // "no services, no booking, no contact form" read as requesting all
  // three). Strip each negated clause before testing, clause-local
  // like the build-ask gate, so a later positive clause still counts.
  const t = text
    .toLowerCase()
    .replace(/\b(?:no|not|never|without|don'?t|do not|doesn'?t|does not)\b[^.!?;,]*/g, " ");
  return {
    services: /\bservices?\b/.test(t),
    // "a website about astronomy" names a topic, not an About section.
    about: /\babout[\s-]+(?:us|section|page)\b/.test(t),
    gallery: /\bgallery\b|\bphotos?\b|\bpictures?\b/.test(t),
    hours: /\bhours?\b|\bopening times?\b/.test(t),
    booking: /\bbooking\b|\bbook\s+(a|an|online)\b|\bappointments?\b|\breservations?\b/.test(t),
    contact: /\bcontact\b/.test(t),
    faq: /\bfaqs?\b|\bquestions?\b/.test(t),
    menu: /\bmenu\b/.test(t),
    pricing: /\bpric(es|ing)?\b/.test(t),
    reviews: /\breviews?\b|\btestimonials?\b|\bratings?\b/.test(t),
  };
}

/** True when the brief names at least one section. */
export function briefRequestsAnySection(text: string): boolean {
  return Object.values(sectionsFromBrief(text)).some(Boolean);
}

// ─── Refused sections + user constraints (2026-12-29) ───
//
// The Paws Up Austin qualification: "No gallery section and no
// booking section. Do not publish." The deterministic composer
// honoured the refusals, then pack repair topped the plan back up
// with the pack's required gallery ("Happy guests") and booking
// ("Book a visit") sections, and the approval card showed both.
// A refusal is a user constraint, not a missing-section gap: every
// layer that can add a section (composer, pack repair top-up,
// full-love ensure, pack validation, HTML assembly) must consult
// THIS parser, so the refusal means the same thing everywhere.

/** Section kinds a brief can refuse, with the words customers use. */
const REFUSAL_TERMS: Array<{ kind: string; label: string; re: RegExp }> = [
  { kind: "gallery", label: "No gallery section", re: /\b(gallery|photos?|pictures?|happy guests|our work)\b/g },
  { kind: "booking", label: "No booking section", re: /\b(booking|book a visit|book now|book online|appointments?|reservations?|reserve|schedule a visit)\b/g },
  { kind: "services", label: "No services section", re: /\bservices?\b/g },
  { kind: "about", label: "No about section", re: /\babout(?:\s+(?:us|section|page))?\b/g },
  { kind: "hours", label: "No hours section", re: /\b(hours?|opening times?)\b/g },
  { kind: "contact", label: "No contact section", re: /\bcontact\b/g },
  { kind: "faq", label: "No FAQ section", re: /\b(faqs?|questions?)\b/g },
  { kind: "menu", label: "No menu section", re: /\bmenu\b/g },
  { kind: "pricing", label: "No pricing section", re: /\b(prices?|pricing)\b/g },
  { kind: "testimonials", label: "No reviews section", re: /\b(reviews?|testimonials?|ratings?)\b/g },
  { kind: "areas", label: "No service area section", re: /\b(service areas?|areas we serve)\b/g },
  { kind: "form", label: "No form section", re: /\b(forms?)\b/g },
];

const NEGATION_RE = /\b(no|not|never|without|don'?t|do not|doesn'?t|does not|skip|remove|exclude|omit|leave out)\b/g;
/** Words that end a negation's reach: a contrast or a fresh ask. */
const NEGATION_BREAK_RE = /\b(but|however|instead|add|include|including|with|plus|and add)\b/;

/**
 * The section kinds the brief explicitly refuses. A term counts as
 * refused when a negation precedes it in the same sentence with no
 * contrast/fresh-ask word in between ("no gallery, but add booking"
 * refuses only the gallery; "without a gallery, booking or contact
 * form" refuses all three). Booking and form refuse each other —
 * they are the same visitor-facing surface under two kind names.
 */
export function refusedSectionsFromBrief(text: string): Set<string> {
  const refused = new Set<string>();
  if (!text) return refused;
  for (const sentence of text.toLowerCase().split(/[.!?;\n]/)) {
    NEGATION_RE.lastIndex = 0;
    const negations = [...sentence.matchAll(NEGATION_RE)].map((m) => m.index ?? 0);
    if (negations.length === 0) continue;
    for (const term of REFUSAL_TERMS) {
      term.re.lastIndex = 0;
      for (const m of sentence.matchAll(term.re)) {
        const at = m.index ?? 0;
        // "no contact form" refuses the contact form, not every
        // form-shaped section on the page.
        if (term.kind === "form" && /\b(?:contact|booking)\s+$/.test(sentence.slice(0, at))) continue;
        const neg = [...negations].reverse().find((n) => n < at && at - n <= 80);
        if (neg === undefined) continue;
        const between = sentence.slice(neg, at);
        if (NEGATION_BREAK_RE.test(between.replace(/^(?:no|not|never|without|don'?t|do not|doesn'?t|does not|skip|remove|exclude|omit|leave out)\b/, ""))) continue;
        refused.add(term.kind);
      }
    }
  }
  if (refused.has("booking")) refused.add("form");
  if (refused.has("form")) refused.add("booking");
  return refused;
}

/** True when the brief refuses publishing/deploying. */
export function briefRefusesPublish(text: string): boolean {
  if (!text) return false;
  return /\b(?:do not|don'?t|never|no)\s+(?:publish|deploy|go live|put (?:it|this) live)\b/i.test(text) ||
    /\bwithout publishing\b/i.test(text);
}

/**
 * The user's own constraints, in plain words, for the approval
 * card's constraint ledger: refused sections plus do-not-publish.
 * Empty when the brief states none — the ledger then shows only
 * the generic gate rows, never invented constraints.
 */
export function userConstraintsFromBrief(text: string): string[] {
  if (!text) return [];
  const refused = refusedSectionsFromBrief(text);
  const out: string[] = [];
  for (const term of REFUSAL_TERMS) {
    if (term.kind === "form" && refused.has("booking")) continue;
    if (refused.has(term.kind)) out.push(term.label);
  }
  if (briefRefusesPublish(text)) out.push("Do not publish");
  return out;
}

/**
 * Does one plan section fall under a refused kind — by its kind OR
 * by a synonym heading? The pack renames refused sections ("Happy
 * guests" is the gallery, "Book a visit" is booking), so kind-only
 * matching is exactly how the refusal was bypassed.
 */
export function sectionMatchesRefused(
  section: { kind?: unknown; heading?: unknown; title?: unknown },
  refused: ReadonlySet<string>,
): boolean {
  if (refused.size === 0) return false;
  const kind = String(section.kind ?? "").trim().toLowerCase();
  if (kind && refused.has(kind)) return true;
  const heading = String(section.heading ?? section.title ?? "").trim().toLowerCase();
  if (!heading) return false;
  for (const term of REFUSAL_TERMS) {
    if (!refused.has(term.kind)) continue;
    term.re.lastIndex = 0;
    const hit = term.re.test(heading);
    term.re.lastIndex = 0;
    if (hit) return true;
  }
  return false;
}

/**
 * Does a copy string promote a refused surface ("book ahead",
 * "easy booking", "see our gallery")? Pack must-mention facts and
 * template descriptions use this so refused copy is never forced
 * back onto the page by a completeness rule.
 */
export function copyMentionsRefused(text: string, refused: ReadonlySet<string>): boolean {
  if (!text || refused.size === 0) return false;
  const t = text.toLowerCase();
  if ((refused.has("booking") || refused.has("form")) &&
      /\b(book|booking|appointment|reservation|reserve)\b/.test(t)) return true;
  for (const term of REFUSAL_TERMS) {
    if (!refused.has(term.kind)) continue;
    term.re.lastIndex = 0;
    const hit = term.re.test(t);
    term.re.lastIndex = 0;
    if (hit) return true;
  }
  return false;
}

/**
 * Refused-section evidence in GENERATED html: a section whose
 * id/class/heading names a refused kind. The finale judge uses
 * this on the persisted page so a refused section that reached
 * the output by any path (model files.write included) cannot
 * settle as a verified completion.
 */
/**
 * A section's label heading. An h1 is the page/business title
 * (the hero), never a section label: 2026-12-30 staging, a brief
 * for "Paws No Gallery Austin" with "no gallery section" had its
 * hero stripped — and would have been judged a refused gallery —
 * because the business NAME contains the refused word. The page
 * shipped zero photos and failed thin coverage. Only an h2/h3
 * first heading labels a section; attrs/form/slot evidence still
 * applies to h1 sections.
 */
function sectionLabelHeading(inner: string): string {
  const head = inner.match(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/i);
  if (!head || head[1] === "1") return "";
  return head[2].replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

export function refusedSectionsInHtml(html: string, refused: ReadonlySet<string>): string[] {
  if (!html || refused.size === 0) return [];
  const found = new Set<string>();
  const sectionRe = /<section\b([^>]*)>([\s\S]*?)<\/section>/gi;
  let m: RegExpExecArray | null;
  while ((m = sectionRe.exec(html)) !== null) {
    const attrs = m[1].toLowerCase();
    const heading = sectionLabelHeading(m[2]);
    for (const kind of refused) {
      if (new RegExp(`(?:^|[\\s"=_-])${kind}(?:[\\s"=_-]|$)`).test(attrs)) found.add(kind);
    }
    if (heading) {
      for (const term of REFUSAL_TERMS) {
        if (!refused.has(term.kind)) continue;
        term.re.lastIndex = 0;
        const hit = term.re.test(heading);
        term.re.lastIndex = 0;
        if (hit) found.add(term.kind);
      }
    }
    // A form inside a section is the booking/form surface whatever
    // the section calls itself.
    if ((refused.has("booking") || refused.has("form")) && /<form\b/i.test(m[2])) {
      found.add("booking");
    }
  }
  return [...found];
}


/** Template booking-promotion phrases that must not survive a
 *  refused booking section in plan or generated HTML copy. The
 *  2026-12-29 Paws staging page scrubbed the card TITLE ("Easy
 *  booking" -> "easy contact") while its text still said "Request
 *  a time online in under a minute" — promotion under a synonym. */
const BOOKING_COPY_REPLACEMENTS: Array<[RegExp, string]> = [
  [/\brequest a time online in under a minute\b/gi, "get in touch for current availability"],
  [/\buse the (?:booking|request) form\b/gi, "get in touch"],
  [/\bin the (?:booking|request) form below\b/gi, "in the contact section below"],
  [/\bthe (?:booking|request) form below\b/gi, "the contact section below"],
  [/\bshare the details in the (?:booking|request) form\b/gi, "share the details in the contact section"],
  [/\beasy booking\b/gi, "easy contact"],
  [/\bbook a visit\b/gi, "get in touch"],
  [/\bbook online\b/gi, "get in touch"],
  [/\bbook now\b/gi, "get in touch"],
  [/\bbook ahead\b/gi, "plan ahead"],
  [/\bbooking form\b/gi, "contact details"],
  [/\brequest form\b/gi, "contact details"],
  [/\bbook a time\b/gi, "get in touch"],
  [/\brequest (?:a|this) time\b/gi, "get in touch"],
  [/\bschedule (?:a|your) (?:visit|appointment)\b/gi, "get in touch"],
  [/\bby appointment\s*[—–-]\s*get in touch for current availability\b/gi, "get in touch for current hours and availability"],
  [/\bby appointment\b/gi, "contact for current hours"],
  [/\bappointments?\b/gi, "visits"],
  [/\breservations?\b/gi, "requests"],
  [/\breserve\b/gi, "request"],
];

export function scrubRefusedBookingCopy(value: unknown, refused: ReadonlySet<string>): unknown {
  if (!refused.has("booking") && !refused.has("form")) return value;
  if (typeof value === "string") {
    let out = value;
    for (const [re, replacement] of BOOKING_COPY_REPLACEMENTS) out = out.replace(re, replacement);
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => scrubRefusedBookingCopy(v, refused));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubRefusedBookingCopy(v, refused);
    }
    return out;
  }
  return value;
}

interface SectionSpan { start: number; innerStart: number; end: number; attrs: string; depth: number }

function sectionSpans(html: string): SectionSpan[] {
  const spans: SectionSpan[] = [];
  const stack: Array<{ start: number; innerStart: number; attrs: string; depth: number }> = [];
  for (const m of html.matchAll(/<section\b([^>]*)>|<\/section\s*>/gi)) {
    const at = m.index ?? 0;
    if (m[0].startsWith("</")) {
      const open = stack.pop();
      if (open) spans.push({ ...open, end: at + m[0].length });
    } else if (!m[0].endsWith("/>")) {
      stack.push({ start: at, innerStart: at + m[0].length, attrs: m[1] ?? "", depth: stack.length });
    }
  }
  return spans.sort((a, b) => a.start - b.start || b.end - a.end);
}

function spanMatchesRefused(html: string, span: SectionSpan, refused: ReadonlySet<string>): boolean {
  const attrs = span.attrs.toLowerCase();
  for (const kind of refused) {
    if (new RegExp(`(?:^|[\\s"=_-])${kind}(?:[\\s"=_-]|$)`).test(attrs)) return true;
  }
  const inner = html.slice(span.innerStart, span.end);
  // Heading of THIS section: before any nested section starts.
  const ownInner = inner.split(/<section\b/i)[0];
  const heading = sectionLabelHeading(ownInner);
  if (heading) {
    for (const term of REFUSAL_TERMS) {
      if (!refused.has(term.kind)) continue;
      term.re.lastIndex = 0;
      const hit = term.re.test(heading);
      term.re.lastIndex = 0;
      if (hit) return true;
    }
  }
  if ((refused.has("booking") || refused.has("form")) && /<form\b/i.test(inner)) return true;
  if (refused.has("gallery") && /data-litt-slot\s*=\s*["']gallery["']/i.test(inner)) return true;
  return false;
}

/**
 * Generation repair for refused sections in HTML (2026-12-29 Paws
 * staging): plan/repair/compose honoured "no gallery, no booking",
 * then the enrichment real-photo floor appended its own
 * `<section class="litt-gallery">` because the page was short of
 * photos, and the verifier failed a page generation itself had
 * dirtied. This strip is the repair every HTML-mutating layer
 * runs: refused sections (by attrs, synonym heading, contained
 * form, or gallery slots), standalone refused forms, and nav
 * anchors to removed ids come out; booking-promotion copy is
 * scrubbed. The verifier stays the judge behind it.
 */
export function stripRefusedSectionsFromHtml(html: string, refused: ReadonlySet<string>): string {
  if (!html || refused.size === 0) return html;
  const spans = sectionSpans(html).filter((span) => spanMatchesRefused(html, span, refused));
  // Outermost refused spans only — removing a parent removes children.
  const outermost = spans.filter(
    (span) => !spans.some((other) => other !== span && other.start <= span.start && other.end >= span.end),
  );
  const removedIds = new Set<string>();
  let out = html;
  for (const span of [...outermost].reverse()) {
    const id = span.attrs.match(/\bid\s*=\s*["']([^"']+)["']/i)?.[1];
    if (id) removedIds.add(id);
    out = out.slice(0, span.start) + out.slice(span.end);
  }
  if (refused.has("booking") || refused.has("form")) {
    out = out.replace(/<form\b[\s\S]*?<\/form\s*>/gi, "");
    out = out.replace(/(href\s*=\s*["'])#(?:booking|book|form)(["'])/gi, "$1#contact$2");
  }
  if (refused.has("gallery")) {
    out = out.replace(/<img\b[^>]*data-litt-slot\s*=\s*["']gallery["'][^>]*>/gi, "");
  }
  for (const id of removedIds) {
    const esc = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`<li\\b[^>]*>\\s*<a\\b[^>]*href\\s*=\\s*["']#${esc}["'][^>]*>[\\s\\S]*?<\\/a>\\s*<\\/li>`, "gi"), "");
    out = out.replace(new RegExp(`<a\\b[^>]*href\\s*=\\s*["']#${esc}["'][^>]*>[\\s\\S]*?<\\/a>`, "gi"), "");
  }
  return scrubRefusedBookingCopy(out, refused) as string;
}

// ─── Finale judge: the brief's gallery vs the persisted page ────
//
// Run 9 (2026-12-20, live 8e37ee0b): the brief explicitly asked
// for a gallery and photos, the authored page carried NO gallery
// section and exactly one photo, and the build still closed with
// an unqualified "Done" — nothing in the finale ever compared the
// brief's requested sections against the persisted page (the
// services judge, brief-services.ts, covers services only). This
// is that comparison for the gallery, in the same shape: judge
// the PERSISTED page, name the gap in the closing, and let the
// run's build_result carry the failure. It mutates nothing — the
// enrichment floor (site-enrich) is what creates and fills the
// gallery during the run; this judge is the honesty layer behind
// it, so a floor that placed nothing can no longer close quietly.
//
// Run 10 (2026-12-21, live 903f6b5c): the judge shipped with a
// PAGE-WIDE photo count, so run 10's page — gallery holding 2
// verified photos, 1 hero elsewhere, 3 page-wide — PASSED, and
// the build closed unqualified over a gallery below the minimum
// the brief asked for. The count is now scoped to the gallery
// section itself, which is what the note text always claimed
// ("photos placed ON IT").
//
// Run 11 (2026-12-21, Larry's approved package): the floor now
// tops the gallery itself up to this same minimum during the
// run (site-enrich), so the judge and the floor measure the
// gallery by ONE standard and share ONE section identification
// (isGallerySection below). The floor's page-wide minimum is
// unchanged as a page-wide measure; the gallery minimum is this
// module's, and both layers now honour it.

/** The photo minimum the brief's gallery itself must carry —
 *  the same count as the enrichment floor's MIN_REAL_PHOTOS,
 *  but scoped to the gallery section: the floor's page-wide
 *  minimum measures the PAGE, while the brief asked for a
 *  GALLERY, so this judge measures the gallery — and since
 *  run 11 the floor tops the gallery up to this same count,
 *  so the two layers can no longer disagree about what the
 *  gallery holds. Run 10 (2026-12-21, live 903f6b5c) proved
 *  the two are not the same measurement: a page with 2 photos
 *  in its gallery and 1 hero elsewhere met every page-wide
 *  count in the pipeline while the gallery the brief asked
 *  for sat below the minimum. */
export const BRIEF_GALLERY_MIN_PHOTOS = 3;

const GALLERY_COUNT_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};

/**
 * The gallery photo count the brief explicitly asks for
 * (2026-12-30 staging: "a photo gallery section with at least
 * four photos" shipped a 3-photo gallery and an unqualified
 * "Done" — nothing in generation, enrichment, or the finale
 * judge read the requested count, so the 3-photo floor minimum
 * silently overruled the customer's own number). A count counts
 * only when it is tied to the gallery/photos in the same
 * sentence ("gallery with at least four photos", "four photos
 * in the gallery", "a 6-photo gallery"). Delta phrasing ("add
 * two more photos to the gallery") is an edit increment, not a
 * gallery total, and a refused gallery asks for no photos at
 * all. Null when the brief names no count — every caller then
 * keeps the BRIEF_GALLERY_MIN_PHOTOS floor exactly as before.
 */
export function requestedGalleryPhotoCount(text: string): number | null {
  if (!text) return null;
  if (refusedSectionsFromBrief(text).has("gallery")) return null;
  const num = String.raw`(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)`;
  const patterns = [
    // "gallery ... (at least) four photos" / "gallery of 6"
    new RegExp(String.raw`\bgallery\b[^.!?;]{0,60}?\b(?:at least\s+|minimum(?:\s+of)?\s+|min\.?\s+)?${num}\s*(?:photos?|pictures?|images?)\b`, "i"),
    new RegExp(String.raw`\bgallery\s+(?:of|with|containing|holding|showing)\s+(?:at least\s+)?${num}\b`, "i"),
    // "four photos in/for the gallery"
    new RegExp(String.raw`\b(?:at least\s+|minimum(?:\s+of)?\s+|min\.?\s+)?${num}\s+(?:photos?|pictures?|images?)\b[^.!?;]{0,40}?\bgallery\b`, "i"),
    // "a 6-photo gallery" / "six picture gallery"
    new RegExp(String.raw`\b${num}[-\s](?:photos?|pictures?|images?)[-\s]gallery\b`, "i"),
  ];
  let best: number | null = null;
  for (const sentence of text.toLowerCase().split(/[.!?\n]/)) {
    // Delta edits name an increment, never the gallery's total.
    if (/\b(?:more|additional|extra)\s+(?:photos?|pictures?|images?)\b/.test(sentence)) continue;
    for (const re of patterns) {
      const m = sentence.match(re);
      if (!m) continue;
      const raw = m[1];
      const n = /^\d+$/.test(raw) ? Number(raw) : GALLERY_COUNT_WORDS[raw];
      if (n >= 1 && n <= 12 && (best === null || n > best)) best = n;
    }
  }
  return best;
}

export interface BriefGalleryInspection {
  /** A gallery section exists on the page (class/id naming it, or
   *  a gallery heading — the enrichment pass's own test). */
  hasGallerySection: boolean;
  /** Distinct local raster photos INSIDE the gallery section(s)
   *  that resolve to real workspace files — the floor's existence
   *  standard, scoped to the gallery the brief asked for. Photos
   *  elsewhere on the page (hero, services) do not count: run
   *  10's page-wide count let a hero photo carry a short gallery
   *  to a pass. */
  distinctPhotos: number;
  /** The photo minimum this inspection judged against — the
   *  floor minimum, or the brief's own requested count when the
   *  brief asked for more (requestedGalleryPhotoCount). */
  minimum: number;
  /** The brief's gallery is on the page at the photo minimum. */
  passed: boolean;
}

/**
 * The ONE gallery-section identification, shared by this judge
 * and the enrichment floor (site-enrich/enrich.ts imports it):
 * a <section> is a gallery when its class or id names it, or its
 * first heading is a gallery heading. Run 11 (2026-12-21): the
 * floor and the judge previously carried divergent copies of
 * this test (the floor tested class and id together, this judge
 * class-or-id), so a section one side filled the other side
 * could fail to see. There is now exactly one definition: the
 * section the floor tops up is the section the judge counts.
 */
export function isGallerySection(attrs: string, inner: string): boolean {
  const cls = attrs.match(/\bclass\s*=\s*["']([^"']*)["']/i)?.[1] ?? "";
  const id = attrs.match(/\bid\s*=\s*["']([^"']*)["']/i)?.[1] ?? "";
  if (
    /(?:^|[\s_-])gallery(?:[\s_-]|$)/i.test(cls) ||
    /(?:^|[\s_-])gallery(?:[\s_-]|$)/i.test(id)
  ) {
    return true;
  }
  const head = inner.match(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i);
  const heading = head
    ? head[1].replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().toLowerCase()
    : "";
  return /^(our\s+)?(photo\s+)?gallery$/.test(heading);
}

/** The inner HTML of every gallery section on the page — the
 *  scope the photo count is taken over. */
function gallerySectionInners(html: string): string[] {
  const inners: string[] = [];
  const sectionRe = /<section\b([^>]*)>([\s\S]*?)<\/section>/gi;
  let m: RegExpExecArray | null;
  while ((m = sectionRe.exec(html)) !== null) {
    if (isGallerySection(m[1], m[2])) inners.push(m[2]);
  }
  return inners;
}

function gallerySectionExists(html: string): boolean {
  return gallerySectionInners(html).length > 0;
}

/**
 * Judge the persisted page against the brief's gallery request.
 * `fileSet` is the workspace's file inventory and `pageDir` the
 * page's own directory ("" at the root): a photo counts only when
 * its reference resolves to a real file, the same existence
 * standard the enrichment floor counts by.
 */
export function inspectBriefGallery(
  html: string,
  fileSet: ReadonlySet<string>,
  pageDir = "",
  minPhotos: number = BRIEF_GALLERY_MIN_PHOTOS,
): BriefGalleryInspection {
  const minimum = Math.max(BRIEF_GALLERY_MIN_PHOTOS, Math.floor(minPhotos) || 0);
  const inners = gallerySectionInners(html);
  const seen = new Set<string>();
  // Run 10 correction: the count is taken over the gallery
  // section(s) only. The run-9 judge counted every resolving
  // <img> on the page, so a hero photo outside the gallery
  // counted toward the gallery's minimum — run 10's gallery
  // held 2 photos, the page held 3, and the judge passed a
  // gallery the brief's own standard calls short.
  for (const inner of inners) {
    for (const m of inner.matchAll(/<img\b[^>]*?\bsrc\s*=\s*["']([^"']*)["']/gi)) {
      const src = m[1].trim();
      if (!src || /^(https?:|data:|blob:)/i.test(src) || /placeholder/i.test(src)) continue;
      const rel = src.replace(/^\.\//, "").replace(/^\//, "").split(/[?#]/)[0];
      if (!rel || /\.svg$/i.test(rel)) continue;
      const resolved = pageDir ? `${pageDir}/${rel}` : rel;
      if (fileSet.has(resolved) || fileSet.has(rel) || fileSet.has(`public/${rel}`)) {
        seen.add(resolved);
      }
    }
  }
  const hasGallerySection = inners.length > 0;
  return {
    hasGallerySection,
    distinctPhotos: seen.size,
    minimum,
    passed: hasGallerySection && seen.size >= minimum,
  };
}

/**
 * The loop-verified closing note for the gallery check. A missing
 * section and a short photo count are NAMED as gaps — the run
 * must not close with an unqualified success over either — and a
 * satisfied gallery is reported as verified on the re-read page,
 * exactly like the services judge's note.
 */
export function briefGalleryNote(inspection: BriefGalleryInspection): string {
  if (!inspection.hasGallerySection) {
    return (
      `Gallery check: your brief asked for a gallery, but the saved page has no gallery section — ` +
      `that part of the brief did not make it onto the page, and it is named here rather than passed over.`
    );
  }
  if (inspection.distinctPhotos < inspection.minimum) {
    return (
      `Gallery check: your brief asked for a gallery, and one is on the saved page — but only ` +
      `${inspection.distinctPhotos} verified photo(s) could be placed on it, short of the ` +
      `${inspection.minimum} photos it should carry. The gap is stated, not passed over.`
    );
  }
  return (
    `Gallery check: the gallery your brief asked for is on the saved page with ` +
    `${inspection.distinctPhotos} photos — verified by re-reading the saved page.`
  );
}
