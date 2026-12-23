import { describe, expect, it } from "vitest";
import { parseBusinessHours } from "./business-hours";

/**
 * PR #1362 round 10 (2026-12-23) — the four claims Greptile's
 * re-review opened against the ARCHITECTURAL REBUILD (bb4abeb +
 * fixes 2ff8b68, remote head eb91d029), all triaged REAL by
 * executed probes (triage-1362-round10). The rebuild cleared all
 * 22 earlier threads; these four are defects of the rebuilt
 * parser's own closure/exception machinery, and they share two
 * mechanisms — they are NOT four separate bugs:
 *
 *  (A) Closure/exception EXTRACTION and claim ownership operate
 *      on raw spans without respecting clause attachment:
 *      a "closed" reaches BACK across a semicolon to a
 *      collective it does not govern (claim 1); a split-shift
 *      continuation stranded behind its own collective token
 *      cannot join the claim it continues (claim 2); an
 *      exception's subtraction is applied to the exception's
 *      OWN replacement range (claim 3); an "except" that
 *      INTERRUPTS a statement (collective … except day … range)
 *      hands the statement's range to the excepted day instead
 *      of carving the day out of it (claim 4c).
 *  (B) The RANK model conflates origin: days implied by a day
 *      RANGE ("Monday to Saturday", "Monday through Friday")
 *      are credited at named rank 0, which the precedence rules
 *      make immune to closure/exception subtraction — so a
 *      closed or excepted range-implied day keeps its hours
 *      (claims 4a, 4b). Range-implied days are not named
 *      statements; they carry their own origin ("range") and
 *      subtraction reaches them.
 *
 * Guard profile below unless noted (full weekday names, no
 * day-less fallback); the composer profile is exercised in
 * site-compose-round10.test.ts and must agree.
 */

const GUARD = { abbreviatedWeekdays: false, daylessRangeAppliesToAllDays: false } as const;
const COMPOSER = { abbreviatedWeekdays: true, daylessRangeAppliesToAllDays: true } as const;

const rangesOf = (text: string, day: number, opts: typeof GUARD | typeof COMPOSER = GUARD) =>
  parseBusinessHours(text, opts).days[day].ranges.map((r) => `${r.open}-${r.close}`);

describe("round-10 claim 1 — a closure after a semicolon closes only its own clause", () => {
  const facts = "Open 9 AM to 5 PM on weekdays; closed on Sunday.";
  it("Sunday is closed, with no ranges", () => {
    const s = parseBusinessHours(facts, GUARD);
    expect(s.closedDays).toEqual(new Set([6]));
    expect(s.days[6].closed).toBe(true);
    expect(rangesOf(facts, 6)).toEqual([]);
  });
  it("Monday–Friday keep the range the statement gave them (not closed)", () => {
    const s = parseBusinessHours(facts, GUARD);
    for (const d of [0, 1, 2, 3, 4]) {
      expect(s.days[d].closed).toBe(false);
      expect(rangesOf(facts, d)).toEqual(["540-1020"]);
    }
  });
  it("composer profile agrees: weekdays credited, Sunday closed", () => {
    const s = parseBusinessHours(facts, COMPOSER);
    expect(s.closedDays).toEqual(new Set([6]));
    expect(rangesOf(facts, 0, COMPOSER)).toEqual(["540-1020"]);
    expect(rangesOf(facts, 6, COMPOSER)).toEqual([]);
  });
});

describe("round-10 claim 2 — a split continuation behind its collective keeps the collective", () => {
  const facts = "Open 9 AM to 1 PM on weekdays, and again 2 PM to 5 PM.";
  it("Monday carries BOTH halves of the split", () => {
    expect(rangesOf(facts, 0)).toEqual(["540-780", "840-1020"]);
    expect(rangesOf(facts, 4)).toEqual(["540-780", "840-1020"]);
  });
  it("the continuation does NOT spill into the weekend (guard profile)", () => {
    expect(rangesOf(facts, 5)).toEqual([]);
    expect(rangesOf(facts, 6)).toEqual([]);
  });
  it("the continuation does NOT spill into the weekend (composer fallback profile)", () => {
    expect(rangesOf(facts, 5, COMPOSER)).toEqual([]);
    expect(rangesOf(facts, 6, COMPOSER)).toEqual([]);
    expect(rangesOf(facts, 0, COMPOSER)).toEqual(["540-780", "840-1020"]);
  });
});

