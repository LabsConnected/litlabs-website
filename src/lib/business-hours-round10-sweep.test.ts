import { describe, expect, it } from "vitest";
import { parseBusinessHours, type WeekSchedule } from "./business-hours";
import { parseBriefHours } from "./litt-intelligence/site-compose";
import { validateNoFabricatedContent } from "./publish/fabrication-guard";

/**
 * PR #1362 round 10 (2026-12-23) — the widened combination
 * sweep for the closure/exception mechanism correction. The
 * rebuild's sweep (business-hours-sweep.test.ts) crossed the
 * phrasing space as it was understood BEFORE the rebuild;
 * Greptile's re-review then found four real defects in the
 * dimensions that sweep underweighted: where a closure clause
 * ATTACHES, what an exception's own range is, what an
 * interrupting "except" does to the statement it interrupts,
 * and whether subtraction can reach days a day-range merely
 * implies. This sweep crosses exactly those dimensions:
 * day-spec kind (named day / day range / collective / daily)
 * × closure placement (same clause / after semicolon / new
 * sentence / before the statement) × exception shape (day
 * only / day + range with colon / day + range with comma /
 * collective / collective + range / interrupting) ×
 * continuation (second range in the same clause / ", and
 * again" behind a forward-claimed collective / split under a
 * day range / continuation of an exception's range) × claim
 * shape (exact-range row / closed-day row / exception-day
 * row), each case rendered in three time formats.
 *
 * THE STATED RULES every expectation below is derived from —
 * written down BEFORE the cases, and the cases were checked
 * against these rules, never against the parser's output:
 *  R1. A statement credits its range to the days its day-spec
 *      names (origin "named"), the days a day-range implies
 *      between its endpoints (origin "range"), a collective's
 *      whole set (origin "collective"), or — composer profile
 *      only — every day when the statement names no day
 *      (origin "fallback").
 *  R2. Specificity: named 0 < range-implied 1 < collective by
 *      set size (weekends 2, weekdays 5, daily 7) < fallback
 *      8. Per day only the most specific surviving credits
 *      show; equal ranks accumulate (split shifts).
 *  R3. A closure marks its days closed and removes every
 *      credit of rank > 0 for them, wherever the closure
 *      clause sits (same clause, after a semicolon, its own
 *      sentence, or before the statement). A day's own NAMED
 *      statement (rank 0) is never removed by a closure. A
 *      closure outranks an exception: a range an exception
 *      attached at rank > 0 is still removed when a closure
 *      names the day.
 *  R4. An exception removes every credit of rank > 0 for its
 *      days EXCEPT a range the exception statement itself
 *      attaches to those days (its replacement range, at
 *      whatever rank its day-spec carries). A named statement
 *      (rank 0) is never removed by an exception.
 *  R5. An "except" between a statement's day-spec and its
 *      range carves its days out of THAT range — the range
 *      belongs to the interrupted statement. An "except"
 *      after a complete statement attaches its own following
 *      range as the replacement (R4).
 *  R6. A continuation range with no day-spec of its own joins
 *      the preceding statement's claim — including when the
 *      claim's day token stands between the two ranges — and
 *      inherits its provenance, exception shield included.
 *  R7. Guard and composer read the SAME schedule; the two
 *      profiles diverge only on abbreviated weekday names and
 *      the day-less fallback (case E1 pins that divergence).
 *
 * RECORDED UNDECIDABLE SHAPES (not asserted anywhere):
 *  - A day simultaneously given a named statement and closed
 *    by name in contradictory text ("Open Wednesday 9–5.
 *    Closed Wednesday."): R3 keeps the named ranges and the
 *    closed flag both; the input contradicts itself and no
 *    reading is asserted.
 *  - The round-7 shape (a 3+ day run flanked by ranges on
 *    both sides) stays as recorded in business-hours.ts.
 */

