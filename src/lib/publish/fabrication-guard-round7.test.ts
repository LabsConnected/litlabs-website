import { describe, expect, it } from "vitest";
import { validateNoFabricatedContent } from "./fabrication-guard";

/**
 * PR #1362 Greptile round 7 (2026-12-22) — threads
 * PRRT_kwDOSpoYD87H1ZBg ("Monday loses its hours") and
 * PRRT_kwDOSpoYD87H1ZBn ("Swapped hours pass checks"), plus
 * Larry's scope expansion the same day: stop fixing phrasing
 * edge cases one at a time and cover the hours grammar
 * systematically. Both claims are REAL on the round-6 code:
 *  - Claim 1: "Open Monday 9 AM to 5 PM, and on Tuesday:
 *    10 AM to 2 PM" — factTimesByWeekday's FORWARD_ON rule saw
 *    ", and on" after Monday's range and handed the range to
 *    Tuesday, so Monday's correct row was flagged and the swap
 *    "Tuesday: 9 AM – 5 PM" passed.
 *  - Claim 2: "9 AM to 5 PM on Monday, Tuesday: 10 AM to 2 PM"
 *    — weekdayGroupsFrom grouped {Monday, Tuesday} across the
 *    comma, so both ranges credited both days and both swaps
 *    passed.
 * The round-7 rule replaces group-then-attach with per-range
 * CLAIM ownership over the mention/range token stream (see
 * factTimesByWeekday): a range owns the day mentions it
 * directly trails (walking back over a list/range-joined run),
 * else the mentions it precedes (walking forward over such a
 * run); a forward claim is provisional — a range that directly
 * trails a forward-claimed mention takes that mention; a range
 * that claims nothing joins the claim of a neighbouring range
 * with no mention between them (split hours). A comma after a
 * completed "range + day" unit therefore opens the next unit,
 * while a comma between bare day mentions still groups them.
 *
 * The matrix below crosses the phrasing dimensions Larry
 * named: day groupings (single, pairs by and/comma/&, 3+
 * lists with and without Oxford "and", day ranges, a range
 * mixed with a single day), range placements (after the day,
 * before the day with and without "on", one shared trailing
 * range, separate ranges per day, split hours for one day,
 * colon-separated), unit separators (comma, ", and", "and",
 * semicolon, period, combinations), and time formats (full
 * meridiem, one-endpoint meridiem, shorthand, 24-hour,
 * explicit noon/midnight). Every cell asserts the correct row
 * for each named day passes, a cross-day swap fails, invented
 * times on a real day fail, and a claim for an unnamed day
 * fails. Two cells pin DOCUMENTED behavior that is out of
 * scope here: the bare-12 family (stored as midnight — a fix
 * is queued separately) and abbreviated weekday names in
 * facts (the guard grammar accepts full names only; the
 * composer accepts abbreviations).
 */

const file = (content: string) => [{ path: "index.html", content }];
const flagged = (page: string, facts: string) =>
  validateNoFabricatedContent({ files: file(page), providedFacts: facts })
    .violations.map((v) => v.section)
    .includes("Opening hours");
const row = (text: string) => `<p>${text}</p>`;

const R1 = "9 AM – 5 PM";
const R2 = "10 AM – 2 PM";

interface Cell {
  name: string;
  facts: string;
  pass: string[];
  flag: string[];
}

