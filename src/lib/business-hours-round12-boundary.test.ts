import { describe, expect, it } from "vitest";
import { parseBusinessHours } from "./business-hours";
import { parseBriefHours } from "./litt-intelligence/site-compose";
import {
  hoursClaimIsTraceable,
  validateNoFabricatedContent,
} from "./publish/fabrication-guard";

/**
 * PR #1362 round 12 (2026-12-23) — completing the statement
 * segmentation model Larry chose in round 11. The extraction
 * rebuild segmented only on [.!?] and ';', but real briefs also
 * separate complete statements with commas and newlines. Three
 * round-12 claims are that missing boundary (a closure subject,
 * the E6 fail-safe, or a grouped day-run reaching across a
 * comma/newline into the next statement); the fourth is claim
 * ownership reaching into an exception run. This file is the
 * boundary matrix. Rules E1–E8 (round-11 corpus) stand, with
 * E1's segmentation completed and E2/E6/E7 bounded as follows —
 * written before the code; every expectation derives from these
 * rules, never from the parser's output:
 *
 *  E9 (hard statement boundaries). '.', '!', '?', ';' and a
 *      newline separate COMPLETE statements. A predicate in one
 *      such statement never governs a day-run in another, and a
 *      day-run never groups across one: "Open 9 AM to 5 PM on
 *      weekdays\nClosed Sunday." closes Sunday only, exactly as
 *      the period form does. The one completion exception is a
 *      FRAGMENT segment — a segment that is only a predicate
 *      fragment ("closed", "closed on", "except") or only a
 *      day-spec — which joins the adjacent segment it completes
 *      ("Monday\nclosed", "Closed\nSunday"). A complete
 *      statement never joins another complete statement.
 *  E10 (comma boundaries are contextual). A comma is a list
 *      connector inside one day-spec ("Monday, Tuesday: 9 AM
 *      to 5 PM" names both days; "Closed Monday, Tuesday"
 *      closes both). The same comma is a statement boundary
 *      when what follows it starts its own statement — a
 *      predicate ("…, closed Sunday", "…, except Tuesday …",
 *      "…, open weekdays …") or a day-spec heading its own
 *      hours/closure statement ("Closed Monday, Tuesday 10 AM
 *      to 2 PM" — Tuesday's segment carries its own range, so
 *      the closure governs Monday only). Segmentation is by
 *      grammatical completeness, not by the comma alone.
 *  E11 (governance stops at the boundary). A closure or
 *      exception predicate governs the day-run of its own
 *      statement, trimmed at an E10 boundary: in "Closed all
 *      day Monday, Tuesday 10 AM to 2 PM" (and the 'from' /
 *      'every' forms) the introduced run does not extend across
 *      the comma into Tuesday's hours statement. A list with no
 *      following own-statement segment is governed whole.
 *  E12 (E6 bounded to its statement). The fail-safe governs a
 *      run in the closure's own comma/hard segment only (plus
 *      the E9 fragment completion). It never reaches into a
 *      following open/hours statement: "Closed on public
 *      holidays, open weekdays 9 AM to 5 PM" records no weekday
 *      closure — the closure's object is not a weekday, and the
 *      weekday hours stand. Within its own statement the
 *      fail-safe direction is unchanged: fail toward recording
 *      the closure, never toward asserting hours for a day the
 *      owner may have closed.
 *  E13 (exception tokens are not claimable by other ranges).
 *      A day token an "except" governs belongs to the exception
 *      statement. Another range may not claim it — in
 *      particular a main-statement range may not forward-claim
 *      the first exception token ("Daily hours are 9 AM to
 *      5 PM except Tuesday through Thursday 10 AM to 2 PM":
 *      the 9–5 belongs to "daily", the 10–2 to the exception
 *      run). The only range that claims exception tokens is the
 *      exception's own replacement range trailing its run; the
 *      rule-1b interrupting form still claims the interrupted
 *      statement's head, never the exception tokens. Trailing
 *      walk-back likewise stops at an E9/E10 boundary and at a
 *      prior statement's predicate-governed run.
 *  E14 (list briefs). One complete statement per line is the
 *      shape owners write ("Monday: 9 AM to 5 PM\nTuesday:
 *      closed\n…"); each line parses as its own statement under
 *      E9, and no line's predicate or run reaches into the next.
 *
 * RECORDED UNDECIDABLE SHAPES (not asserted anywhere):
 *  - Run-on with no separator where a collective directly
 *    trails into "closed" ("Open 9 AM to 5 PM on weekdays
 *    closed Sunday"): subject-form and next-statement readings
 *    collide; no reading asserted.
 *  - "Closed Monday and Tuesday 10 AM to 2 PM": the 'and' list
 *    may be the closure's whole run with a contradictory range,
 *    or Monday closed with Tuesday's hours; E10 governs commas,
 *    and no reading is asserted for the 'and' form.
 *  - Contradictory named hours + named closure, as before.
 */

