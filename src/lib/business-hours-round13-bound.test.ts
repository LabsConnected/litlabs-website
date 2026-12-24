import { describe, expect, it } from "vitest";
import { parseBusinessHours } from "./business-hours";
import { parseBriefHours } from "./litt-intelligence/site-compose";
import {
  hoursClaimIsTraceable,
  validateNoFabricatedContent,
} from "./publish/fabrication-guard";

/**
 * PR #1362 round 13 (2026-12-23) — the safe-fallback BOUND.
 *
 * Five review rounds (8, 10, 11, 12, 13) found the next
 * round's defects in the previous fix's hours machinery, each
 * family narrower than the last: schedule layering, then
 * extraction, then statement segmentation, then lists and
 * labels spanning the new boundaries. Larry's ruling
 * (2026-12-23): "Bound it — ship with the safe fallback, no
 * more guessing." When the owner's hours text cannot be fully
 * accounted for by the parser, the schedule is UNSTATED — no
 * day carries ranges, no closure is asserted — and every
 * consumer's existing fallback takes over: the composer
 * collapses the hours section to "By appointment", the guard
 * traces no hours claim, placeholder settlement substitutes
 * "[Your opening hours]". Wrong hours become missing hours,
 * never invented ones: Larry's standing ambiguous-hours rule
 * applied to the whole hours statement.
 *
 * The bound is an ACCOUNTING audit over the parse, not another
 * attachment mechanism: it never decides what a statement
 * means, it only checks that every hours-bearing element of
 * the text was placed by the parse that produced the
 * schedule. Rules E1–E14 stand unchanged; the bounding rules
 * below extend them — written before the code; every
 * expectation derives from these rules, never from the
 * parser's output:
 *
 *  B1 (placement). A day token is PLACED when a range claims
 *     it (claim ownership), a closure run governs it, an
 *     exception run governs it, or it credits a range through
 *     its statement span. Anything else is UNPLACED. An
 *     unplaced token alone trips nothing — narrative day
 *     mentions ("We love Mondays!") are unplaced and harmless.
 *  B2 (dropped list member). A day-run (maximal list/range-
 *     joined tokens over the whole text) that the parse only
 *     partially placed is unaccounted: an unplaced member
 *     joined to a placed member by a comma or range connector,
 *     or standing in a bare day-spec fragment statement (a
 *     list plainly continuing across a boundary), means the
 *     statement named days the schedule does not answer for.
 *     The same holds for a bare day-spec statement directly
 *     after a consumed closure/exception statement, whose
 *     days the predicate never reached ("Closed Monday.
 *     Tuesday and Wednesday." — the period breaks the run
 *     grouping, not the owner's list).
 *     "Open 9 AM to 5 PM on Monday, Tuesday. Closed Sunday."
 *     drops Tuesday; "Closed Monday,\nTuesday and Wednesday."
 *     drops Tuesday and Wednesday. A bare "and" joining a
 *     narrative mention to a placed day ("Open Saturday 9 AM
 *     to 5 PM and Sunday brunch is famous", "…and Saturday by
 *     appointment") is not a dropped member: the unplaced
 *     day's statement asserts its own content, and the
 *     schedule asserts nothing for it — already the safe side.
 *  B3 (unconsumed closure predicate). A "closed" that governs
 *     no run is unaccounted when its statement contains an
 *     unplaced day token: "Monday, Tuesday will be closed"
 *     names its subject days and the parse placed none of
 *     them. A day-less closure remark trips nothing: "Closed
 *     on public holidays, open weekdays 9 AM to 5 PM" records
 *     no closure and the weekday hours stand (round-12
 *     pinned) — every day token in that statement is placed.
 *  B4 (unconsumed exception predicate). An "except" that
 *     governs no run is unaccounted when an unplaced day token
 *     follows it in its statement: "Open daily 9 AM to 5 PM
 *     except for Sunday" excepts Sunday in words the parse
 *     did not place, so Sunday must not keep the daily hours.
 *     "except holidays" names no day and trips nothing.
 *  B5 (severed label / uncredited range). A range no statement
 *     credited (before the composer's day-less fallback), or
 *     one credited only by inheriting another claim, is
 *     unaccounted when a day-spec that plausibly labels it
 *     stands unplaced: in the range's own statement joined to
 *     it by label glue only ("Monday hours 9 AM to 5 PM";
 *     "Tuesday hours: 10 AM to 2 PM. Open Monday 9 AM to
 *     5 PM." — the severed Tuesday range inherits Monday's
 *     claim and would assert Monday 10–2), or
 *     in an adjacent label-shaped statement — a day token, no
 *     time item, no closure/exception predicate, and a label
 *     mark (a trailing colon, an hours/open label word, or a
 *     bare day-spec fragment): "Weekday opening hours:\n9 AM
 *     to 5 PM" severs the label from its range, and the range
 *     must not fall into the day-less fallback and assert the
 *     weekend. A day-less range with no day-spec anywhere
 *     ("Open 9 AM to 5 PM") keeps the composer's documented
 *     fallback; a narrative day mention in a full sentence
 *     beside day-less hours ("Our Monday special is famous.
 *     Open 9 AM to 5 PM.") is not a label and trips nothing.
 *  B6 (whole-schedule bound). Any unaccounted element makes
 *     the WHOLE schedule unstated — every day rangeless, no
 *     closures asserted, closedDays/exceptedDays empty — and
 *     the parse returns the account (`unaccounted`) for
 *     logging. Partial keeping is rejected: the schedule is
 *     one layered model whose subtractions and claims were
 *     computed from the same incomplete placement, so the
 *     "clean" part cannot be proven uncontaminated (round-13
 *     claim 2's clean daily statement is exactly what is
 *     wrong; claim 4's fallback contaminates all seven days
 *     from one severed label). The bound only ever removes
 *     assertions; it asserts nothing of its own.
 *
 * Deliberate non-trips (controls below pin each): the
 * public-holidays closure remark; day-less hours with no
 * day-spec anywhere; day-less hours beside a placed closure
 * ("Open 9 AM to 5 PM. Closed Sunday."); narrative day
 * mentions; "and"-joined narrative days; list briefs; split
 * shifts; interrupting and following exceptions; the bare-12
 * reading ("Monday 12-5" keeps its pinned midnight–5 AM —
 * the bound does not touch readings, only placement).
 */

