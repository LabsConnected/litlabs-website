import { describe, expect, it } from "vitest";
import { parseBusinessHours } from "./business-hours";
import { parseBriefHours } from "./litt-intelligence/site-compose";
import {
  hoursClaimIsTraceable,
  validateNoFabricatedContent,
} from "./publish/fabrication-guard";

/**
 * PR #1362 round 11 (2026-12-23) — the closure/exception
 * EXTRACTION rebuild corpus. Three consecutive review rounds
 * (8, 10, 11) found the next round's defects in the previous
 * fix's own extraction machinery: the layering half of the
 * Dec-22 rebuild (the normalized WeekSchedule, the rank/origin
 * model, subtraction, the exception shield) is sound, but
 * turning raw text into closure/exception FACTS was still
 * gap-alphabet heuristics over the token stream — a filler-word
 * gap test decided what a "closed" governs, so tightening the
 * gap to stop cross-semicolon reach cut off ordinary phrasings
 * (round 11, claim 1), forward-attachment-wins jumped a closure
 * to the next day's statement (round 11, claim 2), and the
 * exception shield was recorded per named token while
 * subtraction reaches the whole expanded day set (round 11,
 * claim 3). Larry's call (2026-12-23): rebuild the extraction
 * half as a statement/clause parse, with the full rounds 7–11
 * phrasing corpus as the pre-ship matrix. This file is that
 * matrix.
 *
 * THE EXTRACTION RULES — written before the code; every
 * expectation below derives from these rules, never from the
 * parser's output:
 *
 *  E1 (statements). The text is segmented into sentences on
 *      [.!?], and each sentence into clauses on ';'. A closure
 *      or exception predicate is interpreted inside its own
 *      clause only — it never governs a day-run in another
 *      clause or sentence.
 *  E2 (day-spec). A day-spec is a maximal day-run: named
 *      mentions and collectives joined by list/range
 *      connectors, ranges expanded to the days between their
 *      endpoints. A predicate governs whole runs, never part
 *      of one.
 *  E3 (closure, subject form). A "closed" whose clause holds a
 *      day-run ending before it, joined to it by SUBJECT GLUE
 *      only — whitespace, an optional label mark (':' or '-'),
 *      and an optional copula ('is', 'are', 'was', 'were',
 *      'we are') — with NO time item between the run and
 *      "closed", governs that run: "Monday: closed",
 *      "Monday - closed", "Monday is closed", "Sunday we are
 *      closed", "Mondays and Tuesdays are closed".
 *  E4 (closure, introducing form). Otherwise, a "closed"
 *      followed in its clause by a day-run, joined by
 *      CLOSURE-PHRASE GLUE only — whitespace and label
 *      punctuation (':' ',' '-') and the connectives 'on',
 *      'every', 'all day', 'from' — with no time item between,
 *      governs that run: "Closed Monday", "Closed: Monday",
 *      "Closed on Sunday", "Closed every Sunday", "Closed all
 *      day Sunday", "Closed from Monday" ('from' introduces
 *      the governed run here, exactly as 'on' does — the
 *      round-11 claim's own reading), "We are closed Mondays"
 *      (no subject run precedes "closed"; the run follows).
 *  E5 (disambiguation). E3 beats E4 when both could apply: a
 *      closure that directly trails its subject run is a
 *      complete statement about that day, and a following
 *      day-run opens the next statement ("Monday is closed,
 *      Tuesday 10 AM to 2 PM" closes Monday). A bare comma is
 *      NOT subject glue: "Open Monday, closed Tuesday" carries
 *      no subject for the closure, so E4 introduces Tuesday.
 *      A time item between a run and "closed" also defeats E3
 *      ("Monday 9 AM to 5 PM, closed Tuesday" introduces
 *      Tuesday's closure; Monday's statement is complete).
 *  E6 (fail-safe). A "closed" that attaches to no run by
 *      E3/E4 governs the NEAREST day-run in its clause that no
 *      time item separates from it (backward first). The
 *      parser never leaves a closure-shaped clause recording
 *      no closure at all: when the grammar cannot parse WHICH
 *      of the clause's days the owner closed, it closes the
 *      day the closure word stands next to, rather than
 *      asserting hours for a day the owner may have closed
 *      ("Monday will be closed", "closed due to weather on
 *      Monday"). Bound: a closure remark trailing a COMPLETE
 *      hours statement, naming no day in its own phrase
 *      ("Open Monday 9 AM to 5 PM, and note we are closed for
 *      inventory"), records nothing — every run in reach is
 *      separated from it by the statement's own time item, and
 *      the parser will not guess a day for it. Stated
 *      limitation: narrative prose that uses "closed"
 *      non-schedulically in a clause that also names a day
 *      with no time item between ("The store, closed since
 *      2020, opens Monday") over-closes that day; briefs and
 *      facts in this system are schedule statements, and the
 *      corpus contains no such shape.
 *  E7 (exceptions). An "except" governs the first day-run
 *      that follows it in its clause, joined by label
 *      punctuation or 'on' only, with no time item between.
 *      The exception's day set is the run's EXPANDED set
 *      (ranges expand exactly as they do for credits and for
 *      subtraction). A range the exception's statement
 *      attaches to its run is shielded from that exception's
 *      subtraction over the SAME expanded set: every day of
 *      the set the range credits is that day's replacement
 *      entry, endpoints and range-implied middle days alike
 *      (round-11 claim 3).
 *  E8 (layering unchanged). E1–E7 produce closedDays and the
 *      exception runs; the rank/origin layering consumes them
 *      exactly as before: a closure subtracts rank > 0 credits
 *      (shielded or not), an exception subtracts rank > 0
 *      credits except its own shielded replacement range, and
 *      a day's own named (rank 0) statement survives both.
 *
 * CORPUS PROVENANCE. Every case names its source: the
 * round-11 claims (triage-1362-round11), the round-10 claims
 * (triage-1362-round10), the round-8 re-review claims
 * (triage-1362-round8b; the same claims the rebuild called
 * round-9), the round-7 re-review claims
 * (triage-1362-round7b), and the phrasings the preserved
 * suites already pin (business-hours-sweep sections F/G/H,
 * the round-10 sweep, placeholder settlement). Rounds 1–6
 * produced attribution phrasings, not closure/exception
 * shapes; those stay pinned in the preserved suites and are
 * re-verified by the full-suite run, not duplicated here.
 *
 * RECORDED UNDECIDABLE SHAPES (not asserted anywhere):
 *  - A day given its own named hours AND closed by name in
 *    the same text ("Open Wednesday 9 AM to 5 PM. Closed
 *    Wednesday."): the text contradicts itself; E8 keeps the
 *    named ranges and the closed flag both, as recorded in
 *    the round-10 sweep. No reading is asserted.
 *  - The round-7 shape (a 3+ day run flanked by ranges on
 *    both sides) stays as recorded in business-hours.ts.
 */

