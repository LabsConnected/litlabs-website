/**
 * fabrication-guard — pre-publish honesty check.
 *
 * Starter templates used to ship fabricated social proof (invented
 * testimonials, a fake client logo cloud, invented pricing) and LiTT
 * marketing copy as default page content. The templates now ship empty
 * slots instead, but sites built from the OLD templates may still carry
 * the fabricated text. This module detects that unedited content so the
 * publish pipeline can block it with a clear, non-technical message
 * naming the section to fix.
 *
 * FR-074 (2026-12-05): the guard's fingerprints originally covered only
 * the old templates' exact text. Free-hand generation invents FRESH
 * facts the fingerprints never see — star ratings, review counts,
 * years-in-business claims, brand-new testimonial names — so the guard
 * now also detects those claim PATTERNS (classes 7–9 below), and the
 * generation prompts carry the matching no-invention instruction
 * (NO_INVENTED_FACTS_PROMPT, same module so the two never drift).
 * Traceability: the claim classes (7–9) accept `providedFacts` —
 * the business facts the user actually supplied (their business
 * profile: description, name, location, contact details, services).
 * A claim whose key token (the rating number, the review count, the
 * years/founding year, the testimonial name) appears in those facts
 * is traceable to the user and passes; a claim with no trace is
 * flagged with a message telling the user to swap in their real
 * figures or take the claim out — the same replace-or-remove
 * discipline as the testimonial-name fingerprint class. Callers that
 * cannot supply facts get the strict behaviour (every claim pattern
 * flags). The prompt side remains the primary prevention; generic
 * invented statistics (counts with no rating/review anchor) stay
 * prompt-side only, because no pattern separates them from copy.
 *
 * Pure: no I/O, no app imports. Safe to use on server or client.
 */

/**
 * The no-invention instruction for free-hand site generation, shared
 * by every generation prompt path (the Studio agent loop — cloud and
 * local lanes, build and edit — and the deterministic codegen lane).
 * Missing facts are OMITTED, never invented and never printed as a
 * bracketed placeholder: since the Run 13 follow-up (2026-12-22) the
 * build-settlement check (class 13 below) fails a stored page that
 * carries placeholder markers, so the prompt and the check teach the
 * same rule. The one surviving bracket is "[Your price]" for an
 * unpriced menu/service item (see class 13's scoped exception).
 */
import {
  daySetFromText,
  extractTimesInText,
  parseBusinessHours,
  scheduleHasExactRange,
} from "../business-hours";

export const NO_INVENTED_FACTS_PROMPT =
  "## Business facts — never invent\n" +
  "Use ONLY facts the user actually provided — in this conversation, the project brief, or the existing project files. " +
  "Never invent business facts: no made-up phone numbers, street addresses, email addresses, opening hours, prices, " +
  "star ratings, review counts, testimonials or customer names/quotes, years in business, founding years, or statistics. " +
  "When an essential detail (phone, email, address, opening hours) was not provided, leave it out entirely — " +
  "never a plausible-looking invented value, and never a bracketed placeholder like [Your phone number] or [Your opening hours]: " +
  "placeholder text printed on the page fails the build's honesty check (Run 13 follow-up, 2026-12-22). " +
  "For opening hours, the honest form is a by-appointment line with no days or times the user did not provide. " +
  "Every menu or service item price the user did not provide is [Your price] — never an example dollar amount. " +
  "Never state a closed day or an opening time the user did not provide. " +
  "Illustrative item names are allowed only under a heading that says they are examples to replace. " +
  "Leave testimonials, star ratings, review counts and years-in-business claims out entirely unless the user provided them.";

export interface FabricationCheckFile {
  path: string;
  content: string;
}

export interface FabricationViolation {
  /** Human section label, e.g. "Testimonials" — names what the user must fix. */
  section: string;
  /** Non-technical, user-facing message naming the section to fix. */
  message: string;
  /** File the fabricated text was found in. */
  file: string;
  /** Short excerpt of the matched text (<= 140 chars). */
  matched: string;
}

export interface FabricationCheckResult {
  ok: boolean;
  violations: FabricationViolation[];
}

/**
 * Text-bearing extensions we scan. Binaries (images, fonts, zips) are
 * skipped so minified data can't trip the guard.
 */
const SCANNABLE_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".js",
  ".css",
  ".xml",
  ".svg",
  ".rss",
  ".webmanifest",
]);