const GUARD = { abbreviatedWeekdays: false, daylessRangeAppliesToAllDays: false } as const;
const COMPOSER = { abbreviatedWeekdays: true, daylessRangeAppliesToAllDays: true } as const;
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const R = ["540-1020"]; // 9 AM – 5 PM
const R2 = ["600-840"]; // 10 AM – 2 PM

const flagged = (page: string, facts: string) =>
  validateNoFabricatedContent({
    files: [{ path: "index.html", content: `<p>${page}</p>` }],
    providedFacts: facts,
  })
    .violations.map((v) => v.section)
    .includes("Opening hours");

/** The bound tripped: unstated schedule in BOTH profiles, with an account. */
function expectBound(facts: string) {
  for (const opts of [GUARD, COMPOSER]) {
    const s = parseBusinessHours(facts, opts);
    for (let d = 0; d < 7; d++) {
      expect(s.days[d].ranges, `${DAYS[d]} ranges in ${JSON.stringify(facts)}`).toEqual([]);
      expect(s.days[d].closed, `${DAYS[d]} closed in ${JSON.stringify(facts)}`).toBe(false);
      expect(s.days[d].looseTimes, `${DAYS[d]} looseTimes in ${JSON.stringify(facts)}`).toEqual([]);
    }
    expect(s.closedDays).toEqual(new Set());
    expect(s.exceptedDays).toEqual(new Set());
    expect(s.unaccounted.length, `account for ${JSON.stringify(facts)}`).toBeGreaterThan(0);
  }
  // Composer inheritance: no byDay entries, no closed days —
  // repairSitePlan collapses the section to "By appointment".
  const { byDay, closedDays } = parseBriefHours(facts);
  expect(byDay.size).toBe(0);
  expect(closedDays).toEqual(new Set());
}

interface ScheduleExpectation {
  ranges?: Partial<Record<number, string[]>>;
  closed?: number[];
  excepted?: number[];
}

/** Accounting passed: the schedule stands exactly as stated, account empty. */
function expectStands(facts: string, exp: ScheduleExpectation) {
  const s = parseBusinessHours(facts, GUARD);
  expect(s.unaccounted, `account for ${JSON.stringify(facts)}`).toEqual([]);
  for (let d = 0; d < 7; d++) {
    expect(
      s.days[d].ranges.map((r) => `${r.open}-${r.close}`),
      `${DAYS[d]} ranges in ${JSON.stringify(facts)}`,
    ).toEqual(exp.ranges?.[d] ?? []);
    expect(s.days[d].closed, `${DAYS[d]} closed in ${JSON.stringify(facts)}`).toBe(
      (exp.closed ?? []).includes(d),
    );
  }
  expect(s.closedDays).toEqual(new Set(exp.closed ?? []));
  expect(s.exceptedDays).toEqual(new Set(exp.excepted ?? []));
  const comp = parseBusinessHours(facts, COMPOSER);
  expect(comp.unaccounted).toEqual([]);
  expect(comp.days).toEqual(s.days);
  expect(comp.closedDays).toEqual(s.closedDays);
  expect(comp.exceptedDays).toEqual(s.exceptedDays);
}