const GUARD = { abbreviatedWeekdays: false, daylessRangeAppliesToAllDays: false } as const;
const COMPOSER = { abbreviatedWeekdays: true, daylessRangeAppliesToAllDays: true } as const;

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** Range slots, by key: text forms per format + the normalized key + canonical claim form. */
const SLOTS = {
  R: { key: "540-1020", claim: "9 AM – 5 PM", forms: { full: "9 AM to 5 PM", dash: "9 AM – 5 PM", h24: "09:00–17:00" } },
  R2: { key: "600-840", claim: "10 AM – 2 PM", forms: { full: "10 AM to 2 PM", dash: "10 AM – 2 PM", h24: "10:00–14:00" } },
  R1: { key: "540-780", claim: "9 AM – 1 PM", forms: { full: "9 AM to 1 PM", dash: "9 AM – 1 PM", h24: "09:00–13:00" } },
  R2P: { key: "840-1020", claim: "2 PM – 5 PM", forms: { full: "2 PM to 5 PM", dash: "2 PM – 5 PM", h24: "14:00–17:00" } },
  R3: { key: "900-960", claim: "3 PM – 4 PM", forms: { full: "3 PM to 4 PM", dash: "3 PM – 4 PM", h24: "15:00–16:00" } },
} as const;
type Slot = keyof typeof SLOTS;
type Fmt = (slot: Slot) => string;
const FORMATS: Record<string, Fmt> = {
  full: (s) => SLOTS[s].forms.full,
  dash: (s) => SLOTS[s].forms.dash,
  h24: (s) => SLOTS[s].forms.h24,
};

interface SweepCase {
  name: string;
  facts: (f: Fmt) => string;
  /** Intended range keys per day (Mon=0 … Sun=6), in statement order. */
  ranges: Partial<Record<number, Slot[]>>;
  closed?: number[];
  excepted?: number[];
}

const ALL: Slot[] = ["R"];
const MON_FRI: Partial<Record<number, Slot[]>> = { 0: ALL, 1: ALL, 2: ALL, 3: ALL, 4: ALL };
const MON_SAT: Partial<Record<number, Slot[]>> = { ...MON_FRI, 5: ALL };
const MON_THU: Partial<Record<number, Slot[]>> = { 0: ALL, 1: ALL, 2: ALL, 3: ALL };
/** Every day but Saturday (a daily statement with Saturday excepted keeps Sunday). */
const NOT_SAT: Partial<Record<number, Slot[]>> = { ...MON_FRI, 6: ALL };