const GUARD = { abbreviatedWeekdays: false, daylessRangeAppliesToAllDays: false } as const;
const COMPOSER = { abbreviatedWeekdays: true, daylessRangeAppliesToAllDays: true } as const;

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

const rangesOf = (text: string, day: number, opts: typeof GUARD | typeof COMPOSER = GUARD) =>
  parseBusinessHours(text, opts).days[day].ranges.map((r) => `${r.open}-${r.close}`);

const flagged = (page: string, facts: string) =>
  validateNoFabricatedContent({
    files: [{ path: "index.html", content: `<p>${page}</p>` }],
    providedFacts: facts,
  })
    .violations.map((v) => v.section)
    .includes("Opening hours");

interface ScheduleExpectation {
  /** Intended range keys per day (Mon=0 … Sun=6); days absent = no ranges. */
  ranges?: Partial<Record<number, string[]>>;
  closed?: number[];
  excepted?: number[];
}

function expectSchedule(facts: string, exp: ScheduleExpectation) {
  const s = parseBusinessHours(facts, GUARD);
  for (let d = 0; d < 7; d++) {
    expect(rangesOf(facts, d), `${DAYS[d]} ranges in ${JSON.stringify(facts)}`).toEqual(
      exp.ranges?.[d] ?? [],
    );
    expect(s.days[d].closed, `${DAYS[d]} closed flag`).toBe((exp.closed ?? []).includes(d));
  }
  expect(s.closedDays).toEqual(new Set(exp.closed ?? []));
  expect(s.exceptedDays).toEqual(new Set(exp.excepted ?? []));
  // The two profiles read the same schedule (rule E8/R7).
  const comp = parseBusinessHours(facts, COMPOSER);
  expect(comp.days).toEqual(s.days);
  expect(comp.closedDays).toEqual(s.closedDays);
  expect(comp.exceptedDays).toEqual(s.exceptedDays);
}