const GUARD = { abbreviatedWeekdays: false, daylessRangeAppliesToAllDays: false } as const;
const COMPOSER = { abbreviatedWeekdays: true, daylessRangeAppliesToAllDays: true } as const;
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const R = ["540-1020"]; // 9 AM – 5 PM
const R2 = ["600-840"]; // 10 AM – 2 PM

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
    expect(s.days[d].closed, `${DAYS[d]} closed flag in ${JSON.stringify(facts)}`).toBe(
      (exp.closed ?? []).includes(d),
    );
  }
  expect(s.closedDays).toEqual(new Set(exp.closed ?? []));
  expect(s.exceptedDays).toEqual(new Set(exp.excepted ?? []));
  const comp = parseBusinessHours(facts, COMPOSER);
  expect(comp.days).toEqual(s.days);
  expect(comp.closedDays).toEqual(s.closedDays);
  expect(comp.exceptedDays).toEqual(s.exceptedDays);
}

const weekdaysR = { 0: R, 1: R, 2: R, 3: R, 4: R };
const dailyR = { 0: R, 1: R, 2: R, 3: R, 4: R, 5: R, 6: R };

// ═══ A. Round-12 claim 1 — ownership into an exception run ═══

describe("round-12 claim 1 — the main range cannot claim exception tokens (PRRT_kwDOSpoYD87INSFx)", () => {
  const facts = "Daily hours are 9 AM to 5 PM except Tuesday through Thursday 10 AM to 2 PM.";
  it("parser: Tuesday, Wednesday AND Thursday carry only the exception range", () => {
    expectSchedule(facts, {
      ranges: { 0: R, 1: R2, 2: R2, 3: R2, 4: R, 5: R, 6: R },
      excepted: [1, 2, 3],
    });
  });
  it("guard: the wrong Wednesday daily row flags; exception rows pass", () => {
    expect(flagged("Wednesday: 9 AM – 5 PM", facts)).toBe(true);
    expect(flagged("Wednesday: 10 AM – 2 PM", facts)).toBe(false);
    expect(flagged("Tuesday: 10 AM – 2 PM", facts)).toBe(false);
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(false);
  });
  it("composer: Wednesday's byDay entry is the exception range", () => {
    const { byDay } = parseBriefHours(`A grooming business. ${facts}`);
    expect(byDay.get(2)).toEqual(new Set(["600-840"]));
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
  });
  it("comma and newline before the exception read the same", () => {
    for (const sep of [", ", "\n", "; "]) {
      expectSchedule(
        `Daily hours are 9 AM to 5 PM${sep}except Tuesday through Thursday 10 AM to 2 PM.`,
        { ranges: { 0: R, 1: R2, 2: R2, 3: R2, 4: R, 5: R, 6: R }, excepted: [1, 2, 3] },
      );
    }
  });
  it("a weekday main statement keeps its days; the exception still replaces its own", () => {
    expectSchedule(
      "Hours are 9 AM to 5 PM on weekdays except Tuesday through Thursday 10 AM to 2 PM.",
      { ranges: { 0: R, 1: R2, 2: R2, 3: R2, 4: R }, excepted: [1, 2, 3] },
    );
  });
  it("a day-less main range does not steal the exception day (guard profile)", () => {
    const s = parseBusinessHours("9 AM to 5 PM except Tuesday 10 AM to 2 PM.", GUARD);
    expect(rangesOf("9 AM to 5 PM except Tuesday 10 AM to 2 PM.", 1)).toEqual(R2);
    expect(s.exceptedDays).toEqual(new Set([1]));
    for (const d of [0, 2, 3, 4, 5, 6]) {
      expect(rangesOf("9 AM to 5 PM except Tuesday 10 AM to 2 PM.", d)).toEqual([]);
    }
  });
});