const weekdaysR = { 0: R, 1: R, 2: R, 3: R, 4: R };

// ═══ A. The four round-13 defects trip the bound ═══

describe("round-13 claim 1 — dropped list member (PRRT_kwDOSpoYD87IRCY9)", () => {
  const facts = "Open 9 AM to 5 PM on Monday, Tuesday. Closed Sunday.";
  it("parser: whole schedule unstated, account names the drop", () => {
    expectBound(facts);
    const s = parseBusinessHours(facts, GUARD);
    expect(s.unaccounted.some((u) => u.kind === "dropped-list-member")).toBe(true);
  });
  it("guard: no row traces — not Monday's hours, not Sunday's closure", () => {
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(true);
    expect(flagged("Tuesday: 9 AM – 5 PM", facts)).toBe(true);
    expect(hoursClaimIsTraceable("sunday: closed", facts)).toBe(false);
  });
  it("the three-day list variant trips the same way", () => {
    expectBound("Open 9 AM to 5 PM on Monday, Tuesday, Wednesday. Closed Sunday.");
  });
  it("a truncated trailing mention stands: nothing wrong is asserted for it", () => {
    // No token-stream list joins Tuesday to Monday (the range
    // stands between them); Tuesday is named and unanswered,
    // which is already the safe side — like "Open Monday,
    // closed Tuesday" asserting no Monday times.
    expectStands("Open Monday 9 AM to 5 PM, and Tuesday", { ranges: { 0: R } });
  });
});

describe("round-13 claim 2 — unconsumed closure predicate (PRRT_kwDOSpoYD87IRCZC)", () => {
  const facts = "Open daily 9 AM to 5 PM. Monday, Tuesday will be closed.";
  it("parser: whole schedule unstated — closed days never show open", () => {
    expectBound(facts);
    const s = parseBusinessHours(facts, GUARD);
    expect(s.unaccounted.some((u) => u.kind === "unconsumed-closure")).toBe(true);
  });
  it("guard: the wrong open rows flag; no closure traces either", () => {
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(true);
    expect(flagged("Tuesday: 9 AM – 5 PM", facts)).toBe(true);
    expect(hoursClaimIsTraceable("monday: closed", facts)).toBe(false);
  });
  it("copula variants the glue alphabet does not admit trip the same way", () => {
    expectBound("Open daily 9 AM to 5 PM. Monday, Tuesday shall be closed.");
    expectBound("Open daily 9 AM to 5 PM. Monday, Tuesday are going to be closed.");
  });
  it("the 'and' control parses clean and stands (E6 governs the whole run)", () => {
    expectStands("Open daily 9 AM to 5 PM. Monday and Tuesday will be closed.", {
      ranges: { 2: R, 3: R, 4: R, 5: R, 6: R },
      closed: [0, 1],
    });
  });
});

describe("round-13 claim 3 — closure list split by a boundary (PRRT_kwDOSpoYD87IRCZF)", () => {
  const facts = "Open daily 9 AM to 5 PM. Closed Monday,\nTuesday and Wednesday.";
  it("parser: whole schedule unstated — split-off days never show open", () => {
    expectBound(facts);
  });
  it("guard: Tuesday/Wednesday open rows flag", () => {
    expect(flagged("Tuesday: 9 AM – 5 PM", facts)).toBe(true);
    expect(flagged("Wednesday: 9 AM – 5 PM", facts)).toBe(true);
  });
  it("the 'and'-joined split trips too", () => {
    expectBound("Open daily 9 AM to 5 PM. Closed Monday and\nTuesday.");
  });
  it("the no-newline control stands: all three days closed", () => {
    expectStands("Open daily 9 AM to 5 PM. Closed Monday, Tuesday and Wednesday.", {
      ranges: { 3: R, 4: R, 5: R, 6: R },
      closed: [0, 1, 2],
    });
  });
});