const R = ["540-1020"]; // 9 AM – 5 PM
const R2 = ["600-840"]; // 10 AM – 2 PM

// ═══ A. Round-11 claim 1 — common closures go missing ════════

describe("round-11 claim 1 — the nine ordinary closure phrasings (PRRT_kwDOSpoYD87IK3Tk)", () => {
  const forms: Array<[string, string, number]> = [
    ["Monday: closed", "Monday: closed", 0],
    ["Tuesday: closed", "Tuesday: closed", 1],
    ["Closed: Monday", "Closed: Monday", 0],
    ["Monday - closed", "Monday - closed", 0],
    ["Closed every Sunday", "Closed every Sunday", 6],
    ["Closed all day Sunday", "Closed all day Sunday", 6],
    ["Closed from Monday", "Closed from Monday", 0],
    ["Sunday we are closed", "Sunday we are closed", 6],
    ["On Sunday we are closed", "On Sunday we are closed", 6],
  ];
  for (const [name, phrase, day] of forms) {
    it(`parses alone: ${name}`, () => {
      const s = parseBusinessHours(phrase, GUARD);
      expect(s.closedDays).toEqual(new Set([day]));
      expect(s.days[day].closed).toBe(true);
    });
    it(`parses beside an unrelated hours statement: ${name}`, () => {
      const facts = `${phrase}. Open Thursday 9 AM to 5 PM.`;
      const s = parseBusinessHours(facts, GUARD);
      expect(s.closedDays).toEqual(new Set([day]));
      expect(rangesOf(facts, 3)).toEqual(R);
      // The closure must not leak onto the stated day.
      expect(s.days[3].closed).toBe(false);
    });
  }
  it("guard: a Closed row traces against its own day-first facts", () => {
    // Claims reach hoursClaimIsTraceable lowercased — the guard
    // normalizes case at its call site (fabrication-guard.ts).
    expect(hoursClaimIsTraceable("monday: closed", "Monday: closed")).toBe(true);
    expect(hoursClaimIsTraceable("sunday: closed", "Closed every Sunday")).toBe(true);
    expect(hoursClaimIsTraceable("tuesday: closed", "Monday: closed")).toBe(false);
  });
});

// ═══ B. Round-11 claim 2 — wrong day marked closed ═══════════

describe("round-11 claim 2 — 'Monday is closed, Tuesday 10 AM to 2 PM' closes Monday (PRRT_kwDOSpoYD87IK3Tv)", () => {
  const facts = "Open daily 9 AM to 5 PM. Monday is closed, Tuesday 10 AM to 2 PM.";
  it("parser: Monday closed with no ranges; Tuesday keeps its named hours", () => {
    expectSchedule(facts, {
      ranges: { 1: R2, 2: R, 3: R, 4: R, 5: R, 6: R },
      closed: [0],
    });
  });
  it("guard: the incorrect Monday range row flags; the correct rows pass", () => {
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(true);
    expect(flagged("Monday: Closed", facts)).toBe(false);
    expect(flagged("Tuesday: 10 AM – 2 PM", facts)).toBe(false);
  });
  it("composer: Monday has no byDay entry; Tuesday carries its range", () => {
    const { byDay, closedDays } = parseBriefHours(`A grooming business. ${facts}`);
    expect(byDay.get(0)).toBeUndefined();
    expect(byDay.get(1)).toEqual(new Set(["600-840"]));
    expect(closedDays).toEqual(new Set([0]));
  });
});

// ═══ C. Round-11 claim 3 — Wednesday loses its hours ═════════