// ═══ B. Round-12 claim 2 — newline is a statement boundary ═══

describe("round-12 claim 2 — newline-separated statements (PRRT_kwDOSpoYD87INSF3)", () => {
  const facts = "Open 9 AM to 5 PM on weekdays\nClosed Sunday.";
  it("parser: weekdays keep their hours; Sunday alone is closed", () => {
    expectSchedule(facts, { ranges: weekdaysR, closed: [6] });
  });
  it("guard: the correct Monday and Sunday rows pass", () => {
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(false);
    expect(flagged("Sunday: Closed", facts)).toBe(false);
    expect(hoursClaimIsTraceable("monday: closed", facts)).toBe(false);
  });
  it("composer: weekday byDay entries stand; Sunday closed", () => {
    const { byDay, closedDays } = parseBriefHours(`A grooming business. ${facts}`);
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(closedDays).toEqual(new Set([6]));
  });
  it("every hard separator reads the same", () => {
    for (const sep of [". ", "; ", "\n", "\r\n"]) {
      expectSchedule(`Open 9 AM to 5 PM on weekdays${sep}Closed Sunday.`, {
        ranges: weekdaysR,
        closed: [6],
      });
      expectSchedule(`Closed Sunday${sep}Open 9 AM to 5 PM on weekdays.`, {
        ranges: weekdaysR,
        closed: [6],
      });
    }
  });
  it("subject-form closure on its own line", () => {
    expectSchedule("Open weekdays 9 AM to 5 PM\nSunday is closed.", {
      ranges: weekdaysR,
      closed: [6],
    });
    expectSchedule("Open weekdays 9 AM to 5 PM\nSunday: closed", {
      ranges: weekdaysR,
      closed: [6],
    });
  });
  it("fragment lines complete each other (E9)", () => {
    expectSchedule("Monday\nclosed", { closed: [0] });
    expectSchedule("Closed\nSunday", { closed: [6] });
    expectSchedule("Monday\n9 AM to 5 PM", { ranges: { 0: R } });
  });
});

// ═══ C. Round-12 claim 3 — E6 cannot reach the next statement ═

describe("round-12 claim 3 — a non-weekday closure object erases nothing (PRRT_kwDOSpoYD87INSF_)", () => {
  const facts = "Closed on public holidays, open weekdays 9 AM to 5 PM.";
  it("parser: weekday hours stand; no weekday is closed", () => {
    expectSchedule(facts, { ranges: weekdaysR, closed: [] });
  });
  it("guard: the correct Monday row passes; a Monday Closed row flags", () => {
    expect(flagged("Monday: 9 AM – 5 PM", facts)).toBe(false);
    expect(flagged("Monday: Closed", facts)).toBe(true);
  });
  it("composer: weekday byDay entries stand", () => {
    const { byDay, closedDays } = parseBriefHours(`A grooming business. ${facts}`);
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(closedDays).toEqual(new Set());
  });
  it("every separator between the holiday closure and the open statement", () => {
    for (const sep of [", ", "; ", ". ", "\n", " "]) {
      expectSchedule(`Closed on public holidays${sep}open weekdays 9 AM to 5 PM.`, {
        ranges: weekdaysR,
        closed: [],
      });
    }
  });
  it("other non-weekday objects, other following day-specs", () => {
    expectSchedule("Closed for inventory, open Monday 9 AM to 5 PM.", {
      ranges: { 0: R },
      closed: [],
    });
    expectSchedule("Closed on public holidays, open daily 9 AM to 5 PM.", {
      ranges: dailyR,
      closed: [],
    });
    expectSchedule("Closed on public holidays, open Monday through Friday 9 AM to 5 PM.", {
      ranges: weekdaysR,
      closed: [],
    });
    expectSchedule("Closed on public holidays, open weekends 9 AM to 5 PM.", {
      ranges: { 5: R, 6: R },
      closed: [],
    });
  });
  it("the fail-safe still fires inside its own statement (E6/E12)", () => {
    expectSchedule("Monday will be closed", { closed: [0] });
    expectSchedule("closed due to weather on Monday", { closed: [0] });
    expectSchedule("Weekdays, closed for inventory", { closed: [0, 1, 2, 3, 4] });
  });
});