describe("round-10 claim 3 — an exception's own range survives the exception", () => {
  const facts = "Open daily 9 AM to 5 PM except weekends: 10 AM to 2 PM.";
  it("Saturday and Sunday carry ONLY the exception's range", () => {
    expect(rangesOf(facts, 5)).toEqual(["600-840"]);
    expect(rangesOf(facts, 6)).toEqual(["600-840"]);
  });
  it("weekdays keep the daily range", () => {
    expect(rangesOf(facts, 0)).toEqual(["540-1020"]);
    expect(rangesOf(facts, 4)).toEqual(["540-1020"]);
  });
  it("the weekend days are recorded as excepted", () => {
    expect(parseBusinessHours(facts, GUARD).exceptedDays).toEqual(new Set([5, 6]));
  });
});

describe("round-10 claim 4a — a closure subtracts a range-implied day", () => {
  const facts = "Open Monday to Saturday 9 AM to 5 PM. Closed Wednesday.";
  it("Wednesday is closed and carries NO ranges", () => {
    const s = parseBusinessHours(facts, GUARD);
    expect(s.closedDays).toEqual(new Set([2]));
    expect(s.days[2].closed).toBe(true);
    expect(rangesOf(facts, 2)).toEqual([]);
  });
  it("the range's named endpoints keep their hours, as named origin", () => {
    const s = parseBusinessHours(facts, GUARD);
    expect(s.days[0].ranges).toEqual([{ open: 540, close: 1020, origin: "named" }]);
    expect(s.days[5].ranges).toEqual([{ open: 540, close: 1020, origin: "named" }]);
  });
  it("the days between the endpoints carry the range at range origin", () => {
    const s = parseBusinessHours(facts, GUARD);
    expect(s.days[1].ranges).toEqual([{ open: 540, close: 1020, origin: "range" }]);
    expect(s.days[3].ranges).toEqual([{ open: 540, close: 1020, origin: "range" }]);
    expect(s.days[4].ranges).toEqual([{ open: 540, close: 1020, origin: "range" }]);
  });
});

describe("round-10 claim 4b — an exception replaces a range-implied day's hours", () => {
  const facts = "Open Monday through Friday 9 AM to 5 PM, except Wednesday 10 AM to 2 PM";
  it("Wednesday carries ONLY the exception's range", () => {
    expect(rangesOf(facts, 2)).toEqual(["600-840"]);
    expect(parseBusinessHours(facts, GUARD).exceptedDays).toEqual(new Set([2]));
  });
  it("the other range days keep the statement's range", () => {
    expect(rangesOf(facts, 0)).toEqual(["540-1020"]);
    expect(rangesOf(facts, 1)).toEqual(["540-1020"]);
    expect(rangesOf(facts, 3)).toEqual(["540-1020"]);
    expect(rangesOf(facts, 4)).toEqual(["540-1020"]);
  });
});

describe("round-10 claim 4c — an interrupting 'except' carves its day out of the statement's range", () => {
  const facts = "Open daily except Sunday 9 AM to 5 PM";
  it("Sunday carries NO ranges and is recorded excepted", () => {
    const s = parseBusinessHours(facts, GUARD);
    expect(rangesOf(facts, 6)).toEqual([]);
    expect(s.exceptedDays).toEqual(new Set([6]));
  });
  it("the other six days carry the daily range", () => {
    for (const d of [0, 1, 2, 3, 4, 5]) {
      expect(rangesOf(facts, d)).toEqual(["540-1020"]);
    }
  });
  it("composer profile agrees (no fallback resurrects Sunday)", () => {
    expect(rangesOf(facts, 6, COMPOSER)).toEqual([]);
    expect(rangesOf(facts, 0, COMPOSER)).toEqual(["540-1020"]);
  });
});
