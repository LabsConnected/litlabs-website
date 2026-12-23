import { describe, expect, it } from "vitest";
import { validateNoFabricatedContent } from "./publish/fabrication-guard";
import { parseBriefHours } from "./litt-intelligence/site-compose";
import { parseBusinessHours, scheduleTimesFor } from "./business-hours";

/**
 * PR #1362 architectural rebuild — the comprehensive combination
 * sweep Larry's spec requires BEFORE any further review: the
 * phrasing space is crossed mechanically (day forms × range
 * placements × unit separators × time formats × collectives ×
 * closures × exceptions × split shifts) instead of sampled by
 * hand-written matrices. Every variant carries the schedule it
 * INTENDS, written by hand per scenario family; the same facts
 * string is then read by BOTH consumers — the publish guard
 * (validateNoFabricatedContent) and the composer
 * (parseBriefHours) — and each must reproduce the intended
 * schedule exactly: every intended row passes / survives,
 * every other candidate range on every day is flagged /
 * dropped, and closed claims trace exactly for the closed
 * days. Claims are always written in canonical meridiem form,
 * so every variant also cross-checks format independence.
 */

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

interface RangeForms {
  minutes: readonly [number, number];
  /** Facts-side renderings, keyed by format name. */
  forms: Record<string, string>;
  /** Canonical claim rendering (always full meridiem). */
  claim: string;
}

const R1: RangeForms = {
  minutes: [540, 1020],
  forms: {
    full: "9 AM to 5 PM",
    dash: "9 AM – 5 PM",
    short: "9-5",
    h24: "09:00–17:00",
    singleMeridiem: "9–5 PM",
  },
  claim: "9 AM – 5 PM",
};
const R2: RangeForms = {
  minutes: [600, 840],
  forms: {
    full: "10 AM to 2 PM",
    dash: "10 AM – 2 PM",
    short: "10-2",
    h24: "10:00–14:00",
    singleMeridiem: "10–2 PM",
  },
  claim: "10 AM – 2 PM",
};
const R3: RangeForms = {
  minutes: [660, 780],
  forms: { full: "11 AM to 1 PM", dash: "11 AM – 1 PM", short: "11-1", h24: "11:00–13:00", singleMeridiem: "11–1 PM" },
  claim: "11 AM – 1 PM",
};
const R1A: RangeForms = {
  minutes: [540, 780],
  forms: { full: "9 AM to 1 PM", dash: "9 AM – 1 PM", short: "9-1", h24: "09:00–13:00", singleMeridiem: "9–1 PM" },
  claim: "9 AM – 1 PM",
};
const R2A: RangeForms = {
  minutes: [840, 1020],
  forms: { full: "2 PM to 5 PM", dash: "2 PM – 5 PM", short: "2-5", h24: "14:00–17:00", singleMeridiem: "2–5 PM" },
  claim: "2 PM – 5 PM",
};
const NOON: RangeForms = {
  minutes: [720, 840],
  forms: { full: "12 PM to 2 PM", dash: "12 PM – 2 PM", h24: "12:00–14:00" },
  claim: "12 PM – 2 PM",
};
const INVENTED: RangeForms = {
  minutes: [480, 1200],
  forms: { full: "8 AM to 8 PM" },
  claim: "8 AM – 8 PM",
};
const key = (r: RangeForms) => `${r.minutes[0]}-${r.minutes[1]}`;

type Intended = Map<number, RangeForms[]>;

interface Variant {
  name: string;
  facts: string;
  intended: Intended;
  closed: Set<number>;
  /** Guard-side intended schedule when it deliberately differs
   *  (the day-less fallback: composer-only by profile). */
  guardIntended?: Intended;
  candidates: RangeForms[];
}

const variants: Variant[] = [];
const add = (v: Variant) => variants.push(v);
const intend = (entries: Array<[number, RangeForms[]]>): Intended => new Map(entries);
const everyDay = (r: RangeForms): Intended => intend(DAYS.map((_, d) => [d, [r]] as [number, RangeForms[]]));

