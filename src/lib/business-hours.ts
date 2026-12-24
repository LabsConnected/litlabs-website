/**
 * business-hours — ONE shared deterministic parser for stated
 * opening hours, consumed by both the site composer
 * (litt-intelligence/site-compose, which builds a site from the
 * owner's brief) and the publish fabrication guard
 * (publish/fabrication-guard class 11, which checks a finished
 * page's hours claims against the owner's provided facts).
 *
 * WHY THIS MODULE EXISTS (PR #1362 architectural rebuild,
 * 2026-12-22). The two consumers used to parse the same free
 * text with two independent hand-grown attribution heuristics —
 * the guard's factTimesByWeekday and the composer's
 * parseBriefHours — each re-scanning raw text at query time and
 * each answering only its local question. No value anywhere
 * represented "the schedule this text states", so every
 * semantic concept (a collective default, a per-day override, a
 * closure, a split shift) existed only as an emergent side
 * effect of positional rules interacting through shared mutable
 * state. Nine review rounds of locally-correct patches could
 * not converge: each new rule changed the token-stream
 * behaviour of the phrasings the previous rules were tuned on,
 * because the defect surface is the PRODUCT of the rules, not
 * any single rule. And because the grammar was implemented
 * twice, in two shapes, every fix had to be invented twice and
 * translated once — the rounds 7–9 defects (collectives,
 * closures, exceptions) are exactly the concepts that live
 * BETWEEN statements, where two statement-local heuristics
 * cannot agree.
 *
 * THE MODEL. parseBusinessHours parses the text ONCE into a
 * normalized seven-day schedule: for each weekday, the open
 * ranges the text states for it (several = split shifts), a
 * closed flag, and any standalone times attributed to it, with
 * each range carrying its provenance (named / range /
 * collective / fallback). Consumers are then pure lookups over
 * that model.
 *
 * PRECEDENCE — the layering real schedule language means,
 * stated as the construction rules of the schedule:
 *  1. A range is attributed to day tokens by claim ownership
 *     (below): the tokens it directly trails, else the tokens
 *     it precedes, with split-shift continuations joining the
 *     claim they continue.
 *  2. Every credit carries a specificity rank AND an origin.
 *     A NAMED day (a mention that heads the statement claiming
 *     the range, including a day-range's named endpoints) is
 *     rank 0, origin "named"; a day a range phrase merely
 *     IMPLIES ("Monday to Saturday" implies Tuesday–Friday)
 *     is rank 1, origin "range" — an explicit enumeration,
 *     more specific than a collective word, but NOT a named
 *     statement of its own (round 10: the rebuild credited
 *     implied days at rank 0, which made them immune to the
 *     subtraction in rule 4 — a closed Wednesday inside
 *     "Monday to Saturday" kept its hours); a collective word
 *     ranks by the size of its day set (weekends 2, weekdays
 *     5, daily 7), origin "collective"; the day-less fallback
 *     (composer profile only) ranks last, origin "fallback".
 *  3. Per day, only the most specific credits survive —
 *     explicit day exceptions OVERRIDE collective hours for
 *     that day instead of adding to them — while credits of
 *     equal specificity accumulate (split shifts).
 *  4. Closures and "except" exceptions subtract: a day a
 *     closure or exception names loses its range-implied,
 *     collective- and fallback-derived ranges (never ranges
 *     a statement gave it BY NAME — the round-8 rule), and is
 *     reported closed when a closure names it. Two round-10
 *     refinements: a range an exception statement ITSELF
 *     carries for its day ("except weekends: 10 AM to 2 PM")
 *     is the exception's replacement entry and is shielded
 *     from that exception's subtraction (a closure naming the
 *     same day still subtracts it — "closed" is the stronger
 *     statement); and an "except" that INTERRUPTS a statement
 *     ("Open daily except Sunday 9 AM to 5 PM") carves its
 *     days out of that statement's range instead of claiming
 *     the range for them — see claim ownership rule 1b.
 *
 * EXTRACTION (round 11, 2026-12-23). The layering above is
 * only half the parser: the text must first be turned into
 * closure/exception FACTS, and that half is a statement parse,
 * not a gap measurement. Rounds 8, 10 and 11 each found the
 * next round's defects in the previous fix's extraction
 * machinery — a filler-word gap test deciding what a "closed"
 * governs trades failures in both directions (tighten it and
 * "Monday: closed" stops parsing; loosen attachment and a
 * closure jumps to the next day's statement), and a shield
 * recorded per named token cannot cover the middle day of a
 * range. So: the text is segmented into sentences on [.!?]
 * and clauses on ';'; within a clause, a closure or exception
 * predicate governs a whole day-run by GRAMMATICAL POSITION —
 * the subject form ("Monday is closed": the run the closure
 * directly trails, joined by subject glue — label punctuation
 * and a copula — with no time item between) beats the
 * introducing form ("Closed on Sunday": the run the closure
 * directly precedes, joined by closure-phrase glue), because a
 * closure trailing its subject is a complete statement about
 * that day and a following run opens the next statement. An
 * "except" governs the run it directly introduces, its day
 * set is the run's EXPANDED set, and a range that statement
 * attaches is shielded over that same expanded set. A closure
 * that parses to no run still governs the nearest unseparated
 * run in its clause — the parser fails toward recording a
 * closure, never toward silently asserting hours for a day
 * the owner may have closed. The full rule text (E1–E8) and
 * the rounds 7–11 phrasing corpus live in
 * business-hours-round11-corpus.test.ts.
 *
 * THE BOUND (round 13, 2026-12-23). Five review rounds
 * (8, 10, 11, 12, 13) each found the next round's defects in
 * the previous fix's machinery, every family narrower than
 * the last — layering, extraction, segmentation, then lists
 * and labels spanning the new boundaries. Larry's ruling:
 * "Bound it — ship with the safe fallback, no more guessing."
 * So the parse is AUDITED before it is believed: every
 * hours-bearing element of the text must be accounted for by
 * the placement that produced the schedule — no dropped list
 * member, no closure/exception predicate the parse failed to
 * consume while its days stand unplaced, no range severed
 * from its day label into the day-less fallback. Any
 * unaccounted element makes the WHOLE schedule unstated (no
 * ranges, no closures asserted) and the parse returns the
 * account; consumers' existing fallbacks take over (the
 * composer's "By appointment", the guard tracing nothing,
 * settlement's placeholder). Wrong hours become missing
 * hours, never invented ones. The accounting rules (B1–B6)
 * and the trip/non-trip matrix live in
 * business-hours-round13-bound.test.ts.
 *
 * CLAIM OWNERSHIP (rounds 7–8, preserved in substance — the
 * phrasing matrices pin it): over the unified token stream of
 * day tokens (named mentions AND collective words) and time
 * items —
 *  1. A range owns the day tokens it directly trails: the run
 *     ending just before it, walked back over list/range
 *     connectors only ("Monday and Wednesday, 9 AM to 5 PM";
 *     "Monday: 9 AM – 5 PM"; "from" is a connector here —
 *     "Open Monday from 9 AM to 5 PM"). A range that completes
 *     its own day unit is never stolen by an "on" attachment
 *     that follows it (", and on Tuesday" opens the next unit).
 *  1b. An exception run is transparent to rule 1 when it
 *     interrupts an unfinished statement: if the token the
 *     range directly trails belongs to an "except" phrase and
 *     the token heading that phrase's statement is still
 *     unclaimed, in the same clause, with no other range in
 *     between, the range claims the STATEMENT's run and the
 *     excepted days are left to rule 4's subtraction ("Open
 *     daily except Sunday 9 AM to 5 PM" — the 9–5 is the daily
 *     statement's range, Sunday carved out). When the head
 *     token is already claimed, the statement is complete and
 *     the exception run claims the range as its own
 *     replacement entry ("Open daily 9 AM to 5 PM except
 *     Saturday 10 AM to 2 PM").
 *  2. A range that trails no unclaimed token owns the tokens
 *     it precedes: the run starting just after it ("9 AM to
 *     5 PM on Monday"). A forward claim cannot cross a sentence
 *     boundary or a closure clause.
 *  3. A forward claim is provisional on its last token: a
 *     range that directly trails a forward-claimed token takes
 *     that token ("9 AM to 5 PM on Monday, Tuesday: 10 AM to
 *     2 PM" — Tuesday heads its own unit). A range that claims
 *     no token joins the claim of the nearest claimed range
 *     with no day token between them that belongs to a
 *     DIFFERENT claim (split hours), inheriting that claim's
 *     days INCLUDING their collective provenance. Round 10:
 *     the claim's OWN token standing between the two ranges
 *     is not a barrier — "9 AM to 1 PM on weekdays, and again
 *     2 PM to 5 PM" has "weekdays" between the ranges, and the
 *     continuation is the weekdays' afternoon, not a day-less
 *     range that spills into the weekend.
 * A collective word no range claims still credits a range no
 * day token claimed when hours-label glue binds the two
 * ("Daily hours are 9 AM to 5 PM") — at collective rank, and
 * subject to the same closure/exception subtraction. Round
 * 19: a collective in a neighbouring non-hours clause
 * ("Monday 9 AM to 5 PM, online booking available each
 * day") never inherits a range another statement claimed,
 * and "no Sunday hours" / "not open Sunday" govern the
 * same closure runs "closed" does. Round 20: the label
 * binding is the same for named tokens as for collectives
 * and label furniture before the token ("Our weekday hours
 * are …") never breaks it — without that the range fell
 * into the composer's day-less fallback and a weekday label
 * spread across the weekend; a collective list-joined to a
 * named day shares the range ("Open weekdays and Saturday
 * 9 AM to 5 PM"), or/+ joins included, while the round-19
 * clause and comma protections stand; a closure glued to
 * the word before it ("…5 PMClosed Sunday") governs the
 * same run as the spaced form.
 *
 * PROFILES. Two deliberate, documented divergences between the
 * consumers are preserved as parser options, not as separate
 * implementations: the guard reads FULL weekday names only and
 * never applies a day-less range to the whole week (crediting
 * every day from an unattributed fact would launder invented
 * claims); the composer also accepts abbreviated weekday names
 * (Mon, Tue, …) and reads a range whose statement names no day
 * as applying to every day (a brief that says "Open 9 to 5"
 * means every day).
 *
 * KNOWN LIMITATION, preserved deliberately: a bare-12 range
 * with no meridiem and no unambiguous companion ("Monday
 * 12–5") resolves AM-first and is stored as midnight–5 AM —
 * the behaviour both implementations have always had, pinned
 * by the round-7 matrices. A fix for the bare-12 ambiguity is
 * a separate queued item and is out of scope here.
 *
 * Pure: no I/O, no app imports. Safe on server or client.
 */

