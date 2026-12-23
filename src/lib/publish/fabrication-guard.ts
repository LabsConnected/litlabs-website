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

/** Short excerpt around the first occurrence of `needle` in `content`. */
/**
 * The visible-text projection of a markup file: every tag collapses
 * to a single space, so text split across sibling elements ("<span>
 * Monday – Friday</span><span>9 AM – 5 PM</span>") reads as the
 * continuous phrase a visitor sees. Detection that depends on phrase
 * ADJACENCY (opening-hours claims) must run on this projection — on
 * raw markup the tags sit between the words and the phrase never
 * matches (run 6, 2026-12-20: invented hours shipped as real facts
 * while bare-token prices were caught). Shared with the placeholder
 * settlement, whose locator runs the same patterns over an
 * index-mapped form of this projection so detection and substitution
 * can never drift apart.
 */
export function visibleTextProjection(content: string): string {
  return content.replace(/<!--[\s\S]*?-->|<[^>]*>/g, " ");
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
      if (haystack.includes(name.toLowerCase())) {
        add(
          "Testimonials",
          `Your Testimonials section still shows the template's example review ("${name}"). ` +
            `Replace it with a real review from one of your own customers before publishing.`,
          file.path,
          excerpt(content, name),
        );
      }
    }

    // 2. LiTT-marketing / placeholder hero & CTA copy.
    for (const { section, phrase } of FABRICATED_COPY) {
      if (haystack.includes(phrase.toLowerCase())) {
        add(
          section,
          `Your ${section} still says "${phrase}". ` +
            `Write your own words about your business before publishing.`,
          file.path,
          excerpt(content, phrase),
        );
      }
    }

    // 3. Fake logo cloud: the "trusted by" heading plus at least two of the
    //    fake company names, or at least four of the names together.
    const logoHits = countMatches(haystack, FAKE_LOGO_NAMES);
    const hasLogoHeading = haystack.includes(FAKE_LOGO_HEADING.toLowerCase());
    if ((hasLogoHeading && logoHits >= 2) || logoHits >= 4) {
      add(
        "Logo cloud",
        `Your logo cloud still lists the template's example companies (${FAKE_LOGO_NAMES.slice(0, 3).join(", ")}, …). ` +
          `Replace them with businesses you actually work with before publishing.`,
        file.path,
        excerpt(content, hasLogoHeading ? FAKE_LOGO_HEADING : FAKE_LOGO_NAMES.find((n) => haystack.includes(n.toLowerCase())) ?? ""),
      );
    }

    // 4. Invented pricing table: all three plan names with at least two of
    //    the fake prices, or at least two of the fake plan descriptions.
    const planNameHits = countMatches(haystack, FAKE_PRICING_PLAN_NAMES);
    const priceHits = countMatches(haystack, FAKE_PRICING_PRICES);
    const descHits = countMatches(haystack, FAKE_PRICING_DESCRIPTIONS);
    if ((planNameHits === FAKE_PRICING_PLAN_NAMES.length && priceHits >= 2) || descHits >= 2) {
      add(
        "Pricing",
        `Your pricing section still shows the template's example plans and prices ($0/$29/$99). ` +
          `Set your own plan names and prices before publishing.`,
        file.path,
        excerpt(content, FAKE_PRICING_DESCRIPTIONS.find((d) => haystack.includes(d.toLowerCase())) ?? "$29"),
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
    const phoneMatch = visibleContent.match(/\b\d{3}\D{0,2}555[-.\s](\d{4})\b/);
    if (phoneMatch) {
      const line = parseInt(phoneMatch[1], 10);
      if (!(line >= 100 && line <= 199)) {
        add(
          "Contact details",
          `Your Contact details section still shows a made-up phone number (${phoneMatch[0].trim()}). ` +
            `Replace it with your real business phone number before publishing.`,
          file.path,
          excerpt(visibleContent, phoneMatch[0]),
        );
      }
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
      visibleContent.match(/lorem ipsum/i) ??
      visibleContent.match(/\b(?:placeholder|sample|dummy) text\b/i) ??
      visibleContent.match(/\btext goes here\b/i);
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
    const ratingMatch =
      visibleContent.match(/\b[0-5]\.\d\s*(?:\/\s*5\b|out of\s+5\b|stars?\b)/i) ??
      visibleContent.match(/\b[1-5](?:\.\d)?\s*[-–]\s*star\b/i) ??
      visibleContent.match(/\brating\s*(?:of|:)?\s*[0-5]\.\d\b/i) ??
      visibleContent.match(/\brated\s+(?:at\s+)?[0-5]\.\d\b/i) ??
      visibleContent.match(/(?:★|☆)\s*[0-5]\.\d/) ??
      visibleContent.match(/\b[0-5]\.\d\s*(?:★|☆)/) ??
      visibleContent.match(/★{3,}/);
    if (ratingMatch && !ratingIsTraceable(ratingMatch[0], facts, traceable)) {
      add(
        "Ratings and reviews",
        `Your site shows a customer rating ("${ratingMatch[0].trim()}") that did not come from your real reviews. ` +
          `Replace it with your actual rating, or take the rating out before publishing.`,
        file.path,
        excerpt(visibleContent, ratingMatch[0]),
      );
    }

    const reviewCountMatch = visibleContent.match(
      /\b\d[\d,]*\+?\s+(?:verified\s+|customer\s+|google\s+)?reviews?\b/i,
    );
    if (reviewCountMatch) {
      const countToken = reviewCountMatch[0].match(/\d[\d,]*/)?.[0] ?? "";
      const countTraceable =
        traceable(countToken) || traceable(countToken.replace(/,/g, ""));
      if (!countTraceable) {
        add(
          "Ratings and reviews",
          `Your site claims "${reviewCountMatch[0].trim()}" — a review count that did not come from your real reviews. ` +
            `Replace it with your actual count, or take it out before publishing.`,
          file.path,
          excerpt(visibleContent, reviewCountMatch[0]),
        );
      }
    }

    // 8. Invented experience claims: years in business / serving /
    //    founding year (FR-074). Anchored to claim phrasing — a bare
    //    duration ("10-year warranty") never matches.
    const yearsMatch =
      visibleContent.match(
        /\b(?:over\s+|more than\s+)?\d{1,3}\+?\s+years?\s+(?:in business|of experience|of service|serving|in the (?:business|trade|industry))\b/i,
      ) ??
      visibleContent.match(
        /\bserving\s+[^<.]{0,50}?\bfor\s+(?:over\s+|more than\s+)?\d{1,3}\+?\s+years?\b/i,
      ) ??
      visibleContent.match(
        /\b(?:family[- ]owned\s+since|established\s+in|founded\s+in|est\.?|since)\s+(?:19|20)\d{2}\b/i,
      );
    if (yearsMatch && !yearsClaimIsTraceable(yearsMatch[0], traceable)) {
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
    const testimonialMatch = matchAttributedTestimonial(visibleContent);
    // A clearly labeled sample review is not fabrication — it tells
    // the owner exactly what to replace (2026-12-12 build truth).
    const labeledSample = testimonialMatch
      ? /\b(sample|example) review\b/i.test(testimonialMatch.matched) || /\b(sample|example)\b/i.test(testimonialMatch.name)
      : false;
    if (testimonialMatch && !labeledSample && !traceable(testimonialMatch.name)) {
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
    const unattributed = matchUnattributedTestimonial(visibleContent);
    if (unattributed && !quoteTracesToFacts(unattributed.text, facts)) {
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
        if (/\b(sample|example|demo)\s+price\b/i.test(priceWindow)) continue;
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
      //     VISIBLE-TEXT projection (tags collapsed to single spaces),
      //     not the raw markup. Generated hours rows put the day and
      //     the time in separate elements ("<span>Monday – Friday</span>
      //     <span>9 AM – 5 PM</span>"), so on raw HTML the weekday and
      //     the time range are never adjacent and the patterns below
      //     matched nothing — run 6 shipped invented hours as real
      //     facts while prices (bare tokens in the raw bytes) were
      //     caught. The projection also admits the day-first closed
      //     form ("Sunday Closed") the old patterns never covered.
      const hoursText = visibleTextProjection(visibleContent);
      const hoursMatch =
        hoursText.match(/\bclosed\s+(?:on\s+)?(?:mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?)\b/i) ??
        hoursText.match(/\bopen\s+(?:daily|7\s*days|seven\s+days)\b/i) ??
        hoursText.match(/\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s*[-\u2013]\s*(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))?\s*:?\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)?\s*(?:[-\u2013\u2014]|\bto\b)\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b/i) ??
        hoursText.match(/\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?\s*:?\s*closed\b/i);
      if (hoursMatch) {
        const claim = hoursMatch[0].trim().toLowerCase().replace(/\s+/g, " ");
        // Round 2 (PR #1362 Greptile): the trace is the claim's OWN
        // times and days against the facts — the round-1 fallback
        // (weekday appears in the facts + the facts contain any
        // digit) traced "Monday 8 AM – 8 PM" from facts stating
        // "Monday 9 AM to 5 PM" and a phone number.
        const traced = hoursClaimIsTraceable(claim, facts);
        if (!traced) {
          add(
            "Opening hours",
            `Your site states opening hours ("${hoursMatch[0].trim()}") that were not provided for your business. ` +
              `Replace them with your real hours, or mark them [Your opening hours] until you set them.`,
            file.path,
            excerpt(visibleContent, hoursMatch[0]),
          );
        }
      }
    }

    // 12. Unresolved [Your ...] placeholders at publish (FR-093).
    if (input.flagUnresolvedPlaceholders) {
      const placeholderMatch = visibleContent.match(/\[Your [^\]]{1,60}\]/);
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
        .match(/\[Your [^\]]{1,60}\]/g)
        ?.find((m) => m.toLowerCase() !== "[your price]");
      const markerMatch =
        plainText.match(/\bsample review\b/i) ??
        plainText.match(/\breplace (?:this|it) with (?:a real|your|the real)\b/i) ??
        plainText.match(/\breplace with a real\b/i) ??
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

const WEEKDAY_INDEX: Record<string, number> = {
  monday: 0, tuesday: 1, wednesday: 2, thursday: 3,
  friday: 4, saturday: 5, sunday: 6,
};

interface WeekdayMention {
  day: number;
  index: number;
  end: number;
}

/** Every weekday mention in a text, with its position. */
function weekdayMentionsFrom(text: string): WeekdayMention[] {
  const found: WeekdayMention[] = [];
  for (const m of text.matchAll(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?\b/gi)) {
    const day = WEEKDAY_INDEX[m[1].toLowerCase()];
    if (day !== undefined) found.push({ day, index: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
  }
  return found;
}

/** Weekday set a text names, expanding explicit ranges ("Monday – Friday", "Monday through Friday"). */
function weekdaySetFrom(text: string): Set<number> {
  const days = new Set<number>();
  const found = weekdayMentionsFrom(text);
  for (const f of found) days.add(f.day);
  for (let i = 0; i + 1 < found.length; i++) {
    const between = text.slice(found[i].end, found[i + 1].index);
    if (/^\s*(?:–|—|-|to|through|thru)\s*$/i.test(between)) {
      let d = found[i].day;
      while (d !== found[i + 1].day) {
        d = (d + 1) % 7;
        days.add(d);
      }
    }
  }
  return days;
}

/**
 * One end of a time range — the shared time grammar, mirrored
 * from site-compose (parseTimeEndpoint / resolveRangeMinutes /
 * TIME_RANGE_RE) so the guard reads claims and facts in exactly
 * the forms the composer accepts: explicit meridiem, 24-hour
 * HH:MM, a meridiem carried on only one endpoint ("9–5 PM",
 * "9 AM – 5"), and bare shorthand ("9-5"). Round 3 (PR #1362
 * Greptile): class 11 previously understood only full meridiem
 * forms on both sides — shorthand claims were never extracted,
 * and shorthand facts could not support a full-form claim.
 * Round 4: the mirror also carries the composer's bare-twelve
 * rule (a bare 12 next to an unambiguous partner reads in the
 * partner's half-day), so "12:00–14:00" is noon–2 PM here too.
 */
interface ClaimTimeEndpoint {
  fixed: number | null;
  am: number;
  pm: number;
  meridiem: "am" | "pm" | null;
  /** A bare hour-12 endpoint with no meridiem of its own (AM
   *  candidate midnight, PM candidate noon) — see the mirror
   *  note on resolveClaimRangeMinutes. */
  twelve: boolean;
}

function parseClaimTimeEndpoint(raw: string): ClaimTimeEndpoint | null {
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(raw.trim());
  if (!m) return null;
  const hour = parseInt(m[1], 10);
  const minute = parseInt(m[2] ?? "0", 10);
  if (hour > 23 || minute > 59) return null;
  const meridiem = m[3] ? (m[3].toLowerCase() as "am" | "pm") : null;
  if (meridiem) {
    const h = hour % 12;
    const fixed = (meridiem === "pm" ? h + 12 : h) * 60 + minute;
    return { fixed, am: fixed, pm: fixed, meridiem, twelve: false };
  }
  if (hour > 12) {
    const fixed = hour * 60 + minute;
    return { fixed, am: fixed, pm: fixed, meridiem: null, twelve: false };
  }
  const am = (hour % 12) * 60 + minute;
  return { fixed: null, am, pm: am + 720, meridiem: null, twelve: hour === 12 };
}

/**
 * Candidate minutes for one endpoint, most plausible first —
 * the same ordering as site-compose's endpointOptions, including
 * the round-4 bare-twelve rule: next to an unambiguous partner a
 * bare twelve is tried in the partner's half-day first, so
 * "12:00–14:00" resolves to noon–2 PM on the claim side and the
 * facts side alike.
 */
function claimEndpointOptions(
  self: ClaimTimeEndpoint,
  partner: ClaimTimeEndpoint,
): number[] {
  if (self.fixed !== null) return [self.fixed];
  if (partner.meridiem) {
    return partner.meridiem === "pm" ? [self.pm, self.am] : [self.am, self.pm];
  }
  if (self.twelve && partner.fixed !== null) {
    return partner.fixed >= 720 ? [self.pm, self.am] : [self.am, self.pm];
  }
  return [self.am, self.pm];
}

function resolveClaimRangeMinutes(
  a: ClaimTimeEndpoint,
  b: ClaimTimeEndpoint,
): [number, number] | null {
  if (a.fixed !== null && b.fixed !== null) return [a.fixed, b.fixed];
  const aOpts = claimEndpointOptions(a, b);
  const bOpts = claimEndpointOptions(b, a);
  for (const open of aOpts) {
    for (const close of bOpts) {
      if (open < close) return [open, close];
    }
  }
  return null;
}

const CLAIM_TIME_RANGE_RE =
  /(?<![$£€])\b(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:to|-|–|—|until)\s*(?<![$£€])(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/gi;

/** Times in a text, as minutes since midnight — ranges resolved
 *  by the shared grammar first, then standalone meridiem times
 *  outside any range. Exactly timedItemsIn's times, flattened. */
function claimTimesIn(text: string): number[] {
  return timedItemsIn(text).flatMap((item) => item.times);
}

/**
 * Times in a text, with the position of each item — the same
 * extraction as claimTimesIn (ranges resolved by the shared
 * grammar, then standalone meridiem times outside any range),
 * keeping each item's span so callers can attribute times to
 * nearby text. claimTimesIn is exactly this list's times,
 * flattened.
 */
interface TimedItem {
  start: number;
  end: number;
  times: number[];
}

function timedItemsIn(text: string): TimedItem[] {
  const items: TimedItem[] = [];
  const rangeSpans: Array<readonly [number, number]> = [];
  for (const m of text.matchAll(CLAIM_TIME_RANGE_RE)) {
    const a = parseClaimTimeEndpoint(m[1]);
    const b = parseClaimTimeEndpoint(m[2]);
    if (!a || !b) continue;
    const resolved = resolveClaimRangeMinutes(a, b);
    if (!resolved) continue;
    const start = m.index ?? 0;
    items.push({ start, end: start + m[0].length, times: [resolved[0], resolved[1]] });
    rangeSpans.push([start, start + m[0].length]);
  }
  for (const m of text.matchAll(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/gi)) {
    const at = m.index ?? 0;
    if (rangeSpans.some(([s, e]) => at >= s && at < e)) continue;
    let h = parseInt(m[1], 10) % 12;
    if (/pm/i.test(m[3])) h += 12;
    items.push({
      start: at,
      end: at + m[0].length,
      times: [h * 60 + parseInt(m[2] ?? "0", 10)],
    });
  }
  return items.sort((x, y) => x.start - y.start);
}

/**
 * Day sets the collective words name: "weekdays" is
 * Monday–Friday, "weekends" is Saturday–Sunday, and "daily" /
 * "every day" / "seven days" / "7 days" is the whole week —
 * the same vocabulary the composer reads (daySetFromLabel in
 * site-compose).
 */
function collectiveDaysIn(text: string): Set<number> {
  const days = new Set<number>();
  if (/\bweekdays?\b/i.test(text)) for (const d of [0, 1, 2, 3, 4]) days.add(d);
  if (/\bweekends?\b/i.test(text)) for (const d of [5, 6]) days.add(d);
  if (/\b(?:daily|every day|seven days|7 days)\b/i.test(text)) {
    for (const d of [0, 1, 2, 3, 4, 5, 6]) days.add(d);
  }
  return days;
}

/**
 * Days a text states as closed: a weekday named with "closed"
 * on either side of it within the same clause, or a collective
 * word "closed" directly governs ("closed weekends",
 * "closed on Sundays" via the weekday patterns, "weekends are
 * closed") — mirroring parseBriefHours' closedDays extraction
 * in site-compose, with the guard's full-name-only weekday
 * grammar.
 */
function closedDaysFromFacts(facts: string): Set<number> {
  const closed = new Set<number>();
  const dayAlt =
    "(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?";
  for (const m of facts.matchAll(new RegExp(`\\b${dayAlt}\\b[^.!?]{0,20}?\\bclosed\\b`, "gi"))) {
    for (const d of weekdaySetFrom(m[0])) closed.add(d);
  }
  for (const m of facts.matchAll(new RegExp(`\\bclosed\\b[^.!?]{0,20}?\\b${dayAlt}\\b`, "gi"))) {
    for (const d of weekdaySetFrom(m[0])) closed.add(d);
  }
  for (const m of facts.matchAll(/\bclosed\b\s+(?:on\s+)?(weekdays?|weekends?)\b/gi)) {
    for (const d of collectiveDaysIn(m[0])) closed.add(d);
  }
  for (const m of facts.matchAll(/\b(weekdays?|weekends?)\b\s+(?:are\s+)?closed\b/gi)) {
    for (const d of collectiveDaysIn(m[0])) closed.add(d);
  }
  return closed;
}

/**
 * Times the facts state FOR each weekday (rounds 5–7, PR #1362
 * Greptile). Round 8 adds three rules to the claim ownership
 * below: "from" is a day→range connector (the direct-trail
 * gap), a forward claim cannot cross a sentence boundary or
 * a closure clause, and collective words in a range's own
 * statement credit their day sets minus any days a closure
 * clause states — the same three rules parseBriefHours
 * applies on the composer side. Round 5 paired each claimed weekday with that day's
 * own times instead of pooling all times and days independently
 * (one day's hours traced under another day's name). Round 6
 * grouped weekday mentions and attached each range to a group,
 * but two of its rules misfired on ordinary phrasing (round 7):
 * a ", and on <next day>" after a completed "day + range" unit
 * stole that range for the next day, and a comma after a
 * completed "range + day" unit grouped the next day into the
 * finished unit, so swapped hours passed. Round 7 replaces
 * group-then-attach with per-range CLAIM ownership over the
 * mention/range token stream, under three principles:
 *  1. A range owns the day mentions it directly trails — the
 *     run of mentions ending just before it, walked back over
 *     list/range connectors only ("Monday and Wednesday,
 *     9 AM to 5 PM", "Monday: 9 AM – 5 PM"). A range that
 *     completes its own day unit is never stolen by an "on"
 *     attachment that follows it (", and on Tuesday" opens the
 *     next unit).
 *  2. A range that trails no unclaimed mention owns the
 *     mentions it precedes — the run starting just after it,
 *     walked forward over the same connectors ("9 AM to 5 PM
 *     on Monday", "9 AM to 5 PM Monday"). A comma between bare
 *     day mentions still groups them under this rule.
 *  3. A forward claim is provisional on the last mention it
 *     sweeps: a range that directly trails a forward-claimed
 *     mention takes that mention for itself ("9 AM to 5 PM on
 *     Monday, Tuesday: 10 AM to 2 PM" — Tuesday heads its own
 *     unit). A range that claims no mention joins the claim of
 *     the nearest claimed range with no mention between them
 *     (split hours: "Monday: 9 AM to 1 PM, 2 PM to 5 PM").
 * A mention joined to the next by a range connector ("–",
 * "to", "through", …) also carries the days in between
 * ("Monday through Friday" carries all five). This is the same
 * per-day discipline the composer applies in repair
 * (parseBriefHours' byDay map, which mirrors these principles).
 */
function factTimesByWeekday(facts: string): Map<number, Set<number>> {
  const byDay = new Map<number, Set<number>>();
  const mentions = weekdayMentionsFrom(facts);
  const items = timedItemsIn(facts);
  if (items.length === 0) return byDay;

  // Mentions are joined into one run only by list connectors
  // (commas, "&", "and") or range connectors — any other text
  // between two mentions (a time range, a period, a verb) ends
  // the run.
  const LIST_OR_RANGE_GAP = /^[\s,&]*(?:(?:and|to|through|thru|–|—|-)[\s,&]*)*$/i;
  const RANGE_JOIN = /^\s*(?:–|—|-|to|through|thru)\s*$/i;
  // A range directly trails a mention when only label
  // punctuation (space, colon, comma, semicolon) separates
  // them, or the connector word "from" (round 8:
  // "Open Monday from 9 AM to 5 PM" — the gap " from " was
  // rejected, the range attached to nothing, and the correct
  // Monday row was flagged).
  const DIRECT_TRAIL_GAP = /^[\s,:;]*(?:from)?[\s,:;]*$/i;

  const gapText = (from: number, to: number) => facts.slice(from, to);
  const itemInside = (from: number, to: number) =>
    items.some((it) => it.start < to && it.end > from);

  // owner: mention index -> item index; claimKind records how
  // the mention was claimed, because only a FORWARD claim can
  // lose its last mention to a range that directly trails it.
  const owner = new Map<number, number>();
  const claimKind = new Map<number, "trail" | "forward">();
  const claimRun = (itemIdx: number, run: number[], kind: "trail" | "forward") => {
    for (const mi of run) {
      owner.set(mi, itemIdx);
      claimKind.set(mi, kind);
    }
  };

  items.forEach((item, ii) => {
    let prevMi = -1;
    let nextMi = -1;
    mentions.forEach((m, mi) => {
      if (m.end <= item.start) prevMi = mi;
      else if (nextMi === -1) nextMi = mi;
    });

    // Principle 1: the range directly trails an unclaimed
    // mention — it owns that mention's run.
    if (prevMi >= 0 && !owner.has(prevMi)) {
      const gap = gapText(mentions[prevMi].end, item.start);
      if (DIRECT_TRAIL_GAP.test(gap)) {
        const run = [prevMi];
        for (let j = prevMi; j > 0 && !owner.has(j - 1); j--) {
          if (!LIST_OR_RANGE_GAP.test(gapText(mentions[j - 1].end, mentions[j].index))) break;
          run.unshift(j - 1);
        }
        claimRun(ii, run, "trail");
        return;
      }
    }

    // Principle 2: the range precedes an unclaimed mention —
    // it owns the run that starts there. Round 8: a forward
    // claim cannot cross a sentence boundary or a closure
    // clause — in "Monday: 9 AM to 1 PM, 2 PM to 5 PM.
    // Tuesday is closed." the afternoon range forward-claimed
    // Tuesday across the period, so Monday's own row was
    // flagged and the closed day's row passed; the comma form
    // ("…, closed Tuesday") is the same shape without the
    // period. (The range is not lost: with the claim blocked
    // it joins the preceding claim under principle 3 — split
    // hours.)
    if (
      nextMi >= 0 &&
      !owner.has(nextMi) &&
      !itemInside(item.end, mentions[nextMi].index) &&
      !/(?:[.!?]|\bclosed\b)/i.test(gapText(item.end, mentions[nextMi].index))
    ) {
      const run = [nextMi];
      for (let j = nextMi; j + 1 < mentions.length && !owner.has(j + 1); j++) {
        if (!LIST_OR_RANGE_GAP.test(gapText(mentions[j].end, mentions[j + 1].index))) break;
        run.push(j + 1);
      }
      claimRun(ii, run, "forward");
      return;
    }

    // Principle 3, first half: the range directly trails a
    // forward-claimed mention — the mention heads its own
    // unit, so it changes hands.
    if (prevMi >= 0 && claimKind.get(prevMi) === "forward") {
      const gap = gapText(mentions[prevMi].end, item.start);
      if (DIRECT_TRAIL_GAP.test(gap)) {
        owner.set(prevMi, ii);
        claimKind.set(prevMi, "trail");
      }
    }
  });

  // Days each item owns: its claimed mentions, with range
  // connectors between consecutive claimed mentions expanding
  // the days in between.
  const daysOfItem = (itemIdx: number): Set<number> => {
    const days = new Set<number>();
    const owned: number[] = [];
    mentions.forEach((m, mi) => {
      if (owner.get(mi) === itemIdx) owned.push(mi);
    });
    owned.forEach((mi, k) => {
      days.add(mentions[mi].day);
      const nextOwned = owned[k + 1];
      if (nextOwned === mi + 1) {
        const gap = gapText(mentions[mi].end, mentions[nextOwned].index);
        if (RANGE_JOIN.test(gap)) {
          let d = mentions[mi].day;
          while (d !== mentions[nextOwned].day) {
            d = (d + 1) % 7;
            days.add(d);
          }
        }
      }
    });
    return days;
  };
  const itemDays = items.map((_, ii) => daysOfItem(ii));

  // Principle 3, second half: an item that claimed no mention
  // (a split-hours continuation) joins the claim of the nearest
  // claimed item with no mention between them.
  const mentionInside = (from: number, to: number) =>
    mentions.some((m) => m.index >= from && m.end <= to);
  items.forEach((item, ii) => {
    if (itemDays[ii].size > 0) return;
    for (let j = ii - 1; j >= 0; j--) {
      if (itemDays[j].size === 0) continue;
      if (mentionInside(items[j].end, item.start)) break;
      itemDays[ii] = itemDays[j];
      return;
    }
    for (let j = ii + 1; j < items.length; j++) {
      if (itemDays[j].size === 0) continue;
      if (mentionInside(item.end, items[j].start)) break;
      itemDays[ii] = itemDays[j];
      return;
    }
  });

  // Collective words (round 8): a range also credits the day
  // sets a collective word in its own statement names —
  // "weekdays", "weekends", "daily" / "every day" /
  // "seven days" — read from the range's statement span (the
  // text between the neighbouring ranges, inside its
  // sentence), the same span discipline the composer applies
  // in parseBriefHours. A closure clause subtracts its days
  // from the days a collective opened (closedDaysFromFacts):
  // "Open weekdays 9 AM to 5 PM; closed weekends" credits
  // Monday–Friday, not all seven. The subtraction touches
  // only collective-derived days — days the range claimed by
  // name above stand as stated.
  const closedDays = closedDaysFromFacts(facts);
  const rangeItemIdxs = items
    .map((it, ii) => (it.times.length === 2 ? ii : -1))
    .filter((ii) => ii >= 0);
  rangeItemIdxs.forEach((ii, k) => {
    const item = items[ii];
    const before = facts.slice(0, item.start);
    const lastBreak = Math.max(
      before.lastIndexOf(". "),
      before.lastIndexOf("! "),
      before.lastIndexOf("? "),
    );
    const spanStart = Math.max(
      k > 0 ? items[rangeItemIdxs[k - 1]].end : 0,
      lastBreak >= 0 ? lastBreak + 2 : 0,
    );
    const after = facts.slice(item.end);
    const sentenceEndMatch = /[.!?]/.exec(after);
    const spanEnd = Math.min(
      k + 1 < rangeItemIdxs.length ? items[rangeItemIdxs[k + 1]].start : facts.length,
      sentenceEndMatch ? item.end + sentenceEndMatch.index + 1 : facts.length,
    );
    const span = facts.slice(spanStart, Math.max(spanStart, spanEnd));
    const collective = collectiveDaysIn(span);
    if (collective.size === 0) return;
    // Copy before adding: a split-hours continuation shares
    // its claim's set (principle 3), and its own statement's
    // collectives are not the first range's.
    itemDays[ii] = new Set(itemDays[ii]);
    for (const d of collective) {
      if (!closedDays.has(d)) itemDays[ii].add(d);
    }
  });

  items.forEach((item, ii) => {
    for (const d of itemDays[ii]) {
      if (!byDay.has(d)) byDay.set(d, new Set());
      for (const t of item.times) byDay.get(d)!.add(t);
    }
  });
  return byDay;
}

/**
 * Is an opening-hours claim traceable to the provided facts? The
 * claim traces verbatim, or — for a time-range claim — when every
 * weekday it names carries BOTH of the claim's times in the facts
 * stated for that weekday (round 5: times and days are paired,
 * not pooled — Monday's range no longer passes as Tuesday's). A
 * closed claim traces when the facts state that day closed
 * (closedDaysFromFacts). Anything weaker (the round-1
 * weekday+any-digit fallback) let invented rows ride on unrelated
 * numbers.
 */
function hoursClaimIsTraceable(claim: string, facts: string): boolean {
  if (facts.includes(claim)) return true;
  const claimTimes = claimTimesIn(claim);
  if (claimTimes.length >= 2) {
    const claimDays = weekdaySetFrom(claim);
    if (claimDays.size === 0) {
      // No weekday named: keep the pooled test. The class-11
      // patterns always name a day, so this is defensive only.
      const factsTimes = claimTimesIn(facts);
      return claimTimes.every((t) => factsTimes.includes(t));
    }
    const byDay = factTimesByWeekday(facts);
    return [...claimDays].every((d) => {
      const dayTimes = byDay.get(d);
      return dayTimes !== undefined && claimTimes.every((t) => dayTimes.has(t));
    });
  }
  if (/\bclosed\b/.test(claim)) {
    // A closed claim traces when the facts state THAT day
    // closed (round 8: the previous test — the day named
    // anywhere in the facts plus "closed" anywhere — traced
    // "Monday: Closed" from facts that closed only the
    // weekend).
    const claimDays = weekdaySetFrom(claim);
    const closed = closedDaysFromFacts(facts);
    return (
      claimDays.size > 0 &&
      [...claimDays].every((d) => closed.has(d))
    );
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
function matchUnattributedTestimonial(
  content: string,
): { text: string; raw: string } | null {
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
  for (const { html: block, containerOnly } of blocks) {
    if (/<cite\b/i.test(block)) continue;
    // Passages are extracted from the block's PLAIN text: on raw
    // markup a "quoted passage" regex matches attribute-delimited
    // fragments (class="…" spans) and reads tag soup as a review.
    const text = plain(block);
    if (new RegExp(`(?:—|–|―|--)\\s*${PERSON_NAME_RE.source}`).test(text)) continue;
    if (/\b(sample|example) review\b/i.test(block)) continue;
    const quoted = text.match(/"([^"]{20,600})"/) ?? text.match(/“([^“”]{20,600})”/);
    if (quoted) {
      const passage = quoted[1].trim();
      if (passage.length >= 20) return { text: passage, raw: quoted[0] };
    } else if (!containerOnly && text.length >= 20) {
      return { text, raw: text.slice(0, 60) };
    }
  }
  return null;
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
 * Returns the attributed name and the text to excerpt, or null.
 */
function matchAttributedTestimonial(
  rawContent: string,
): { name: string; matched: string } | null {
  // Attribute values are not endorsements: a gallery alt like
  // "Spring Lake Dog Grooming — Pet Services in Spring Lake, MI photo 1"
  // otherwise reads as a quoted review attributed to "Pet Services"
  // (2026-12-12 dog build). Strip attributes, keep bare tags so the
  // <cite>/<blockquote> shapes still match.
  const content = rawContent.replace(/<(\/?)([a-zA-Z][\w-]*)(?:\s[^>]*)?>/g, "<$1$2>");
  // <cite> attribution holding a personal name.
  const citeRe = /<cite[^>]*>\s*([^<]{2,80}?)\s*<\/cite>/gi;
  for (let m = citeRe.exec(content); m !== null; m = citeRe.exec(content)) {
    const name = m[1].match(PERSON_NAME_RE);
    if (name) return { name: name[0], matched: m[0] };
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
    if (insideDash) return { name: insideDash[1], matched: m[0] };
    const insideCite = quoteText.match(/<cite[^>]*>\s*([^<]{2,80}?)\s*<\/cite>/i);
    if (insideCite) {
      const name = insideCite[1].match(PERSON_NAME_RE);
      if (name) return { name: name[0], matched: m[0] };
    }
    const afterDash = after.match(
      new RegExp(`^\\s*(?:<[^>]+>\\s*)*(?:—|–|―|--)\\s*(${PERSON_NAME_RE.source})`),
    );
    if (afterDash) return { name: afterDash[1], matched: m[0] + after.slice(0, 60) };
  }

  return null;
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