const CASES: SweepCase[] = [
  // ── A. Closure placement × day-spec kind (rules R3) ──
  {
    name: "A1 collective, closure after semicolon",
    facts: (f) => `Open weekdays ${f("R")}; closed Friday`,
    ranges: MON_THU, closed: [4],
  },
  {
    name: "A2 collective, closure in its own sentence",
    facts: (f) => `Open weekdays ${f("R")}. Closed Friday.`,
    ranges: MON_THU, closed: [4],
  },
  {
    name: "A3 collective, closure before the statement",
    facts: (f) => `Closed Friday. Open weekdays ${f("R")}`,
    ranges: MON_THU, closed: [4],
  },
  {
    name: "A4 collective, closure in the same clause",
    facts: (f) => `Open weekdays ${f("R")}, closed Friday`,
    ranges: MON_THU, closed: [4],
  },
  {
    name: "A5 day range, closure in its own sentence (implied day)",
    facts: (f) => `Open Monday to Wednesday ${f("R")}. Closed Tuesday.`,
    ranges: { 0: ALL, 2: ALL }, closed: [1],
  },
  {
    name: "A6 day range, closure after semicolon with 'on'",
    facts: (f) => `Open Monday to Wednesday ${f("R")}; closed on Tuesday`,
    ranges: { 0: ALL, 2: ALL }, closed: [1],
  },
  {
    name: "A7 daily, closure after semicolon",
    facts: (f) => `Open daily ${f("R")}; closed on Sunday`,
    ranges: MON_SAT, closed: [6],
  },
  {
    name: "A8 range before collective, closure after semicolon (round-10 claim 1)",
    facts: (f) => `Open ${f("R")} on weekdays; closed on Sunday.`,
    ranges: MON_FRI, closed: [6],
  },

  // ── B. Exception shapes (rules R4, R5) ──
  {
    name: "B1 except + day only",
    facts: (f) => `Open daily ${f("R")} except Saturday.`,
    ranges: NOT_SAT, excepted: [5],
  },
  {
    name: "B2 except + day + range (colon)",
    facts: (f) => `Open daily ${f("R")} except Saturday: ${f("R2")}`,
    ranges: { ...NOT_SAT, 5: ["R2"] }, excepted: [5],
  },
  {
    name: "B3 except + day + range (comma)",
    facts: (f) => `Open daily ${f("R")}, except Saturday ${f("R2")}`,
    ranges: { ...NOT_SAT, 5: ["R2"] }, excepted: [5],
  },
  {
    name: "B4 except + collective, no range",
    facts: (f) => `Open daily ${f("R")} except weekends.`,
    ranges: MON_FRI, excepted: [5, 6],
  },
  {
    name: "B5 except + collective + range (colon) (round-10 claim 3)",
    facts: (f) => `Open daily ${f("R")} except weekends: ${f("R2")}`,
    ranges: { ...MON_FRI, 5: ["R2"], 6: ["R2"] }, excepted: [5, 6],
  },
  {
    name: "B6 except + collective + range (space)",
    facts: (f) => `Open daily ${f("R")} except weekends ${f("R2")}`,
    ranges: { ...MON_FRI, 5: ["R2"], 6: ["R2"] }, excepted: [5, 6],
  },
  {
    name: "B7 except replaces a range-implied day (round-10 claim 4b)",
    facts: (f) => `Open Monday through Friday ${f("R")}, except Wednesday ${f("R2")}`,
    ranges: { 0: ALL, 1: ALL, 2: ["R2"], 3: ALL, 4: ALL }, excepted: [2],
  },
  {
    name: "B8 except + day + range against a collective",
    facts: (f) => `Open weekdays ${f("R")} except Friday: ${f("R2")}`,
    ranges: { 0: ALL, 1: ALL, 2: ALL, 3: ALL, 4: ["R2"] }, excepted: [4],
  },
  {
    name: "B9 interrupting except against daily (round-10 claim 4c)",
    facts: (f) => `Open daily except Sunday ${f("R")}`,
    ranges: MON_SAT, excepted: [6],
  },
  {
    name: "B10 interrupting except against a day range",
    facts: (f) => `Open Monday to Friday except Wednesday ${f("R")}`,
    ranges: { 0: ALL, 1: ALL, 3: ALL, 4: ALL }, excepted: [2],
  },

  // ── C. Continuations (rule R6) ──
  {
    name: "C1 split under a collective, same clause",
    facts: (f) => `Open weekdays ${f("R1")}, ${f("R2P")}`,
    ranges: { 0: ["R1", "R2P"], 1: ["R1", "R2P"], 2: ["R1", "R2P"], 3: ["R1", "R2P"], 4: ["R1", "R2P"] },
  },
  {
    name: "C2 ', and again' behind a forward-claimed collective (round-10 claim 2)",
    facts: (f) => `Open ${f("R1")} on weekdays, and again ${f("R2P")}`,
    ranges: { 0: ["R1", "R2P"], 1: ["R1", "R2P"], 2: ["R1", "R2P"], 3: ["R1", "R2P"], 4: ["R1", "R2P"] },
  },
  {
    name: "C3 split under a named day",
    facts: (f) => `Open Monday ${f("R1")}, ${f("R2P")}`,
    ranges: { 0: ["R1", "R2P"] },
  },
  {
    name: "C4 split under a day range",
    facts: (f) => `Open Monday to Wednesday ${f("R1")}, ${f("R2P")}`,
    ranges: { 0: ["R1", "R2P"], 1: ["R1", "R2P"], 2: ["R1", "R2P"] },
  },
  {
    name: "C5 continuation × closure (split weekdays, Friday closed)",
    facts: (f) => `Open ${f("R1")} on weekdays, and again ${f("R2P")}. Closed Friday.`,
    ranges: { 0: ["R1", "R2P"], 1: ["R1", "R2P"], 2: ["R1", "R2P"], 3: ["R1", "R2P"] },
    closed: [4],
  },
  {
    name: "C6 continuation of an exception's range inherits the shield",
    facts: (f) => `Open daily ${f("R")} except weekends: ${f("R2")}, and again ${f("R3")}`,
    ranges: { ...MON_FRI, 5: ["R2", "R3"], 6: ["R2", "R3"] },
    excepted: [5, 6],
  },

  // ── D. Crosses: closure × exception, named survival (rules R3, R4) ──
  {
    name: "D1 closure beats the exception shield on the same day",
    facts: (f) => `Open daily ${f("R")} except weekends: ${f("R2")}. Closed Saturday.`,
    ranges: { ...MON_FRI, 6: ["R2"] },
    closed: [5],
    excepted: [5, 6],
  },
  {
    name: "D2 collective closure of a collective statement",
    facts: (f) => `Open weekdays ${f("R")}; closed weekends`,
    ranges: MON_FRI, closed: [5, 6],
  },
  {
    name: "D3 day range with a closed implied day (round-10 claim 4a)",
    facts: (f) => `Open Monday to Saturday ${f("R")}. Closed Wednesday.`,
    ranges: { 0: ALL, 1: ALL, 3: ALL, 4: ALL, 5: ALL }, closed: [2],
  },
  {
    name: "D4 a named statement survives an exception naming its day",
    facts: (f) => `Open Wednesday ${f("R2")}. Open daily ${f("R")} except Wednesday.`,
    ranges: { 0: ALL, 1: ALL, 2: ["R2"], 3: ALL, 4: ALL, 5: ALL, 6: ALL },
    excepted: [2],
  },
];