// ═══ D. Round-12 claim 4 — governed run trimmed at the comma ══

describe("round-12 claim 4 — the closure run stops before Tuesday's statement (PRRT_kwDOSpoYD87INSGF)", () => {
  for (const form of ["Closed all day Monday", "Closed from Monday", "Closed every Monday", "Closed on Monday", "Closed Monday"]) {
    it(`parser: ${form}, Tuesday 10 AM to 2 PM — Monday closed, Tuesday open`, () => {
      expectSchedule(`${form}, Tuesday 10 AM to 2 PM.`, {
        ranges: { 1: R2 },
        closed: [0],
      });
    });
  }
  const facts = "Closed all day Monday, Tuesday 10 AM to 2 PM.";
  it("guard: Tuesday Closed flags; the correct rows pass", () => {
    expect(flagged("Tuesday: Closed", facts)).toBe(true);
    expect(flagged("Monday: Closed", facts)).toBe(false);
    expect(flagged("Tuesday: 10 AM – 2 PM", facts)).toBe(false);
  });
  it("composer: Monday closed with no byDay entry; Tuesday carries its range", () => {
    const { byDay, closedDays } = parseBriefHours(`A grooming business. ${facts}`);
    expect(byDay.get(0)).toBeUndefined();
    expect(byDay.get(1)).toEqual(new Set(["600-840"]));
    expect(closedDays).toEqual(new Set([0]));
  });
  it("every separator before Tuesday's statement", () => {
    for (const sep of [", ", "; ", ". ", "\n"]) {
      expectSchedule(`Closed all day Monday${sep}Tuesday 10 AM to 2 PM.`, {
        ranges: { 1: R2 },
        closed: [0],
      });
    }
  });
  it("a list with no following own-statement segment is governed whole (E10/E11)", () => {
    expectSchedule("Closed Monday, Tuesday", { closed: [0, 1] });
    expectSchedule("Closed Monday, Tuesday and Wednesday", { closed: [0, 1, 2] });
    expectSchedule("Closed Monday, Tuesday, Wednesday 10 AM to 2 PM.", {
      ranges: { 2: R2 },
      closed: [0, 1],
    });
    expectSchedule("Closed Monday, Tuesday and Wednesday 10 AM to 2 PM.", {
      ranges: { 1: R2, 2: R2 },
      closed: [0],
    });
  });
  it("governed day-spec kinds trim the same way", () => {
    expectSchedule("Closed Monday through Wednesday, Thursday 10 AM to 2 PM.", {
      ranges: { 3: R2 },
      closed: [0, 1, 2],
    });
    expectSchedule("Closed weekends, Monday 9 AM to 5 PM.", {
      ranges: { 0: R },
      closed: [5, 6],
    });
    expectSchedule("Closed weekdays, Saturday 10 AM to 2 PM.", {
      ranges: { 5: R2 },
      closed: [0, 1, 2, 3, 4],
    });
  });
  it("the exception analogue: the run stops before the next statement", () => {
    expectSchedule("Open daily 9 AM to 5 PM except Monday, Tuesday 10 AM to 2 PM.", {
      ranges: { 1: R2, 2: R, 3: R, 4: R, 5: R, 6: R },
      excepted: [0],
    });
  });
});

// ═══ E. Boundary matrix — separators × placement × day-spec ══