describe("round-11 claim 3 — an exception over a day range shields its middle day (PRRT_kwDOSpoYD87IK3T3)", () => {
  const facts = "Open daily 9 AM to 5 PM, except Tuesday through Thursday 10 AM to 2 PM.";
  it("parser: Tuesday, Wednesday AND Thursday carry only the exception's range", () => {
    expectSchedule(facts, {
      ranges: { 0: R, 1: R2, 2: R2, 3: R2, 4: R, 5: R, 6: R },
      excepted: [1, 2, 3],
    });
  });
  it("guard: the correct Wednesday exception row passes; the daily row flags", () => {
    expect(flagged("Wednesday: 10 AM – 2 PM", facts)).toBe(false);
    expect(flagged("Wednesday: 9 AM – 5 PM", facts)).toBe(true);
    expect(flagged("Tuesday: 10 AM – 2 PM", facts)).toBe(false);
    expect(flagged("Thursday: 10 AM – 2 PM", facts)).toBe(false);
  });
  it("composer: Wednesday's byDay entry is the exception range", () => {
    const { byDay } = parseBriefHours(`A grooming business. ${facts}`);
    expect(byDay.get(2)).toEqual(new Set(["600-840"]));
  });
  it("the same shield holds for the 'to' and dash range forms", () => {
    expectSchedule("Open daily 9 AM to 5 PM, except Monday to Wednesday 10 AM to 2 PM.", {
      ranges: { 0: R2, 1: R2, 2: R2, 3: R, 4: R, 5: R, 6: R },
      excepted: [0, 1, 2],
    });
    expectSchedule("Open daily 9 AM to 5 PM, except Tuesday - Thursday 10 AM to 2 PM.", {
      ranges: { 0: R, 1: R2, 2: R2, 3: R2, 4: R, 5: R, 6: R },
      excepted: [1, 2, 3],
    });
  });
});

// ═══ D. Corpus — closure forms pinned by the preserved suites ═

describe("corpus — closure forms from the preserved suites (rebuild sweep §H)", () => {
  const forms: Array<[string, string, number[]]> = [
    ["closed-first single (sweep §H)", "Closed Monday.", [0]],
    ["day-first single (sweep §H)", "Monday is closed.", [0]],
    ["closed on plural (sweep §H)", "Closed on Tuesdays.", [1]],
    ["first person (sweep §H)", "We are closed Mondays.", [0]],
    ["closure range (sweep §H; round-8 claim 2)", "Closed Monday through Wednesday.", [0, 1, 2]],
    ["closure list (sweep §H)", "Mondays and Tuesdays are closed.", [0, 1]],
    ["closed-first list (sweep §H)", "Closed Monday and Tuesday.", [0, 1]],
    ["collective closure (sweep §H)", "Closed weekends.", [5, 6]],
    ["closed plural day (sweep §F)", "Closed Sundays.", [6]],
    ["closed named day (sweep §F)", "Closed Friday.", [4]],
  ];
  for (const [name, clause, days] of forms) {
    it(name, () => {
      const facts = `${clause} Open Thursday 9 AM to 5 PM.`;
      const s = parseBusinessHours(facts, GUARD);
      expect(s.closedDays).toEqual(new Set(days));
      expect(rangesOf(facts, 3)).toEqual(R);
      for (const d of days) {
        expect(s.days[d].closed).toBe(true);
        expect(rangesOf(facts, d)).toEqual([]);
      }
    });
  }
  it("guard: a mid-range Closed row traces against a closure range (round-8 claim 2)", () => {
    const facts = "Closed Monday through Wednesday. Open Thursday 9 AM to 5 PM.";
    expect(hoursClaimIsTraceable("tuesday: closed", facts)).toBe(true);
    expect(hoursClaimIsTraceable("wednesday: closed", facts)).toBe(true);
    expect(hoursClaimIsTraceable("thursday: closed", facts)).toBe(false);
  });
});

// ═══ E. Corpus — closures in context, rounds 7–10 ════════════