const keysOf = (schedule: WeekSchedule, d: number) =>
  schedule.days[d].ranges.map((r) => `${r.open}-${r.close}`);
const intendedKeys = (c: SweepCase, d: number) => (c.ranges[d] ?? []).map((s) => SLOTS[s].key);

const flagged = (page: string, facts: string) =>
  validateNoFabricatedContent({
    files: [{ path: "index.html", content: `<p>${page}</p>` }],
    providedFacts: facts,
  })
    .violations.map((v) => v.section)
    .includes("Opening hours");

for (const c of CASES) {
  for (const [fmtName, fmt] of Object.entries(FORMATS)) {
    const facts = c.facts(fmt);
    describe(`round-10 sweep — ${c.name} [${fmtName}]`, () => {
      it("parser: the normalized schedule matches the stated rules", () => {
        const s = parseBusinessHours(facts, GUARD);
        for (let d = 0; d < 7; d++) {
          expect(keysOf(s, d), `${DAYS[d]} ranges`).toEqual(intendedKeys(c, d));
          expect(s.days[d].closed, `${DAYS[d]} closed flag`).toBe((c.closed ?? []).includes(d));
        }
        expect(s.closedDays).toEqual(new Set(c.closed ?? []));
        expect(s.exceptedDays).toEqual(new Set(c.excepted ?? []));
      });

      it("profiles agree, and the composer projection matches", () => {
        const g = parseBusinessHours(facts, GUARD);
        const comp = parseBusinessHours(facts, COMPOSER);
        expect(comp.days).toEqual(g.days);
        expect(comp.closedDays).toEqual(g.closedDays);
        expect(comp.exceptedDays).toEqual(g.exceptedDays);
        const { byDay, closedDays } = parseBriefHours(`A grooming business. ${facts}`);
        for (let d = 0; d < 7; d++) {
          const intended = intendedKeys(c, d);
          if (intended.length === 0) expect(byDay.get(d), `${DAYS[d]} byDay`).toBeUndefined();
          else expect(byDay.get(d), `${DAYS[d]} byDay`).toEqual(new Set(intended));
        }
        expect(closedDays).toEqual(new Set(c.closed ?? []));
      });

      it("guard: intended rows pass; closed and unstated rows flag", () => {
        for (let d = 0; d < 7; d++) {
          const intended = c.ranges[d] ?? [];
          for (const slot of intended) {
            expect(flagged(`${DAYS[d]}: ${SLOTS[slot].claim}`, facts), `${DAYS[d]} ${slot} passes`).toBe(false);
          }
          if ((c.closed ?? []).includes(d)) {
            expect(flagged(`${DAYS[d]}: Closed`, facts), `${DAYS[d]} Closed passes`).toBe(false);
            expect(flagged(`${DAYS[d]}: ${SLOTS.R.claim}`, facts), `${DAYS[d]} range row flags`).toBe(true);
          } else if (intended.length === 0) {
            expect(flagged(`${DAYS[d]}: ${SLOTS.R.claim}`, facts), `${DAYS[d]} unstated row flags`).toBe(true);
          }
        }
        const firstIntended = [0, 1, 2, 3, 4, 5, 6].find((d) => (c.ranges[d] ?? []).length > 0)!;
        expect(flagged(`${DAYS[firstIntended]}: 8 AM – 8 PM`, facts), "invented range flags").toBe(true);
      });
    });
  }
}

describe("round-10 sweep — E1 the one documented profile divergence (rule R7)", () => {
  const facts = "Open 9 AM to 5 PM";
  it("guard profile: a day-less range credits no day", () => {
    const s = parseBusinessHours(facts, GUARD);
    for (let d = 0; d < 7; d++) expect(keysOf(s, d)).toEqual([]);
  });
  it("composer profile: a day-less range applies to every day at fallback origin", () => {
    const s = parseBusinessHours(facts, COMPOSER);
    for (let d = 0; d < 7; d++) {
      expect(s.days[d].ranges).toEqual([{ open: 540, close: 1020, origin: "fallback" }]);
    }
  });
});