describe("round-13 claim 4 — severed collective label (PRRT_kwDOSpoYD87IRCZJ)", () => {
  const facts = "Weekday opening hours:\n9 AM to 5 PM";
  it("parser: unstated in both profiles — the fallback asserts no weekend", () => {
    expectBound(facts);
    const s = parseBusinessHours(facts, COMPOSER);
    expect(s.unaccounted.some((u) => u.kind === "severed-label")).toBe(true);
  });
  it("guard: neither the valid Monday row nor a weekend row traces", () => {
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(true);
    expect(flagged("Saturday: 9 AM – 5 PM", facts)).toBe(true);
  });
  it("label variants trip: no colon, label after, named-day label", () => {
    expectBound("Weekday hours\n9 AM to 5 PM");
    // Round 20 expectation correction, stated openly: the
    // named-day label variants below used to trip the bound
    // because the span binding read collectives only, so
    // "Monday hours 9 AM to 5 PM" was unplaced. The label
    // binding now places named tokens exactly as
    // collectives (round-20 claim 1's family), so these
    // schedules stand as stated instead of unstating; the
    // severed-by-newline form above still trips.
    expectStands("Monday hours 9 AM to 5 PM.", { ranges: { 0: R } });
    expectStands("Monday to Friday hours: 9 AM to 5 PM", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R },
    });
    expectStands("Tuesday hours: 10 AM to 2 PM. Open Monday 9 AM to 5 PM.", {
      ranges: { 0: R, 1: R2 },
    });
  });
  it("the space control stands: the label credits its weekdays", () => {
    expectStands("Weekday opening hours: 9 AM to 5 PM", { ranges: weekdaysR });
    expectStands("Weekday hours: 9 AM to 5 PM", { ranges: weekdaysR });
  });
});

// ═══ B. Accounting crosses — each class, each placement ═══

describe("B4 — unconsumed exception predicate", () => {
  it("'except for Sunday' trips: Sunday must not keep the daily hours", () => {
    const facts = "Open daily 9 AM to 5 PM except for Sunday.";
    expectBound(facts);
    expect(flagged("Sunday: 9 AM – 5 PM", facts)).toBe(true);
  });
  it("an exception list split by a newline trips (dropped member)", () => {
    expectBound("Open daily 9 AM to 5 PM except Monday,\nTuesday.");
  });
  it("controls stand: governed exceptions, day-less exception remark", () => {
    expectStands("Open daily 9 AM to 5 PM except Sunday.", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R, 5: R },
      excepted: [6],
    });
    expectStands("Open daily except Sunday 9 AM to 5 PM.", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R, 5: R },
      excepted: [6],
    });
    expectStands("Open daily 9 AM to 5 PM except holidays, Sunday 10 AM to 2 PM.", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R, 5: R, 6: R2 },
    });
    expectStands("Everything except the kitchen sink. Open weekdays 9 AM to 5 PM.", {
      ranges: weekdaysR,
    });
  });
});

describe("B2/B3/B5 crosses — separators and placements", () => {
  it("dropped member across every hard separator trips", () => {
    for (const sep of [". ", "; ", "\n"]) {
      expectBound(`Closed Monday,${sep}Tuesday and Wednesday. Open daily 9 AM to 5 PM.`);
    }
  });
  it("unconsumed closure with the subject list in either order trips", () => {
    expectBound("Monday, Tuesday will be closed. Open daily 9 AM to 5 PM.");
    expectBound("Open weekdays 9 AM to 5 PM. Saturday, Sunday will be closed.");
  });
  it("severed label before and after the range trips", () => {
    expectBound("Weekend hours:\n10 AM to 2 PM");
    expectBound("Open Monday 9 AM to 5 PM. Tuesday hours:\n10 AM to 2 PM");
  });
});

// ═══ C. Deliberate non-trips — clean briefs keep their schedules ═══