describe("corpus — closures in context (rounds 7–10 and preserved placements)", () => {
  it("round-7 claim 3 / sweep §F: collective closure after a semicolon", () => {
    expectSchedule("Open weekdays 9 AM to 5 PM; closed weekends.", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R },
      closed: [5, 6],
    });
  });
  it("round-7 claim 2: closure sentence after a split statement", () => {
    expectSchedule("Monday: 9 AM to 1 PM, 2 PM to 5 PM. Closed Tuesday.", {
      ranges: { 0: ["540-780", "840-1020"] },
      closed: [1],
    });
  });
  it("round-7 claim 5 / sweep §F: day-first closure in its own sentence", () => {
    expectSchedule("Monday: 9 AM to 1 PM, 2 PM to 5 PM. Tuesday is closed.", {
      ranges: { 0: ["540-780", "840-1020"] },
      closed: [1],
    });
  });
  it("round-10 claim 1: closure after a semicolon closes only its own clause", () => {
    expectSchedule("Open 9 AM to 5 PM on weekdays; closed on Sunday.", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R },
      closed: [6],
    });
  });
  it("round-10 sweep A1: closure after a semicolon (named day)", () => {
    expectSchedule("Open weekdays 9 AM to 5 PM; closed Friday", {
      ranges: { 0: R, 1: R, 2: R, 3: R },
      closed: [4],
    });
  });
  it("round-10 sweep A2: closure in its own sentence", () => {
    expectSchedule("Open weekdays 9 AM to 5 PM. Closed Friday.", {
      ranges: { 0: R, 1: R, 2: R, 3: R },
      closed: [4],
    });
  });
  it("round-10 sweep A3: closure before the statement", () => {
    expectSchedule("Closed Friday. Open weekdays 9 AM to 5 PM", {
      ranges: { 0: R, 1: R, 2: R, 3: R },
      closed: [4],
    });
  });
  it("round-10 sweep A4: closure in the same clause, after the range", () => {
    expectSchedule("Open weekdays 9 AM to 5 PM, closed Friday", {
      ranges: { 0: R, 1: R, 2: R, 3: R },
      closed: [4],
    });
  });
  it("round-10 sweep A5: closure of a range-implied day", () => {
    expectSchedule("Open Monday to Wednesday 9 AM to 5 PM. Closed Tuesday.", {
      ranges: { 0: R, 2: R },
      closed: [1],
    });
  });
  it("round-10 sweep A6: closure of an implied day after a semicolon, with 'on'", () => {
    expectSchedule("Open Monday to Wednesday 9 AM to 5 PM; closed on Tuesday", {
      ranges: { 0: R, 2: R },
      closed: [1],
    });
  });
  it("round-10 sweep A7: daily statement, closure after a semicolon", () => {
    expectSchedule("Open daily 9 AM to 5 PM; closed on Sunday", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R, 5: R },
      closed: [6],
    });
  });
  it("sweep §F: weekends statement minus its own Sunday closure", () => {
    expectSchedule("Open weekends 10 AM to 2 PM; closed Sundays", {
      ranges: { 5: R2 },
      closed: [6],
    });
  });
  it("sweep §F: daily statement minus a closed day sentence", () => {
    expectSchedule("Open daily 9 AM to 5 PM. Closed Sundays.", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R, 5: R },
      closed: [6],
    });
  });
  it("placeholder settlement: closure sentence after an hours sentence", () => {
    expectSchedule("Open Tuesday 9 AM to 5 PM. Closed on Mondays.", {
      ranges: { 1: R },
      closed: [0],
    });
  });
  it("composer-pinned: first-person closure before the hours sentence", () => {
    expectSchedule("We are closed Mondays. Open Tuesday 9 AM to 5 PM.", {
      ranges: { 1: R },
      closed: [0],
    });
  });
  it("composer-pinned: closure sentence before the hours sentence", () => {
    expectSchedule("Tuesday is closed. Open Monday 9 AM to 5 PM.", {
      ranges: { 0: R },
      closed: [1],
    });
  });
});

// ═══ F. Attachment disambiguation (rule E5) ══════════════════

describe("corpus — attachment disambiguation (rule E5)", () => {
  it("a label-form closure before a following day's own statement stays with its day", () => {
    expectSchedule("Monday: closed, Tuesday: 10 AM to 2 PM.", {
      ranges: { 1: R2 },
      closed: [0],
    });
  });
  it("a bare comma is not subject glue: the closure introduces the next run", () => {
    const s = parseBusinessHours("Open Monday, closed Tuesday.", GUARD);
    expect(s.closedDays).toEqual(new Set([1]));
  });
  it("a time item defeats the subject form: the closure introduces the next run", () => {
    expectSchedule("Monday 9 AM to 5 PM, closed Tuesday", {
      ranges: { 0: R },
      closed: [1],
    });
  });
  it("a following statement's range is not stolen by the closure's day", () => {
    expectSchedule("Closed Monday. Open Tuesday 9 AM to 5 PM.", {
      ranges: { 1: R },
      closed: [0],
    });
  });
});

// ═══ G. Corpus — exceptions, rounds 8–10 ═════════════════════