// ─── Time grammar ─────────────────────────────────────────────
//
// Lifted from site-compose's parseTimeEndpoint /
// resolveRangeMinutes / TIME_RANGE_RE, which the guard mirrored
// as parseClaimTimeEndpoint / resolveClaimRangeMinutes /
// CLAIM_TIME_RANGE_RE (PR #1362 rounds 3–4). One grammar now:
// a brief, a facts blob, a claim and a plan row written in
// different shorthands normalize to identical minute pairs.

interface TimeEndpoint {
  fixed: number | null;
  am: number;
  pm: number;
  meridiem: "am" | "pm" | null;
  /** A bare hour-12 endpoint ("12", "12:00") with no meridiem
   *  of its own: its AM candidate is midnight and its PM
   *  candidate is noon — the one endpoint whose two readings
   *  straddle the whole day, so candidate order decides the
   *  range. */
  twelve: boolean;
}

function parseTimeEndpoint(raw: string): TimeEndpoint | null {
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
 * Candidate minutes for one endpoint of a range, most plausible
 * first. A fixed endpoint has one candidate. An endpoint with
 * no meridiem of its own first borrows its partner's ("9–5 PM"
 * is 9 AM–5 PM; "9 AM – 5" is 9 AM–5 PM). A bare twelve is the
 * one exception to the plain AM-first fallback: next to an
 * unambiguous partner it is tried in the partner's half-day
 * first, because "12:00–14:00" is noon–2 PM — AM-first made it
 * midnight–2 PM, since 00:00 < 14:00 is technically a valid
 * range (round 4). Otherwise the first assignment yielding
 * open < close wins, AM before PM ("9-5" is 9 AM–5 PM).
 */
function endpointOptions(self: TimeEndpoint, partner: TimeEndpoint): number[] {
  if (self.fixed !== null) return [self.fixed];
  if (partner.meridiem) {
    return partner.meridiem === "pm" ? [self.pm, self.am] : [self.am, self.pm];
  }
  if (self.twelve && partner.fixed !== null) {
    return partner.fixed >= 720 ? [self.pm, self.am] : [self.am, self.pm];
  }
  return [self.am, self.pm];
}

/**
 * Resolve a range's endpoints to an [open, close] minute pair.
 * Both endpoints fixed are taken as stated; otherwise each
 * endpoint's candidates are tried in endpointOptions order.
 * Returns null when no assignment yields open < close.
 */
function resolveRangeMinutes(
  a: TimeEndpoint,
  b: TimeEndpoint,
): [number, number] | null {
  if (a.fixed !== null && b.fixed !== null) return [a.fixed, b.fixed];
  const aOpts = endpointOptions(a, b);
  const bOpts = endpointOptions(b, a);
  for (const open of aOpts) {
    for (const close of bOpts) {
      if (open < close) return [open, close];
    }
  }
  return null;
}

/** A time range in any of the grammar's forms. An endpoint
 *  immediately preceded by a currency sign is a price, not a time. */
