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
 * each range carrying its provenance (named / collective /
 * fallback). Consumers are then pure lookups over that model.
 *
 * PRECEDENCE — the layering real schedule language means,
 * stated as the construction rules of the schedule:
 *  1. A range is attributed to day tokens by claim ownership
 *     (below): the tokens it directly trails, else the tokens
 *     it precedes, with split-shift continuations joining the
 *     claim they continue.
 *  2. Every credit carries a specificity rank: a NAMED day is
 *     rank 0; a collective word ranks by the size of its day
 *     set (weekends 2, weekdays 5, daily 7); the day-less
 *     fallback (composer profile only) ranks last.
 *  3. Per day, only the most specific credits survive —
 *     explicit day exceptions OVERRIDE collective hours for
 *     that day instead of adding to them — while credits of
 *     equal specificity accumulate (split shifts).
 *  4. Closures and "except" exceptions subtract: a day a
 *     closure or exception names loses its collective- and
 *     fallback-derived ranges (never ranges it was given by
 *     name — the round-8 rule), and is reported closed when a
 *     closure names it.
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
 *  2. A range that trails no unclaimed token owns the tokens
 *     it precedes: the run starting just after it ("9 AM to
 *     5 PM on Monday"). A forward claim cannot cross a sentence
 *     boundary or a closure clause.
 *  3. A forward claim is provisional on its last token: a
 *     range that directly trails a forward-claimed token takes
 *     that token ("9 AM to 5 PM on Monday, Tuesday: 10 AM to
 *     2 PM" — Tuesday heads its own unit). A range that claims
 *     no token joins the claim of the nearest claimed range
 *     with no day token between them (split hours), inheriting
 *     that claim's days INCLUDING their collective provenance.
 * A collective word no range claims still credits the range in
 * whose statement span it sits (the span between neighbouring
 * ranges inside one sentence) — at collective rank, and
 * subject to the same closure/exception subtraction.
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

const WEEKDAY_FULL_RE =
  /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?\b/gi;
const WEEKDAY_ABBREV_RE =
  /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)s?\b/gi;

/**
 * A day-spec token in the text: a named weekday mention, or a
 * collective word carrying its whole day set ("weekdays" is
 * Monday–Friday, "weekends" is Saturday–Sunday, "daily" /
 * "every day" / "seven days" / "7 days" is the whole week).
 * Collectives are tokens in the same stream as named mentions
 * — the rebuild's central change: rounds 7–9's defects lived in
 * the span-based side channel that used to read collectives
 * separately from attribution.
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
  for (const m of text.matchAll(/\b(weekdays?|weekends?)\b/gi)) {
    tokens.push({
      days: /weekdays?/i.test(m[1]) ? [0, 1, 2, 3, 4] : [5, 6],
      named: false,
      index: m.index ?? 0,
      end: (m.index ?? 0) + m[0].length,
    });
  }
  for (const m of text.matchAll(/\b(?:daily|every day|seven days|7 days)\b/gi)) {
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
const LIST_OR_RANGE_GAP = /^[\s,&]*(?:(?:and|to|through|thru|–|—|-)[\s,&]*)*$/i;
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
function dayRunsFrom(tokens: DayToken[], text: string): Array<{ days: Set<number>; start: number; end: number }> {
  const runs: Array<{ days: Set<number>; start: number; end: number }> = [];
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
    runs.push({ days, start: run[0].index, end: run[run.length - 1].end });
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

// ─── Closures and exceptions ──────────────────────────────────

/**
 * Days a text states as closed. A day-spec run is closed when
 * the word "closed" directly governs it — adjacent on either
 * side within the same clause (a short filler gap: "is",
 * "are", "on", …; never across a sentence boundary, and never
 * across a time item, so "Monday 9 AM to 5 PM, closed Tuesday"
 * closes Tuesday, not Monday). The run is consumed WHOLE:
 * "Closed Monday through Wednesday" closes all three days —
 * the pre-rebuild extraction stopped its lazy match at the
 * first named day and traced only Monday (round-9 claim 2).
 * Collective runs close their whole set ("closed weekends").
 */
function closedDaysFromText(text: string, tokens: DayToken[], items: TimedItem[]): Set<number> {
  const closed = new Set<number>();
  const closedAt: Array<{ start: number; end: number }> = [];
  for (const m of text.matchAll(/\bclosed\b/gi)) {
    closedAt.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
  }
  if (closedAt.length === 0) return closed;
  const gapIsClauseLocal = (from: number, to: number): boolean => {
    if (to - from > 20) return false;
    const gap = text.slice(from, to);
    if (/[.!?]/.test(gap)) return false;
    return !items.some((it) => it.start < to && it.end > from);
  };
  for (const run of dayRunsFrom(tokens, text)) {
    const governed =
      closedAt.some((c) => c.end <= run.start && gapIsClauseLocal(c.end, run.start)) ||
      closedAt.some((c) => c.start >= run.end && gapIsClauseLocal(run.end, c.start));
    if (governed) for (const d of run.days) closed.add(d);
  }
  return closed;
}

/**
 * Days a text excepts from its collective statements: the
 * day-spec run an "except" directly governs ("except Saturday",
 * "except weekends"). An excepted day loses collective- and
 * fallback-derived hours; a range the exception itself carries
 * ("except Saturday 10 AM to 2 PM") is the day's own named
 * entry and stands — precedence rule 4 in the header.
 */
function exceptedDaysFromText(text: string, tokens: DayToken[]): Set<number> {
  const excepted = new Set<number>();
  const runs = dayRunsFrom(tokens, text);
  for (const m of text.matchAll(/\bexcept\b/gi)) {
    const after = (m.index ?? 0) + m[0].length;
    const run = runs.find((r) => r.start >= after);
    if (!run) continue;
    if (!/^[\s,:;]*(?:on\s+)?$/i.test(text.slice(after, run.start))) continue;
    for (const d of run.days) excepted.add(d);
  }
  return excepted;
}

// ─── The normalized schedule ──────────────────────────────────

export interface HourRange {
  open: number;
  close: number;
  /** How the text stated this range for this day. */
  origin: "named" | "collective" | "fallback";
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
}

export interface BusinessHoursOptions {
  /** Accept abbreviated weekday names (Mon, Tue, …). Composer: yes. Guard: no. */
  abbreviatedWeekdays?: boolean;
  /** A range whose statement names no day applies to all seven days. Composer: yes. Guard: no. */
  daylessRangeAppliesToAllDays?: boolean;
}

const FALLBACK_RANK = 8;

export function parseBusinessHours(text: string, opts: BusinessHoursOptions = {}): WeekSchedule {
  const tokens = dayTokensIn(text, opts.abbreviatedWeekdays ?? false);
  const items = timedItemsIn(text);
  const closedDays = closedDaysFromText(text, tokens, items);
  const exceptedDays = exceptedDaysFromText(text, tokens);

  // credits per item: day -> specificity rank (lower = more
  // specific). Named token = 0; collective = its day-set size;
  // the day-less fallback = FALLBACK_RANK.
  const credits: Array<Map<number, number>> = items.map(() => new Map());
  const credit = (ii: number, day: number, rank: number) => {
    const map = credits[ii];
    const prev = map.get(day);
    if (prev === undefined || rank < prev) map.set(day, rank);
  };

  if (items.length > 0 && tokens.length > 0) {
    // Claim ownership over the token stream (header, rules
    // 1–3). owner: token index -> item index; claimKind
    // records how the token was claimed, because only a
    // FORWARD claim can lose its last token to a range that
    // directly trails it.
    const owner = new Map<number, number>();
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

      // Rule 1: the range directly trails an unclaimed token —
      // it owns that token's run.
      if (prevTi >= 0 && !owner.has(prevTi)) {
        const gap = gapText(tokens[prevTi].end, item.start);
        if (DIRECT_TRAIL_GAP.test(gap)) {
          const run = [prevTi];
          for (let j = prevTi; j > 0 && !owner.has(j - 1); j--) {
            if (!LIST_OR_RANGE_GAP.test(gapText(tokens[j - 1].end, tokens[j].index))) break;
            run.unshift(j - 1);
          }
          claimRun(ii, run, "trail");
          return;
        }
      }

      // Rule 2: the range precedes an unclaimed token — it
      // owns the run that starts there. A forward claim cannot
      // cross a sentence boundary or a closure clause (round
      // 8: in "Monday: 9 AM to 1 PM, 2 PM to 5 PM. Tuesday is
      // closed." the afternoon range forward-claimed Tuesday
      // across the period; blocked, it joins the preceding
      // claim instead — split hours).
      if (
        nextTi >= 0 &&
        !owner.has(nextTi) &&
        !itemInside(item.end, tokens[nextTi].index) &&
        !/(?:[.!?]|\bclosed\b)/i.test(gapText(item.end, tokens[nextTi].index))
      ) {
        const run = [nextTi];
        for (let j = nextTi; j + 1 < tokens.length && !owner.has(j + 1); j++) {
          if (!LIST_OR_RANGE_GAP.test(gapText(tokens[j].end, tokens[j + 1].index))) break;
          run.push(j + 1);
        }
        claimRun(ii, run, "forward");
        return;
      }

      // Rule 3, first half: the range directly trails a
      // forward-claimed token — the token heads its own unit,
      // so it changes hands.
      if (prevTi >= 0 && claimKind.get(prevTi) === "forward") {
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
    // named rank.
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
              credit(ii, d, 0);
            }
          }
        }
      });
    });

    // A collective token no range claimed still credits the
    // range in whose statement span it sits (the text between
    // the neighbouring ranges, inside its sentence) — the
    // span reading both old implementations applied, now a
    // fallback for unclaimed collectives only, at collective
    // rank. (A collective a range DID claim is attributed by
    // the ownership rules above; that is what keeps "Open
    // weekdays 9 AM to 5 PM, weekends 10 AM to 2 PM" from
    // crediting Saturday with the weekday range.)
    const rangeItemIdxs = items
      .map((it, ii) => (it.isRange ? ii : -1))
      .filter((ii) => ii >= 0);
    rangeItemIdxs.forEach((ii, k) => {
      const item = items[ii];
      const before = text.slice(0, item.start);
      const lastBreak = Math.max(
        before.lastIndexOf(". "),
        before.lastIndexOf("! "),
        before.lastIndexOf("? "),
      );
      const spanStart = Math.max(
        k > 0 ? items[rangeItemIdxs[k - 1]].end : 0,
        lastBreak >= 0 ? lastBreak + 2 : 0,
      );
      const after = text.slice(item.end);
      const sentenceEndMatch = /[.!?]/.exec(after);
      const spanEnd = Math.min(
        k + 1 < rangeItemIdxs.length ? items[rangeItemIdxs[k + 1]].start : text.length,
        sentenceEndMatch ? item.end + sentenceEndMatch.index + 1 : text.length,
      );
      tokens.forEach((tok, ti) => {
        if (tok.named || owner.has(ti)) return;
        if (tok.index >= spanStart && tok.index < spanEnd) {
          for (const d of tok.days) credit(ii, d, tok.days.length);
        }
      });
    });

    // Rule 3, second half: an item that claimed nothing (a
    // split-hours continuation) joins the claim of the nearest
    // claimed item with no day token between them, inheriting
    // its credits wholesale — collective provenance included
    // (round-9 claim 4: the continuation under "Open weekdays
    // 9 AM to 1 PM, 2 PM to 5 PM" used to lose the collective
    // and fall into the day-less fallback).
    const tokenInside = (from: number, to: number) =>
      tokens.some((t) => t.index >= from && t.end <= to);
    items.forEach((item, ii) => {
      if (credits[ii].size > 0) return;
      for (let j = ii - 1; j >= 0; j--) {
        if (credits[j].size === 0) continue;
        if (tokenInside(items[j].end, item.start)) break;
        credits[ii] = new Map(credits[j]);
        return;
      }
      for (let j = ii + 1; j < items.length; j++) {
        if (credits[j].size === 0) continue;
        if (tokenInside(item.end, items[j].start)) break;
        credits[ii] = new Map(credits[j]);
        return;
      }
    });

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

  // Layering: per day, drop collective/fallback credits a
  // closure or exception subtracts, then keep only the most
  // specific surviving credits (named beats collective beats
  // fallback); equal ranks accumulate.
  const days: DaySchedule[] = [];
  for (let d = 0; d < 7; d++) {
    const subtracted = closedDays.has(d) || exceptedDays.has(d);
    const surviving: Array<{ open: number; close: number; rank: number }> = [];
    items.forEach((item, ii) => {
      if (!item.isRange) return;
      const rank = credits[ii].get(d);
      if (rank === undefined) return;
      if (subtracted && rank > 0) return;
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
          origin: s.rank === 0 ? "named" : s.rank === FALLBACK_RANK ? "fallback" : "collective",
        }));
    }
    const looseTimes: number[] = [];
    items.forEach((item, ii) => {
      if (item.isRange) return;
      if (credits[ii].has(d)) looseTimes.push(item.times[0]);
    });
    days.push({ ranges, closed: closedDays.has(d), looseTimes });
  }
  return { days, closedDays, exceptedDays };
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