describe("boundary matrix — closure placement across separators", () => {
  const seps: Array<[string, string]> = [
    ["period", ". "],
    ["semicolon", "; "],
    ["comma", ", "],
    ["newline", "\n"],
  ];
  for (const [name, sep] of seps) {
    it(`closure after the hours statement (${name})`, () => {
      expectSchedule(`Open weekdays 9 AM to 5 PM${sep}closed Sunday.`, {
        ranges: weekdaysR,
        closed: [6],
      });
    });
    it(`closure before the hours statement (${name})`, () => {
      expectSchedule(`Closed Sunday${sep}open weekdays 9 AM to 5 PM.`, {
        ranges: weekdaysR,
        closed: [6],
      });
    });
    it(`exception following the hours statement (${name})`, () => {
      expectSchedule(`Open daily 9 AM to 5 PM${sep}except Tuesday 10 AM to 2 PM.`, {
        ranges: { 0: R, 1: R2, 2: R, 3: R, 4: R, 5: R, 6: R },
        excepted: [1],
      });
    });
    it(`named-day closure after a collective statement (${name})`, () => {
      expectSchedule(`Open daily 9 AM to 5 PM${sep}closed Wednesday.`, {
        ranges: { 0: R, 1: R, 3: R, 4: R, 5: R, 6: R },
        closed: [2],
      });
    });
    it(`range closure before a named statement (${name})`, () => {
      expectSchedule(`Closed Monday through Wednesday${sep}open Thursday 9 AM to 5 PM.`, {
        ranges: { 3: R },
        closed: [0, 1, 2],
      });
    });
    it(`collective closure after a named statement (${name})`, () => {
      expectSchedule(`Open Monday 9 AM to 5 PM${sep}closed weekends.`, {
        ranges: { 0: R },
        closed: [5, 6],
      });
    });
  }
  it("exception interrupting, by separator", () => {
    // Space, comma and newline keep the exception completing
    // the range-less daily head (rule 1b/E9 fragment completion:
    // the range is the statement's, Sunday carved out). A
    // semicolon or period makes the exception its own statement
    // whose range is Sunday's replacement entry, and the
    // range-less daily statement credits nothing.
    for (const sep of [" ", ", ", "\n"]) {
      expectSchedule(`Open daily${sep}except Sunday 9 AM to 5 PM.`, {
        ranges: { 0: R, 1: R, 2: R, 3: R, 4: R, 5: R },
        excepted: [6],
      });
    }
    for (const sep of ["; ", ". "]) {
      expectSchedule(`Open daily${sep}except Sunday 9 AM to 5 PM.`, {
        ranges: { 6: R },
        excepted: [6],
      });
    }
  });
  it("ownership across a comma into a closure statement", () => {
    expectSchedule("Open 9 AM to 5 PM on Monday, Tuesday closed.", {
      ranges: { 0: R },
      closed: [1],
    });
    expectSchedule("Open 9 AM to 5 PM on Monday, Tuesday 10 AM to 2 PM.", {
      ranges: { 0: R, 1: R2 },
    });
    expectSchedule("Monday, Tuesday: 9 AM to 5 PM.", { ranges: { 0: R, 1: R } });
  });
});

// ═══ F. List-style briefs (E14) ══════════════════════════════

describe("list-style briefs — one statement per line", () => {
  const list = [
    "Monday: 9 AM to 5 PM",
    "Tuesday: 9 AM to 5 PM",
    "Wednesday: closed",
    "Thursday: 10 AM to 2 PM",
    "Friday: 9 AM to 5 PM",
    "Saturday: 10 AM to 2 PM",
    "Sunday: closed",
  ].join("\n");
  it("parser: each line is its own statement", () => {
    expectSchedule(list, {
      ranges: { 0: R, 1: R, 3: R2, 4: R, 5: R2 },
      closed: [2, 6],
    });
  });
  it("guard and composer read the same list", () => {
    expect(flagged("Wednesday: Closed", list)).toBe(false);
    expect(flagged("Wednesday: 9 AM – 5 PM", list)).toBe(true);
    const { byDay, closedDays } = parseBriefHours(`A grooming business.\n${list}`);
    expect(byDay.get(3)).toEqual(new Set(["600-840"]));
    expect(closedDays).toEqual(new Set([2, 6]));
  });
  it("collective and exception lines", () => {
    expectSchedule("Weekdays: 9 AM to 5 PM\nWeekends: 10 AM to 2 PM\nSunday: closed", {
      ranges: { 0: R, 1: R, 2: R, 3: R, 4: R, 5: R2 },
      closed: [6],
    });
    expectSchedule("Daily: 9 AM to 5 PM\nExcept Tuesday: 10 AM to 2 PM", {
      ranges: { 0: R, 1: R2, 2: R, 3: R, 4: R, 5: R, 6: R },
      excepted: [1],
    });
  });
});