const CELLS: Cell[] = [
  {
    name: "single day, range after",
    facts: "Open Monday 9 AM to 5 PM",
    pass: [`Monday: ${R1}`],
    flag: ["Monday: 8 AM – 8 PM", `Tuesday: ${R1}`],
  },
  {
    name: "single day, colon-separated",
    facts: "Monday: 9 AM – 5 PM",
    pass: [`Monday: ${R1}`],
    flag: [`Monday: ${R2}`],
  },
  {
    name: "single day, range before with 'on'",
    facts: "Open 9 AM to 5 PM on Monday",
    pass: [`Monday: ${R1}`],
    flag: [`Tuesday: ${R1}`],
  },
  {
    name: "single day, range before bare",
    facts: "Open 9 AM to 5 PM Monday",
    pass: [`Monday: ${R1}`],
    flag: [`Tuesday: ${R1}`],
  },
  {
    name: "two days joined by 'and', one shared trailing range",
    facts: "Open Monday and Tuesday, 9 AM to 5 PM",
    pass: [`Monday: ${R1}`, `Tuesday: ${R1}`],
    flag: [`Wednesday: ${R1}`, "Monday: 8 AM – 8 PM"],
  },
  {
    name: "two days joined by comma, one shared trailing range",
    facts: "Open Monday, Tuesday, 9 AM to 5 PM",
    pass: [`Monday: ${R1}`, `Tuesday: ${R1}`],
    flag: [`Wednesday: ${R1}`],
  },
  {
    name: "two days joined by '&', one shared trailing range",
    facts: "Open Monday & Tuesday, 9 AM to 5 PM",
    pass: [`Monday: ${R1}`, `Tuesday: ${R1}`],
    flag: [`Wednesday: ${R1}`],
  },
  {
    name: "day list with colon, one shared trailing range",
    facts: "Open Monday and Tuesday: 9 AM to 5 PM",
    pass: [`Monday: ${R1}`, `Tuesday: ${R1}`],
    flag: [`Wednesday: ${R1}`],
  },
  {
    name: "separate ranges per day, 'and' separator",
    facts: "Open Monday 9 AM to 5 PM and Tuesday 10 AM to 2 PM",
    pass: [`Monday: ${R1}`, `Tuesday: ${R2}`],
    flag: [`Monday: ${R2}`, `Tuesday: ${R1}`],
  },
  {
    name: "separate ranges per day, comma separator",
    facts: "Open Monday 9 AM to 5 PM, Tuesday 10 AM to 2 PM",
    pass: [`Monday: ${R1}`, `Tuesday: ${R2}`],
    flag: [`Monday: ${R2}`, `Tuesday: ${R1}`],
  },
  {
    name: "separate ranges per day, semicolon separator",
    facts: "Open Monday 9 AM to 5 PM; Tuesday 10 AM to 2 PM",
    pass: [`Monday: ${R1}`, `Tuesday: ${R2}`],
    flag: [`Monday: ${R2}`, `Tuesday: ${R1}`],
  },
  {
    name: "separate ranges per day, period separator",
    facts: "Open Monday 9 AM to 5 PM. Tuesday 10 AM to 2 PM.",
    pass: [`Monday: ${R1}`, `Tuesday: ${R2}`],
    flag: [`Monday: ${R2}`, `Tuesday: ${R1}`],
  },
  {
    name: "claim 1 — separate ranges, ', and on' before the second day",
    facts: "Open Monday 9 AM to 5 PM, and on Tuesday: 10 AM to 2 PM",
    pass: [`Monday: ${R1}`, `Tuesday: ${R2}`],
    flag: [`Monday: ${R2}`, `Tuesday: ${R1}`],
  },
  {
    name: "range-first pairs with 'on' (round-6 shape)",
    facts: "Open 9 AM to 5 PM on Monday and 10 AM to 2 PM on Tuesday",
    pass: [`Monday: ${R1}`, `Tuesday: ${R2}`],
    flag: [`Monday: ${R2}`, `Tuesday: ${R1}`],
  },
  {
    name: "claim 2 — range-first pair, comma, colon before the second range",
    facts: "9 AM to 5 PM on Monday, Tuesday: 10 AM to 2 PM",
    pass: [`Monday: ${R1}`, `Tuesday: ${R2}`],
    flag: [`Monday: ${R2}`, `Tuesday: ${R1}`],
  },
  {
    name: "range-first pairs, bare (no 'on')",
    facts: "9 AM to 5 PM Monday, 10 AM to 2 PM Tuesday",
    pass: [`Monday: ${R1}`, `Tuesday: ${R2}`],
    flag: [`Monday: ${R2}`, `Tuesday: ${R1}`],
  },
  {
    name: "range-first, one range shared by an 'and' day list",
    facts: "Open 9 AM to 5 PM on Monday and Tuesday",
    pass: [`Monday: ${R1}`, `Tuesday: ${R1}`],
    flag: [`Wednesday: ${R1}`],
  },
  {
    name: "range-first, one range shared by a comma day list",
    facts: "Open 9 AM to 5 PM on Monday, Wednesday and Friday",
    pass: [`Monday: ${R1}`, `Wednesday: ${R1}`, `Friday: ${R1}`],
    flag: [`Tuesday: ${R1}`],
  },
  {
    name: "three-day comma list without Oxford 'and', shared range",
    facts: "Monday, Wednesday and Friday, 9 AM to 5 PM",
    pass: [`Monday: ${R1}`, `Wednesday: ${R1}`, `Friday: ${R1}`],
    flag: [`Tuesday: ${R1}`],
  },
  {
    name: "three-day comma list with Oxford 'and', shared range",
    facts: "Monday, Wednesday, and Friday, 9 AM to 5 PM",
    pass: [`Monday: ${R1}`, `Wednesday: ${R1}`, `Friday: ${R1}`],
    flag: [`Tuesday: ${R1}`],
  },
  {
    name: "three-day 'and' list, shared range",
    facts: "Monday and Wednesday and Friday, 9 AM to 5 PM",
    pass: [`Monday: ${R1}`, `Wednesday: ${R1}`, `Friday: ${R1}`],
    flag: [`Tuesday: ${R1}`],
  },
  {
    name: "day range with 'through', shared range",
    facts: "Monday through Friday, 9 AM to 5 PM",
    pass: [`Monday: ${R1}`, `Wednesday: ${R1}`, `Friday: ${R1}`],
    flag: [`Saturday: ${R1}`, `Sunday: ${R1}`],
  },
  {
    name: "day range with 'to', shared range",
    facts: "Monday to Friday, 9 AM to 5 PM",
    pass: [`Wednesday: ${R1}`],
    flag: [`Saturday: ${R1}`],
  },
  {
    name: "day range with a dash, shared range",
    facts: "Monday – Friday, 9 AM to 5 PM",
    pass: [`Wednesday: ${R1}`],
    flag: [`Sunday: ${R1}`],
  },
  {
    name: "a day range mixed with a single day, shared range",
    facts: "Monday through Wednesday and Friday, 9 AM to 5 PM",
    pass: [`Monday: ${R1}`, `Tuesday: ${R1}`, `Wednesday: ${R1}`, `Friday: ${R1}`],
    flag: [`Thursday: ${R1}`, `Saturday: ${R1}`],
  },
  {
    name: "a day range and a single day with separate ranges",
    facts: "Monday through Wednesday 9 AM to 5 PM and Friday 10 AM to 2 PM",
    pass: [`Monday: ${R1}`, `Wednesday: ${R1}`, `Friday: ${R2}`],
    flag: [`Friday: ${R1}`, `Wednesday: ${R2}`],
  },
  {
    name: "split hours for one day (colon, comma between ranges)",
    facts: "Monday: 9 AM to 1 PM, 2 PM to 5 PM",
    pass: ["Monday: 9 AM – 1 PM", "Monday: 2 PM – 5 PM"],
    flag: [`Monday: ${R2}`],
  },
  {
    name: "split hours for one day, range-first",
    facts: "9 AM to 1 PM, 2 PM to 5 PM on Monday",
    pass: ["Monday: 9 AM – 1 PM", "Monday: 2 PM – 5 PM"],
    flag: ["Tuesday: 9 AM – 1 PM"],
  },
  {
    name: "split hours for one day, separate hours for another",
    facts: "Monday: 9 AM to 1 PM, 2 PM to 5 PM; Tuesday: 10 AM to 2 PM",
    pass: ["Monday: 9 AM – 1 PM", "Monday: 2 PM – 5 PM", `Tuesday: ${R2}`],
    flag: ["Tuesday: 9 AM – 1 PM", `Monday: ${R2}`],
  },
  {
    name: "combination: shared range for a pair, separate range for a third day",
    facts: "Open Monday and Wednesday, 9 AM to 5 PM; Tuesday 10 AM to 2 PM",
    pass: [`Monday: ${R1}`, `Wednesday: ${R1}`, `Tuesday: ${R2}`],
    flag: [`Tuesday: ${R1}`, `Monday: ${R2}`],
  },
  {
    name: "combination: range-first shared pair, colon range for a third day",
    facts: "Open 9 AM to 5 PM on Monday and Tuesday; Wednesday: 10 AM to 2 PM",
    pass: [`Monday: ${R1}`, `Tuesday: ${R1}`, `Wednesday: ${R2}`],
    flag: [`Wednesday: ${R1}`, `Monday: ${R2}`],
  },
  {
    name: "three separate units, mixed separators",
    facts: "Monday 9 AM to 5 PM, Wednesday 10 AM to 2 PM and Friday 11 AM to 3 PM",
    pass: [`Monday: ${R1}`, `Wednesday: ${R2}`, "Friday: 11 AM – 3 PM"],
    flag: [`Wednesday: ${R1}`, `Friday: ${R2}`, "Monday: 11 AM – 3 PM"],
  },
  {
    name: "range before a day range",
    facts: "9 AM to 5 PM Monday through Friday",
    pass: [`Wednesday: ${R1}`],
    flag: [`Saturday: ${R1}`],
  },
  {
    name: "shorthand facts, full-form claims",
    facts: "Open Monday and Tuesday 9-5",
    pass: [`Monday: ${R1}`, `Tuesday: ${R1}`],
    flag: [`Wednesday: ${R1}`],
  },
  {
    name: "full-form facts, shorthand claim",
    facts: "Open Monday 9 AM to 5 PM",
    pass: ["Monday: 9-5"],
    flag: ["Tuesday: 9-5"],
  },
  {
    name: "meridiem on the close endpoint only",
    facts: "Open Monday 9 AM – 5",
    pass: [`Monday: ${R1}`],
    flag: [`Monday: ${R2}`],
  },
  {
    name: "meridiem on the open endpoint only (shorthand range)",
    facts: "Open Tuesday 9–5 PM",
    pass: [`Tuesday: ${R1}`],
    flag: [`Tuesday: ${R2}`],
  },
  {
    name: "24-hour facts, meridiem claims",
    facts: "Open Monday and Tuesday 09:00–17:00",
    pass: [`Monday: ${R1}`, `Tuesday: ${R1}`],
    flag: [`Wednesday: ${R1}`],
  },
  {
    name: "explicit noon via 24-hour range (round-4 pin)",
    facts: "Open Monday 12:00–14:00",
    pass: ["Monday: 12 PM – 2 PM"],
    flag: ["Monday: 12 AM – 2 PM"],
  },
  {
    name: "explicit midnight, meridiem form",
    facts: "Open Friday 12 AM to 6 AM",
    pass: ["Friday: 12 AM – 6 AM"],
    flag: ["Friday: 12 PM – 6 AM"],
  },
  {
    name: "explicit midnight, 24-hour form",
    facts: "Open Saturday 00:00–06:00",
    pass: ["Saturday: 12 AM – 6 AM"],
    flag: ["Saturday: 12 PM – 6 AM"],
  },
  {
    name: "round-5 facts: noon range and morning range on different days",
    facts: "Monday 12:00–14:00. Tuesday 09:00–11:00.",
    pass: ["Monday: 12 PM – 2 PM", "Tuesday: 9 AM – 11 AM"],
    flag: ["Tuesday: 12 PM – 2 PM", "Monday: 9 AM – 11 AM"],
  },
  {
    name: "day-range claim shape against day-range facts",
    facts: "Monday through Friday, 9 AM to 5 PM",
    pass: [`Monday – Friday: ${R1}`],
    flag: [`Saturday – Sunday: ${R1}`],
  },
];