// ─── A. One named day, one range ──────────────────────────────
{
  const day = 0; // Monday
  const renderers: Array<[string, (f: string) => string]> = [
    ["day-first", (f) => `Open Monday ${f}`],
    ["day-first-from", (f) => `Open Monday from ${f}`],
    ["colon label", (f) => `Monday: ${f}`],
    ["range-first-on", (f) => `Open ${f} on Monday`],
    ["range-first-bare", (f) => `Open ${f} Monday`],
  ];
  for (const [rName, render] of renderers) {
    for (const [fName, form] of Object.entries(R1.forms)) {
      add({
        name: `A single day / ${rName} / ${fName}`,
        facts: render(form),
        intended: intend([[day, [R1]]]),
        closed: new Set(),
        candidates: [R1, R2, INVENTED],
      });
    }
  }
}

// ─── B. Two named days, separate ranges ───────────────────────
{
  const seps: Array<[string, string]> = [
    ["comma", ", "],
    ["and", " and "],
    ["semicolon", "; "],
    ["period", ". "],
  ];
  const formats = ["full", "short", "h24"];
  for (const [sepName, sep] of seps) {
    for (const fmt of formats) {
      add({
        name: `B two days day-first / ${sepName} / ${fmt}`,
        facts: `Open Monday ${R1.forms[fmt]}${sep}Tuesday ${R2.forms[fmt]}`,
        intended: intend([[0, [R1]], [1, [R2]]]),
        closed: new Set(),
        candidates: [R1, R2, INVENTED],
      });
      add({
        name: `B two days range-first / ${sepName} / ${fmt}`,
        facts: `Open ${R1.forms[fmt]} on Monday${sep}${R2.forms[fmt]} on Tuesday`,
        intended: intend([[0, [R1]], [1, [R2]]]),
        closed: new Set(),
        candidates: [R1, R2, INVENTED],
      });
    }
  }
  // The round-7 claim shapes, in every format R1/R2 share.
  for (const fmt of ["full", "short", "h24"]) {
    add({
      name: `B round-7 claim 1 shape / ${fmt}`,
      facts: `Open Monday ${R1.forms[fmt]}, and on Tuesday: ${R2.forms[fmt]}`,
      intended: intend([[0, [R1]], [1, [R2]]]),
      closed: new Set(),
      candidates: [R1, R2, INVENTED],
    });
    add({
      name: `B round-7 claim 2 shape / ${fmt}`,
      facts: `${R1.forms[fmt]} on Monday, Tuesday: ${R2.forms[fmt]}`,
      intended: intend([[0, [R1]], [1, [R2]]]),
      closed: new Set(),
      candidates: [R1, R2, INVENTED],
    });
    add({
      name: `B round-7 bare range-first pairs / ${fmt}`,
      facts: `${R1.forms[fmt]} Monday, ${R2.forms[fmt]} Tuesday`,
      intended: intend([[0, [R1]], [1, [R2]]]),
      closed: new Set(),
      candidates: [R1, R2, INVENTED],
    });
  }
}