describe("non-trips — the bound does not touch clean ordinary briefs", () => {
  it("day-less closure remark: hours stand, no closure recorded (round-12 pinned)", () => {
    expectStands("Closed on public holidays, open weekdays 9 AM to 5 PM.", {
      ranges: weekdaysR,
    });
    expectStands("Sorry, we're closed! Open Monday 9 AM to 5 PM.", {
      ranges: { 0: R },
    });
  });
  it("day-less hours keep the composer's documented fallback", () => {
    const comp = parseBusinessHours("Open 9 AM to 5 PM.", COMPOSER);
    expect(comp.unaccounted).toEqual([]);
    for (let d = 0; d < 7; d++) {
      expect(comp.days[d].ranges.map((r) => `${r.open}-${r.close}`)).toEqual(R);
    }
    const guard = parseBusinessHours("Open 9 AM to 5 PM.", GUARD);
    expect(guard.unaccounted).toEqual([]);
    for (let d = 0; d < 7; d++) expect(guard.days[d].ranges).toEqual([]);
  });
  it("day-less hours beside a placed closure stand", () => {
    const comp = parseBusinessHours("Open 9 AM to 5 PM. Closed Sunday.", COMPOSER);
    expect(comp.unaccounted).toEqual([]);
    expect(comp.closedDays).toEqual(new Set([6]));
    for (let d = 0; d < 6; d++) {
      expect(comp.days[d].ranges.map((r) => `${r.open}-${r.close}`)).toEqual(R);
    }
    expect(comp.days[6].ranges).toEqual([]);
  });
  it("narrative day mentions beside day-less hours stand", () => {
    const comp = parseBusinessHours("Our Monday special is famous. Open 9 AM to 5 PM.", COMPOSER);
    expect(comp.unaccounted).toEqual([]);
    for (let d = 0; d < 7; d++) {
      expect(comp.days[d].ranges.map((r) => `${r.open}-${r.close}`)).toEqual(R);
    }
    expectStands("We love Mondays! Open weekdays 9 AM to 5 PM.", { ranges: weekdaysR });
    expectStands("Call us Monday at 9 AM. Open weekdays 10 AM to 4 PM.", {
      ranges: { 0: ["600-960"], 1: ["600-960"], 2: ["600-960"], 3: ["600-960"], 4: ["600-960"] },
    });
  });
  it("'and'-joined narrative days stand; the schedule asserts nothing for them", () => {
    expectStands("Open Monday to Friday 9 AM to 5 PM and Saturday by appointment.", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R },
    });
    expectStands("Open Saturday 9 AM to 5 PM and Sunday brunch is famous.", {
      ranges: { 5: R },
    });
  });
  it("list briefs, split shifts, labels that attach — all stand", () => {
    expectStands("Monday: 9 AM to 5 PM\nTuesday: closed\nWednesday: 9 AM to 5 PM", {
      ranges: { 0: R, 2: R },
      closed: [1],
    });
    expectStands("Open Monday 9 AM to 1 PM, 2 PM to 5 PM.", {
      ranges: { 0: ["540-780", "840-1020"] },
    });
    expectStands("Weekdays: open 9 AM to 5 PM.", { ranges: weekdaysR });
    expectStands("Hours: Monday to Friday 9 AM to 5 PM.", { ranges: weekdaysR });
    expectStands("Open Monday, Tuesday: 9 AM to 5 PM.", { ranges: { 0: R, 1: R } });
    expectStands("Grooming Monday through Saturday, 9 AM to 5 PM.", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R, 5: R },
    });
    expectStands("Open 9-5 Monday-Friday", { ranges: weekdaysR });
    expectStands("Open 9 AM to 5 PM weekdays", { ranges: weekdaysR });
  });
  it("closures and exceptions that parse stand, whole", () => {
    expectStands("Open weekdays 9 AM to 5 PM, closed weekends.", {
      ranges: weekdaysR,
      closed: [5, 6],
    });
    expectStands("Closed Monday, Tuesday", { closed: [0, 1] });
    expectStands("Open Monday, closed Tuesday", { closed: [1] });
    expectStands("Open weekdays 9 AM to 5 PM. Closed Saturday and Sunday.", {
      ranges: weekdaysR,
      closed: [5, 6],
    });
    expectStands("Open Monday to Saturday 9 AM to 5 PM. Closed Wednesday.", {
      ranges: { 0: R, 1: R, 3: R, 4: R, 5: R },
      closed: [2],
    });
    expectStands("Open daily 9 AM to 5 PM except weekends: 10 AM to 2 PM.", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R, 5: R2, 6: R2 },
      excepted: [5, 6],
    });
    expectStands("Monday will be closed. Open Tuesday to Saturday 9 AM to 5 PM.", {
      ranges: { 1: R, 2: R, 3: R, 4: R, 5: R },
      closed: [0],
    });
  });
  it("the bare-12 reading is untouched by the bound", () => {
    expectStands("Monday 12-5", { ranges: { 0: ["0-300"] } });
  });
  it("no hours content at all: empty schedule, empty account", () => {
    expectStands("A warm and professional grooming business in Spring Lake.", {});
    expectStands("", {});
  });
});