describe("round-7 phrasing matrix — class 11 day/range attribution", () => {
  for (const cell of CELLS) {
    describe(cell.name, () => {
      for (const claim of cell.pass) {
        it(`passes: ${claim}`, () => {
          expect(flagged(row(claim), cell.facts)).toBe(false);
        });
      }
      for (const claim of cell.flag) {
        it(`flags: ${claim}`, () => {
          expect(flagged(row(claim), cell.facts)).toBe(true);
        });
      }
    });
  }
});

describe("round-7 documented behavior — pinned, out of scope for this fix", () => {
  it("bare-12 family: 'Monday 12-5' is stored as midnight–5 AM (fix queued separately)", () => {
    const facts = "Open Monday 12-5";
    expect(flagged(row("Monday: 12 AM – 5 AM"), facts)).toBe(false);
    expect(flagged(row("Monday: 12 PM – 5 PM"), facts)).toBe(true);
  });

  it("abbreviated weekday names in facts are not accepted by the guard grammar", () => {
    // weekdayMentionsFrom matches full weekday names only, so a
    // facts string written with abbreviations attributes nothing
    // and any hours claim fails the trace. Recorded per Larry's
    // matrix instruction (record either way); the composer
    // grammar does accept abbreviations.
    const facts = "Open Mon–Fri, 9 AM to 5 PM";
    expect(flagged(row(`Monday: ${R1}`), facts)).toBe(true);
  });
});