// ─── C. Day lists and day ranges sharing one range ────────────
{
  const lists: Array<[string, string, number[]]> = [
    ["and pair", "Monday and Tuesday", [0, 1]],
    ["comma pair", "Monday, Tuesday", [0, 1]],
    ["ampersand pair", "Monday & Tuesday", [0, 1]],
    ["comma triple", "Monday, Wednesday and Friday", [0, 2, 4]],
    ["oxford triple", "Monday, Wednesday, and Friday", [0, 2, 4]],
    ["and triple", "Monday and Wednesday and Friday", [0, 2, 4]],
    ["range through", "Monday through Friday", [0, 1, 2, 3, 4]],
    ["range to", "Monday to Friday", [0, 1, 2, 3, 4]],
    ["range dash", "Monday – Friday", [0, 1, 2, 3, 4]],
    ["range + single", "Monday through Wednesday and Friday", [0, 1, 2, 4]],
  ];
  for (const [lName, label, ds] of lists) {
    for (const fmt of ["full", "h24"]) {
      add({
        name: `C shared range trailing / ${lName} / ${fmt}`,
        facts: `Open ${label}, ${R1.forms[fmt]}`,
        intended: intend(ds.map((d) => [d, [R1]] as [number, RangeForms[]])),
        closed: new Set(),
        candidates: [R1, R2, INVENTED],
      });
      add({
        name: `C shared range leading / ${lName} / ${fmt}`,
        facts: `Open ${R1.forms[fmt]} on ${label}`,
        intended: intend(ds.map((d) => [d, [R1]] as [number, RangeForms[]])),
        closed: new Set(),
        candidates: [R1, R2, INVENTED],
      });
    }
    add({
      name: `C shared range from / ${lName}`,
      facts: `Open ${label} from ${R1.forms.full}`,
      intended: intend(ds.map((d) => [d, [R1]] as [number, RangeForms[]])),
      closed: new Set(),
      candidates: [R1, R2, INVENTED],
    });
  }
}

// ─── D. Split shifts ──────────────────────────────────────────
// (No bare-shorthand split variant: the shared grammar's
// AM-first resolution — rounds 3–4, preserved — reads a bare
// "2-5" standing alone as 2 AM–5 AM, so a shorthand split
// continuation is written in the meridiem-carrying form.)
{
  for (const fmt of ["full", "singleMeridiem", "h24"]) {
    add({
      name: `D split one day, comma / ${fmt}`,
      facts: `Monday: ${R1A.forms[fmt]}, ${R2A.forms[fmt]}`,
      intended: intend([[0, [R1A, R2A]]]),
      closed: new Set(),
      candidates: [R1A, R2A, R1, INVENTED],
    });
    add({
      name: `D split one day, range-first / ${fmt}`,
      facts: `${R1A.forms[fmt]}, ${R2A.forms[fmt]} on Monday`,
      intended: intend([[0, [R1A, R2A]]]),
      closed: new Set(),
      candidates: [R1A, R2A, R1, INVENTED],
    });
  }
  add({
    name: "D split across a sentence boundary",
    facts: "Monday: 9 AM to 1 PM. 2 PM to 5 PM.",
    intended: intend([[0, [R1A, R2A]]]),
    closed: new Set(),
    candidates: [R1A, R2A, R1, INVENTED],
  });
  add({
    name: "D split under a collective (round-9 claim 4)",
    facts: "Open weekdays 9 AM to 1 PM, 2 PM to 5 PM",
    intended: intend([0, 1, 2, 3, 4].map((d) => [d, [R1A, R2A]] as [number, RangeForms[]])),
    closed: new Set(),
    candidates: [R1A, R2A, R1, INVENTED],
  });
  add({
    name: "D split under a collective, second unit separate",
    facts: "Open weekdays 9 AM to 1 PM, 2 PM to 5 PM; Saturday 10 AM to 2 PM",
    intended: intend([
      ...[0, 1, 2, 3, 4].map((d) => [d, [R1A, R2A]] as [number, RangeForms[]]),
      [5, [R2]],
    ]),
    closed: new Set(),
    candidates: [R1A, R2A, R2, INVENTED],
  });
  add({
    name: "D split for one day, single range for another",
    facts: "Monday: 9 AM to 1 PM, 2 PM to 5 PM; Tuesday: 10 AM to 2 PM",
    intended: intend([[0, [R1A, R2A]], [1, [R2]]]),
    closed: new Set(),
    candidates: [R1A, R2A, R2, INVENTED],
  });
}