function isScannable(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return false;
  return SCANNABLE_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

/**
 * Fingerprints of the pre-purge starter templates. Kept here even though
 * the templates themselves no longer ship this content — they are what
 * lets us detect sites built from the old defaults.
 */
const FABRICATED_TESTIMONIAL_NAMES = ["Sarah Chen", "Marcus Reid", "Aisha Patel"];

/** { section, phrase } pairs: LiTT-marketing / placeholder copy shipped as defaults. */
const FABRICATED_COPY: { section: string; phrase: string }[] = [
  { section: "Hero section", phrase: "Build Something Amazing" },
  { section: "Hero section", phrase: "Your vision, powered by LiTTree" },
  { section: "Hero section", phrase: "Launch Faster with LiTT" },
  {
    section: "Hero section",
    phrase: "The AI-native builder that turns ideas into production-ready apps.",
  },
  { section: "Call to action", phrase: "Ready to Build Something Great?" },
  { section: "Call to action", phrase: "Join thousands of builders using LiTTree" },
];

const FAKE_LOGO_HEADING = "Trusted by teams at";
const FAKE_LOGO_NAMES = ["Acme", "Globex", "Initech", "Umbrella", "Hooli"];

const FAKE_PRICING_PLAN_NAMES = ["Starter", "Pro", "Enterprise"];
const FAKE_PRICING_PRICES = ["$0", "$29", "$99"];
const FAKE_PRICING_DESCRIPTIONS = [
  "Perfect for trying out",
  "For growing projects",
  "Unlimited everything",
];

function countMatches(haystack: string, needles: string[]): number {
  return needles.filter((n) => haystack.includes(n.toLowerCase())).length;
}

/**
 * Round 23 R8: a placeholder or fingerprint phrase a visitor
 * reads as one phrase is one phrase to the guard — the
 * separator between its words may be whitespace or a tag
 * ("Sample<br>review", "Sarah<br>Chen"). Detection surfaces
 * are unchanged; only the word separator widens.
 */
const PHRASE_SEP = String.raw`(?:\s|<[^>]*>)+`;
function phrasePattern(phrase: string): RegExp {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(escaped.replace(/ /g, PHRASE_SEP), "i");
}
function phraseMatch(content: string, phrase: string): RegExpMatchArray | null {
  return content.match(phrasePattern(phrase));
}

/** Short excerpt around the first occurrence of `needle` in `content`. */
/**
 * The visible-text projection of a markup file: every tag collapses
 * to a single whitespace character, so text split across sibling
 * elements ("<span>Monday – Friday</span><span>9 AM – 5 PM</span>")
 * reads as the continuous phrase a visitor sees. Detection that
 * depends on phrase ADJACENCY (opening-hours claims) must run on
 * this projection — on raw markup the tags sit between the words
 * and the phrase never matches (run 6, 2026-12-20: invented hours
 * shipped as real facts while bare-token prices were caught).
 * Shared with the placeholder settlement, whose locator runs the
 * same patterns over an index-mapped form of this projection so
 * detection and substitution can never drift apart.
 *
 * Round 22: the collapsed character keeps the boundary's strength.
 * Inline markup and list/table-row markup collapse to a space (one
 * phrase, one list); block markup collapses to a line break;
 * heading and sectioning markup collapses to a form feed, a
 * section break. Phrase adjacency is unchanged — every claim
 * pattern reads \s across all three — but statement context can
 * now tell a shop-hours section after a class row from the next
 * row of the class list (PR #1362 round 22, claim 1).
 */
const SECTION_BREAK_TAGS = new Set([
  "h1", "h2", "h3", "h4", "h5", "h6",
  "section", "article", "aside", "header", "footer", "main", "nav",
  "hr", "ul", "ol", "dl", "table",
]);
const LINE_BREAK_TAGS = new Set([
  "p", "div", "blockquote", "figure", "figcaption", "form",
  "fieldset", "address", "pre", "details", "summary", "caption",
  "thead", "tbody", "tfoot", "br", "title", "head", "body", "html",
]);

/** The single whitespace character one tag collapses to in the
 *  visible-text projection (see above). Shared with the
 *  placeholder settlement's index-mapped projection. */
export function projectionBoundaryForTag(tag: string): string {
  const name = tag.match(/^<\/?([a-zA-Z][\w-]*)/)?.[1]?.toLowerCase();
  if (name !== undefined && SECTION_BREAK_TAGS.has(name)) return "\f";
  if (name !== undefined && LINE_BREAK_TAGS.has(name)) return "\n";
  return " ";
}

export function visibleTextProjection(content: string): string {
  return content.replace(/<!--[\s\S]*?-->|<[^>]*>/g, (tag) =>
    tag.startsWith("<!--") ? " " : projectionBoundaryForTag(tag),
  );
}

function excerpt(content: string, needle: string, radius = 40): string {
  const idx = content.toLowerCase().indexOf(needle.toLowerCase());
  if (idx < 0) return needle.slice(0, 140);
  const start = Math.max(0, idx - radius);
  const end = Math.min(content.length, idx + needle.length + radius);
  const raw = (start > 0 ? "…" : "") + content.slice(start, end) + (end < content.length ? "…" : "");
  return raw.length > 140 ? raw.slice(0, 137) + "…" : raw;
}

/**
 * Scan published files for unedited fabricated-proof sections.
 *
 * Returns `{ ok: true }` when nothing fabricated is found, otherwise one
 * violation per offending section per file, each with a non-technical
 * message naming the section to fix.
 */
export function validateNoFabricatedContent(input: {
  files: FabricationCheckFile[];
  /**
   * Facts the user actually provided (business profile text). Used
   * ONLY by the FR-074 claim classes (ratings, years, testimonials):
   * a claim whose key token appears here is traceable and passes.
   * The fingerprint classes (1–6) ignore it — template fingerprints
   * and definitionally-fake placeholders are never "provided facts".
   */
  providedFacts?: string;
  /** FR-093: at publish, unresolved [Your ...] placeholders block. At
   *  build settlement they are the CORRECT honest outcome, so the
   *  settlement check leaves this off. */
  flagUnresolvedPlaceholders?: boolean;
  /** Run 13 follow-up (2026-12-22): placeholder MARKERS that arrive
   *  already printed on the page — a "Sample review" testimonial, a
   *  "[Your opening hours]" bracket, a "replace this with…" note —
   *  fail the check. This is a different fact from the settlement's
   *  own substitutions above: the settlement writes a bracket where
   *  an INVENTED fact stood and clears its own write in the same
   *  run; a marker that was already on the page when the check read
   *  it means the composer (or a template, or an earlier state of
   *  the page) shipped placeholder text as page content. An absent
   *  section is honest; a printed placeholder is not (Run 13
   *  shipped two sample testimonials and "[Your opening hours]"
   *  while this check passed the page). The build-settlement
   *  adapter (checkFabricatedContent) turns this on; the publish
   *  gate keeps its own FR-093 class for brackets. One scoped
   *  exception: "[Your price]" is never flagged here — the
   *  brief-services judge deliberately writes exactly that marker
   *  onto a brief-named service whose price the owner has not set
   *  (the service is brief-true; only the price is pending), and
   *  flagging it would deadlock the two judges on every such page.
   *  Publish still blocks it via the FR-093 class. */
  flagPlaceholderContent?: boolean;
}): FabricationCheckResult {
  const violations: FabricationViolation[] = [];
  const seen = new Set<string>();
  const facts = (input.providedFacts ?? "").toLowerCase();
  /** Is this claim token traceable to the user-provided facts? */
  const traceable = (token: string): boolean =>
    token.length > 0 && facts.includes(token.toLowerCase());

  const add = (section: string, message: string, file: string, matched: string) => {
    const key = `${section}::${file}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push({ section, message, file, matched });
  };

  for (const file of input.files ?? []) {
    if (!file || !isScannable(file.path)) continue;
    const content = file.content ?? "";
    if (!content) continue;
    const haystack = content.toLowerCase();

    // 1. Invented testimonial names.
    for (const name of FABRICATED_TESTIMONIAL_NAMES) {
      const nameMatch = phraseMatch(content, name);
      if (nameMatch) {
        add(
          "Testimonials",
          `Your Testimonials section still shows the template's example review ("${name}"). ` +
            `Replace it with a real review from one of your own customers before publishing.`,
          file.path,
          excerpt(content, nameMatch[0]),
        );
      }
    }

    // 2. LiTT-marketing / placeholder hero & CTA copy.
    for (const { section, phrase } of FABRICATED_COPY) {
      const phraseHit = phraseMatch(content, phrase);
      if (phraseHit) {
        add(
          section,
          `Your ${section} still says "${phrase}". ` +
            `Write your own words about your business before publishing.`,
          file.path,
          excerpt(content, phraseHit[0]),
        );
      }
    }

    // 3. Fake logo cloud: the "trusted by" heading plus at least two of the
    //    fake company names, or at least four of the names together.
    const logoHits = countMatches(haystack, FAKE_LOGO_NAMES);
    const logoHeadingMatch = phraseMatch(content, FAKE_LOGO_HEADING);
    const hasLogoHeading = logoHeadingMatch !== null;
    if ((hasLogoHeading && logoHits >= 2) || logoHits >= 4) {
      add(
        "Logo cloud",
        `Your logo cloud still lists the template's example companies (${FAKE_LOGO_NAMES.slice(0, 3).join(", ")}, …). ` +
          `Replace them with businesses you actually work with before publishing.`,
        file.path,
        excerpt(content, logoHeadingMatch?.[0] ?? FAKE_LOGO_NAMES.find((n) => haystack.includes(n.toLowerCase())) ?? ""),
      );
    }

    // 4. Invented pricing table: all three plan names with at least two of
    //    the fake prices, or at least two of the fake plan descriptions.
    const planNameHits = countMatches(haystack, FAKE_PRICING_PLAN_NAMES);
    const priceHits = countMatches(haystack, FAKE_PRICING_PRICES);
    const descHits = FAKE_PRICING_DESCRIPTIONS.filter(
      (d) => phraseMatch(content, d) !== null,
    ).length;
    if ((planNameHits === FAKE_PRICING_PLAN_NAMES.length && priceHits >= 2) || descHits >= 2) {
      add(
        "Pricing",
        `Your pricing section still shows the template's example plans and prices ($0/$29/$99). ` +
          `Set your own plan names and prices before publishing.`,
        file.path,
        excerpt(content, FAKE_PRICING_DESCRIPTIONS.map((d) => phraseMatch(content, d)?.[0]).find((m) => m !== undefined) ?? "$29"),
      );
    }
  
    // 4b. Runs 17/18: a page claiming prices are listed/shown while
    //     no price amount appears anywhere is a false pricing claim
    //     (deterministic FAQ shipped "Prices are listed with each
    //     service" over a page with zero prices, and this guard
    //     passed it). Claim + no currency amount = fabricated.
    // Visible text only: inline formatting must not hide the claim,
    // and a hidden comment price must not satisfy it.
    const pricingVisibleText = visibleTextProjection(content);
    const pricesListedClaim = pricingVisibleText.match(
      /\bprices?\s+(?:are\s+)?(?:listed|shown|displayed)\b|\bsee\s+(?:our\s+)?pricing\s+(?:above|below|section)\b/i,
    );
    // \s* not \s?: split-span prices ("<span>$</span><span>45</span>")
    // project to "$  45" — two boundary spaces between sign and amount.
    const hasPriceAmount = /\$\s*\d|\b\d+(?:\.\d{2})?\s*(?:dollars|usd)\b/i.test(pricingVisibleText);
    if (pricesListedClaim && !hasPriceAmount) {
      add(
        "Pricing",
        `Your site says prices are listed, but no prices appear on the page. ` +
          `Add real prices, or change the wording to ask for a quote.`,
        file.path,
        excerpt(pricingVisibleText, pricesListedClaim[0]),
      );
    }

    // 5. Placeholder contact details and filler text. Detection runs
    //    on the VISIBLE text: placeholder ATTRIBUTES are form hints
    //    (the section blocks legitimately ship placeholder="you@example.com"
    //    as an input hint), not published contact details — blanking
    //    attribute values first keeps those from false-flagging while
    //    visible example emails/phones/addresses are still caught.
    const visibleContent = content
      .replace(/placeholder\s*=\s*"[^"]*"/gi, 'placeholder=""')
      .replace(/placeholder\s*=\s*'[^']*'/gi, "placeholder=''");

    //    A generated site
    //    shipped with a made-up street address, a 555 phone number and
    //    an example email presented as the business's real contact
    //    details (Harbor City Cycles, staging 2026-12-05). These are
    //    deterministic patterns, checked with plain regexes — no model
    //    judgement involved.
    //
    //    Phone carve-out: 555 numbers in the 0100–0199 block are the
    //    officially fictional-safe range and real content in this
    //    codebase's own test corpus uses them as stand-ins, so they are
    //    NOT flagged; any other 555 line number (555-1234 and friends)
    //    is a placeholder that must not ship as a real phone number.
    // Round 14: EVERY 555 number is checked — a fictional-safe
    // first number (0100–0199) must not shield a placeholder
    // second one.
    const phoneMatch = [...visibleContent.matchAll(/\b\d{3}\D{0,2}555[-.\s](\d{4})\b/g)].find(
      (m) => {
        const line = parseInt(m[1], 10);
        return !(line >= 100 && line <= 199);
      },
    );
    if (phoneMatch) {
      add(
          "Contact details",
          `Your Contact details section still shows a made-up phone number (${phoneMatch[0].trim()}). ` +
            `Replace it with your real business phone number before publishing.`,
          file.path,
        excerpt(visibleContent, phoneMatch[0]),
      );
    }

    const emailMatch = visibleContent.match(/[\w.+-]+@(?:example\.(?:com|org|net)|yourdomain\.com)\b/i);
    if (emailMatch) {
      add(
        "Contact details",
        `Your Contact details section still shows an example email address (${emailMatch[0]}). ` +
          `Replace it with a real email address customers can reach you at before publishing.`,
        file.path,
        excerpt(visibleContent, emailMatch[0]),
      );
    }

    const addressMatch = visibleContent.match(/\b1234?\s+(?:main|oak|elm|maple|anywhere|example)\b/i);
    if (addressMatch) {
      add(
        "Contact details",
        `Your Contact details section still shows a made-up street address ("${addressMatch[0]}…"). ` +
          `Use your real business address, or remove the address before publishing.`,
        file.path,
        excerpt(visibleContent, addressMatch[0]),
      );
    }

    // 6. Filler / placeholder copy left in visible text.
    const fillerMatch =
      visibleContent.match(new RegExp(String.raw`lorem` + PHRASE_SEP + String.raw`ipsum`, "i")) ??
      visibleContent.match(new RegExp(String.raw`\b(?:placeholder|sample|dummy)` + PHRASE_SEP + String.raw`text\b`, "i")) ??
      visibleContent.match(new RegExp(String.raw`\btext` + PHRASE_SEP + String.raw`goes` + PHRASE_SEP + String.raw`here\b`, "i"));
    if (fillerMatch) {
      add(
        "Placeholder text",
        `Your site still contains filler text ("${fillerMatch[0]}"). ` +
          `Write the real words for that spot before publishing.`,
        file.path,
        excerpt(visibleContent, fillerMatch[0]),
      );
    }

    // 7. Invented social proof: star ratings and review counts
    //    (FR-074). Patterns are anchored to rating CONTEXT — a bare
    //    decimal ("4.9" as a price or version) never matches; the
    //    number must sit next to stars, a "/5", or the word "reviews".
    //    A generated roofing site shipped "4.9 ★ / 300+ reviews" that
    //    no customer ever gave it (staging, 2026-12-05).
    // Round 14: EVERY rating claim is checked, in page order —
    // the old ?? chain evaluated only the first matched pattern's
    // first occurrence, so a traceable rating shielded an
    // invented second one.
    const ratingMatch = [
      /\b[0-5]\.\d\s*(?:\/\s*5\b|out of\s+5\b|stars?\b)/gi,
      /\b[1-5](?:\.\d)?\s*[-–]\s*star\b/gi,
      /\brating\s*(?:of|:)?\s*[0-5]\.\d\b/gi,
      /\brated\s+(?:at\s+)?[0-5]\.\d\b/gi,
      /(?:★|☆)\s*[0-5]\.\d/g,
      /\b[0-5]\.\d\s*(?:★|☆)/g,
      /★{3,}/g,
    ]
      .flatMap((re) => [...visibleContent.matchAll(re)])
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .find((m) => !ratingIsTraceable(m[0], facts, traceable));
    if (ratingMatch) {
      add(
        "Ratings and reviews",
        `Your site shows a customer rating ("${ratingMatch[0].trim()}") that did not come from your real reviews. ` +
          `Replace it with your actual rating, or take the rating out before publishing.`,
        file.path,
        excerpt(visibleContent, ratingMatch[0]),
      );
    }

    // Round 14: every review-count claim is checked — a
    // traceable first count must not shield an invented second.
    const reviewCountMatch = [
      ...visibleContent.matchAll(
        /\b\d[\d,]*\+?\s+(?:verified\s+|customer\s+|google\s+)?reviews?\b/gi,
      ),
    ].find((m) => {
      const countToken = m[0].match(/\d[\d,]*/)?.[0] ?? "";
      return !(traceable(countToken) || traceable(countToken.replace(/,/g, "")));
    });
    if (reviewCountMatch) {
      add(
          "Ratings and reviews",
          `Your site claims "${reviewCountMatch[0].trim()}" — a review count that did not come from your real reviews. ` +
            `Replace it with your actual count, or take it out before publishing.`,
          file.path,
        excerpt(visibleContent, reviewCountMatch[0]),
      );
    }

    // 8. Invented experience claims: years in business / serving /
    //    founding year (FR-074). Anchored to claim phrasing — a bare
    //    duration ("10-year warranty") never matches.
    // Round 14: EVERY experience claim is checked, in page
    // order — a traceable first claim must not shield an
    // invented founding year behind it.
    const yearsMatch = [
      /\b(?:over\s+|more than\s+)?\d{1,3}\+?\s+years?\s+(?:in business|of experience|of service|serving|in the (?:business|trade|industry))\b/gi,
      /\bserving\s+[^<.]{0,50}?\bfor\s+(?:over\s+|more than\s+)?\d{1,3}\+?\s+years?\b/gi,
      new RegExp(FOUNDING_YEAR_CLAIM_PATTERN, "gi"),
    ]
      .flatMap((re) => [...visibleContent.matchAll(re)])
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .find((m) => !yearsClaimIsTraceable(m[0], traceable));
    if (yearsMatch) {
      add(
        "Experience claims",
        `Your site claims "${yearsMatch[0].trim()}" — a track record that was not provided for your business. ` +
          `Replace it with your real history, or take the claim out before publishing.`,
        file.path,
        excerpt(visibleContent, yearsMatch[0]),
      );
    }

    // 9. Freshly invented testimonials (FR-074): a quoted endorsement
    //    attributed to a named person, in any of the shapes generated
    //    pages actually use — a <cite> attribution (the site.compose
    //    testimonial shape), a <blockquote>, or a typographic quote —
    //    with a personal name attached. Class 1 catches the three
    //    template names anywhere; this class catches NEW names, but
    //    only in a quote+attribution shape, so ordinary prose that
    //    mentions a person's name is never flagged.
    // Round 14: EVERY attributed testimonial is checked — a
    // traceable (or labeled-sample) first review must not shield
    // an invented second one.
    const testimonialMatch = matchAttributedTestimonials(visibleContent).find((t) => {
      // A clearly labeled sample review is not fabrication — it
      // tells the owner exactly what to replace (2026-12-12).
      const labeledSample =
        new RegExp(String.raw`\b(sample|example)` + PHRASE_SEP + String.raw`review\b`, "i").test(t.matched) ||
        /\b(sample|example)\b/i.test(t.name);
      return !labeledSample && !traceable(t.name);
    });
    if (testimonialMatch) {
      add(
        "Testimonials",
        `Your Testimonials section shows a review attributed to "${testimonialMatch.name}" that did not come from one of your customers. ` +
          `Replace it with a real review from one of your own customers, or take it out before publishing.`,
        file.path,
        excerpt(visibleContent, testimonialMatch.matched),
      );
    }

    // 9b. Unattributed endorsements in testimonial-shaped blocks
    //     (PR #1362 Greptile round 2): class 9 needs a name, so a
    //     quoted endorsement with NO attribution — the exact shape
    //     the pack-less compose path rendered — was invisible to
    //     every class. The compose/patch renderers now drop such
    //     items at render; this is the backstop for pages that reach
    //     the guard without the renderer (hand-written files, older
    //     pages): a quoted endorsement inside a testimonials
    //     section, a quote figure, or a blockquote, with no
    //     attribution and no trace to the provided facts, is
    //     flagged. Attributed blocks stay class 9's; labeled samples
    //     stay class 13's (when enabled).
    // Round 14: every unattributed endorsement is checked — a
    // traced first quote must not shield an invented second.
    const unattributed = matchUnattributedTestimonials(visibleContent).find(
      (u) => !quoteTracesToFacts(u.text, facts),
    );
    if (unattributed) {
      add(
        "Testimonials",
        `Your Testimonials section shows a customer review ("${unattributed.text.slice(0, 80)}") that was not provided for your business. ` +
          `Replace it with a real review from one of your own customers, or take it out before publishing.`,
        file.path,
        excerpt(visibleContent, unattributed.raw),
      );
    }

    // 10. Invented prices (FR-093): a currency amount in visible text
    //     that does not trace to facts the user provided (profile or
    //     their own request). Only when facts were supplied — with no
    //     facts at all we cannot tell a real price from an invented
    //     one, and blocking a real price list would be its own lie.
    //     The prompt + [Your price] placeholder is the prevention;
    //     this is the settlement backstop.
    if (input.providedFacts !== undefined) {
      for (const m of visibleContent.matchAll(/\$\s?\d[\d,]*(?:\.\d{2})?\b/g)) {
        const amount = m[0].replace(/\s/g, "");
        const bare = amount.replace(/^\$/, "").replace(/,/g, "");
        if (traceable(amount) || traceable(bare) || traceable(`$${bare}`)) continue;
        // A clearly labeled sample/demo price ("Sample price — update
        // with your real price" in the same card) is honest demo
        // content the owner is told to replace, not fabrication
        // (2026-12-12 build truth, same rule as sample reviews).
        const priceWindow = visibleContent.slice(
          Math.max(0, (m.index ?? 0) - 120),
          (m.index ?? 0) + 320,
        );
        if (new RegExp(String.raw`\b(sample|example|demo)` + PHRASE_SEP + String.raw`price\b`, "i").test(priceWindow)) continue;
        add(
          "Prices",
          `Your site shows a price (${amount}) that was not provided for your business. ` +
            `Replace it with your real price, or mark it [Your price] until you set it.`,
          file.path,
          excerpt(visibleContent, m[0]),
        );
        break;
      }

      // 11. Invented opening hours (FR-093): closed-day / open-daily /
      //     weekday time-range claims not traceable to provided facts.
      //     Run-6 correction (2026-12-20): the claims are matched on the
      //     VISIBLE-TEXT projection (tags collapsed to single whitespace, boundary strength kept),
      //     not the raw markup. Generated hours rows put the day and
      //     the time in separate elements ("<span>Monday – Friday</span>
      //     <span>9 AM – 5 PM</span>"), so on raw HTML the weekday and
      //     the time range are never adjacent and the patterns below
      //     matched nothing — run 6 shipped invented hours as real
      //     facts while prices (bare tokens in the raw bytes) were
      //     caught. The projection also admits the day-first closed
      //     form ("Sunday Closed") the old patterns never covered.
      const hoursText = visibleTextProjection(visibleContent);
      // Round 14 (coverage): EVERY hours claim on the page is
      // checked, in page order — the old ?? chain evaluated only
      // the first matched pattern's first occurrence, so a
      // tracing Monday row shielded a false "Tuesday: Closed"
      // beside it, and a stitched row's unsupported second range
      // was never seen. hoursClaimsInText enumerates each whole
      // claim (full day list/range, every stitched continuation
      // range); the trace is still the claim's OWN times and
      // days against the facts (round 2).
      const hoursMatch = hoursClaimsInText(hoursText).find(
        (c) =>
          !hoursClaimIsTraceable(
            c.text.trim().toLowerCase().replace(/\s+/g, " "),
            facts,
          ),
      );
      if (hoursMatch) {
        // Round 22: a claim may span projection boundaries
        // (line/section breaks); the message and excerpt read
        // it as the continuous phrase a visitor sees.
        const claimPhrase = hoursMatch.text.trim().replace(/\s+/g, " ");
        add(
          "Opening hours",
          `Your site states opening hours ("${claimPhrase}") that were not provided for your business. ` +
            `Replace them with your real hours, or mark them [Your opening hours] until you set them.`,
          file.path,
          excerpt(visibleContent, claimPhrase),
        );
      }
    }

    // 12. Unresolved [Your ...] placeholders at publish (FR-093).
    if (input.flagUnresolvedPlaceholders) {
      const placeholderMatch = visibleContent.match(
        new RegExp(String.raw`\[Your` + PHRASE_SEP + String.raw`[^\]]{1,60}\]`),
      );
      if (placeholderMatch) {
        add(
          "Unfinished details",
          `Your site still shows "${placeholderMatch[0]}" — a detail only you can fill in. ` +
            `Replace it with the real detail before publishing.`,
          file.path,
          excerpt(visibleContent, placeholderMatch[0]),
        );
      }
    }

    // 13. Placeholder markers already printed on the page (Run 13
    //     follow-up, 2026-12-22): sample-review testimonials,
    //     "replace this with…" instructions addressed to the owner,
    //     and [Your ...] brackets other than the brief-services
    //     judge's own "[Your price]" (see the option's doc). Class 9
    //     above deliberately exempts a LABELED sample review; under
    //     this class the label itself is the violation — the page
    //     is carrying placeholder text as content, and the honest
    //     shapes are a real review the owner provided or no
    //     testimonials block at all.
    //
    //     Round 2 (PR #1362 Greptile): detection runs on the
    //     VISIBLE-TEXT projection (scripts/styles stripped first),
    //     like class 11 — the raw-markup scan flagged the phrase
    //     inside HTML comments and scripts, which no visitor ever
    //     sees. And the "replace … with" marker is narrowed to
    //     owner-addressed unfinished-copy shapes ("replace this
    //     with a real…", "replace this with your…"): an ordinary
    //     instruction like "replace it with a new one" is content,
    //     not a placeholder.
    if (input.flagPlaceholderContent) {
      const plainText = visibleTextProjection(
        visibleContent
          .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
          .replace(/<style\b[\s\S]*?<\/style>/gi, " "),
      );
      const bracketMatch = plainText
        .match(/\[Your\s+[^\]]{1,60}\]/g)
        ?.find(
          (m) =>
            m.toLowerCase().replace(/\s+/g, " ").replace(/\[\s+/, "[").replace(/\s+\]/, "]") !==
            "[your price]",
        );
      const markerMatch =
        plainText.match(/\bsample\s+review\b/i) ??
        plainText.match(/\breplace\s+(?:this|it)\s+with\s+(?:a\s+real|your|the\s+real)\b/i) ??
        plainText.match(/\breplace\s+with\s+a\s+real\b/i) ??
        (bracketMatch ? { 0: bracketMatch } : null);
      if (markerMatch) {
        add(
          "Placeholder content",
          `Your site still shows placeholder text ("${markerMatch[0].trim()}") — content that was never filled in with the real thing. ` +
            `Replace it with the real detail, or take that block out entirely.`,
          file.path,
          excerpt(plainText, markerMatch[0]),
        );
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

/** Personal name: "Firstname Lastname" or "Firstname L." (initial). */
const PERSON_NAME_RE = /[A-Z][a-z]{1,24}\s+(?:[A-Z]\.|[A-Z][a-z]{1,24})/;

/**
 * Is a rating match traceable to the provided facts? The decimal is
 * the strong token ("4.9" in the user's own description); an "N-star"
 * match traces to "N-star"/"N star" in the facts; a bare glyph run
 * traces only to an explicit star mention — never to a bare number.
 */
function ratingIsTraceable(
  matched: string,
  facts: string,
  traceable: (token: string) => boolean,
): boolean {
  const decimal = matched.match(/[0-5]\.\d/);
  if (decimal) return traceable(decimal[0]);
  const starDigit = matched.match(/[1-5](?:\.\d)?/);
  if (starDigit && /star/i.test(matched)) {
    return (
      traceable(`${starDigit[0]}-star`) ||
      traceable(`${starDigit[0]} star`) ||
      traceable(`${starDigit[0]}star`)
    );
  }
  return facts.includes("star") || facts.includes("★");
}

/**
 * The founding-year adjunct grammar, shared verbatim between this
 * guard (which flags it on a finished page) and the composer's
 * pre-write scrub (scrubUntraceableFoundingYears): one pattern, one
 * trace rule, so the scrub can never remove a claim the guard would
 * have kept, or keep one the guard would flag.
 */
export const FOUNDING_YEAR_CLAIM_PATTERN = String.raw`\b(?:family[- ]owned\s+since|established\s+in|founded\s+in|est\.?|since)\s+(?:19|20)\d{2}\b`;

/**
 * Deterministic pre-write scrub of UNTRACEABLE founding-year
 * adjuncts only (Golden attempt 7, 2027-01-01: the model invented
 * "since 2020" for a business that never stated a founding year and
 * the whole build failed at settlement). A founding adjunct
 * ("since YYYY", "est. YYYY", "founded/established in YYYY",
 * "family-owned since YYYY") is removable copy decoration — unlike
 * a review count, rating, or testimonial, deleting it leaves the
 * sentence true, so it is scrubbed instead of failing the build or
 * burning a model retry. A year traceable to the provided facts
 * (the guard's own trace rule: the same 4-digit year in the facts)
 * is kept verbatim. Counts/ratings/testimonials are NOT scrubbed —
 * they still honest-fail at the guard. No placeholder is written.
 */
export function scrubUntraceableFoundingYears(
  text: string,
  providedFacts?: string | null,
): string {
  if (!text) return text;
  const facts = (providedFacts ?? "").toLowerCase();
  const traceable = (token: string): boolean =>
    token.length > 0 && facts.includes(token.toLowerCase());
  // Sentence-scoped: cleanup runs only on a chunk that actually lost
  // a founding adjunct, so an unrelated sentence ending in
  // have/has/had is never cut (Greptile, PR #1408).
  const chunks =
    text.match(/(?:[^.!?]|(?<=\b[Ee]st)\.)+(?:[.!?]+\s*|\s*$)/g) ?? [text];
  let scrubbedAny = false;
  const cleanedChunks = chunks.map((chunk) => {
    let scrubbed = false;
    const out = chunk.replace(
      new RegExp(FOUNDING_YEAR_CLAIM_PATTERN, "gi"),
      (match) => {
        if (yearsClaimIsTraceable(match, traceable)) return match;
        scrubbed = true;
        scrubbedAny = true;
        return "";
      },
    );
    if (!scrubbed) return chunk;
    const trailingSpace = /\s$/.test(chunk) ? " " : "";
    const cleaned = out
      .replace(/\(\s*\)|\[\s*\]/g, "")
      .replace(/\s+([,.;:!?])/g, "$1")
      .replace(/([,;:])\s*([.;:!?])/g, "$2")
      .replace(/([,;:])\s*([,;:])/g, "$1")
      .replace(/\s{2,}/g, " ")
      .replace(/^[\s,;:—–-]+/, "")
      .replace(/^[.!?]+\s+/, "")
      .replace(/[\s,;:—–-]+$/, "")
      .trim()
      // A scrubbed adjunct can strand its auxiliary ("We have been
      // family-owned since 2020." -> "We have been.") or leave a
      // lone punctuation mark ("Established in 2020." -> ".").
      // Neither publishes as a broken sentence.
      .replace(/\s+(?:have been|has been|had been|have|has|had)([.!?])$/i, "$1")
      .replace(/^[.!?,;:]+$/, "")
      .replace(/^(?:we|it|they|he|she|i)(?:\s+(?:is|are|was|were))?[.!?]?$/i, "");
    return cleaned ? cleaned + trailingSpace : "";
  });
  if (!scrubbedAny) return text;
  const cleaned = cleanedChunks.join("").replace(/\s{2,}/g, " ").trim();
  // "Since 2020, we groom dogs" loses its capitalized opener with
  // the adjunct; restore sentence case when the original had it.
  if (/^[A-Z]/.test(text.trim()) && /^[a-z]/.test(cleaned)) {
    return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  }
  return cleaned;
}

/**
 * Is a years/founding claim traceable? A founding year traces to the
 * same 4-digit year in the facts; a year count traces only to the
 * count stated WITH the word "year" ("25 years" in the user's own
 * description) — a bare "25" anywhere in the facts is not a trace.
 */
function yearsClaimIsTraceable(
  matched: string,
  traceable: (token: string) => boolean,
): boolean {
  const year = matched.match(/(?:19|20)\d{2}/);
  if (year) return traceable(year[0]);
  const count = matched.match(/\d{1,3}/);
  if (count) {
    return traceable(`${count[0]} year`) || traceable(`${count[0]} years`);
  }
  return false;
}

// ─── Opening-hours tracing (class 11) ────────────────────────
//
// The hours grammar lives in ONE shared parser now
// (src/lib/business-hours.ts, PR #1362 architectural rebuild):
// the facts are parsed once into a normalized seven-day
// schedule and this class's trace test is a lookup over that
// schedule — the same schedule the composer builds a site
// from. The guard's profile is the strict one, as before:
// full weekday names only (abbreviated names in facts
// attribute nothing — pinned by the round-7 matrix), and no
// day-less fallback (a range the facts state for no day
// vouches for no day).

const GUARD_HOURS_OPTIONS = {
  abbreviatedWeekdays: false,
  daylessRangeAppliesToAllDays: false,
} as const;


export interface HoursClaimMatch {
  /** The whole claim as it appears in the text. */
  text: string;
  /** Offset of the claim in the text it was matched against. */
  index: number;
}

/**
 * Enumerate EVERY opening-hours claim in a text (round 14,
 * coverage): closed-day, open-daily, weekday time-range, and
 * day-first closed shapes. A claim is the WHOLE statement —
 * its full day list or day range ("Monday, Tuesday: …",
 * "Monday to Friday: …", "Closed on Saturday, Sunday") and
 * every stitched continuation range attached to it
 * ("9 AM – 1 PM, 2 PM – 5 PM" is one claim whose two ranges
 * must each trace). An "open daily" claim carries the ranges
 * stated with it, so its times are checked against every day
 * instead of riding on the verbatim words "open daily".
 *
 * Shared by class 11 above and the placeholder settlement,
 * whose locator substitutes exactly the claims this
 * enumeration finds untraceable — detection and substitution
 * share one claim grammar and cannot drift apart. Claims are
 * returned in text order; a claim wholly contained in an
 * earlier, longer claim is the same statement and is dropped.
 *
 * Round 15 (statement boundaries): a claim never crosses
 * into the next statement. The visible-text projection
 * collapses paragraph/list breaks to spaces, so adjacency is
 * not attachment: a trailing "closed" binds to the range
 * claim before it only when it closes THAT statement — when
 * a day, a collective, or a closure phrase follows it
 * ("…5 PM Closed on Sundays"), the closure is its own
 * statement and its own claim. The same boundary holds at
 * the other doors: a day-first closure row never bridges
 * into the next row's label ("Sunday: Closed Monday: …" is
 * not "Closed Monday"), and a closed-day list never absorbs
 * a following row ("Closed on Sunday, Monday: 9 AM – 5 PM"
 * is Sunday closed plus a Monday row). Splitting statements
 * never drops one — each is enumerated and checked on its
 * own (round 14 coverage stands), and a genuine
 * same-statement mixed claim ("Monday: 9 AM – 5 PM,
 * Closed") still checks both halves.
 *
 * Round 16 (quantifiers, boundaries both ways): a
 * quantifier closure ("Closed on every Sunday", "Every
 * Sunday: Closed") is a closure claim like the bare form —
 * the quantifier/adverb words between "closed" and the day
 * no longer break the matcher and shield a false closure.
 * And a closure never reaches across a row boundary to
 * consume the next row's first day: "Sunday: Closed" +
 * "Monday, Tuesday: 9 AM – 5 PM" is a Sunday closure plus a
 * Monday–Tuesday row checked whole, never a cross-row
 * "Closed Monday" that skips Monday's hours.
 *
 * Round 17 (collective day groups): collective phrasings
 * are day groups in the claim grammar — all-days ("daily",
 * "every/each/all day(s)", "seven/7 days (a week)"),
 * weekdays, and weekends — in "open <collective> <ranges>",
 * "<collective>: <ranges>", and "<ranges> (on)
 * <collective>" forms. The trace checks every day in the
 * group; an accepted collective never falls into the
 * pooled-times test. Collective closures ("closed on
 * weekends") remain outside this grammar, as rounds 15–16
 * left them.
 *
 * Round 18 (collective false positives): the boundary rule
 * holds for collective rows too. A trailing collective
 * whose predicate is "closed" ("Monday | 9 AM – 5 PM" +
 * "Weekends | Closed", table cells collapsed to spaces) is
 * the next row's label, never the previous row's trailing
 * group, when that row's range is already claimed by its
 * own day label. A semicolon separates schedules across
 * day groups ("Weekdays: 9 AM – 5 PM; 10 AM – 2 PM on
 * weekends" is two schedules, each checked against its own
 * group; a semicolon split shift within one statement
 * still checks both halves). Facts and claims read the
 * same collective grammar — it lives in the shared
 * parser's day-token stream, so a reformatted-but-identical
 * statement traces. A timeless day-group statement ("open
 * on weekdays") asserts days, not times, and traces when
 * every day in the group carries stated hours.
 *
 * Round 19 (binding, truncation, exceptions): a
 * collective claims hours only when the statement binds
 * it to them — a neighbouring non-hours clause ("online
 * booking available each day") never spreads a named
 * day's range across the week (shared parser). A
 * split-shift continuation stays inside its claim when
 * a collective row follows it ("Weekdays: 9 AM – 1 PM,
 * 2 PM – 5 PM" + "Weekends: Closed" checks both
 * halves; the closure row is its own row, never a
 * truncation). And the timeless facts fallback honors
 * excepted/closed/no-hours days: "Open daily except
 * Sunday" never vouches for "open each day".
 *
 * Round 20 (label prefixes, joins, closure adjacency):
 * a label phrase binds its day token with or without a
 * leading possessive/article ("Our weekday hours are
 * …"), named tokens exactly as collectives, and a
 * collective list-joined to a named day shares the
 * range ("Open weekdays and Saturday …", or/+ joins
 * included) — both in the shared parser, so facts and
 * claims agree. A closure following a day group —
 * spaced, glued ("weekdaysClosed Sunday"), or across a
 * sentence boundary — never swallows the hours claim
 * before it: each statement is enumerated and checked
 * on its own, a named group after the range ("9 AM –
 * 8 PM on Monday") included.
 *
 * Round 21 (event times): a range or closure is an
 * opening-hours claim only when its statement is about
 * the business's opening hours. When the statement
 * assigns it to a named activity — the activity as the
 * row's label ("Puppy class: Saturday 10 AM – 11 AM",
 * "Yoga: Mondays 6 PM – 7 PM"), as a bare label heading
 * the row ("Class weekdays …", "Happy hour weekdays
 * …"), as the subject of a scheduling verb ("Our free
 * class runs 10 AM – 11 AM on Monday"), or as the
 * object of a booking/invitation ("Book a class …",
 * "Join us Saturday … for puppy class") — it is that
 * activity's time: never enumerated, never flagged,
 * never substituted (settlement reads this same
 * matcher). Opening-hours framing governing the range
 * wins ("Open 10 AM – 11 AM on Monday" flags, as do
 * "Our hours are …" and "Hours: …"); discourse labels
 * ("Note:") do not own their rows; appointment and
 * consultation availability stays checked. Rows in an
 * unbroken list under an activity label belong to that
 * label until a statement boundary or hours framing
 * intervenes.
 *
 * Round 22 (the exclusion narrowed): that reading was
 * over-broad in four directions and genuine hours went
 * unchecked. Boundaries keep their strength (see
 * visibleTextProjection): list inheritance never crosses
 * a section break, a statement boundary, or gap words
 * that are not list furniture; across a block break it
 * continues only from a label-form row, and after a
 * sentence-form event it needs a list joiner. A heading
 * or label segment governing the first row under it
 * assigns that row. Availability labels (appointments,
 * consultations, bookings, reservations, walk-ins,
 * drop-offs, pickups) stay checked with or without the
 * colon. A bare business noun ("clinic", "practice"
 * with only an article or possessive) is the business,
 * not an activity — its label rows and closures are
 * opening-hours claims; qualified forms ("Vaccination
 * clinic:") name a session and stay excluded.
 * Opening-hours framing inside the matched claim wins
 * over an earlier activity clause, and a scheduling or
 * booking verb must govern the claim directly: only
 * scheduling furniture may stand between the verb or
 * booked activity and the claim.
 *
 * Round 23 (convergence audit): the whole surface was
 * audited against a comprehensive regression matrix
 * (hours-convergence-matrix.test.ts, rules R8–R12 and
 * closed limits L1–L10 there). An event name heading
 * its row is label form and its list rows inherit; a
 * sentence never governs the row under it; heading and
 * label classification reads hours framing before an
 * activity noun, named events excepted; venue wording
 * is furniture in invitation, booking, and subject
 * forms; placeholder phrases read across markup
 * boundaries. A pipe separates a table row's label from
 * its ranges ("Monday | 9 AM – 8 PM").
 *
 * Convergence follow-up (matrix rules R13–R15): framing
 * inside a claim defeats list inheritance — only a bare
 * row inherits; a noun-phrase heading with a trailing
 * relative clause ("Workshops We Offer") still governs,
 * while a genuine sentence never does; a singular
 * "… Time" label ("Story Time:") names an activity
 * period at both doors, framing/business/seasonal heads
 * excepted, and plural "… Times"/"Schedule" still
 * require an activity noun (L4).
 *
 * Batched class fix 2 (matrix rules R16–R17): the
 * "… Time" default is inverted — customer-access heads
 * (visiting, last entry, admission, entry, doors,
 * check-in, arrival, boarding, and kin, with or without
 * "Time") are availability and stay checked, an
 * unclassifiable head is checked, and only a head that
 * positively names an activity period assigns its row.
 * Sentence shape is read by structure, not by a
 * finite-verb lexicon: a governing segment or colon
 * label assigns its row only as a clean noun phrase —
 * further clause material after a relative verb
 * ("Classes we offer fill quickly") or a non-furniture
 * tail after the head noun ("Classes fill quickly") is
 * a sentence and never governs, whatever verb it
 * carries. Uncertain classification errs checked.
 */
export function hoursClaimsInText(text: string): HoursClaimMatch[] {
  const weekday = String.raw`(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?`;
  const daySpec =
    weekday +
    String.raw`(?:\s*[-\u2013\u2014]\s*` + weekday +
    String.raw`|\s+(?:to|through|thru)\s+` + weekday +
    String.raw`|\s*(?:,|&|\/|\+)\s*(?:and\s+)?` + weekday +
    String.raw`|\s+(?:and|or)\s+` + weekday + String.raw`)*`;
  const time = String.raw`\d{1,2}(?::\d{2})?\s*(?:am|pm)?`;
  // Round 20: a range glued to the closure or collective
  // after it ("9 AM – 8 PMClosed Sunday", "9 AM – 5
  // PMweekdays") is the whole range, never a truncated
  // "9 AM – 8 " the trace then misreads.
  const range =
    time + String.raw`\s*(?:[-\u2013\u2014]|\bto\b)\s*` + time +
    String.raw`(?:\b|(?=(?:closed|weekdays?|weekends?|daily)\b))`;
  // Round 17/18: the collective day groups a claim may name —
  // the same phrasings the shared parser tokenizes on the
  // facts side (business-hours.ts dayTokensIn), so facts and
  // claims read one collective grammar. A collective list
  // ("weekdays and weekends") names the union of its groups.
  const allDays =
    String.raw`(?:daily|every\s+single\s+day|each\s+and\s+every\s+day|every\s+day|each\s+day|all\s+days|all\s+(?:seven|7)\s+days|(?:seven|7)\s+days(?:\s+a\s+week)?)`;
  const weekdayGroup = String.raw`(?:(?:every|each|all)\s+)?weekdays?`;
  const weekendGroup = String.raw`(?:(?:every|each|all)\s+)?weekends?`;
  const collective = String.raw`(?:` + allDays + String.raw`|` + weekdayGroup + String.raw`|` + weekendGroup + String.raw`)`;
  const collectiveSpec =
    collective +
    String.raw`(?:\s*(?:,|&|\/|\+)\s*(?:and\s+)?` + collective +
    String.raw`|\s+(?:and|or)\s+` + collective + String.raw`)*`;
  // Round 18: a continuation range carrying its own trailing
  // day group ("…; 10 AM – 2 PM on weekends") is a separate
  // schedule, not a split-shift half of the claim before it.
  // The optional meridiem in the lookahead stops the range
  // from backtracking off its own "PM" to evade the test.
  // Round 19: a trailing collective carrying its own row
  // predicate ("Weekends: Closed", "Weekends Closed",
  // "Weekends: 10 AM – 2 PM") opens its own row — it is not
  // the continuation's day group, and it never truncates
  // the split shift before it ("Weekdays: 9 AM – 1 PM,
  // 2 PM – 5 PM" + "Weekends: Closed" checks both halves).
  const ownTrailingGroup =
    String.raw`(?!(?:\s*(?:am|pm))?\s*,?\s*(?:on\s+)?` + collectiveSpec +
    String.raw`\b(?!\s*:?\s*(?:closed\b|` + range + String.raw`)))`;
  // Stitched continuation ranges: split-shift halves joined by a
  // comma, semicolon, slash, ampersand, "and", or bare spacing.
  // A continuation must start with a time, so the next row's
  // weekday always ends the claim. In the ranges-first form
  // ("9 AM – 1 PM, 2 PM – 5 PM on weekdays") the trailing
  // group belongs to the whole claim, so only a
  // semicolon-joined range with its own trailing group
  // separates — a semicolon separates schedules across day
  // groups, while comma/and halves stay one statement.
  const ranges =
    range +
    String.raw`(?:\s*;\s*` + range + ownTrailingGroup +
    String.raw`|\s*(?:,|&|\/|\band\b)?\s*` + range + String.raw`)*`;
  // Group-first forms ("Weekdays: …", "Monday: …", "open
  // weekdays …") already named their days before the ranges,
  // so a continuation range with its own trailing group is
  // the next schedule under every separator.
  const rangesAfterGroup =
    range +
    String.raw`(?:\s*(?:,|;|&|\/|\band\b)?\s*` + range + ownTrailingGroup + String.raw`)*`;
  // Round 15: in a closed-day list, a list-joined weekday that
  // opens its own row ("…, Monday: 9 AM – 5 PM" / "… and
  // Monday: Closed") starts the next statement; the closure
  // list ends before it and that row is enumerated on its own.
  const rowStart = String.raw`(?!\s*:\s*(?:closed\b|` + range + String.raw`))`;
  const closedDaySpec =
    weekday +
    String.raw`(?:\s*[-\u2013\u2014]\s*` + weekday +
    String.raw`|\s+(?:to|through|thru)\s+` + weekday +
    String.raw`|\s*(?:,|&|\/|\+)\s*(?:and\s+)?` + weekday + rowStart +
    String.raw`|\s+(?:and|or)\s+` + weekday + rowStart + String.raw`)*`;
  // Round 16: quantifier/adverb forms of a closure ("closed
  // on every Sunday", "closed always on Sundays", "Every
  // Sunday: Closed") are the same claim as the bare form.
  const quantifier = String.raw`(?:every\s+(?:single\s+)?|each\s+|all\s+)?`;
  const closureAdverb = String.raw`(?:always\s+|usually\s+|typically\s+)?`;
  const patterns = [
    new RegExp(
      // Round 20: a closure glued to the day group before
      // it ("weekdaysClosed Sunday") is its own claim; the
      // lookbehind names only day/collective/meridiem
      // words, so "enclosed" never matches.
      String.raw`(?:\bclosed|(?<=(?:weekdays?|weekends?|daily|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?|am|pm|\d))closed)(?:\s*,\s*|\s+)` +
        closureAdverb + String.raw`(?:on\s+)?` +
        quantifier + closedDaySpec + String.raw`(?:\b|(?=closed\b))`,
      "gi",
    ),
    new RegExp(
      String.raw`\bopen\s+(?:on\s+)?` + collectiveSpec +
        String.raw`\b(?:(?:\s*\|\s*|\s*,?\s*:?\s*)` + rangesAfterGroup + String.raw`)?`,
      "gi",
    ),
    new RegExp(
      String.raw`\b` + quantifier + daySpec + String.raw`(?:\s*\|\s*|\s*,?\s*:?\s*)` + rangesAfterGroup +
        // Round 15: the trailing "closed" of a mixed claim binds
        // only when nothing makes it the next statement's
        // closure — a following day, collective, or closure
        // phrase ("on Sundays", "Sundays", "on weekends",
        // "for lunch", "today") means the closure stands alone
        // and is enumerated as its own claim.
        String.raw`(?:\s*,?\s*closed\b(?!(?:\s*,\s*|\s+)(?:on|for)\b)` +
        // Round 16: "…5 PM Closed every Sunday" is the same
        // next-statement closure with a quantifier in it, and
        // "…5 PM Closed, Sundays" the same with a comma.
        String.raw`(?!(?:\s*,\s*|\s+)(?:(?:every\s+(?:single\s+)?|each\s+|all\s+)` + weekday +
        String.raw`|(?:always|usually|typically)\s+(?:on\s+)?(?:every\s+(?:single\s+)?|each\s+|all\s+)?` +
        weekday + String.raw`))` +
        String.raw`(?!(?:\s*,\s*|\s+)(?:` + weekday +
        String.raw`|weekends?|weekdays?|holidays?|today|tomorrow)\b))?`,
      "gi",
    ),
    new RegExp(
      String.raw`\b` + quantifier + daySpec + String.raw`(?:\s*\|\s*|\s*,?\s*:?\s*)closed\b(?:\s*,?\s*` +
        rangesAfterGroup + String.raw`)?`,
      "gi",
    ),
    // Round 17: a collective label row ("Weekdays: 9 AM –
    // 5 PM", "Each day: 9 AM – 5 PM") is a claim naming its
    // whole group. Ranges are required: a collective closure
    // ("Weekends: Closed") stays outside the grammar.
    new RegExp(
      String.raw`\b` + collectiveSpec + String.raw`(?:\s*\|\s*|\s*,?\s*:?\s*)` + rangesAfterGroup,
      "gi",
    ),
    // Round 17: a collective after the range ("9 AM – 5 PM
    // daily", "9 AM – 5 PM on weekdays") names the claim's
    // days just as surely as one before it. Boundary
    // (round 15 stands): a collective that opens its own
    // row ("Monday: 9 AM – 5 PM" + "Weekdays: 10 AM –
    // 2 PM", paragraph break collapsed to a space) is that
    // row's label, never the previous row's trailing group.
    new RegExp(
      // Round 20: a closure following the group — spaced
      // ("on weekdays Closed Sunday"), glued
      // ("weekdaysClosed Sunday"), or across a boundary —
      // is its own claim and never swallows this one; only
      // a following row's range bounds the claim. A table
      // closure row re-claiming the previous row's range
      // ("Monday 9 AM – 5 PM Weekends Closed") is dropped
      // by the overlap trim below.
      String.raw`\b` + ranges + String.raw`(?:\s*\|\s*|\s*,?\s*(?:on\s+)?)` + collectiveSpec +
        String.raw`(?:\b|(?=closed\b))(?!\s*:\s*` + range + String.raw`|\s+` + range + String.raw`)`,
      "gi",
    ),
    // Round 20: a named group after the range ("9 AM –
    // 8 PM on Monday", "…on MondayClosed Sunday") names
    // the claim's days exactly as a collective does; "on"
    // is required, so a following row's label is never
    // absorbed. The closure after it is its own claim.
    new RegExp(
      String.raw`\b` + ranges + String.raw`(?:\s*\|\s*|\s*,?\s*on\s+)` + closedDaySpec +
        String.raw`(?:\b|(?=closed\b))(?!\s*:\s*` + range + String.raw`|\s+` + range + String.raw`)`,
      "gi",
    ),
  ];
  // A row label immediately before a "closed": a weekday
  // label, or (round 18) a collective label ("Weekends
  // Closed" / "Weekends: Closed" table rows). The collective
  // form takes no comma — "open weekdays, closed Monday" is
  // a genuine closure statement, not a row predicate.
  const rowLabelBeforeClosed = new RegExp(
    String.raw`(?:` + weekday + String.raw`\s*,?\s*:?\s*|` +
      collectiveSpec + String.raw`\s*:?\s*)$`,
    "i",
  );
  const found: Array<HoursClaimMatch & { patternIndex: number }> = [];
  patterns.forEach((re, patternIndex) => {
    for (const m of text.matchAll(re)) {
      const index = m.index ?? 0;
      // Round 15: a closed-day match whose "closed" already
      // belongs to a day-first closure row ("Sunday: Closed
      // Monday: 9 AM – 5 PM" bridging to "Closed Monday") is
      // not a statement — the day-first claim and the next row
      // are enumerated on their own. The bridge shape is exact:
      // no "on", a weekday label immediately before, and a row
      // shape (colon, "closed", or a range) right after the day.
      // Round 18: the label may be a collective ("Weekends
      // Closed" + "Monday: 9 AM – 5 PM" bridging to "Closed
      // Monday") — same bridge, same drop.
      // Round 16: the row shape includes a day-list/day-range
      // row ("Sunday: Closed" + "Monday, Tuesday: 9 AM –
      // 5 PM"): the bridge consumed Monday and the row claim
      // shrank to Tuesday, so Monday's hours were never
      // checked. A genuine closure list with no row predicate
      // after it ("Sunday: Closed, Monday, Tuesday") keeps
      // its claim — every listed day is still checked.
      if (
        patternIndex === 0 &&
        /^closed(?:\s*,\s*|\s+)(?!on\b)/i.test(m[0]) &&
        rowLabelBeforeClosed.test(text.slice(0, index)) &&
        new RegExp(
          String.raw`^\s*(?::|closed\b|` + range +
            String.raw`|(?:\s*(?:,|&|\/)\s*(?:and\s+)?` + weekday +
            String.raw`|\s+and\s+` + weekday +
            String.raw`|\s*[-\u2013\u2014]\s*` + weekday +
            String.raw`|\s+(?:to|through|thru)\s+` + weekday +
            String.raw`)+\s*,?\s*:?\s*(?:closed\b|` + range + String.raw`))`,
          "i",
        ).test(text.slice(index + m[0].length))
      ) {
        continue;
      }
      // Round 15, same door from the other side: a day-list
      // claim whose first day is the object of a closure
      // statement ("Closed on Sunday, Monday: 9 AM – 5 PM"
      // re-read as a "Sunday, Monday" row) is the closure's
      // day plus the next row, not a list sharing the row.
      // The closure claim and the row claim are enumerated on
      // their own; a genuine list row is never preceded by
      // "closed (on)".
      // Round 16: that holds only when "closed" heads its own
      // closure statement. When it is the predicate of the
      // row before ("Sunday: Closed" + "Monday, Tuesday:
      // 9 AM – 5 PM"), the list row is a genuine row and is
      // kept whole — splitting it to Tuesday is exactly how
      // Monday's hours went unchecked.
      const beforeClaim = text.slice(0, index);
      const closedTail = beforeClaim.match(
        /\bclosed(?:\s*,\s*|\s+)(?:(?:always|usually|typically)\s+)?(?:on\s+)?(?:(?:every\s+(?:single\s+)?|each|all)\s+)?$/i,
      );
      const closedIsRowPredicate =
        closedTail !== null &&
        rowLabelBeforeClosed.test(
          beforeClaim.slice(0, beforeClaim.length - closedTail[0].length),
        );
      if (
        (patternIndex === 2 || patternIndex === 3) &&
        closedTail !== null &&
        !closedIsRowPredicate &&
        new RegExp(
          String.raw`^(?:every\s+(?:single\s+)?|each\s+|all\s+)?` + weekday +
            String.raw`\s*(?:,|&|\/|\band\b)\s*(?:and\s+)?` + weekday + String.raw`\b`,
          "i",
        ).test(m[0])
      ) {
        // Keep the row itself: the claim from its last listed
        // day onward ("Monday: 9 AM – 5 PM"), which the
        // pattern's own scan consumed inside the list match.
        const head = m[0].split(/[:\d]/, 1)[0];
        const days = [...head.matchAll(new RegExp(weekday, "gi"))];
        const last = days[days.length - 1];
        if (last?.index !== undefined && last.index > 0) {
          found.push({
            text: m[0].slice(last.index),
            index: index + last.index,
            patternIndex,
          });
        }
        continue;
      }
      found.push({ text: m[0], index, patternIndex });
    }
  });
  // Round 18: a ranges-first claim never re-claims a range a
  // group-first claim already claimed. "Monday | 9 AM –
  // 5 PM" + "Weekends | Closed" (table cells collapsed to
  // spaces) is a Monday row plus a collective closure row —
  // the trailing collective is that row's label, never the
  // Monday range's day group; the collective closure remains
  // outside the grammar (standing limit). Likewise
  // "Weekdays: 9 AM – 5 PM, 10 AM – 2 PM on weekends" is
  // two schedules: the ranges-first match absorbing both
  // ranges as a weekend split shift is trimmed to its
  // unclaimed tail, which stands as the weekend schedule's
  // own claim. A ranges-first claim no group-first claim
  // overlaps ("9 AM – 1 PM, 2 PM – 5 PM on weekdays", one
  // statement) is kept whole and checked as before.
  const kept: typeof found = [];
  for (const c of found) {
    if (c.patternIndex !== 5 && c.patternIndex !== 6) {
      kept.push(c);
      continue;
    }
    const claimedUntil = Math.max(
      0,
      ...found
        .filter(
          (k) =>
            k !== c &&
            k.patternIndex !== 0 &&
            k.patternIndex !== 5 &&
            k.patternIndex !== 6 &&
            k.index <= c.index &&
            k.index + k.text.length > c.index &&
            k.index + k.text.length < c.index + c.text.length,
        )
        .map((k) => k.index + k.text.length),
    );
    if (claimedUntil === 0) {
      kept.push(c);
      continue;
    }
    const tail = c.text.slice(claimedUntil - c.index);
    const remainder = tail.replace(/^[\s,;&/]+(?:and\s+)?/i, "");
    if (/^\d/.test(remainder)) {
      kept.push({
        text: remainder,
        index: c.index + (c.text.length - remainder.length),
        patternIndex: c.patternIndex,
      });
    }
  }
  kept.sort((a, b) => a.index - b.index || b.text.length - a.text.length);
  const claims: HoursClaimMatch[] = [];
  for (const c of kept) {
    const contained = claims.some(
      (k) => c.index >= k.index && c.index + c.text.length <= k.index + k.text.length,
    );
    if (!contained) claims.push({ text: c.text, index: c.index });
  }
  // Round 21: drop event times (see the doc above). The
  // statement prefix is the text since the last statement
  // boundary or the previous claim, whichever is nearer —
  // a previous claim (kept or dropped) bounds the next
  // statement, so an activity label never reaches past
  // its own row into a genuine hours row, and a dropped
  // event row still bounds what follows it.
  // Round 22: the form matters. A label-form row heads a
  // list whose following rows inherit its reading across
  // block breaks; a sentence-form event lends its reading
  // only to a list-joined row in the same block. The
  // exclusion is narrowed at every door (see the doc).
  type EventForm = "label" | "sentence";
  const activityNoun = String.raw`(?:class|session|lesson|workshop|seminar|clinic|camp|course|training|practice|rehearsal|meeting|tour|demonstration|demo|orientation|event|show|performance|recital|game|match|club|group|program|programme|activity|activities|special|storytime|playdate|lecture|workout)(?:es|s)?`;
  const framingAdjacent =
    /(?:\bopen|\bopening(?:\s+hours)?|\bhours)\s*(?::|are|is)?\s*$/i;
  const discourseLabel =
    /^(?:please\s+)?(?:note|update|announcement|reminder|attention|important|new|now)$/i;
  // Round 22 R5: availability labels assert when customers
  // are served (round 21 R2, colon form included).
  // R16: the class is customer access, not a word list
  // that misses kin — admission, visiting, entry,
  // check-in, doors, arrival, departure, boarding,
  // registration, and intake assert when customers are
  // served exactly as appointments do, at both doors and
  // with or without a trailing "Time".
  const availabilityLabel =
    /\b(?:appointments?|consultations?|bookings?|reservations?|walk[-\s]?ins?|drop[-\s]?offs?|pick[-\s]?ups?|admissions?|visiting|entr(?:y|ies)|check[-\s]?(?:ins?|outs?)|doors?|arrivals?|departures?|boarding|registrations?|enrollments?|enrolments?|intake|seating)\b/i;
  // Round 22 R6: a bare business noun — "clinic"/"practice"
  // with only an article or possessive before it — is the
  // business, not an activity. A qualifier ("Vaccination
  // clinic", "Yoga practice") names a session.
  const bareBusinessNoun = (words: string): boolean =>
    /^(?:(?:the|our|your|this|a|an)\s+)?(?:clinic|practice)s?$/i.test(
      words.trim(),
    );
  const activityNounRe = new RegExp(
    String.raw`\b` + activityNoun + String.raw`\b`,
    "i",
  );
  const activityWordRe = new RegExp(
    String.raw`^` + activityNoun + String.raw`$`,
    "i",
  );
  // R16: heads that positively name an activity period
  // ("Story Time", "Play Time"). A "… Time" head outside
  // this class and outside the activity nouns is checked,
  // never silently excluded — the lexicon's misses err
  // checked (L3's direction), so invented hours cannot
  // pass under an unclassifiable head.
  const activityPeriodHead =
    /\b(?:story|craft|toddler|nap|tea|play|quiet|snack|circle|music|reading|free|family|art|game|dance|swim|bath)\b/i;
  // R17: sentence shape by structure. A segment assigns
  // its row only as a clean noun phrase: a head noun with
  // at most one plain modifier, then only noun-phrase
  // furniture (prepositional phrases, adverbs, participle
  // phrases, conjunctions, schedule/times suffixes), or a
  // relative clause whose remainder after its verb is
  // that same furniture. Anything else — further clause
  // material after the relative verb, a non-furniture
  // tail after the head noun, a pronoun-first clause, a
  // plain modifier stack reading as subject-verb — is a
  // sentence and never governs, whatever verb it carries.
  // The finite-verb list remains one signal, never the
  // only one: an unlisted verb cannot turn a sentence
  // into a governing label.
  const finiteVerbRe =
    /\b(?:is|are|was|were|has|have|offers?|runs?|meets?|starts?|begins?|holds?|takes?|happens?|includes?|features?|provides?|welcomes?)\b/i;
  const segmentWords = (segment: string): string[] =>
    segment.toLowerCase().match(/[a-z][a-z'’-]*/g) ?? [];
  const prepositionWord =
    /^(?:for|in|at|on|with|by|of|to|from|during|before|after|under|over|near|around|through|per|via)$/;
  const determinerWord =
    /^(?:the|a|an|our|your|their|this|that|these|those|my|his|her|its|all|any|each|every|no)$/;
  const adverbWord =
    /^(?:weekly|daily|monthly|yearly|annually|seasonally|today|tonight|tomorrow|now|soon|here|there|online|downtown|outdoors|indoors|outside|inside|together|only|[a-z]+ly)$/;
  const adjectiveFurniture =
    /^(?:available|upcoming|seasonal|annual|weekly|daily|monthly|free|fun|new)$/;
  const nounPhraseWord = (word: string): boolean =>
    !prepositionWord.test(word) &&
    !determinerWord.test(word) &&
    !/^(?:and|or|we|you|they|he|she|it|i)$/.test(word);
  // Noun-phrase furniture: the only material that may
  // follow a head noun or a relative clause's verb in a
  // label. A prepositional phrase carries a determiner
  // and at most two noun words (plus a conjoined pair),
  // so clause material after it ("for kids fill
  // quickly") is left over and reads as a sentence.
  const furnitureTail = (words: string[]): boolean => {
    let i = 0;
    while (i < words.length) {
      const word = words[i];
      if (
        adverbWord.test(word) ||
        adjectiveFurniture.test(word) ||
        /ing$/.test(word) ||
        /^(?:schedule|times?|appointments?|hours)$/.test(word)
      ) {
        i += 1;
        continue;
      }
      if (/^(?:and|or)$/.test(word)) {
        let j = i + 1;
        let taken = 0;
        while (j < words.length && taken < 2 && nounPhraseWord(words[j])) {
          j += 1;
          taken += 1;
        }
        if (taken === 0) return false;
        i = j;
        continue;
      }
      if (prepositionWord.test(word)) {
        let j = i + 1;
        if (j < words.length && determinerWord.test(words[j])) j += 1;
        let taken = 0;
        while (j < words.length && taken < 2 && nounPhraseWord(words[j])) {
          j += 1;
          taken += 1;
        }
        if (taken === 0) return false;
        if (j < words.length && /^(?:and|or)$/.test(words[j])) {
          let k = j + 1;
          let joined = 0;
          while (k < words.length && joined < 2 && nounPhraseWord(words[k])) {
            k += 1;
            joined += 1;
          }
          if (joined > 0) j = k;
        }
        i = j;
        continue;
      }
      if (
        /^(?:this|next|every|each)$/.test(word) &&
        i + 1 < words.length &&
        nounPhraseWord(words[i + 1])
      ) {
        i += 2;
        continue;
      }
      return false;
    }
    return true;
  };
  // A trailing relative clause, read by shape: head
  // phrase, relative subject (pronoun, or possessive /
  // determiner plus noun, optionally behind that/which/
  // who), optional modal, one verb word — any verb word,
  // listed or not — then the remainder, which must be
  // furniture for the segment to stay a label.
  const relativeClauseOf = (
    words: string[],
  ): { head: string[]; remainder: string[] } | null => {
    for (let i = 1; i < words.length; i++) {
      let subjectEnd = -1;
      if (/^(?:that|which|who)$/.test(words[i])) {
        if (/^(?:we|you|they|he|she|it|i)$/.test(words[i + 1] ?? "")) {
          subjectEnd = i + 2;
        } else if (
          /^(?:our|your|their|the|this)$/.test(words[i + 1] ?? "") &&
          words[i + 2] !== undefined
        ) {
          subjectEnd = i + 3;
        } else {
          subjectEnd = i + 1;
        }
      } else if (/^(?:we|you|they|he|she|it|i)$/.test(words[i])) {
        subjectEnd = i + 1;
      } else if (
        /^(?:our|your|their|the|this)$/.test(words[i]) &&
        words[i + 1] !== undefined &&
        !prepositionWord.test(words[i - 1])
      ) {
        subjectEnd = i + 2;
      }
      if (subjectEnd < 0) continue;
      let verbIndex = subjectEnd;
      if (
        /^(?:can|could|will|would|may|might|do|does|did|have|has|had|shall|should)$/.test(
          words[verbIndex] ?? "",
        )
      ) {
        verbIndex += 1;
      }
      const verb = words[verbIndex];
      if (
        verb === undefined ||
        prepositionWord.test(verb) ||
        determinerWord.test(verb) ||
        /^(?:and|or)$/.test(verb)
      ) {
        continue;
      }
      return {
        head: words.slice(0, i),
        remainder: words.slice(verbIndex + 1),
      };
    }
    return null;
  };
  const clauseShapedSegment = (segment: string): boolean => {
    const words = segmentWords(segment);
    if (words.length === 0) return false;
    if (/^(?:we|you|they|he|she|it|i)$/.test(words[0])) return true;
    const relative = relativeClauseOf(words);
    if (relative && !furnitureTail(relative.remainder)) return true;
    if (!relative && finiteVerbRe.test(segment)) return true;
    const headWords = relative ? relative.head : words;
    // An invitation naming its activity ("Join us for
    // puppy class") is label form (R1), not a sentence
    // hiding hours.
    if (
      /^(?:join|book|visit|come|reserve|register|try|take)$/.test(words[0]) &&
      headWords.some((w) => activityWordRe.test(w))
    ) {
      return false;
    }
    let headIndex = -1;
    headWords.forEach((word, index) => {
      if (activityWordRe.test(word)) headIndex = index;
    });
    if (
      headIndex < 0 &&
      /^(?:time|times|schedule)$/.test(headWords[headWords.length - 1] ?? "")
    ) {
      headIndex = headWords.length - 1;
    }
    if (headIndex < 0) return false;
    if (!furnitureTail(headWords.slice(headIndex + 1))) return true;
    // At most one plain modifier before the head noun;
    // further modifiers are determiners, possessives,
    // adverbial adjectives, -ing forms, activity nouns,
    // or activity-period names. A plain stack ("Staff
    // lead classes", "Kids love classes") reads as
    // subject-verb and never governs.
    const plainModifiers = headWords
      .slice(0, headIndex)
      .filter(
        (word) =>
          !determinerWord.test(word) &&
          !/^(?:and|or)$/.test(word) &&
          !adverbWord.test(word) &&
          !adjectiveFurniture.test(word) &&
          !/ing$/.test(word) &&
          !activityWordRe.test(word) &&
          !activityPeriodHead.test(word),
      );
    return plainModifiers.length > 1;
  };
  // The label reading of one label segment (colon label, or
  // a heading/label segment governing the row under it):
  // "label" when the segment assigns its row to an
  // activity or named thing, null when it keeps the row
  // checked. `colon` mirrors the two doors: a named-thing
  // label owns its row only with the colon ("Yoga:"),
  // while an activity noun owns it bare ("Classes").
  const labelFormOf = (words: string, colon: boolean): EventForm | null => {
    const trimmed = words.trim();
    if (trimmed === "" || trimmed.split(/\s+/).length > 6) return null;
    if (discourseLabel.test(trimmed)) return null;
    // R11: named events assign their rows even though
    // their names carry framing words ("Open House",
    // "Grand Opening", "Happy Hours").
    if (/\b(?:open\s+house|grand\s+opening|happy\s+hours?)\b/i.test(trimmed)) {
      return "label";
    }
    // R11: hours framing keeps the row checked even when
    // an activity or business noun stands in the segment
    // ("Clinic Opening Hours", "Class Hours").
    if (/\b(?:hours|opening|open)\b/i.test(trimmed)) return null;
    const hasActivity = activityNounRe.test(trimmed);
    // Availability asserts when customers are served,
    // unless the label names an activity ("Class
    // appointments:" is that activity's row).
    if (availabilityLabel.test(trimmed) && !hasActivity) return null;
    if (hasActivity) {
      if (bareBusinessNoun(trimmed)) return null;
      // A business noun named with its schedule is the
      // business's schedule, checked (R6 extended).
      if (
        /^(?:(?:the|our|your|this|a|an)\s+)?(?:clinic|practice)s?\s+(?:schedule|times?)$/i.test(
          trimmed,
        )
      ) {
        return null;
      }
      return "label";
    }
    // R15/R16: a singular "… Time" segment assigns its
    // row to an activity only when its head positively
    // names an activity period ("Story Time", "Craft
    // Time", "Play Time"), at both doors. Framing,
    // availability, customer-access, and
    // business/seasonal heads ("Closing Time",
    // "Visiting Time", "Last Entry Time", "Holiday
    // Time") are the business's hours and stay checked;
    // a head in neither class ("Wait Time", "Zebra
    // Time") is checked too — unclassifiable is never
    // silently excluded. A business noun with its time
    // was already returned checked above.
    const timeLabel = trimmed.match(/^(.+?)\s+time$/i);
    if (timeLabel) {
      if (
        /\b(?:closing|business|store|shop|office|local|current|summer|winter|holiday|seasonal|delivery)\b/i.test(
          timeLabel[1],
        ) ||
        availabilityLabel.test(timeLabel[1])
      ) {
        return null;
      }
      return activityPeriodHead.test(timeLabel[1]) ? "label" : null;
    }
    // A schedule or plural-times segment naming no
    // activity noun is checked (closed limit L4); a bare
    // "Time" segment names nothing and is checked too.
    if (/\b(?:schedule|times?)\b/i.test(trimmed)) return null;
    return colon ? "label" : null;
  };
  // R12: a venue phrase — "at our studio", "in the park",
  // "with our trainers". It carries no day, time, hours
  // framing, or comma clause; those end the statement.
  const venuePhrase = String.raw`(?:\s+(?:at|in|with)\s+(?:the\s+|our\s+|your\s+|a\s+|an\s+)?[A-Za-z][\w'’-]*\b(?:\s+[A-Za-z][\w'’-]*\b){0,3})?`;
  const isEventTime = (
    claim: HoursClaimMatch,
    prevEnd: number,
  ): EventForm | null => {
    // Round 22 R7: opening-hours framing inside the matched
    // claim ("open weekdays 9 AM – 8 PM") wins over an
    // earlier activity clause in the same statement.
    if (/^\s*open\b/i.test(claim.text)) return null;
    const before = text.slice(0, claim.index);
    const boundary = Math.max(
      before.lastIndexOf("."),
      before.lastIndexOf("!"),
      before.lastIndexOf("?"),
      before.lastIndexOf(";"),
      before.lastIndexOf("\n"),
      before.lastIndexOf("\f"),
    );
    const prefix = text.slice(Math.max(boundary + 1, prevEnd), claim.index);
    // R1/R9: "open house" and "grand opening" are events,
    // not opening-hours framing. Heading its row — colon
    // label, bare row-initial, table cell — the event name
    // is label form and following list rows inherit;
    // embedded in a sentence it is sentence form.
    const eventName = prefix.match(
      /\b(?:open\s+house|grand\s+opening)(\s*:)?\s*$/i,
    );
    if (eventName) {
      const beforeEvent = prefix.slice(0, eventName.index).trim();
      return eventName[1] !== undefined ||
        /^(?:the|our|a|an)?$/i.test(beforeEvent)
        ? "label"
        : "sentence";
    }
    // R1/R11, label form: a named label owns its row,
    // classified by labelFormOf — which itself keeps
    // hours-framed and availability labels checked, so
    // the label verdict precedes the framing test below
    // ("Happy Hours:" is a named event, not framing).
    const label = prefix.match(/([A-Za-z][A-Za-z'’&\- ]{0,48}):\s*$/);
    if (label) {
      // R17: a sentence-shaped colon label ("Our classes
      // fill quickly:") owns nothing; the row is checked.
      return clauseShapedSegment(label[1])
        ? null
        : labelFormOf(label[1], true);
    }
    // R2: opening-hours framing governing the range wins.
    if (framingAdjacent.test(prefix)) return null;
    // R1, bare label heading the row ("Class weekdays …",
    // "Class on Monday: …", "Happy hour weekdays …",
    // "Lunch special Monday …"). Round 22 R6: a bare
    // business noun heading the row ("Clinic Monday …",
    // "Visit our clinic Monday …") is the business.
    if (/\bhappy\s+hour\s*$/i.test(prefix)) return "label";
    const bareLabel = prefix.match(
      new RegExp(
        String.raw`\b(` + activityNoun + String.raw`)(?:\s+(?:on|every|each))?\s*$`,
        "i",
      ),
    );
    if (bareLabel) {
      const noun = bareLabel[1].toLowerCase();
      if (noun === "clinic" || noun === "practice") {
        const head = prefix.slice(0, bareLabel.index).trim();
        const qualifier = head.match(/([A-Za-z]+)$/)?.[1]?.toLowerCase();
        if (
          qualifier === undefined ||
          /^(?:the|our|your|this|a|an|visit|at|to)$/.test(qualifier)
        ) {
          return null;
        }
      }
      return "label";
    }
    // R1, activity subject of a scheduling verb ("Our free
    // class runs …", "Yoga sessions meet …", "The workshop
    // is held …", "Our free class is closed on Monday").
    // Round 22 R7: the verb governs the claim directly —
    // only scheduling furniture may stand between verb and
    // claim, so an earlier clause ("Classes are available
    // by reservation, and we are open …") never swallows
    // the statement. R6: a bare business-noun subject
    // ("The clinic is closed on Monday") is the business.
    const subject = prefix.match(
      new RegExp(
        String.raw`\b(` + activityNoun + String.raw`)` + venuePhrase +
          String.raw`(?:\s+\w+){0,3}?\s+(?:runs?|meets?|starts?|begins?|held|takes\s+place|offered|scheduled|happens?|is|are|was|were)(?:\s+(?:held|scheduled|offered|available|on|every|each|from|at|for|now|weekly))*\s*$`,
        "i",
      ),
    );
    if (subject) {
      const noun = subject[1].toLowerCase();
      if (noun === "clinic" || noun === "practice") {
        const head = prefix.slice(0, subject.index).trim();
        const qualifier = head.match(/([A-Za-z]+)$/)?.[1]?.toLowerCase();
        if (
          qualifier === undefined ||
          /^(?:the|our|your|this|a|an)$/.test(qualifier)
        ) {
          return null;
        }
      }
      return "sentence";
    }
    // R1, activity as the object of a booking ("Book a
    // class …"). Round 22 R7: only scheduling furniture
    // may stand between the booked activity and the claim
    // ("Book a class today, Monday: …" is a new statement).
    if (
      new RegExp(
        String.raw`\b(?:book|reserve|join|try|take|sign\s+up\s+for|register\s+for)\b[^.!?;\n\f]{0,40}?\b` +
          activityNoun +
          String.raw`\b` + venuePhrase +
          String.raw`(?:\s+(?:on|every|each|this|next|today|now|online|here|from|at|for))*\s*$`,
        "i",
      ).test(prefix)
    ) {
      return "sentence";
    }
    // R1, invitation with the activity named after the
    // range ("Join us Saturday 10 AM – 11 AM for puppy
    // class"). Without the activity suffix the same
    // invitation is genuine hours ("Visit us 9 AM – 8 PM
    // on Monday") and stays checked. Round 22: the
    // activity ends the invitation — trailing copy
    // ("… for class schedules") is not the activity.
    const after = text.slice(claim.index + claim.text.length);
    const suffix = after.split(/[.!?;\n\f]/, 1)[0];
    if (
      /\b(?:join|come|visit|stop\s+by)\b/i.test(prefix) &&
      new RegExp(
        String.raw`^\s*(?:for|to)\b[^.!?;\n\f]{0,48}?\b` + activityNoun +
          String.raw`\b` + venuePhrase +
          String.raw`(?:\s+(?:today|tonight|this|next|weekly|downtown|here|there|online|outside|indoors|outdoors))*(?:\s*,[^.!?;\n\f]*)?\s*$`,
        "i",
      ).test(suffix)
    ) {
      return "sentence";
    }
    // Round 22 R4: a heading or label segment governing
    // the first row under it assigns that row. The prefix
    // since the last boundary carries no words of its own;
    // the last non-empty segment in the gap since the
    // previous claim is the governing segment ("Classes"
    // over its list rows, "Visit the shop" over shop
    // hours, "Opening Hours" over checked rows).
    if (!/[A-Za-z]/.test(prefix)) {
      const gap = text.slice(prevEnd, claim.index);
      const parts = gap.split(/([.!?;\n\f])/);
      let segment: string | undefined;
      let terminator = "";
      for (let i = parts.length - 1; i >= 0; i--) {
        const part = parts[i].trim();
        if (part !== "" && !/^[.!?;\n\f]$/.test(part)) {
          segment = part;
          terminator = parts[i + 1] ?? "";
          break;
        }
      }
      // R10/R14/R17: a sentence never governs. The
      // governing segment must be a clean noun phrase —
      // no sentence-ending punctuation, and no clause
      // shape read by structure ("We offer classes for
      // all ages.", "Our classes are fun.", "Classes we
      // offer fill quickly"). A noun phrase with a
      // trailing relative clause ("Workshops We Offer",
      // "Classes You Can Take") is still a label. A
      // prior section's sentence therefore never labels
      // the next section's hours.
      if (
        segment !== undefined &&
        !/\d/.test(segment) &&
        !/[.!?]/.test(terminator) &&
        !clauseShapedSegment(segment)
      ) {
        const colon = /:\s*$/.test(segment);
        return labelFormOf(segment.replace(/:\s*$/, ""), colon);
      }
    }
    return null;
  };
  const openingHoursClaims: HoursClaimMatch[] = [];
  let prevEnd = 0;
  let prevForm: EventForm | null = null;
  for (const claim of claims) {
    const gap = text.slice(prevEnd, claim.index);
    // R3/R4: rows in an unbroken list under an activity
    // label belong to that label. Inheritance never
    // crosses a section break, a statement boundary, or
    // gap words that are not list furniture; across a
    // block break it continues only from a label-form
    // row; after a sentence-form event it needs a list
    // joiner in the same block.
    const gapWords = gap.match(/[A-Za-z][A-Za-z'’-]*/g) ?? [];
    // R13: framing inside the claim defeats inheritance.
    // Inheritance assigns only a bare row; a row carrying
    // its own explicit opening framing ("Open weekdays
    // 9 AM – 8 PM" after an open-house row) is read on
    // its own statement (R2/R7), at any boundary shape.
    const inherited: boolean =
      prevForm !== null &&
      !/^\s*open\b/i.test(claim.text) &&
      !/[.!?;\f]/.test(gap) &&
      gapWords.every((w) => /^(?:and|or)$/i.test(w)) &&
      (prevForm === "label" ||
        (!/\n/.test(gap) && /(?:[,/&]|\b(?:and|or)\b)/i.test(gap)));
    const form: EventForm | null = inherited
      ? prevForm
      : isEventTime(claim, prevEnd);
    if (form === null) openingHoursClaims.push(claim);
    prevEnd = claim.index + claim.text.length;
    prevForm = form;
  }
  return openingHoursClaims;
}

/**
 * The day set a claim names (rounds 17–18): the shared
 * parser's named/collective reading. The collective grammar
 * lives in the parser's day-token stream, so the claim side
 * and the facts side recognize exactly the same phrasings
 * with the same day sets — an accepted collective therefore
 * always yields its days, and the trace below can never pool
 * its clock times across days it never checked. Exported
 * for the composer's plan-row trace, which reads a row's
 * day group by the same grammar (with abbreviated weekday
 * labels) instead of dropping an "Each day" row as day-less.
 */
export function hoursClaimDaySet(
  claim: string,
  opts: { abbreviated?: boolean } = {},
): Set<number> {
  return daySetFromText(claim, {
    collectives: true,
    abbreviated: opts.abbreviated ?? false,
  });
}

/**
 * Is an opening-hours claim traceable to the provided facts? The
 * claim traces verbatim, or — for a time-range claim — when every
 * weekday it names carries the claim's range EXACTLY in the
 * schedule the facts state for that weekday: same open, same
 * close, from one stated range (round 5: times and days are
 * paired, not pooled — Monday's range no longer passes as
 * Tuesday's; PR #1362 follow-up Fix 1: the pairing is by RANGE,
 * not by endpoint set — over a split shift the stitched claim
 * "9 AM – 5 PM" no longer traces on 9–1 + 2–5, because the
 * business never stated those continuous hours; the composer
 * has always traced plan rows by this exact-range rule). A
 * closed claim traces when the facts state that day closed.
 * Anything weaker (the round-1 weekday+any-digit fallback) let
 * invented rows ride on unrelated numbers.
 *
 * Exported for the placeholder settlement, which must judge
 * hours EXACTLY as this guard does (PR #1362 follow-up, Fix 2)
 * — one trace rule, two callers, no second copy to drift.
 */
export function hoursClaimIsTraceable(claim: string, facts: string): boolean {
  const claimTimes = extractTimesInText(claim);
  const claimDays = hoursClaimDaySet(claim);
  const schedule = parseBusinessHours(facts, GUARD_HOURS_OPTIONS);
  if (facts.includes(claim)) {
    // Verbatim provenance, narrowed round 19 only where
    // the facts schedule contradicts the claim: a claim
    // that is a substring of a qualified statement ("open
    // daily" inside "open daily except weekends") drops
    // the qualifier, and the exception is not droppable
    // furniture. A closed/excepted claimed day with no
    // stated replacement hours, or a timed claim a
    // claimed day does not carry exactly, falls through
    // to the schedule trace below.
    const contradicted =
      !/\bclosed\b/.test(claim) &&
      [...claimDays].some(
        (d) =>
          schedule.closedDays.has(d) ||
          (schedule.exceptedDays.has(d) &&
            (schedule.days[d]?.ranges.length ?? 0) === 0) ||
          (claimTimes.length >= 2 &&
            claimTimes.length % 2 === 0 &&
            !scheduleHasExactRange(
              schedule,
              d,
              claimTimes[0],
              claimTimes[1],
            )),
      );
    if (!contradicted) return true;
  }
  // Round 14: a mixed closed-plus-times claim must trace BOTH
  // halves. Checking only the times let a false closure ride
  // on tracing hours; checking only the closure let invented
  // times ride on a tracing closed day.
  if (/\bclosed\b/.test(claim)) {
    // A closed claim traces when the facts state THAT day
    // closed (round 8: the previous test — the day named
    // anywhere in the facts plus "closed" anywhere — traced
    // "Monday: Closed" from facts that closed only the
    // weekend).
    const closedTraces =
      claimDays.size > 0 &&
      [...claimDays].every((d) => schedule.closedDays.has(d));
    if (!closedTraces) return false;
    if (claimTimes.length === 0) return true;
  }
  if (claimTimes.length === 0) {
    // Round 18: a timeless day-group statement ("open on
    // weekdays") asserts days, not times. It traces when
    // every day in the group carries stated hours in the
    // facts, or when the facts state the group open in the
    // same timeless form (read by the same claim grammar);
    // a closed or unstated day in the group flags. It
    // vouches for no clock time — a timed claim beside it
    // is enumerated and checked on its own.
    if (claimDays.size === 0) return false;
    if ([...claimDays].some((d) => schedule.closedDays.has(d))) return false;
    if ([...claimDays].every((d) => (schedule.days[d]?.ranges.length ?? 0) > 0)) {
      return true;
    }
    // Round 19: an excepted day with no stated replacement
    // hours is not an open day. The timeless facts fallback
    // below read only "open daily" out of "Open daily
    // except Sunday" and vouched for the excepted Sunday;
    // the exception is part of the facts reading. (An
    // excepted day carrying its own hours returned true
    // above — it is open, on its own schedule.)
    if ([...claimDays].some((d) => schedule.exceptedDays.has(d))) return false;
    return hoursClaimsInText(facts).some((factClaim) => {
      if (!/^open\b/i.test(factClaim.text)) return false;
      if (/\bclosed\b/i.test(factClaim.text)) return false;
      if (extractTimesInText(factClaim.text).length > 0) return false;
      const factDays = hoursClaimDaySet(factClaim.text);
      return [...claimDays].every((d) => factDays.has(d));
    });
  }
  if (claimTimes.length >= 2) {
    if (claimDays.size === 0) {
      // No day or accepted collective named: keep the pooled
      // test. The class-11 patterns always name a day or a
      // collective group (round 17), so this is defensive
      // only — a collective claim never pools its times.
      const factsTimes = extractTimesInText(facts);
      return claimTimes.every((t) => factsTimes.includes(t));
    }
    // The claim's times are (open, close) pairs in text order;
    // each pair must be one range the facts state for the day.
    // An odd count cannot pair up — it does not trace.
    if (claimTimes.length % 2 !== 0) return false;
    return [...claimDays].every((d) => {
      for (let i = 0; i + 1 < claimTimes.length; i += 2) {
        if (!scheduleHasExactRange(schedule, d, claimTimes[i], claimTimes[i + 1])) {
          return false;
        }
      }
      return true;
    });
  }
  return false;
}

/** Longest run of consecutive words from `a` that appears consecutively in `b`. */
function longestCommonWordRun(a: string[], b: string[]): number {
  let best = 0;
  let prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : 0;
      if (cur[j] > best) best = cur[j];
    }
    prev = cur;
  }
  return best;
}

/**
 * Does a quote trace to the provided facts? Verbatim (normalized)
 * containment, or a near-verbatim run: 80%+ of the quote's words in
 * one unbroken run inside the facts. A reshuffle of the facts' own
 * marketing words does not trace — the same rule the compose-side
 * provenance check applies (site-compose quoteTracesToBrief).
 */
function quoteTracesToFacts(quote: string, facts: string): boolean {
  const norm = (s: string): string =>
    s.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
  const q = norm(quote);
  const f = norm(facts);
  if (!q || !f) return false;
  if (f.includes(q)) return true;
  const qWords = q.split(" ");
  if (qWords.length < 4) return false;
  const run = longestCommonWordRun(qWords, f.split(" "));
  return run >= 4 && run * 5 >= qWords.length * 4;
}

/** First-person customer voice — the endorsement shape. A bare
 *  blockquote speaking as the customer ("My dog has never looked
 *  better") reads as a review wherever it sits; a third-person
 *  statement with no customer voice (a warranty, a policy) does
 *  not, and is not this class's business. */
const CUSTOMER_VOICE_RE =
  /\b(?:my|our)\b|\bI\s+(?:was|am|have|had|took|brought|went|came|love|loved|recommend|would)\b|\bwe\s+(?:were|are|have|had|took|brought|went|came|love|loved|recommend)\b/i;

const REVIEW_HEADING_RE =
  /\btestimonials?\b|\breviews?\b|\bkind words\b|\bpraise\b|what (?:our )?(?:customers|clients|guests|patients) say/i;

/**
 * Find a quoted endorsement with NO attribution inside a
 * testimonial-shaped block: a testimonials section, a quote figure
 * (the site.compose shape), or a blockquote. Blocks carrying an
 * attribution are class 9's territory and are skipped, as are
 * labeled samples (class 13's). Returns the passage's plain text
 * and the raw snippet for excerpting, or null.
 *
 * Round 3 (PR #1362 Greptile): the bare-blockquote branch is
 * scoped to endorsement-shaped content. A blockquote is the
 * generic pull-quote element — sites quote their own warranty
 * and policy statements in it — so a bare blockquote counts as a
 * customer review only with a review context (inside a
 * testimonials/review section, or under a review-shaped heading)
 * or endorsement markers (first-person customer voice). The
 * testimonials-section and figure.quote branches are unchanged:
 * those shapes ARE reviews by construction, and they carry the
 * thread-3 backstop.
 */
function matchUnattributedTestimonials(
  content: string,
): Array<{ text: string; raw: string }> {
  const plain = (s: string): string =>
    s
      .replace(/<[^>]*>/g, " ")
      .replace(/&ldquo;|&rdquo;/g, '"')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&amp;/g, "&")
      .replace(/\s+/g, " ")
      .trim();
  // A section is a CONTAINER: only an actual quoted passage inside
  // it is an endorsement. A quote figure / blockquote IS the
  // endorsement, so its whole text counts when it carries no
  // explicit quote marks.
  const blocks: Array<{ html: string; containerOnly: boolean }> = [];
  for (const m of content.matchAll(/<section\b[^>]*(?:id|class)="[^"]*testimonial[^"]*"[^>]*>([\s\S]*?)<\/section>/gi)) {
    blocks.push({ html: m[1], containerOnly: true });
  }
  for (const m of content.matchAll(/<figure\b[^>]*class="[^"]*\bquote\b[^"]*"[^>]*>([\s\S]*?)<\/figure>/gi)) {
    blocks.push({ html: m[1], containerOnly: false });
  }
  // Review context for the blockquote scope: spans of sections
  // named for testimonials/reviews, and every heading's position
  // (the nearest heading above a blockquote is its context).
  const reviewSectionSpans: Array<readonly [number, number]> = [];
  for (const m of content.matchAll(/<section\b[^>]*(?:id|class)="[^"]*(?:testimonial|review)[^"]*"[^>]*>[\s\S]*?<\/section>/gi)) {
    reviewSectionSpans.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
  }
  const headings: Array<{ at: number; text: string }> = [];
  for (const m of content.matchAll(/<h[1-4]\b[^>]*>([\s\S]*?)<\/h[1-4]>/gi)) {
    headings.push({ at: m.index ?? 0, text: plain(m[1]) });
  }
  for (const m of content.matchAll(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi)) {
    const at = m.index ?? 0;
    const inReviewSection = reviewSectionSpans.some(([s, e]) => at >= s && at < e);
    let underReviewHeading = false;
    if (!inReviewSection) {
      let nearest = "";
      for (const h of headings) {
        if (h.at >= at) break;
        nearest = h.text;
      }
      underReviewHeading = REVIEW_HEADING_RE.test(nearest);
    }
    if (!inReviewSection && !underReviewHeading && !CUSTOMER_VOICE_RE.test(plain(m[1]))) {
      continue;
    }
    blocks.push({ html: m[1], containerOnly: false });
  }
  // Round 14: EVERY unattributed endorsement is returned, in
  // block order — every quoted passage in a container block,
  // not only the first — so a traced quote cannot shield an
  // invented one behind it.
  const found: Array<{ text: string; raw: string }> = [];
  for (const { html: block, containerOnly } of blocks) {
    if (/<cite\b/i.test(block)) continue;
    // Passages are extracted from the block's PLAIN text: on raw
    // markup a "quoted passage" regex matches attribute-delimited
    // fragments (class="…" spans) and reads tag soup as a review.
    const text = plain(block);
    if (new RegExp(`(?:—|–|―|--)\\s*${PERSON_NAME_RE.source}`).test(text)) continue;
    if (new RegExp(String.raw`\b(sample|example)` + PHRASE_SEP + String.raw`review\b`, "i").test(block)) continue;
    const quoted = [
      ...text.matchAll(/"([^"]{20,600})"/g),
      ...text.matchAll(/“([^“”]{20,600})”/g),
    ].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (quoted.length > 0) {
      for (const q of quoted) {
        const passage = q[1].trim();
        if (passage.length >= 20) found.push({ text: passage, raw: q[0] });
      }
    } else if (!containerOnly && text.length >= 20) {
      found.push({ text, raw: text.slice(0, 60) });
    }
  }
  return found;
}

/**
 * Find a quoted endorsement attributed to a named person.
 *
 * Shapes covered:
 * - `<cite>Name</cite>` — the semantic attribution element; the
 *   site.compose testimonials renderer emits exactly this.
 * - A `<blockquote>…</blockquote>` whose text contains a personal
 *   name after an attribution dash, or whose following text does.
 * - A typographic/straight-quoted passage (≥ 20 chars) followed
 *   within ~200 chars by "— Name" / "– Name" / "-- Name".
 *
 * Returns every attributed endorsement (round 14: a traceable
 * or labeled first review must not shield an invented second),
 * each with the attributed name and the text to excerpt.
 */
function matchAttributedTestimonials(
  rawContent: string,
): Array<{ name: string; matched: string }> {
  // Attribute values are not endorsements: a gallery alt like
  // "Spring Lake Dog Grooming — Pet Services in Spring Lake, MI photo 1"
  // otherwise reads as a quoted review attributed to "Pet Services"
  // (2026-12-12 dog build). Strip attributes, keep bare tags so the
  // <cite>/<blockquote> shapes still match.
  const content = rawContent.replace(/<(\/?)([a-zA-Z][\w-]*)(?:\s[^>]*)?>/g, "<$1$2>");
  const found: Array<{ name: string; matched: string; index: number }> = [];
  // <cite> attribution holding a personal name.
  const citeRe = /<cite[^>]*>\s*([^<]{2,80}?)\s*<\/cite>/gi;
  for (let m = citeRe.exec(content); m !== null; m = citeRe.exec(content)) {
    const name = m[1].match(PERSON_NAME_RE);
    if (name) found.push({ name: name[0], matched: m[0], index: m.index });
  }

  // Quote segments: blockquote bodies and quoted passages.
  const quoteRe =
    /<blockquote[^>]*>([\s\S]{10,1200}?)<\/blockquote>|&ldquo;([\s\S]{20,600}?)&rdquo;|“([^“”]{20,600})”|"([^"]{20,600})"/gi;
  for (let m = quoteRe.exec(content); m !== null; m = quoteRe.exec(content)) {
    const quoteText = m[1] ?? m[2] ?? m[3] ?? m[4] ?? "";
    // Attribution may sit inside the quote block (blockquote footer /
    // cite) or in the text right after the closing quote.
    const after = content.slice(m.index + m[0].length, m.index + m[0].length + 200);
    const insideDash = quoteText.match(
      new RegExp(`(?:—|–|―|--)\\s*(${PERSON_NAME_RE.source})`),
    );
    if (insideDash) {
      found.push({ name: insideDash[1], matched: m[0], index: m.index });
      continue;
    }
    const insideCite = quoteText.match(/<cite[^>]*>\s*([^<]{2,80}?)\s*<\/cite>/i);
    if (insideCite) {
      const name = insideCite[1].match(PERSON_NAME_RE);
      if (name) {
        found.push({ name: name[0], matched: m[0], index: m.index });
        continue;
      }
    }
    const afterDash = after.match(
      new RegExp(`^\\s*(?:<[^>]+>\\s*)*(?:—|–|―|--)\\s*(${PERSON_NAME_RE.source})`),
    );
    if (afterDash) {
      found.push({ name: afterDash[1], matched: m[0] + after.slice(0, 60), index: m.index });
    }
  }

  return found
    .sort((a, b) => a.index - b.index)
    .map(({ name, matched }) => ({ name, matched }));
}

export interface FabricationCheckpointResult {
  /** False when no scannable file could be read — the check renders no opinion. */
  applies: boolean;
  violations: FabricationViolation[];
}

/**
 * Build-settlement adapter (FR-074): run the same guard the publish
 * gate runs over the files a build just wrote, read through the
 * caller's readFile — the shape the agent loop's read-back judges
 * already use at settlement (header/nav, design contract, image
 * topics). An unreadable file renders no opinion for that file; when
 * nothing scannable could be read at all, `applies` is false so the
 * caller never dresses an unknown up as a pass or a fail.
 */
export async function checkFabricatedContent(input: {
  candidatePaths: string[];
  readFile: (path: string) => Promise<{ content: string }>;
  /** User-provided business facts, forwarded to the claim classes. */
  providedFacts?: string;
}): Promise<FabricationCheckpointResult> {
  const files: FabricationCheckFile[] = [];
  for (const path of input.candidatePaths ?? []) {
    if (!path || !isScannable(path)) continue;
    try {
      const { content } = await input.readFile(path);
      if (content) files.push({ path, content });
    } catch {
      // Unreadable — no opinion for this file.
    }
  }
  if (files.length === 0) return { applies: false, violations: [] };
  const result = validateNoFabricatedContent({
    files,
    providedFacts: input.providedFacts,
    // Build settlement is where a shipped placeholder does its
    // damage (Run 13): the check reads the stored page, so markers
    // printed on it fail here (class 13).
    flagPlaceholderContent: true,
  });
  return { applies: true, violations: result.violations };
}

/**
 * Compose the provided-facts text for the claim classes from a
 * business profile (or any record with these fields): everything the
 * user actually stated about their business, in one searchable blob.
 * Returns undefined when there is nothing to trace against.
 */
export function providedFactsText(profile: {
  description?: string;
  businessName?: string;
  location?: string;
  phone?: string;
  email?: string;
  services?: string[];
} | null | undefined): string | undefined {
  if (!profile) return undefined;
  const parts = [
    profile.description,
    profile.businessName,
    profile.location,
    profile.phone,
    profile.email,
    ...(profile.services ?? []),
  ].filter((p): p is string => typeof p === "string" && p.trim().length > 0);
  return parts.length > 0 ? parts.join("\n") : undefined;
}

/**
 * Settlement message for a fabrication failure, in the voice of the
 * sibling read-back judges: the page WAS written, but its content is
 * not real yet — with the first guard message (already plain-language
 * and section-naming) carried through.
 */
export function fabricationFailureMessage(violations: FabricationViolation[]): string {
  const first = violations[0];
  if (!first) {
    return "I wrote the page, but some of its content isn't real yet, so I can't confirm this build landed as intended. Please try again.";
  }
  const more =
    violations.length > 1 ? ` (${violations.length} content problems in total.)` : "";
  return (
    `I wrote the page, but some of its content isn't real yet, so I can't confirm this build landed as intended.${more} ` +
    first.message
  );
}