const TIME_RANGE_RE =
  /(?<![$£€])\b(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:to|-|–|—|until)\s*(?<![$£€])(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/gi;

const STANDALONE_TIME_RE = /(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/gi;

function meridiemTimeToMinutes(hour: number, minute: number, meridiem: string): number {
  let h = hour % 12;
  if (/pm/i.test(meridiem)) h += 12;
  return h * 60 + minute;
}

interface TimedItem {
  start: number;
  end: number;
  /** [open, close] for a range; a single minute for a standalone time. */
  times: number[];
  isRange: boolean;
}

/**
 * Every time item in a text, with its span: ranges resolved by
 * the shared grammar first, then standalone meridiem times
 * outside any range.
 */
function timedItemsIn(text: string): TimedItem[] {
  const items: TimedItem[] = [];
  const rangeSpans: Array<readonly [number, number]> = [];
  for (const m of text.matchAll(TIME_RANGE_RE)) {
    const a = parseTimeEndpoint(m[1]);
    const b = parseTimeEndpoint(m[2]);
    if (!a || !b) continue;
    const resolved = resolveRangeMinutes(a, b);
    if (!resolved) continue;
    const start = m.index ?? 0;
    items.push({ start, end: start + m[0].length, times: [resolved[0], resolved[1]], isRange: true });
    rangeSpans.push([start, start + m[0].length]);
  }
  for (const m of text.matchAll(STANDALONE_TIME_RE)) {
    const at = m.index ?? 0;
    if (rangeSpans.some(([s, e]) => at >= s && at < e)) continue;
    items.push({
      start: at,
      end: at + m[0].length,
      times: [meridiemTimeToMinutes(parseInt(m[1], 10), parseInt(m[2] ?? "0", 10), m[3])],
      isRange: false,
    });
  }
  return items.sort((x, y) => x.start - y.start);
}

/**
 * Times in a text, as minutes since midnight: each range's
 * resolved pair first (in text order — a reader that takes the
 * first two times reads the first range's open/close), then
 * standalone meridiem times outside any range. This is the
 * extraction both consumers applied to claims and plan rows
 * (the guard's claimTimesIn, the composer's timesInText).
 */
export function extractTimesInText(text: string): number[] {
  const out: number[] = [];
  const rangeSpans: Array<readonly [number, number]> = [];
  for (const m of text.matchAll(TIME_RANGE_RE)) {
    const a = parseTimeEndpoint(m[1]);
    const b = parseTimeEndpoint(m[2]);
    if (!a || !b) continue;
    const resolved = resolveRangeMinutes(a, b);
    if (!resolved) continue;
    out.push(resolved[0], resolved[1]);
    rangeSpans.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
  }
  for (const m of text.matchAll(STANDALONE_TIME_RE)) {
    const at = m.index ?? 0;
    if (rangeSpans.some(([s, e]) => at >= s && at < e)) continue;
    out.push(meridiemTimeToMinutes(parseInt(m[1], 10), parseInt(m[2] ?? "0", 10), m[3]));
  }
  return out;
}

// ─── Day tokens ───────────────────────────────────────────────

const WEEKDAY_INDEX: Record<string, number> = {
  monday: 0, mon: 0, tuesday: 1, tue: 1, wednesday: 2, wed: 2,
  thursday: 3, thu: 3, friday: 4, fri: 4, saturday: 5, sat: 5,
  sunday: 6, sun: 6,
};

// Round 20: a day word glued to a following closure by a
// collapsed paragraph break ("weekdaysClosed Sunday",
// "MondayClosed") is still that day's token.
const WEEKDAY_FULL_RE =
  /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?(?:\b|(?=closed\b))/gi;
const WEEKDAY_ABBREV_RE =
  /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)s?(?:\b|(?=closed\b))/gi;

/**
 * A day-spec token in the text: a named weekday mention, or a
 * collective word carrying its whole day set ("weekdays" is
 * Monday–Friday, "weekends" is Saturday–Sunday, and the
 * all-days forms — "daily", "every day", "every single day",
 * "each day", "each and every day", "all days", "seven days"
 * / "7 days" optionally "a week", "all seven days" /
 * "all 7 days" — are the whole week). Collectives are tokens
 * in the same stream as named mentions — the rebuild's
 * central change: rounds 7–9's defects lived in the
 * span-based side channel that used to read collectives
 * separately from attribution. Round 18: this token stream
 * is the ONE collective grammar both doors read — the guard's
 * claim enumeration accepts exactly these phrasings (plus
 * quantified weekday/weekend groups, whose collective word
 * is already a token here), so facts stated in any accepted
 * form credit the same day set a claim in any accepted form
 * is checked against. The bound's accounting is unchanged:
 * the new tokens are placed, credited, and audited exactly
 * like "daily" always was.
 */
interface DayToken {
  /** Days this token names (one for a named mention, the set for a collective). */
  days: number[];
  named: boolean;
  index: number;
  end: number;
}

function dayTokensIn(text: string, abbreviated: boolean): DayToken[] {
  const tokens: DayToken[] = [];
  const namedRe = abbreviated ? WEEKDAY_ABBREV_RE : WEEKDAY_FULL_RE;
  for (const m of text.matchAll(namedRe)) {
    const day = WEEKDAY_INDEX[m[1].toLowerCase()];
    if (day === undefined) continue;
    tokens.push({ days: [day], named: true, index: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
  }
  for (const m of text.matchAll(/\b(weekdays?|weekends?)(?:\b|(?=closed\b))/gi)) {
    tokens.push({
      days: /weekdays?/i.test(m[1]) ? [0, 1, 2, 3, 4] : [5, 6],
      named: false,
      index: m.index ?? 0,
      end: (m.index ?? 0) + m[0].length,
    });
  }
  for (const m of text.matchAll(
    /\b(?:daily|every\s+single\s+day|each\s+and\s+every\s+day|every\s+day|each\s+day|all\s+days|all\s+(?:seven|7)\s+days|(?:seven|7)\s+days(?:\s+a\s+week)?)(?:\b|(?=closed\b))/gi,
  )) {
    tokens.push({
      days: [0, 1, 2, 3, 4, 5, 6],
      named: false,
      index: m.index ?? 0,
      end: (m.index ?? 0) + m[0].length,
    });
  }
  return tokens.sort((a, b) => a.index - b.index);
}

/** Two day tokens are joined into one run only by list
 *  connectors (commas, "&", "and") or range connectors — any
 *  other text between them (a time range, a period, a verb)
 *  ends the run. */
const LIST_OR_RANGE_GAP =
  /^[\s,&+]*(?:(?:and|or|to|through|thru|–|—|-)[\s,&+]*)*$/i;
/** Label furniture (round 20): the only words that may stand
 *  before a day token inside its label phrase — possessives
 *  and articles ("Our weekday hours are …"), the label words
 *  themselves ("Opening hours on weekdays …"), and list glue.
 *  A non-hours clause ("online booking available each day")
 *  is never furniture, so it never binds a range (round 19). */
const LABEL_PREFIX =
  /^[\s,&/:;-]*(?:(?:and|or|to|through|thru|opening|hours?|open|on|our|the|my|your|their|his|her|its|business|regular|normal|standard)[\s,:;-]+)*[\s,&/:;-]*$/i;
/** A range connector alone between two named mentions
 *  ("Monday – Friday", "Monday through Friday") expands the
 *  days in between. */
const RANGE_JOIN = /^\s*(?:–|—|-|to|through|thru)\s*$/i;
/** A range directly trails a day token when only label
 *  punctuation separates them, or the connector word "from"
 *  (round 8: "Open Monday from 9 AM to 5 PM"). */
const DIRECT_TRAIL_GAP = /^[\s,:;]*(?:from)?[\s,:;]*$/i;

/**
 * Maximal runs of day tokens joined by list/range connectors,
 * each run expanded to its day set (range joins between named
 * mentions carry the days in between). Closures, exceptions
 * and label reading all consume runs — one definition of "the
 * days this phrase names", where the old code had a regex
 * sweep per consumer.
 */
interface DayRun {
  days: Set<number>;
  start: number;
  end: number;
  tokens: DayToken[];
}

function daysFromRunTokens(run: DayToken[], text: string): Set<number> {
  const days = new Set<number>();
  run.forEach((tok, k) => {
    for (const d of tok.days) days.add(d);
    const next = run[k + 1];
    if (next && tok.named && next.named && tok.days.length === 1 && next.days.length === 1) {
      if (RANGE_JOIN.test(text.slice(tok.end, next.index))) {
        let d = tok.days[0];
        while (d !== next.days[0]) {
          d = (d + 1) % 7;
          days.add(d);
        }
      }
    }
  });
  return days;
}

function dayRunsFrom(tokens: DayToken[], text: string): DayRun[] {
  const runs: DayRun[] = [];
  let i = 0;
  while (i < tokens.length) {
    const run = [tokens[i]];
    let j = i;
    while (
      j + 1 < tokens.length &&
      LIST_OR_RANGE_GAP.test(text.slice(tokens[j].end, tokens[j + 1].index))
    ) {
      run.push(tokens[j + 1]);
      j++;
    }
    runs.push({
      days: daysFromRunTokens(run, text),
      start: run[0].index,
      end: run[run.length - 1].end,
      tokens: run,
    });
    i = j + 1;
  }
  return runs;
}

/**
 * The weekday set a short text names — a claim's day label on
 * the guard side, a plan row's day label on the composer side.
 * `collectives` adds the collective words (the composer reads
 * row labels like "Weekdays"; the guard's claim grammar never
 * accepted them); `abbreviated` adds Mon/Tue/… forms. Named
 * ranges expand ("Monday – Friday" names five days).
 */
export function daySetFromText(
  text: string,
  opts: { collectives?: boolean; abbreviated?: boolean } = {},
): Set<number> {
  const tokens = dayTokensIn(text, opts.abbreviated ?? false).filter(
    (t) => t.named || (opts.collectives ?? false),
  );
  const days = new Set<number>();
  for (const run of dayRunsFrom(tokens, text)) {
    for (const d of run.days) days.add(d);
  }
  return days;
}

// ─── Statements: closures and exceptions ──────────────────────
//
// Extraction rules E1–E14 (full text in the module header, in
// business-hours-round11-corpus.test.ts and in
// business-hours-round12-boundary.test.ts): the text is
// segmented into statements by grammatical completeness —
// [.!?;] and newlines separate complete statements, a comma
// separates statements when what follows starts its own — and
// each predicate is read by its grammatical position inside
// its own statement. Nothing below measures a character gap
// to decide attachment; the only gap tests left are the two
// GLUE alphabets that define the subject form and the
// introducing form of a closure phrase, and the label gap
// that defines the run an "except" directly introduces.

interface TextSpan {
  start: number;
  end: number;
}

/**
 * A bare day-spec span: day tokens and list/range connectors
 * only — no time item, no predicate. A list plainly
 * continuing across a boundary ("Closed Monday,\nTuesday and
 * Wednesday" — the second line is this shape), or a label
 * severed from its range. Shared by statement segmentation
 * (fragment completion, E9) and the round-13 accounting
 * audit (rules B2/B5).
 */
function isBareDaySpecSpan(
  text: string,
  tokens: DayToken[],
  items: TimedItem[],
  span: TextSpan,
  allowSentencePunctuation = false,
): boolean {
  const spanTokens = tokens.filter((t) => t.index >= span.start && t.end <= span.end);
  if (spanTokens.length === 0) return false;
  if (items.some((it) => it.start >= span.start && it.end <= span.end)) return false;
  if (/\b(?:closed|except|open|opens)\b/i.test(text.slice(span.start, span.end))) return false;
  // Nothing but the day tokens and list/range connectors. The
  // accounting audit also tolerates the sentence-final mark
  // ("Tuesday and Wednesday." is a list continuing, full stop
  // and all); segmentation's fragment completion does not.
  let rest = text.slice(span.start, span.end);
  for (const t of [...spanTokens].reverse()) {
    rest = rest.slice(0, t.index - span.start) + " " + rest.slice(t.end - span.start);
  }
  return allowSentencePunctuation
    ? /^[\s,&:;.!?-]*(?:(?:and|to|through|thru)[\s,&:;.!?-]*)*$/i.test(rest)
    : /^[\s,&:;-]*(?:(?:and|to|through|thru)[\s,&:;-]*)*$/i.test(rest);
}

/**
 * Statement spans of the text (rules E1/E9): maximal spans
 * separated by [.!?;] or a newline. A FRAGMENT segment — only
 * a predicate fragment ("closed", "closed on", "except") or
 * only a day-spec — joins the adjacent segment it completes
 * ("Monday\nclosed", "Closed\nSunday"); a complete statement
 * never joins another complete statement, so a closure on its
 * own line cannot reach back into the hours statement above
 * it (round-12 claim 2).
 */
function statementSpansIn(text: string, tokens: DayToken[], items: TimedItem[]): TextSpan[] {
  const raw: TextSpan[] = [];
  let start = 0;
  for (const m of text.matchAll(/[.!?;\r\n]+/g)) {
    const end = (m.index ?? 0) + m[0].length;
    raw.push({ start, end });
    start = end;
  }
  if (start < text.length) raw.push({ start, end: text.length });
  const spans = raw.filter((s) => text.slice(s.start, s.end).trim().length > 0);

  const isPredicateFragment = (span: TextSpan): boolean =>
    /^\s*(?:(?:we are\s+)?closed(?:\s+(?:on|every|from|all\s+day))?|except(?:\s+on)?)\s*[.!?;]?\s*$/i.test(
      text.slice(span.start, span.end),
    );
  const isDaySpecFragment = (span: TextSpan): boolean =>
    isBareDaySpecSpan(text, tokens, items, span);

  const merged: TextSpan[] = [];
  for (const span of spans) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      ((isPredicateFragment(span) && isDaySpecFragment(prev)) ||
        (isPredicateFragment(prev) && !isPredicateFragment(span)))
    ) {
      prev.end = span.end;
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

/** Comma segments of one statement (rule E10): the spans
 *  between commas. A comma segment is a candidate statement;
 *  whether it IS one depends on grammatical completeness. */
function commaSegmentsIn(text: string, statement: TextSpan): TextSpan[] {
  const spans: TextSpan[] = [];
  let start = statement.start;
  for (let i = statement.start; i < statement.end; i++) {
    if (text[i] === ",") {
      spans.push({ start, end: i });
      start = i + 1;
    }
  }
  spans.push({ start, end: statement.end });
  return spans;
}

/**
 * Does the comma segment starting at `from` head its own
 * statement (rule E10)? It does when it carries a time item
 * (a day-spec heading its own hours: "…, Tuesday 10 AM to
 * 2 PM") or its own closure/exception predicate ("…, Tuesday
 * closed") before the segment ends. A bare day list segment
 * ("…, Tuesday") heads nothing — the comma was a list
 * connector.
 */
function segmentHeadsOwnStatement(
  text: string,
  items: TimedItem[],
  from: number,
  statementEnd: number,
): boolean {
  let segEnd = statementEnd;
  for (let i = from; i < statementEnd; i++) {
    if (text[i] === "," || /[.!?;\r\n]/.test(text[i])) {
      segEnd = i;
      break;
    }
  }
  if (items.some((it) => it.start >= from && it.start < segEnd)) return true;
  return /\b(?:closed|except)\b/i.test(text.slice(from, segEnd));
}

/**
 * Trim a predicate-introduced run at an E10 boundary (rule
 * E11): the run stops before the first comma segment that
 * heads its own statement. "Closed all day Monday, Tuesday
 * 10 AM to 2 PM" governs Monday only; "Closed Monday,
 * Tuesday" (no following own-statement segment) governs both.
 */
function trimIntroducedRun(run: DayRun, text: string, items: TimedItem[], statementEnd: number): DayRun {
  for (let k = 1; k < run.tokens.length; k++) {
    const gap = text.slice(run.tokens[k - 1].end, run.tokens[k].index);
    if (!gap.includes(",")) continue;
    if (segmentHeadsOwnStatement(text, items, run.tokens[k].index, statementEnd)) {
      const kept = run.tokens.slice(0, k);
      return {
        days: daysFromRunTokens(kept, text),
        start: kept[0].index,
        end: kept[kept.length - 1].end,
        tokens: kept,
      };
    }
  }
  return run;
}

/**
 * Trim a closure's subject run at an E10 boundary: when the
 * run's first comma segment already belongs to a complete
 * statement ("Open 9 AM to 5 PM on Monday, Tuesday closed" /
 * "Open Monday, Tuesday closed"), the closure's subject is
 * the segment that trails into it, not the whole grouped run.
 * A bare list subject ("Monday, Tuesday closed") is governed
 * whole.
 */
function trimSubjectRun(
  run: DayRun,
  text: string,
  items: TimedItem[],
  statement: TextSpan,
): DayRun {
  const firstComma = run.tokens.findIndex(
    (tok, k) => k > 0 && text.slice(run.tokens[k - 1].end, tok.index).includes(","),
  );
  if (firstComma < 0) return run;
  // Is the run's first segment part of a complete statement?
  // An "open" or a time item in the text from the last hard or
  // comma boundary before the run, through the first segment.
  let segStart = statement.start;
  for (let i = run.start - 1; i >= statement.start; i--) {
    if (text[i] === "," || /[.!?;\r\n]/.test(text[i])) {
      segStart = i + 1;
      break;
    }
  }
  const head = text.slice(segStart, run.tokens[firstComma].index);
  const complete =
    /\b(?:open|opens)\b/i.test(head) ||
    items.some((it) => it.start >= segStart && it.end <= run.tokens[firstComma].index);
  if (!complete) return run;
  const kept = run.tokens.slice(firstComma);
  return {
    days: daysFromRunTokens(kept, text),
    start: kept[0].index,
    end: kept[kept.length - 1].end,
    tokens: kept,
  };
}

/** Subject glue (rule E3): the only text that may join a
 *  day-run to a FOLLOWING "closed" for the run to be the
 *  closure's subject — whitespace, an optional label mark
 *  (':' or '-'), and an optional copula. A bare comma is
 *  deliberately absent: "Open Monday, closed Tuesday" has no
 *  subject for the closure, so the closure introduces
 *  Tuesday instead (rule E5). */
const CLOSURE_SUBJECT_GLUE = /^[\s]*[-–—:]?[\s]*(?:(?:is|are|was|were|we are)\s*)?$/i;

/** Closure-phrase glue (rule E4): the only text that may join
 *  a "closed" to the day-run it introduces — whitespace and
 *  label punctuation, and the closure phrase's own connectives
 *  ('on', 'every', 'all day', 'from': "Closed from Monday"
 *  introduces Monday exactly as "Closed on Monday" does). */
const CLOSURE_INTRO_GLUE = /^[\s,:;-]*(?:(?:on|every|from)\s+|all\s+day\s+)*[\s,:;-]*$/i;

/** A day-spec run a closure governs, with its span — claim
 *  ownership consumes the span to keep a neighbouring range
 *  from walking back into a closure statement (rule E13). */
interface ClosedRun {
  days: Set<number>;
  start: number;
  end: number;
}

/**
 * Day-spec runs a text states as closed, read statement by
 * statement (rules E1–E6, E9–E12 in the corpus files). Each
 * "closed" governs ONE day-spec run in its own statement: the
 * run it directly trails as a subject (E3), else the run it
 * directly introduces (E4) — the subject form wins when both
 * could apply, because a closure trailing its subject is a
 * complete statement about that day and a following run opens
 * the next statement ("Monday is closed, Tuesday 10 AM to
 * 2 PM" closes Monday; round-11 claim 2). Governance stops
 * at a comma boundary into a following own-statement segment
 * (E11, round-12 claim 4). The run is consumed WHOLE within
 * its statement: "Closed Monday through Wednesday" closes
 * all three days, and a collective run closes its whole set.
 * A closure that parses to no run by E3/E4 still governs the
 * nearest run in its OWN comma segment that no time item
 * separates from it (E6 bounded by E12); it never reaches
 * into a following open/hours statement, so a closure whose
 * object is not a weekday ("Closed on public holidays, open
 * weekdays …") records no weekday closure (round-12 claim 3).
 */
function closedRunsFromText(
  text: string,
  tokens: DayToken[],
  items: TimedItem[],
): { runs: ClosedRun[]; unconsumed: TextSpan[] } {
  const governed: ClosedRun[] = [];
  const closedAt: TextSpan[] = [];
  for (const m of text.matchAll(/\bclosed\b/gi)) {
    closedAt.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
  }
  // Round 20: a closure glued to the word before it by a
  // collapsed paragraph break ("…5 PMClosed Sunday",
  // "weekdaysClosed Sunday") is the same closure statement.
  // The lookbehind names only day/collective/meridiem words,
  // so "enclosed" and "disclosed" never match.
  for (const m of text.matchAll(
    /(?<=(?:weekdays?|weekends?|daily|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?|am|pm|\d))closed\b/gi,
  )) {
    closedAt.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
  }
  closedAt.sort((a, b) => a.start - b.start);
  if (closedAt.length === 0) return { runs: governed, unconsumed: [] };
  // Occurrences that governed a run — the round-13 accounting
  // audit (rule B3) reads the rest: a "closed" the parse
  // failed to consume while its days stand unplaced.
  const consumed = new Set<number>();
  const timeBetween = (from: number, to: number): boolean =>
    items.some((it) => it.start < to && it.end > from);

  for (const statement of statementSpansIn(text, tokens, items)) {
    const sTokens = tokens.filter((t) => t.index >= statement.start && t.end <= statement.end);
    if (sTokens.length === 0) continue;
    const runs = dayRunsFrom(sTokens, text);
    const segments = commaSegmentsIn(text, statement);
    for (const c of closedAt) {
      if (c.start < statement.start || c.start >= statement.end) continue;

      // E3, the subject form: the last run ending before the
      // closure, joined by subject glue, no time item between.
      const subject = [...runs].reverse().find((r) => r.end <= c.start);
      if (
        subject &&
        !timeBetween(subject.end, c.start) &&
        CLOSURE_SUBJECT_GLUE.test(text.slice(subject.end, c.start))
      ) {
        const trimmed = trimSubjectRun(subject, text, items, statement);
        governed.push({ days: trimmed.days, start: trimmed.start, end: trimmed.end });
        consumed.add(c.start);
        continue;
      }

      // E4, the introducing form: the first run starting
      // after the closure, joined by closure-phrase glue, no
      // time item between, trimmed at an E10 boundary (E11).
      const introduced = runs.find((r) => r.start >= c.end);
      if (
        introduced &&
        !timeBetween(c.end, introduced.start) &&
        CLOSURE_INTRO_GLUE.test(text.slice(c.end, introduced.start))
      ) {
        const trimmed = trimIntroducedRun(introduced, text, items, statement.end);
        governed.push({ days: trimmed.days, start: trimmed.start, end: trimmed.end });
        consumed.add(c.start);
        continue;
      }

      // E6, the fail-safe, bounded to the closure's own comma
      // segment (E12): the nearest run in that segment that
      // no time item separates from the closure (backward
      // first, mirroring E3-before-E4), excluding a run that
      // heads its own hours statement. If the segment holds
      // no run, an adjacent BARE day-spec segment completes
      // the fragment ("Weekdays, closed for inventory");
      // a following open/hours statement is never governed.
      const segIdx = segments.findIndex((s) => c.start >= s.start && c.start < s.end);
      const segment = segments[segIdx] ?? statement;
      const headsHours = (r: DayRun): boolean =>
        items.some(
          (it) =>
            it.start >= r.end &&
            it.start < segment.end &&
            /^[\s:;-]*(?:from|open|opens)?[\s:;-]*$/i.test(text.slice(r.end, it.start)),
        ) || /\b(?:open|opens)\b/i.test(text.slice(segment.start, r.start));
      const segRuns = runs.filter((r) => r.start >= segment.start && r.end <= segment.end);
      const back = [...segRuns]
        .reverse()
        .find((r) => r.end <= c.start && !timeBetween(r.end, c.start));
      const fwd = segRuns.find(
        (r) => r.start >= c.end && !timeBetween(c.end, r.start) && !headsHours(r),
      );
      const nearest = back ?? fwd;
      if (nearest) {
        const trimmed = trimIntroducedRun(nearest, text, items, statement.end);
        governed.push({ days: trimmed.days, start: trimmed.start, end: trimmed.end });
        consumed.add(c.start);
        continue;
      }
      for (const adj of [segments[segIdx - 1], segments[segIdx + 1]]) {
        if (!adj) continue;
        const adjText = text.slice(adj.start, adj.end);
        if (/\b(?:open|opens|closed|except)\b/i.test(adjText)) continue;
        if (items.some((it) => it.start >= adj.start && it.end <= adj.end)) continue;
        const adjRun = runs.find((r) => r.start >= adj.start && r.end <= adj.end);
        if (adjRun) {
          governed.push({ days: adjRun.days, start: adjRun.start, end: adjRun.end });
          consumed.add(c.start);
          break;
        }
      }
    }
  }
  return { runs: governed, unconsumed: closedAt.filter((c) => !consumed.has(c.start)) };
}

/**
 * Round 19: closure statements with no "closed" in them —
 * "no Sunday hours", "no hours on Sunday", "Sunday no
 * hours", "not open Sunday", "never open Sundays". These
 * state the same fact a closure states, so they govern the
 * same day-spec run and subtract the same collective hours;
 * leaving them unread let "Open daily 9 AM to 5 PM, no
 * Sunday hours" credit Sunday with the daily range and let
 * a timeless "open each day" claim trace over facts that
 * except Sunday in plain words. The forms are exact: a
 * day-spec run directly introduced by the predicate, or
 * directly trailing into "no hours" as its subject. A
 * subject run expands backward only over same-kind list
 * members, so "Open daily, Sunday no hours" closes Sunday
 * alone — the collective before the comma is the open
 * statement's group, not part of the no-hours subject.
 */
function noHoursRunsFromText(
  text: string,
  tokens: DayToken[],
  items: TimedItem[],
): ClosedRun[] {
  const governed: ClosedRun[] = [];
  const runs = dayRunsFrom(tokens, text);
  const statements = statementSpansIn(text, tokens, items);
  const statementEndAt = (pos: number): number =>
    statements.find((s) => pos >= s.start && pos < s.end)?.end ?? text.length;
  const push = (run: DayRun) => {
    if (!governed.some((g) => g.start === run.start && g.end === run.end)) {
      governed.push({ days: run.days, start: run.start, end: run.end });
    }
  };
  // Introducing forms: "no hours on Sunday", "no Sunday
  // hours", "not/never open (on) Sunday".
  const introPatterns: Array<{ re: RegExp; needsHoursAfter: boolean }> = [
    { re: /\bno\s+hours?\s+on\s+/gi, needsHoursAfter: false },
    { re: /\bno\s+/gi, needsHoursAfter: true },
    { re: /\b(?:not|never)\s+open\s+(?:on\s+)?/gi, needsHoursAfter: false },
  ];
  for (const { re, needsHoursAfter } of introPatterns) {
    for (const m of text.matchAll(re)) {
      const after = (m.index ?? 0) + m[0].length;
      const run = runs.find((r) => r.start >= after);
      if (!run || text.slice(after, run.start).trim().length > 0) continue;
      if (needsHoursAfter) {
        // "No Saturday or Sunday hours": an or-joined list
        // is one governed run even though the shared run
        // grouping reads only list/range connectors.
        const firstTi = tokens.findIndex((t) => t.index === run.start);
        let lastTi = firstTi + run.tokens.length - 1;
        while (
          lastTi + 1 < tokens.length &&
          /^[\s,&]*(?:(?:and|or)\s+)?[\s,&]*$/i.test(
            text.slice(tokens[lastTi].end, tokens[lastTi + 1].index),
          ) &&
          /\bor\b/i.test(text.slice(tokens[lastTi].end, tokens[lastTi + 1].index))
        ) {
          lastTi++;
        }
        const subject = tokens.slice(firstTi, lastTi + 1);
        if (!/^\s*hours?\b/i.test(text.slice(tokens[lastTi].end))) continue;
        push({
          days: daysFromRunTokens(subject, text),
          start: subject[0].index,
          end: tokens[lastTi].end,
          tokens: subject,
        });
        continue;
      }
      push(trimIntroducedRun(run, text, items, statementEndAt(m.index ?? 0)));
    }
  }
  // Subject form: "Sunday no hours", "Saturday and Sunday
  // no hours", "Weekends: no hours".
  tokens.forEach((tok, ti) => {
    if (!/^\s*,?\s*:?\s*no\s+hours?\b/i.test(text.slice(tok.end))) return;
    let first = ti;
    while (first > 0) {
      const prev = tokens[first - 1];
      if (prev.named !== tok.named) break;
      if (!LIST_OR_RANGE_GAP.test(text.slice(prev.end, tokens[first].index))) break;
      if (/[.!?;]/.test(text.slice(prev.end, tokens[first].index))) break;
      // A collective with clause words before it ("Open
      // daily, weekends no hours") is that clause's group,
      // not part of this subject; a bare list head
      // ("Weekdays, weekends no hours") still joins.
      if (!prev.named) {
        const segStart =
          Math.max(
            ...[...text.slice(0, prev.index).matchAll(/[.!?;,\r\n]/g)].map(
              (m) => (m.index ?? 0) + 1,
            ),
            0,
          );
        if (/[a-z]/i.test(text.slice(segStart, prev.index))) break;
      }
      first--;
    }
    const subject = tokens.slice(first, ti + 1);
    push({
      days: daysFromRunTokens(subject, text),
      start: subject[0].index,
      end: tok.end,
      tokens: subject,
    });
  });
  return governed;
}

/**
 * The day-spec runs an "except" directly governs ("except
 * Saturday", "except weekends"), with the span of the
 * "except" keyword itself. Claim ownership (rule 1b) and the
 * exception shield (precedence rule 4) both consume runs, not
 * just the day set: ownership must know WHICH tokens an
 * exception phrase claims as its own, and the shield must
 * know which ranges those tokens carry. Governance stops at
 * an E10 comma boundary (rule E11): "except Monday, Tuesday
 * 10 AM to 2 PM" excepts Monday; Tuesday heads its own
 * statement.
 */
interface ExceptionRun {
  days: Set<number>;
  /** Span of the governed day-spec run. */
  start: number;
  end: number;
  /** Start of the "except" keyword governing the run. */
  exceptStart: number;
}

function exceptionRunsFrom(
  text: string,
  tokens: DayToken[],
  items: TimedItem[],
): { runs: ExceptionRun[]; unconsumed: TextSpan[] } {
  const out: ExceptionRun[] = [];
  // Occurrences that governed a run — the round-13 accounting
  // audit (rule B4) reads the rest.
  const occurrences: TextSpan[] = [];
  for (const m of text.matchAll(/\bexcept\b/gi)) {
    occurrences.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
  }
  const consumed = new Set<number>();
  for (const statement of statementSpansIn(text, tokens, items)) {
    const sTokens = tokens.filter((t) => t.index >= statement.start && t.end <= statement.end);
    if (sTokens.length === 0) continue;
    const runs = dayRunsFrom(sTokens, text);
    for (const m of text.matchAll(/\bexcept\b/gi)) {
      const exceptStart = m.index ?? 0;
      if (exceptStart < statement.start || exceptStart >= statement.end) continue;
      const after = exceptStart + m[0].length;
      // The first run the "except" directly introduces in its
      // own statement (rule E7): label punctuation or "on" only
      // between the keyword and the run, and no time item.
      const run = runs.find((r) => r.start >= after && r.end <= statement.end);
      if (!run) continue;
      if (items.some((it) => it.start < run.start && it.end > after)) continue;
      if (!/^[\s,:;]*(?:on\s+)?$/i.test(text.slice(after, run.start))) continue;
      const trimmed = trimIntroducedRun(run, text, items, statement.end);
      out.push({ days: trimmed.days, start: trimmed.start, end: trimmed.end, exceptStart });
      consumed.add(exceptStart);
    }
  }
  return { runs: out, unconsumed: occurrences.filter((o) => !consumed.has(o.start)) };
}

// ─── The bound: accounting audit (round 13) ───────────────────
//
// Larry's ruling (2026-12-23): "Bound it — ship with the safe
// fallback, no more guessing." The audit below checks the
// parse that produced the schedule: every hours-bearing
// element of the text must be PLACED by that parse, or the
// schedule is unstated and consumers' fallbacks take over.
// It decides nothing about what a statement means — attachment
// stays with extraction and claim ownership above — it only
// refuses to let a partially-placed parse assert hours. The
// rules (B1–B6, full text in
// business-hours-round13-bound.test.ts):
//  B1 placement: claimed by a range, governed by a closure or
//     exception run, or span-credited. Unplaced alone trips
//     nothing (narrative day mentions).
//  B2 dropped list member: a run the parse only partially
//     placed — an unplaced member comma/range-joined to a
//     placed member, or standing in a bare day-spec fragment
//     statement continuing the list across a boundary.
//  B3 unconsumed closure predicate with unplaced days in its
//     statement ("Monday, Tuesday will be closed").
//  B4 unconsumed exception predicate with an unplaced day
//     after it in its statement ("except for Sunday").
//  B5 severed label: a range no statement credited while a
//     day-spec that plausibly labels it stands unplaced —
//     label glue in its own statement, or an adjacent
//     label-shaped statement ("Weekday opening hours:\n9 AM
//     to 5 PM" must not fall into the day-less fallback).
//  B6 any unaccounted element unstated the WHOLE schedule:
//     one layered model, computed from one incomplete
//     placement, cannot prove its clean part uncontaminated.

export interface UnaccountedElement {
  kind:
    | "dropped-list-member"
    | "unconsumed-closure"
    | "unconsumed-exception"
    | "severed-label";
  /** The offending text (the statement, for predicates), for logging/diagnosis. */
  text: string;
  start: number;
  end: number;
}

/** Label glue (rule B5): the only text that may join a day
 *  token to a range it labels inside one statement —
 *  whitespace, label punctuation, and an hours/open label
 *  word ("Monday hours 9 AM to 5 PM"). */
const LABEL_GLUE =
  /^[\s,:;-]*(?:(?:opening\s+)?hours?\s*(?:are|is)?|opening|open)?[\s,:;-]*$/i;

function accountForParse(args: {
  text: string;
  tokens: DayToken[];
  items: TimedItem[];
  closedRuns: ClosedRun[];
  unconsumedClosed: TextSpan[];
  exceptionRuns: ExceptionRun[];
  unconsumedExcept: TextSpan[];
  owner: Map<number, number>;
  spanCredited: Set<number>;
  /** Per-item credits BEFORE the day-less fallback. */
  credits: Array<Map<number, number>>;
}): UnaccountedElement[] {
  const {
    text, tokens, items, closedRuns, unconsumedClosed,
    exceptionRuns, unconsumedExcept, owner, spanCredited, credits,
  } = args;
  const out: UnaccountedElement[] = [];
  const placed = (ti: number): boolean => {
    if (owner.has(ti) || spanCredited.has(ti)) return true;
    const tok = tokens[ti];
    return (
      closedRuns.some((r) => tok.index >= r.start && tok.end <= r.end) ||
      exceptionRuns.some((r) => tok.index >= r.start && tok.end <= r.end)
    );
  };
  const statements = statementSpansIn(text, tokens, items);
  const statementOf = (pos: number): TextSpan | undefined =>
    statements.find((s) => pos >= s.start && pos < s.end);
  const unplacedIn = (span: TextSpan): number[] =>
    tokens
      .map((t, ti) => ({ t, ti }))
      .filter(({ t, ti }) => t.index >= span.start && t.end <= span.end && !placed(ti))
      .map(({ ti }) => ti);

  // B2, dropped list member.
  const tokenIndex = new Map<DayToken, number>(tokens.map((t, ti) => [t, ti]));
  for (const run of dayRunsFrom(tokens, text)) {
    if (run.tokens.length < 2) continue;
    const idxs = run.tokens.map((t) => tokenIndex.get(t) ?? -1);
    if (!idxs.some((ti) => placed(ti))) continue;
    run.tokens.forEach((tok, k) => {
      const ti = idxs[k];
      if (placed(ti)) return;
      // Round 19: a collective with clause words before it
      // in its comma segment ("Open daily, Sunday no
      // hours", "Online booking available each day, Monday
      // 9 AM to 5 PM") is that clause's group, not a list
      // member dropped from the placed sibling's statement.
      // A bare collective heading its segment ("Weekdays,
      // Saturday …") is a list member and still trips.
      if (!tok.named) {
        const segStart =
          Math.max(
            ...[...text.slice(0, tok.index).matchAll(/[.!?;,\r\n]/g)].map(
              (m) => (m.index ?? 0) + 1,
            ),
            0,
          );
        if (/[a-z]/i.test(text.slice(segStart, tok.index))) return;
      }
      const joinedToPlaced = [k - 1, k + 1].some((j) => {
        if (j < 0 || j >= run.tokens.length || !placed(idxs[j])) return false;
        const [a, b] = j < k ? [run.tokens[j], tok] : [tok, run.tokens[j]];
        const gap = text.slice(a.end, b.index);
        return gap.includes(",") || RANGE_JOIN.test(gap);
      });
      const stmt = statementOf(tok.index);
      const bareContinuation =
        stmt !== undefined && isBareDaySpecSpan(text, tokens, items, stmt, true);
      if (joinedToPlaced || bareContinuation) {
        out.push({
          kind: "dropped-list-member",
          text: text.slice(tok.index, tok.end),
          start: tok.index,
          end: tok.end,
        });
      }
    });
  }
  // B2, second prong: a bare day-spec statement directly
  // after a statement whose closure/exception predicate was
  // consumed, its days unplaced — the list was continuing
  // that predicate across a hard boundary the run grouping
  // does not cross ("Closed Monday. Tuesday and Wednesday."
  // — the period breaks the run, so the prong above cannot
  // see the placed sibling).
  const consumedPredicateStarts = new Set<number>();
  for (const m of text.matchAll(
    /\b(?:closed|except)\b|(?<=(?:weekdays?|weekends?|daily|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?|am|pm|\d))closed\b/gi,
  )) {
    const start = m.index ?? 0;
    const unconsumed =
      unconsumedClosed.some((c) => c.start === start) ||
      unconsumedExcept.some((e) => e.start === start);
    if (!unconsumed) consumedPredicateStarts.add(start);
  }
  statements.forEach((stmt, si) => {
    if (si === 0) return;
    if (!isBareDaySpecSpan(text, tokens, items, stmt, true)) return;
    const prev = statements[si - 1];
    const prevHasConsumedPredicate = [...consumedPredicateStarts].some(
      (start) => start >= prev.start && start < prev.end,
    );
    if (!prevHasConsumedPredicate) return;
    for (const ti of unplacedIn(stmt)) {
      const tok = tokens[ti];
      out.push({
        kind: "dropped-list-member",
        text: text.slice(tok.index, tok.end),
        start: tok.index,
        end: tok.end,
      });
    }
  });

  // B3, unconsumed closure predicate.
  for (const c of unconsumedClosed) {
    const stmt = statementOf(c.start);
    if (!stmt) continue;
    if (unplacedIn(stmt).length === 0) continue;
    out.push({
      kind: "unconsumed-closure",
      text: text.slice(stmt.start, stmt.end).trim(),
      start: c.start,
      end: c.end,
    });
  }

  // B4, unconsumed exception predicate.
  for (const e of unconsumedExcept) {
    const stmt = statementOf(e.start);
    if (!stmt) continue;
    if (!unplacedIn(stmt).some((ti) => tokens[ti].index > e.start)) continue;
    out.push({
      kind: "unconsumed-exception",
      text: text.slice(stmt.start, stmt.end).trim(),
      start: e.start,
      end: e.end,
    });
  }

  // B5, severed label / uncredited range.
  const labelShaped = (span: TextSpan): boolean => {
    if (unplacedIn(span).length === 0) return false;
    if (items.some((it) => it.start >= span.start && it.end <= span.end)) return false;
    const slice = text.slice(span.start, span.end);
    if (/\b(?:closed|except)\b/i.test(slice)) return false;
    return (
      /:\s*$/.test(slice.trim()) ||
      /\b(?:hours?|open)\b/i.test(slice) ||
      isBareDaySpecSpan(text, tokens, items, span, true)
    );
  };
  items.forEach((item, ii) => {
    // A range no statement credited, or one credited only by
    // inheriting another claim (it claimed no token itself):
    // "Tuesday hours: 10 AM to 2 PM. Open Monday 9 AM to
    // 5 PM." — the severed Tuesday range inherits Monday's
    // claim and would assert Monday 10–2. A split-shift
    // continuation also claims no token, but its statement's
    // day tokens are placed, so no severed label stands
    // beside it and it does not trip.
    const claimedNothing = !tokens.some((t, ti) => owner.get(ti) === ii);
    if (!item.isRange || (credits[ii].size > 0 && !claimedNothing)) return;
    const stmt = statementOf(item.start);
    const severedInStatement =
      stmt !== undefined &&
      unplacedIn(stmt).some((ti) => {
        const tok = tokens[ti];
        const gap =
          tok.end <= item.start
            ? text.slice(tok.end, item.start)
            : text.slice(item.end, tok.index);
        return LABEL_GLUE.test(gap);
      });
    const stmtIdx = stmt ? statements.indexOf(stmt) : -1;
    const severedAdjacent =
      stmtIdx >= 0 &&
      [statements[stmtIdx - 1], statements[stmtIdx + 1]].some(
        (adj) => adj !== undefined && labelShaped(adj),
      );
    if (severedInStatement || severedAdjacent) {
      out.push({
        kind: "severed-label",
        text: text.slice(item.start, item.end),
        start: item.start,
        end: item.end,
      });
    }
  });

  // One element can trip two prongs of the same rule; the
  // account names it once.
  const seen = new Set<string>();
  return out.filter((u) => {
    const key = `${u.kind}:${u.start}:${u.end}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ─── The normalized schedule ──────────────────────────────────

export interface HourRange {
  open: number;
  close: number;
  /** How the text stated this range for this day: "named" —
   *  a statement headed by the day's own mention (a day-range's
   *  endpoints included); "range" — the day is implied by a
   *  day-range phrase ("Monday to Saturday" implies Tuesday);
   *  "collective" — a collective word's day set; "fallback" —
   *  the composer's day-less reading. */
  origin: "named" | "range" | "collective" | "fallback";
}

export interface DaySchedule {
  ranges: HourRange[];
  closed: boolean;
  /** Standalone times (no range) the text attributes to this
   *  day. Part of the normalized model (and of the endpoint
   *  set below); the guard's range trace no longer consults
   *  them — a claimed range must match a stated range exactly
   *  (PR #1362 follow-up, Fix 1). The composer never reads
   *  them, as before. */
  looseTimes: number[];
}

export interface WeekSchedule {
  /** Seven entries, Monday = 0 … Sunday = 6. */
  days: DaySchedule[];
  closedDays: Set<number>;
  exceptedDays: Set<number>;
  /**
   * The round-13 accounting audit's account: hours-bearing
   * elements of the text the parse could not place. Empty
   * when the schedule stands. Non-empty means the schedule
   * is UNSTATED — every day rangeless, no closures asserted —
   * and consumers' fallbacks apply (the composer's "By
   * appointment", the guard tracing no claim). For
   * logging/diagnosis; consumers do not read it.
   */
  unaccounted: UnaccountedElement[];
}

export interface BusinessHoursOptions {
  /** Accept abbreviated weekday names (Mon, Tue, …). Composer: yes. Guard: no. */
  abbreviatedWeekdays?: boolean;
  /** A range whose statement names no day applies to all seven days. Composer: yes. Guard: no. */
  daylessRangeAppliesToAllDays?: boolean;
}

const FALLBACK_RANK = 8;
/** Rank of a day a day-range phrase implies but does not name
 *  ("Monday to Saturday" → Tuesday–Friday): below a named
 *  statement (0), above every collective (2/5/7) — an explicit
 *  enumeration beats a collective word — and, unlike the
 *  rebuild's rank 0, REACHABLE by closure/exception
 *  subtraction (round 10, claims 4a/4b). */
const RANGE_RANK = 1;

export function parseBusinessHours(text: string, opts: BusinessHoursOptions = {}): WeekSchedule {
  const tokens = dayTokensIn(text, opts.abbreviatedWeekdays ?? false);
  const items = timedItemsIn(text);
  const { runs: closedKeywordRuns, unconsumed: unconsumedClosed } =
    closedRunsFromText(text, tokens, items);
  // Round 19: "no Sunday hours" / "not open Sunday" govern
  // the same runs a "closed" statement governs.
  const closedRuns = [
    ...closedKeywordRuns,
    ...noHoursRunsFromText(text, tokens, items),
  ];
  const closedDays = new Set<number>();
  for (const run of closedRuns) {
    for (const d of run.days) closedDays.add(d);
  }
  const { runs: exceptionRuns, unconsumed: unconsumedExcept } =
    exceptionRunsFrom(text, tokens, items);
  /** Days the text excepts from its collective statements:
   *  the union of the exception runs' expanded day sets. An
   *  excepted day loses range-implied, collective- and
   *  fallback-derived hours; a range the exception itself
   *  carries ("except Saturday 10 AM to 2 PM") is the day's
   *  replacement entry and stands — precedence rule 4 in the
   *  header. */
  const exceptedDays = new Set<number>();
  for (const run of exceptionRuns) {
    for (const d of run.days) exceptedDays.add(d);
  }
  /** The exception run governing a token, if the token lies
   *  inside a run an "except" claims as its own. */
  const exceptionRunAt = (tok: DayToken): ExceptionRun | undefined =>
    exceptionRuns.find((r) => tok.index >= r.start && tok.end <= r.end);
  /** The closure run governing a token, if any (rule E13:
   *  a neighbouring range may not walk back into it). */
  const closedRunAt = (tok: DayToken): ClosedRun | undefined =>
    closedRuns.find((r) => tok.index >= r.start && tok.end <= r.end);

  // credits per item: day -> specificity rank (lower = more
  // specific). Named token = 0; collective = its day-set size;
  // the day-less fallback = FALLBACK_RANK.
  const credits: Array<Map<number, number>> = items.map(() => new Map());
  // The exception shield (precedence rule 4): item index ->
  // the days that item credits through a token an "except"
  // phrase governs. Populated with the credits below; read by
  // the layering step.
  const exceptionShield = new Map<number, Set<number>>();
  const credit = (ii: number, day: number, rank: number) => {
    const map = credits[ii];
    const prev = map.get(day);
    if (prev === undefined || rank < prev) map.set(day, rank);
  };
  // Placement records for the accounting audit (rule B1):
  // token index -> owning item, and tokens credited through
  // their statement span. Hoisted out of the ownership block
  // below so the audit reads them even when there is nothing
  // to own (a closure statement with no time items).
  const owner = new Map<number, number>();
  const spanCredited = new Set<number>();

  if (items.length > 0 && tokens.length > 0) {
    // Claim ownership over the token stream (header, rules
    // 1–3). owner: token index -> item index; claimKind
    // records how the token was claimed, because only a
    // FORWARD claim can lose its last token to a range that
    // directly trails it.
    const claimKind = new Map<number, "trail" | "forward">();
    const gapText = (from: number, to: number) => text.slice(from, to);
    const itemInside = (from: number, to: number) =>
      items.some((it) => it.start < to && it.end > from);
    const claimRun = (itemIdx: number, run: number[], kind: "trail" | "forward") => {
      for (const ti of run) {
        owner.set(ti, itemIdx);
        claimKind.set(ti, kind);
      }
    };

    items.forEach((item, ii) => {
      let prevTi = -1;
      let nextTi = -1;
      tokens.forEach((t, ti) => {
        if (t.end <= item.start) prevTi = ti;
        else if (nextTi === -1) nextTi = ti;
      });

      // Rule 1b (round 10, claim 4c): the range directly
      // trails an EXCEPTION run that interrupts an unfinished
      // statement — "<token> except <run> <range>". The range
      // completes the interrupted statement, so it claims the
      // statement head's run (walked back as in rule 1); the
      // excepted run claims nothing here and its days are
      // carved out by the exception subtraction instead. The
      // statement is unfinished only while its head token is
      // unclaimed, in the same clause, with no other range in
      // between; once the head is claimed ("Open daily 9 AM
      // to 5 PM except Saturday 10 AM to 2 PM") the exception
      // run falls through to rule 1 and claims the range as
      // its own replacement entry.
      if (prevTi >= 0 && !owner.has(prevTi)) {
        const exRun = exceptionRunAt(tokens[prevTi]);
        if (exRun && DIRECT_TRAIL_GAP.test(gapText(tokens[prevTi].end, item.start))) {
          let headTi = -1;
          tokens.forEach((t, ti) => {
            if (t.end <= exRun.exceptStart) headTi = ti;
          });
          if (
            headTi >= 0 &&
            !owner.has(headTi) &&
            !exceptionRunAt(tokens[headTi]) &&
            !/[.!?;]/.test(gapText(tokens[headTi].end, item.start)) &&
            !itemInside(tokens[headTi].end, item.start)
          ) {
            const run = [headTi];
            for (let j = headTi; j > 0 && !owner.has(j - 1); j--) {
              if (exceptionRunAt(tokens[j - 1])) break;
              if (!LIST_OR_RANGE_GAP.test(gapText(tokens[j - 1].end, tokens[j].index))) break;
              run.unshift(j - 1);
            }
            claimRun(ii, run, "trail");
            return;
          }
        }
      }

      // Rule 1: the range directly trails an unclaimed token —
      // it owns that token's run. The walk back stops at a
      // statement boundary (E9/E10/E13): a hard separator, a
      // bare newline with no list connector, or a token a
      // closure/exception predicate governs in a prior
      // statement ("Closed Monday, Tuesday 10 AM to 2 PM" —
      // Tuesday's range must not walk back and credit Monday).
      // Walking WITHIN one governed run stays allowed: an
      // exception's replacement range claims its whole run.
      if (prevTi >= 0 && !owner.has(prevTi)) {
        const gap = gapText(tokens[prevTi].end, item.start);
        if (DIRECT_TRAIL_GAP.test(gap)) {
          const run = [prevTi];
          for (let j = prevTi; j > 0 && !owner.has(j - 1); j--) {
            const joinGap = gapText(tokens[j - 1].end, tokens[j].index);
            if (!LIST_OR_RANGE_GAP.test(joinGap)) break;
            if (/[.!?;]/.test(joinGap)) break;
            if (/[\r\n]/.test(joinGap) && !/[,]|\b(?:and|to|through|thru)\b|[-–—]/i.test(joinGap)) break;
            const prevGoverned = closedRunAt(tokens[j - 1]) ?? exceptionRunAt(tokens[j - 1]);
            const curGoverned = closedRunAt(tokens[j]) ?? exceptionRunAt(tokens[j]);
            if (prevGoverned && prevGoverned !== curGoverned) break;
            if (curGoverned && prevGoverned !== curGoverned) break;
            // Round 19: a collective with clause words
            // before it in its segment ("Open daily,
            // Monday 9 AM to 5 PM", "Online booking
            // available each day, Monday …") belongs to
            // that clause, not to this range's day list.
            // A bare collective heading its segment
            // ("Weekdays, Saturday 9 AM to 5 PM") is a
            // list member and joins as before. Round 20:
            // label furniture before the collective is not
            // a clause — "Open weekdays and Saturday
            // 9 AM to 5 PM" is one list sharing the range,
            // joined by and/&/or/+ exactly as a named list
            // is. A comma alone still separates a timeless
            // statement from the next row ("Open daily,
            // Monday …" credits Monday only).
            if (!tokens[j - 1].named && /[,]|&|\+|\b(?:and|or)\b/i.test(joinGap)) {
              const segStart =
                Math.max(
                  ...[...text.slice(0, tokens[j - 1].index).matchAll(/[.!?;,\r\n]/g)].map(
                    (m) => (m.index ?? 0) + 1,
                  ),
                  0,
                );
              const beforeCollective = text.slice(segStart, tokens[j - 1].index);
              if (/[a-z]/i.test(beforeCollective)) {
                const listJoined = /&|\+|\b(?:and|or)\b/i.test(joinGap);
                if (!listJoined || !LABEL_PREFIX.test(beforeCollective)) break;
              }
            }
            run.unshift(j - 1);
          }
          claimRun(ii, run, "trail");
          return;
        }
      }

      // Rule 2: the range precedes an unclaimed token — it
      // owns the run that starts there. A forward claim cannot
      // cross a statement boundary or a predicate (round 8: in
      // "Monday: 9 AM to 1 PM, 2 PM to 5 PM. Tuesday is
      // closed." the afternoon range forward-claimed Tuesday
      // across the period; blocked, it joins the preceding
      // claim instead — split hours). Round 12 (E13): the
      // token an "except" governs is never forward-claimable
      // by another range ("Daily hours are 9 AM to 5 PM
      // except Tuesday through Thursday 10 AM to 2 PM" — the
      // 9–5 belongs to "daily", not to Tuesday), and the run
      // extension stops before a token heading its own
      // closure/exception statement across a comma ("9 AM to
      // 5 PM on Monday, Tuesday closed").
      const forwardGap = nextTi >= 0 ? gapText(item.end, tokens[nextTi].index) : "";
      const forwardCrossesLineIntoStatement =
        /[\r\n]/.test(forwardGap) &&
        nextTi >= 0 &&
        segmentHeadsOwnStatement(text, items, tokens[nextTi].index, text.length);
      // Round 19: a collective is forward-claimed only
      // through label glue ("9 AM to 5 PM daily", "… on
      // weekdays", "…, open daily"). A collective across a
      // non-hours clause ("9 AM to 5 PM, online booking
      // available each day") modifies that clause, not the
      // range, and claims nothing.
      const forwardCollectiveBound =
        nextTi < 0 ||
        tokens[nextTi].named ||
        /^\s*,?\s*(?:on\s+|open\s+(?:on\s+)?)?$/i.test(forwardGap);
      if (
        nextTi >= 0 &&
        !owner.has(nextTi) &&
        !exceptionRunAt(tokens[nextTi]) &&
        !itemInside(item.end, tokens[nextTi].index) &&
        !/(?:[.!?;]|\bclosed\b|\bexcept\b)/i.test(forwardGap) &&
        !forwardCrossesLineIntoStatement &&
        forwardCollectiveBound
      ) {
        const run = [nextTi];
        for (let j = nextTi; j + 1 < tokens.length && !owner.has(j + 1); j++) {
          const joinGap = gapText(tokens[j].end, tokens[j + 1].index);
          if (!LIST_OR_RANGE_GAP.test(joinGap)) break;
          if (/[.!?;]/.test(joinGap)) break;
          if (/[\r\n]/.test(joinGap) && !/[,]|\b(?:and|to|through|thru)\b|[-–—]/i.test(joinGap)) break;
          if (exceptionRunAt(tokens[j + 1])) break;
          if (
            joinGap.includes(",") &&
            (closedRunAt(tokens[j + 1]) ||
              /\bclosed\b/i.test(
                text.slice(
                  tokens[j + 1].end,
                  Math.min(text.length, tokens[j + 1].end + 24),
                ),
              ))
          ) {
            break;
          }
          run.push(j + 1);
        }
        claimRun(ii, run, "forward");
        return;
      }

      // Rule 3, first half: the range directly trails a
      // forward-claimed token — the token heads its own unit,
      // so it changes hands.
      if (
        prevTi >= 0 &&
        claimKind.get(prevTi) === "forward" &&
        !exceptionRunAt(tokens[prevTi])
      ) {
        const gap = gapText(tokens[prevTi].end, item.start);
        if (DIRECT_TRAIL_GAP.test(gap)) {
          owner.set(prevTi, ii);
          claimKind.set(prevTi, "trail");
        }
      }
    });

    // Credits from owned tokens: each token credits its days
    // at its own rank; a range join between two consecutive
    // owned named mentions expands the days in between at
    // RANGE rank — implied by the phrase, not named by their
    // own statement (round 10, claims 4a/4b).
    items.forEach((item, ii) => {
      const owned: number[] = [];
      tokens.forEach((t, ti) => {
        if (owner.get(ti) === ii) owned.push(ti);
      });
      owned.forEach((ti, k) => {
        const tok = tokens[ti];
        const rank = tok.named ? 0 : tok.days.length;
        for (const d of tok.days) credit(ii, d, rank);
        const nextOwned = owned[k + 1];
        if (nextOwned === ti + 1) {
          const next = tokens[nextOwned];
          if (
            tok.named && next.named &&
            tok.days.length === 1 && next.days.length === 1 &&
            RANGE_JOIN.test(gapText(tok.end, next.index))
          ) {
            let d = tok.days[0];
            while (d !== next.days[0]) {
              d = (d + 1) % 7;
              credit(ii, d, RANGE_RANK);
            }
          }
        }
      });
    });

    // A collective token no range claimed still credits a
    // range no day token claimed when the statement binds
    // the two through hours-label glue ("Daily hours are
    // 9 AM to 5 PM", "Each day, hours are …", "Weekday
    // opening hours: …") — the span reading both old
    // implementations applied, narrowed round 19 to the
    // binding that makes it an hours statement. A
    // collective in a neighbouring clause never inherits a
    // range another statement claimed: "Monday 9 AM to
    // 5 PM, online booking available each day" states
    // Monday's hours and a booking clause, not daily
    // hours, and the unbound collective asserts nothing —
    // missing hours, never invented ones. (A collective a
    // range DID claim is attributed by the ownership rules
    // above; that is what keeps "Open weekdays 9 AM to
    // 5 PM, weekends 10 AM to 2 PM" from crediting Saturday
    // with the weekday range.)
    const rangeItemIdxs = items
      .map((it, ii) => (it.isRange ? ii : -1))
      .filter((ii) => ii >= 0);
    rangeItemIdxs.forEach((ii, k) => {
      const item = items[ii];
      // The statement span stops at hard boundaries (E9):
      // a collective in a neighbouring line/sentence does not
      // credit this range, and a collective a closure or
      // exception governs never credits through the span.
      const before = text.slice(0, item.start);
      const lastBreak = Math.max(
        before.lastIndexOf(". "),
        before.lastIndexOf("! "),
        before.lastIndexOf("? "),
        before.lastIndexOf(";"),
        before.lastIndexOf("\n"),
        before.lastIndexOf("\r"),
      );
      const spanStart = Math.max(
        k > 0 ? items[rangeItemIdxs[k - 1]].end : 0,
        lastBreak >= 0 ? lastBreak + 1 : 0,
      );
      const after = text.slice(item.end);
      const sentenceEndMatch = /[.!?;\r\n]/.exec(after);
      const spanEnd = Math.min(
        k + 1 < rangeItemIdxs.length ? items[rangeItemIdxs[k + 1]].start : text.length,
        sentenceEndMatch ? item.end + sentenceEndMatch.index + 1 : text.length,
      );
      // Round 19 binding: the range claimed no token, and
      // only label glue joins the token to it. Other tokens
      // in a label list ("Weekdays and weekends hours are
      // …", round 20 "Weekdays and Saturday hours are …")
      // are part of the label; any non-label words between
      // token and range are another statement and break the
      // binding. Round 20: the binding is the same for
      // named tokens as for collectives ("Monday hours are
      // …"), and label furniture before the token — a
      // possessive or article ("Our weekday hours are …"),
      // the label words themselves ("Our hours on weekdays
      // are …") — never breaks it. Without this the range
      // fell into the composer's day-less fallback and a
      // weekday label spread across the weekend.
      const rangeClaimed = tokens.some((t, ti) => owner.get(ti) === ii);
      if (rangeClaimed) return;
      const labelRest = (from: number, to: number): string => {
        let rest = text.slice(from, to);
        const between = tokens.filter((t) => t.index >= from && t.end <= to);
        for (const t of [...between].reverse()) {
          rest = rest.slice(0, t.index - from) + " " + rest.slice(t.end - from);
        }
        return rest;
      };
      const labelBound = (tok: DayToken): boolean => {
        if (tok.end <= item.start) {
          const segStart =
            Math.max(
              spanStart,
              ...[...text.slice(0, tok.index).matchAll(/[.!?;,\r\n]/g)].map(
                (m) => (m.index ?? 0) + 1,
              ),
              0,
            );
          if (!LABEL_PREFIX.test(labelRest(segStart, tok.index))) return false;
          return /^\s*(?:[,:\-–—]\s*)?(?:(?:and|or|to|through|thru|&|\+|\/|[-–—])\s*)*(?:(?:opening\s+)?hours?\s*(?:are|is|:|[-–—])?\s*|we\s+(?:are\s+)?open\s*(?:from\s*)?|open\s*(?:from\s*)?|(?:are|is)\s*)?$/i.test(
            labelRest(tok.end, item.start),
          );
        }
        // Forward binding stays collective-only: a named
        // token after the range is claim ownership's to
        // claim (rule 2), and one it refused (an exception
        // or closure run) must not re-enter through the span.
        if (tok.named) return false;
        const gap = text.slice(item.end, tok.index);
        return /^\s*,?\s*(?:on\s+|open\s+(?:on\s+)?|hours?\s+)?$/i.test(gap);
      };
      const boundTokens: number[] = [];
      tokens.forEach((tok, ti) => {
        if (owner.has(ti)) return;
        if (closedRunAt(tok) || exceptionRunAt(tok)) return;
        if (tok.index >= spanStart && tok.index < spanEnd && labelBound(tok)) {
          spanCredited.add(ti);
          boundTokens.push(ti);
          const rank = tok.named ? 0 : tok.days.length;
          for (const d of tok.days) credit(ii, d, rank);
        }
      });
      // A range join inside the label ("Monday to Friday
      // hours: …") implies the days between at range rank,
      // exactly as claim ownership expands it.
      boundTokens.forEach((ti, k) => {
        const tok = tokens[ti];
        const nextTi = boundTokens[k + 1];
        if (nextTi === undefined) return;
        const next = tokens[nextTi];
        if (
          tok.named && next.named &&
          tok.days.length === 1 && next.days.length === 1 &&
          RANGE_JOIN.test(text.slice(tok.end, next.index))
        ) {
          let d = tok.days[0];
          while (d !== next.days[0]) {
            d = (d + 1) % 7;
            credit(ii, d, RANGE_RANK);
          }
        }
      });
    });

    // The exception shield, computed over the EXPANDED day
    // set (extraction rule E7): an item that claims any token
    // of an exception run shields every day of that run's set
    // that the item credits — the range the exception's
    // statement attaches is the replacement entry for the
    // whole set, endpoints and range-implied middle days
    // alike. Round 11 (claim 3): the shield used to be
    // recorded per named token while the credits and the
    // subtraction both reach the expanded set, so in "except
    // Tuesday through Thursday 10 AM to 2 PM" the endpoints
    // were shielded but Wednesday — credited at range rank by
    // the run's own expansion — was subtracted along with the
    // daily credit the exception replaced. Shield membership
    // and subtraction reach are now computed over the same
    // set by construction.
    for (const exRun of exceptionRuns) {
      items.forEach((item, ii) => {
        const claimsRun = tokens.some(
          (t, ti) =>
            owner.get(ti) === ii && t.index >= exRun.start && t.end <= exRun.end,
        );
        if (!claimsRun) return;
        for (const d of exRun.days) {
          if (!credits[ii].has(d)) continue;
          let set = exceptionShield.get(ii);
          if (!set) {
            set = new Set<number>();
            exceptionShield.set(ii, set);
          }
          set.add(d);
        }
      });
    }

    // Rule 3, second half: an item that claimed nothing (a
    // split-hours continuation) joins the claim of the nearest
    // claimed item with no day token between them that belongs
    // to a DIFFERENT claim, inheriting its credits wholesale —
    // collective provenance included (round-9 claim 4: the
    // continuation under "Open weekdays 9 AM to 1 PM, 2 PM to
    // 5 PM" used to lose the collective and fall into the
    // day-less fallback). Round 10 (claim 2): the barrier used
    // to be ANY day token, so in "9 AM to 1 PM on weekdays,
    // and again 2 PM to 5 PM" the claim's OWN "weekdays" token
    // — standing between the two ranges precisely because the
    // first range forward-claimed it — blocked the join and
    // the continuation fell into the day-less fallback,
    // spilling onto Saturday and Sunday. A token the candidate
    // claim itself owns is part of that claim, not a barrier.
    // The exception shield travels with inherited credits: a
    // continuation of an exception's range is still the
    // exception's own entry.
    const foreignTokenInside = (from: number, to: number, claimItem: number) =>
      tokens.some(
        (t, ti) => t.index >= from && t.end <= to && owner.get(ti) !== claimItem,
      );
    const inherit = (ii: number, j: number) => {
      credits[ii] = new Map(credits[j]);
      const shield = exceptionShield.get(j);
      if (shield) exceptionShield.set(ii, new Set(shield));
    };
    // An uncredited range standing BEFORE an exception (or
    // closure) statement may not inherit that statement's
    // claim (E13): "9 AM to 5 PM except Tuesday 10 AM to
    // 2 PM" — the day-less 9–5 is not Tuesday's split shift.
    // A continuation AFTER the exception's range still
    // inherits, shield included.
    const canInherit = (ii: number, j: number): boolean =>
      !tokens.some((t, ti) => {
        if (owner.get(ti) !== j) return false;
        const ex = exceptionRunAt(t);
        if (ex && items[ii].start < ex.exceptStart) return true;
        const cl = closedRunAt(t);
        if (cl && items[ii].start < cl.start) return true;
        return false;
      });
    items.forEach((item, ii) => {
      if (credits[ii].size > 0) return;
      for (let j = ii - 1; j >= 0; j--) {
        if (credits[j].size === 0) continue;
        if (foreignTokenInside(items[j].end, item.start, j)) break;
        if (!canInherit(ii, j)) break;
        inherit(ii, j);
        return;
      }
      for (let j = ii + 1; j < items.length; j++) {
        if (credits[j].size === 0) continue;
        if (foreignTokenInside(item.end, items[j].start, j)) break;
        if (!canInherit(ii, j)) break;
        inherit(ii, j);
        return;
      }
    });

  }

  // The bound (round 13, rules B1–B6): audit the placement
  // before believing the schedule. Credits here are still
  // pre-fallback, which is what rule B5 reads. Any
  // unaccounted element unstated the WHOLE schedule — the
  // bound only ever removes assertions.
  const unaccounted = accountForParse({
    text,
    tokens,
    items,
    closedRuns,
    unconsumedClosed,
    exceptionRuns,
    unconsumedExcept,
    owner,
    spanCredited,
    credits,
  });
  if (unaccounted.length > 0) {
    return {
      days: Array.from({ length: 7 }, () => ({
        ranges: [],
        closed: false,
        looseTimes: [],
      })),
      closedDays: new Set<number>(),
      exceptedDays: new Set<number>(),
      unaccounted,
    };
  }

  // The day-less fallback (composer profile): a range still
  // uncredited names no day at all, so it applies to every
  // day — at fallback rank, so any specific statement for a
  // day overrides it, and closures/exceptions still subtract.
  // It is NOT gated on day tokens existing: "Open 9 AM to
  // 5 PM." in a brief with no weekday named anywhere is the
  // canonical day-less statement.
  if (opts.daylessRangeAppliesToAllDays) {
    items.forEach((item, ii) => {
      if (!item.isRange || credits[ii].size > 0) return;
      for (let d = 0; d < 7; d++) credit(ii, d, FALLBACK_RANK);
    });
  }

  // Layering: per day, drop the credits a closure or an
  // exception subtracts, then keep only the most specific
  // surviving credits (named beats range-implied beats
  // collective beats fallback); equal ranks accumulate.
  // Subtraction reaches every credit below a named statement
  // (rank > 0) — round 10: range-implied credits (rank 1) are
  // subtracted too, where the rebuild's rank-0 expansion made
  // them immune (claims 4a/4b). The two subtractions differ in
  // one place: an exception does not subtract the range its
  // own statement carries for the day (the exception shield,
  // claim 3), while a closure does — "closed" is the stronger
  // statement, and a day a closure names keeps only hours a
  // statement gave it by name.
  const days: DaySchedule[] = [];
  for (let d = 0; d < 7; d++) {
    const isClosed = closedDays.has(d);
    const isExcepted = exceptedDays.has(d);
    const surviving: Array<{ open: number; close: number; rank: number }> = [];
    items.forEach((item, ii) => {
      if (!item.isRange) return;
      const rank = credits[ii].get(d);
      if (rank === undefined) return;
      if (isClosed && rank > 0) return;
      if (isExcepted && rank > 0 && !exceptionShield.get(ii)?.has(d)) return;
      surviving.push({ open: item.times[0], close: item.times[1], rank });
    });
    let ranges: HourRange[] = [];
    if (surviving.length > 0) {
      const minRank = Math.min(...surviving.map((s) => s.rank));
      ranges = surviving
        .filter((s) => s.rank === minRank)
        .map((s) => ({
          open: s.open,
          close: s.close,
          origin:
            s.rank === 0
              ? "named"
              : s.rank === RANGE_RANK
                ? "range"
                : s.rank === FALLBACK_RANK
                  ? "fallback"
                  : "collective",
        }));
    }
    const looseTimes: number[] = [];
    items.forEach((item, ii) => {
      if (item.isRange) return;
      if (credits[ii].has(d)) looseTimes.push(item.times[0]);
    });
    days.push({ ranges, closed: closedDays.has(d), looseTimes });
  }
  return { days, closedDays, exceptedDays, unaccounted };
}

/**
 * Every minute a day's schedule vouches for: both endpoints of
 * each of its ranges, plus its standalone times — the same
 * endpoint set the guard's factTimesByWeekday produced. The
 * guard's per-day RANGE trace no longer checks membership in
 * this set (it admitted "stitched" claims stitched across a
 * split shift's break); it uses scheduleHasExactRange below.
 * This set remains the model's endpoint view, used by the
 * combination sweep's profile-agreement check.
 */
export function scheduleTimesFor(schedule: WeekSchedule, day: number): Set<number> {
  const out = new Set<number>();
  const entry = schedule.days[day];
  if (!entry) return out;
  for (const r of entry.ranges) {
    out.add(r.open);
    out.add(r.close);
  }
  for (const t of entry.looseTimes) out.add(t);
  return out;
}

/**
 * Does a day's schedule hold a range with EXACTLY these
 * endpoints — one range the text stated for that day, not two
 * endpoints stitched across a closed break? This is the
 * guard's per-day range trace (PR #1362 follow-up, Fix 1,
 * Larry order 2026-12-22): over a split shift (9 AM–1 PM and
 * 2 PM–5 PM) the continuous claim "9 AM – 5 PM" must NOT
 * trace, because the business never stated those continuous
 * hours — the same exact-range rule the composer has always
 * applied to plan rows (hoursRowTracesToBrief's open-close
 * keys over this same schedule).
 */
export function scheduleHasExactRange(
  schedule: WeekSchedule,
  day: number,
  open: number,
  close: number,
): boolean {
  const entry = schedule.days[day];
  if (!entry) return false;
  return entry.ranges.some((r) => r.open === open && r.close === close);
}