// ─── E. Collectives alone ─────────────────────────────────────
{
  const collectives: Array<[string, string, number[]]> = [
    ["weekdays", "weekdays", [0, 1, 2, 3, 4]],
    ["weekends", "weekends", [5, 6]],
    ["daily", "daily", [0, 1, 2, 3, 4, 5, 6]],
    ["every day", "every day", [0, 1, 2, 3, 4, 5, 6]],
    ["seven days", "seven days", [0, 1, 2, 3, 4, 5, 6]],
  ];
  for (const [cName, word, ds] of collectives) {
    for (const fmt of ["full", "h24"]) {
      add({
        name: `E collective trailing / ${cName} / ${fmt}`,
        facts: `Open ${word} ${R1.forms[fmt]}`,
        intended: intend(ds.map((d) => [d, [R1]] as [number, RangeForms[]])),
        closed: new Set(),
        candidates: [R1, R2, INVENTED],
      });
    }
  }
  add({
    name: "E collective after the range (seven days a week)",
    facts: "Open 9 AM to 5 PM, seven days a week",
    intended: everyDay(R1),
    closed: new Set(),
    candidates: [R1, R2, INVENTED],
  });
  add({
    name: "E two collectives, one statement (round-9 claim 1)",
    facts: "Open weekdays 9 AM to 5 PM, weekends 10 AM to 2 PM",
    intended: intend([
      ...[0, 1, 2, 3, 4].map((d) => [d, [R1]] as [number, RangeForms[]]),
      [5, [R2]],
      [6, [R2]],
    ]),
    closed: new Set(),
    candidates: [R1, R2, INVENTED],
  });
  add({
    name: "E two collectives, semicolon",
    facts: "Open weekdays 9 AM to 5 PM; weekends 10 AM to 2 PM",
    intended: intend([
      ...[0, 1, 2, 3, 4].map((d) => [d, [R1]] as [number, RangeForms[]]),
      [5, [R2]],
      [6, [R2]],
    ]),
    closed: new Set(),
    candidates: [R1, R2, INVENTED],
  });
}

// ─── F. Collectives with closures ─────────────────────────────
{
  add({
    name: "F weekdays minus closed weekends",
    facts: "Open weekdays 9 AM to 5 PM; closed weekends",
    intended: intend([0, 1, 2, 3, 4].map((d) => [d, [R1]] as [number, RangeForms[]])),
    closed: new Set([5, 6]),
    candidates: [R1, R2, INVENTED],
  });
  add({
    name: "F daily minus a closed day sentence",
    facts: "Open daily 9 AM to 5 PM. Closed Sundays.",
    intended: intend([0, 1, 2, 3, 4, 5].map((d) => [d, [R1]] as [number, RangeForms[]])),
    closed: new Set([6]),
    candidates: [R1, R2, INVENTED],
  });
  add({
    name: "F weekdays minus a named closure sentence",
    facts: "Open weekdays 9 AM to 5 PM. Closed Friday.",
    intended: intend([0, 1, 2, 3].map((d) => [d, [R1]] as [number, RangeForms[]])),
    closed: new Set([4]),
    candidates: [R1, R2, INVENTED],
  });
  add({
    name: "F weekends minus its own Sunday closure",
    facts: "Open weekends 10 AM to 2 PM; closed Sundays",
    intended: intend([[5, [R2]]]),
    closed: new Set([6]),
    candidates: [R1, R2, INVENTED],
  });
  add({
    name: "F closure sentence before the hours sentence",
    facts: "Closed Tuesday. Open Monday 9 AM to 5 PM.",
    intended: intend([[0, [R1]]]),
    closed: new Set([1]),
    candidates: [R1, R2, INVENTED],
  });
  add({
    name: "F split hours, then a closure sentence (round-8 claim 5)",
    facts: "Monday: 9 AM to 1 PM, 2 PM to 5 PM. Tuesday is closed.",
    intended: intend([[0, [R1A, R2A]]]),
    closed: new Set([1]),
    candidates: [R1A, R2A, R1, INVENTED],
  });
}