describe("corpus — exceptions (rounds 8–10 and preserved shapes)", () => {
  it("round-8 claim 3a / sweep §G: daily except a named day with its own range", () => {
    expectSchedule("Open daily 9 AM to 5 PM except Saturday 10 AM to 2 PM.", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R, 5: R2, 6: R },
      excepted: [5],
    });
  });
  it("sweep §G: daily except a named day, no replacement range", () => {
    expectSchedule("Open daily 9 AM to 5 PM except Saturday.", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R, 6: R },
      excepted: [5],
    });
  });
  it("sweep §G: daily except a collective, no replacement range", () => {
    expectSchedule("Open daily 9 AM to 5 PM except weekends.", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R },
      excepted: [5, 6],
    });
  });
  it("round-10 claim 3 / sweep B5: except + collective + range (colon)", () => {
    expectSchedule("Open daily 9 AM to 5 PM except weekends: 10 AM to 2 PM.", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R, 5: R2, 6: R2 },
      excepted: [5, 6],
    });
  });
  it("sweep B6: except + collective + range (space)", () => {
    expectSchedule("Open daily 9 AM to 5 PM except weekends 10 AM to 2 PM.", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R, 5: R2, 6: R2 },
      excepted: [5, 6],
    });
  });
  it("sweep B2: except + day + range (colon)", () => {
    expectSchedule("Open daily 9 AM to 5 PM except Saturday: 10 AM to 2 PM", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R, 5: R2, 6: R },
      excepted: [5],
    });
  });
  it("sweep B3: except + day + range (comma)", () => {
    expectSchedule("Open daily 9 AM to 5 PM, except Saturday 10 AM to 2 PM", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R, 5: R2, 6: R },
      excepted: [5],
    });
  });
  it("round-10 claim 4b / sweep B7: an exception replaces a range-implied day", () => {
    expectSchedule("Open Monday through Friday 9 AM to 5 PM, except Wednesday 10 AM to 2 PM", {
      ranges: { 0: R, 1: R, 2: R2, 3: R, 4: R },
      excepted: [2],
    });
  });
  it("round-10 claim 4c / sweep B9: an interrupting except carves its day out", () => {
    expectSchedule("Open daily except Sunday 9 AM to 5 PM", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R, 5: R },
      excepted: [6],
    });
  });
  it("sweep B10: an interrupting except against a day range", () => {
    expectSchedule("Open Monday to Friday except Wednesday 9 AM to 5 PM", {
      ranges: { 0: R, 1: R, 3: R, 4: R },
      excepted: [2],
    });
  });
  it("sweep B8: except + day + range against a collective", () => {
    expectSchedule("Open weekdays 9 AM to 5 PM except Friday: 10 AM to 2 PM", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R2 },
      excepted: [4],
    });
  });
  it("sweep C6: a continuation of an exception's range inherits the shield", () => {
    expectSchedule("Open daily 9 AM to 5 PM except weekends: 10 AM to 2 PM, and again 3 PM to 4 PM", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R, 5: [...R2, "900-960"], 6: [...R2, "900-960"] },
      excepted: [5, 6],
    });
  });
  it("sweep D1: a closure beats the exception shield on the same day", () => {
    expectSchedule("Open daily 9 AM to 5 PM except weekends: 10 AM to 2 PM. Closed Saturday.", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R, 6: R2 },
      closed: [5],
      excepted: [5, 6],
    });
  });
});

// ═══ H. The fail-safe (rule E6) ══════════════════════════════

describe("corpus — the fail-safe for unparseable closure shapes (rule E6)", () => {
  it("fires: a future-form closure still closes its subject day", () => {
    expectSchedule("Open Tuesday 9 AM to 5 PM. Monday will be closed.", {
      ranges: { 1: R },
      closed: [0],
    });
  });
  it("fires: a closure with a reason phrase still closes the day it names", () => {
    const s = parseBusinessHours("The shop is closed due to weather on Monday.", GUARD);
    expect(s.closedDays).toEqual(new Set([0]));
  });
  it("is bounded: a closure remark trailing a complete hours statement records nothing", () => {
    const s = parseBusinessHours(
      "Open Monday 9 AM to 5 PM, and note we are closed for inventory",
      GUARD,
    );
    expect(s.closedDays).toEqual(new Set());
    expect(rangesOf("Open Monday 9 AM to 5 PM, and note we are closed for inventory", 0)).toEqual(R);
  });
});