// ─── G. Exceptions ────────────────────────────────────────────
{
  add({
    name: "G daily except a named day with its own range (round-9 claim 3a)",
    facts: "Open daily 9 AM to 5 PM except Saturday 10 AM to 2 PM.",
    intended: intend([
      ...[0, 1, 2, 3, 4, 6].map((d) => [d, [R1]] as [number, RangeForms[]]),
      [5, [R2]],
    ]),
    closed: new Set(),
    candidates: [R1, R2, INVENTED],
  });
  add({
    name: "G weekends with a named exception, no 'except' (round-9 claim 3b)",
    facts: "Open weekends 10 AM to 2 PM; Sunday 11 AM to 1 PM.",
    intended: intend([[5, [R2]], [6, [R3]]]),
    closed: new Set(),
    candidates: [R1, R2, R3, INVENTED],
  });
  add({
    name: "G collective with a per-day exception range (semicolon)",
    facts: "Open weekdays 9 AM to 5 PM; Saturday 10 AM to 2 PM",
    intended: intend([
      ...[0, 1, 2, 3, 4].map((d) => [d, [R1]] as [number, RangeForms[]]),
      [5, [R2]],
    ]),
    closed: new Set(),
    candidates: [R1, R2, INVENTED],
  });
  add({
    name: "G daily except a collective, no replacement range",
    facts: "Open daily 9 AM to 5 PM except weekends.",
    intended: intend([0, 1, 2, 3, 4].map((d) => [d, [R1]] as [number, RangeForms[]])),
    closed: new Set(),
    candidates: [R1, R2, INVENTED],
  });
  add({
    name: "G daily except a named day, no replacement range",
    facts: "Open daily 9 AM to 5 PM except Saturday.",
    intended: intend([0, 1, 2, 3, 4, 6].map((d) => [d, [R1]] as [number, RangeForms[]])),
    closed: new Set(),
    candidates: [R1, R2, INVENTED],
  });
}

// ─── H. Closures in their common forms ────────────────────────
{
  const closureForms: Array<[string, string, number[]]> = [
    ["closed-first single", "Closed Monday.", [0]],
    ["day-first single", "Monday is closed.", [0]],
    ["closed on plural", "Closed on Tuesdays.", [1]],
    ["first person", "We are closed Mondays.", [0]],
    ["closure range (round-9 claim 2)", "Closed Monday through Wednesday.", [0, 1, 2]],
    ["closure list", "Mondays and Tuesdays are closed.", [0, 1]],
    ["closed-first list", "Closed Monday and Tuesday.", [0, 1]],
    ["collective closure", "Closed weekends.", [5, 6]],
  ];
  for (const [cName, clause, ds] of closureForms) {
    add({
      name: `H closure / ${cName}`,
      facts: `${clause} Open Thursday 9 AM to 5 PM.`,
      intended: intend([[3, [R1]]]),
      closed: new Set(ds),
      candidates: [R1, R2, INVENTED],
    });
  }
}

// ─── I. Noon and midnight forms ───────────────────────────────
{
  add({
    name: "I noon range in 24-hour form (round-4 pin)",
    facts: "Open Monday 12:00–14:00",
    intended: intend([[0, [NOON]]]),
    closed: new Set(),
    candidates: [NOON, R2, INVENTED],
  });
  add({
    name: "I noon range in meridiem form",
    facts: "Open Monday 12 PM to 2 PM",
    intended: intend([[0, [NOON]]]),
    closed: new Set(),
    candidates: [NOON, R2, INVENTED],
  });
  add({
    name: "I midnight range, meridiem form",
    facts: "Open Friday 12 AM to 6 AM",
    intended: intend([[4, [{ minutes: [0, 360], forms: { full: "12 AM to 6 AM" }, claim: "12 AM – 6 AM" }]]]),
    closed: new Set(),
    candidates: [R1, INVENTED],
  });
  add({
    name: "I two days, noon and morning ranges (round-5 facts)",
    facts: "Monday 12:00–14:00. Tuesday 09:00–11:00.",
    intended: intend([
      [0, [NOON]],
      [1, [{ minutes: [540, 660], forms: { full: "9 AM to 11 AM" }, claim: "9 AM – 11 AM" }]],
    ]),
    closed: new Set(),
    candidates: [NOON, R2, INVENTED],
  });
}

// ─── J. The day-less statement (profiles deliberately differ) ─
{
  add({
    name: "J day-less range: composer credits all seven, guard credits none",
    facts: "Open 9 AM to 5 PM.",
    intended: everyDay(R1),
    guardIntended: new Map(),
    closed: new Set(),
    candidates: [R1, R2, INVENTED],
  });
}

// ─── The checks ───────────────────────────────────────────────

const flagged = (page: string, facts: string) =>
  validateNoFabricatedContent({
    files: [{ path: "index.html", content: `<p>${page}</p>` }],
    providedFacts: facts,
  })
    .violations.map((v) => v.section)
    .includes("Opening hours");

describe("business-hours combination sweep — both consumers, one intended schedule", () => {
  it("the sweep is as large as the spec requires", () => {
    expect(variants.length).toBeGreaterThanOrEqual(150);
  });

  for (const v of variants) {
    describe(v.name, () => {
      it("composer: parseBriefHours reproduces the intended schedule", () => {
        const { byDay, closedDays } = parseBriefHours(`Dog grooming in Spring Lake. ${v.facts}`);
        for (let d = 0; d < 7; d++) {
          const want = new Set((v.intended.get(d) ?? []).map(key));
          expect(byDay.get(d) ?? new Set(), `${DAYS[d]} ranges`).toEqual(want);
        }
        expect(closedDays, "closed days").toEqual(v.closed);
      });

      it("parser: both profiles agree on the named schedule", () => {
        const guard = parseBusinessHours(v.facts, {
          abbreviatedWeekdays: false,
          daylessRangeAppliesToAllDays: false,
        });
        const intended = v.guardIntended ?? v.intended;
        for (let d = 0; d < 7; d++) {
          const want = new Set<number>();
          for (const r of intended.get(d) ?? []) {
            want.add(r.minutes[0]);
            want.add(r.minutes[1]);
          }
          expect(scheduleTimesFor(guard, d), `${DAYS[d]} times`).toEqual(want);
        }
        expect(guard.closedDays).toEqual(v.closed);
      });

      it("guard: every day's intended rows pass, everything else flags", () => {
        const intended = v.guardIntended ?? v.intended;
        for (let d = 0; d < 7; d++) {
          const dayRanges = intended.get(d) ?? [];
          // The guard's trace is an EXACT-RANGE test (PR #1362
          // follow-up, Fix 1, Larry order 2026-12-22 — this
          // expectation SUPERSEDES the endpoint-set semantics
          // the sweep originally encoded): a claim traces only
          // when one of the day's intended ranges has exactly
          // the claim's open and close. For a day with one range
          // that is the stated range itself; for a split shift
          // the "stitched" claim spanning the break (9 AM –
          // 5 PM over 9–1 + 2–5) now FLAGS, because the
          // business never stated those continuous hours.
          for (const cand of v.candidates) {
            const shouldPass = dayRanges.some(
              (r) => r.minutes[0] === cand.minutes[0] && r.minutes[1] === cand.minutes[1],
            );
            expect(
              flagged(`${DAYS[d]}: ${cand.claim}`, v.facts),
              `${DAYS[d]}: ${cand.claim} against "${v.facts}"`,
            ).toBe(!shouldPass);
          }
          expect(
            flagged(`${DAYS[d]}: Closed`, v.facts),
            `${DAYS[d]}: Closed against "${v.facts}"`,
          ).toBe(!v.closed.has(d));
        }
      });
    });
  }
});
