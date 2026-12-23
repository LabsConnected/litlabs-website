import { describe, it, expect } from "vitest";
import { repairSitePlan, parseBriefHours } from "./site-compose";
import { getPack } from "./topic-packs";

/**
 * PR #1362 Greptile round 8 (2026-12-22) — the composer half of
 * the round-7 re-review claims PRRT_kwDOSpoYD87H2ebe,
 * PRRT_kwDOSpoYD87H2ebx and PRRT_kwDOSpoYD87H2eb7. All three
 * REAL on the round-7 code (probe: triage-1362-round7b):
 *  - Claim 1: "Open Monday from 9 AM to 5 PM." — "from" was
 *    not an accepted day→range connector, the range went
 *    unclaimed, and the day-less fallback credited all seven
 *    days, so repair kept an unsupported Saturday row.
 *  - Claim 2: "Monday: 9 AM to 1 PM, 2 PM to 5 PM. Closed
 *    Tuesday." — the afternoon range forward-claimed Tuesday
 *    across the sentence boundary; repair dropped Monday's
 *    afternoon row and kept Tuesday's despite the closure.
 *  - Claim 3: "Open weekdays 9 AM to 5 PM; closed weekends."
 *    — the collective scan absorbed "weekends" from the
 *    closure clause into the opening span, crediting all
 *    seven days; a Saturday row survived repair.
 * The round-8 rule (see parseBriefHours): "from" is a
 * day→range connector; a forward claim cannot cross a
 * sentence boundary or a closure clause (an unclaimed
 * continuation still joins the preceding claim — split
 * hours); a closure clause subtracts its days from the days
 * a range received from a collective word or the day-less
 * fallback — never from days the range claimed by name. The
 * guard half lives in fabrication-guard-round8.test.ts.
 */

const PACK = getPack("pets-animals")!;

const planWithHours = (items: unknown[]) => ({
  title: "Lakeside Paws",
  hero: { heading: "Dog grooming in Spring Lake" },
  sections: [{ kind: "hours", heading: "Hours", items }],
});
const hoursItems = (plan: Record<string, unknown>) =>
  (plan.sections as Array<Record<string, unknown>>).find((s) => s.kind === "hours")!.items;

const PREFIX = "Build a website for my dog grooming business in Spring Lake. ";
const BY_APPOINTMENT = [
  { day: "Visit", hours: "By appointment — book online for current hours" },
];

describe("round-8 composer — the three re-review claims", () => {
  it("claim 1 parse: 'Open Monday from 9 AM to 5 PM.' credits Monday only", () => {
    const { byDay } = parseBriefHours(`${PREFIX}Open Monday from 9 AM to 5 PM.`);
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(5)).toBeUndefined();
    expect(byDay.size).toBe(1);
  });

  it("claim 1 repair: a Saturday row against Monday-only 'from' facts collapses", () => {
    const repaired = repairSitePlan(
      planWithHours([{ day: "Saturday", hours: "9 AM – 5 PM" }]),
      PACK,
      { userBrief: `${PREFIX}Open Monday from 9 AM to 5 PM.` },
    );
    expect(hoursItems(repaired)).toEqual(BY_APPOINTMENT);
  });

  it("claim 2 parse: split Monday hours stay Monday's; Tuesday gets nothing", () => {
    const { byDay, closedDays } = parseBriefHours(
      `${PREFIX}Monday: 9 AM to 1 PM, 2 PM to 5 PM. Closed Tuesday.`,
    );
    expect(byDay.get(0)).toEqual(new Set(["540-780", "840-1020"]));
    expect(byDay.get(1)).toBeUndefined();
    expect(closedDays.has(1)).toBe(true);
  });

  it("claim 2 repair: Monday's rows kept, Tuesday's afternoon row dropped", () => {
    const repaired = repairSitePlan(
      planWithHours([
        { day: "Monday", hours: "9 AM – 1 PM" },
        { day: "Monday", hours: "2 PM – 5 PM" },
        { day: "Tuesday", hours: "2 PM – 5 PM" },
      ]),
      PACK,
      { userBrief: `${PREFIX}Monday: 9 AM to 1 PM, 2 PM to 5 PM. Closed Tuesday.` },
    );
    expect(hoursItems(repaired)).toEqual([
      { day: "Monday", hours: "9 AM – 1 PM" },
      { day: "Monday", hours: "2 PM – 5 PM" },
    ]);
  });

  it("claim 3 parse: 'weekdays …; closed weekends' credits Monday–Friday only", () => {
    const { byDay, closedDays } = parseBriefHours(
      `${PREFIX}Open weekdays 9 AM to 5 PM; closed weekends.`,
    );
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(4)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(5)).toBeUndefined();
    expect(byDay.get(6)).toBeUndefined();
    expect(closedDays.has(5)).toBe(true);
    expect(closedDays.has(6)).toBe(true);
  });

  it("claim 3 repair: a Saturday row against weekdays-only facts collapses", () => {
    const repaired = repairSitePlan(
      planWithHours([{ day: "Saturday", hours: "9 AM – 5 PM" }]),
      PACK,
      { userBrief: `${PREFIX}Open weekdays 9 AM to 5 PM; closed weekends.` },
    );
    expect(hoursItems(repaired)).toEqual(BY_APPOINTMENT);
  });
});

describe("round-8 composer — the 'from' connector", () => {
  it("'from' with a shorthand range credits the named day only", () => {
    const { byDay } = parseBriefHours(`${PREFIX}Open Monday from 9 to 5.`);
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.size).toBe(1);
  });

  it("a day list sharing a 'from' range credits the list only", () => {
    const { byDay } = parseBriefHours(
      `${PREFIX}Open Monday and Tuesday from 9 AM to 5 PM.`,
    );
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(1)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(2)).toBeUndefined();
  });

  it("a day range with a 'from' range expands across the range only", () => {
    const { byDay } = parseBriefHours(
      `${PREFIX}Monday through Friday from 9 AM to 5 PM.`,
    );
    expect(byDay.get(2)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(5)).toBeUndefined();
  });

  it("separate 'from' ranges attribute per day, with no cross-credit", () => {
    const { byDay } = parseBriefHours(
      `${PREFIX}Open Monday from 9 AM to 5 PM and Tuesday from 10 AM to 2 PM.`,
    );
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(1)).toEqual(new Set(["600-840"]));
  });
});

describe("round-8 composer — sentence boundaries and closure sentences", () => {
  it("split hours across a sentence boundary, no new day named, stay Monday's", () => {
    const { byDay } = parseBriefHours(
      `${PREFIX}Monday: 9 AM to 1 PM. 2 PM to 5 PM.`,
    );
    expect(byDay.get(0)).toEqual(new Set(["540-780", "840-1020"]));
    expect(byDay.get(1)).toBeUndefined();
  });

  it("a new day's sentence after split hours takes only its own range", () => {
    const { byDay } = parseBriefHours(
      `${PREFIX}Monday: 9 AM to 1 PM, 2 PM to 5 PM. Wednesday: 10 AM to 2 PM.`,
    );
    expect(byDay.get(0)).toEqual(new Set(["540-780", "840-1020"]));
    expect(byDay.get(2)).toEqual(new Set(["600-840"]));
  });

  it("'Open daily … Closed Sundays.' — the closure subtracts Sunday", () => {
    const { byDay, closedDays } = parseBriefHours(
      `${PREFIX}Open daily 9 AM to 5 PM. Closed Sundays.`,
    );
    expect(closedDays.has(6)).toBe(true);
    expect(byDay.get(5)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(6)).toBeUndefined();
  });

  it("repair: a Sunday row collapses and a Saturday row survives under 'daily … Closed Sundays.'", () => {
    const brief = `${PREFIX}Open daily 9 AM to 5 PM. Closed Sundays.`;
    const sun = repairSitePlan(
      planWithHours([{ day: "Sunday", hours: "9 AM – 5 PM" }]),
      PACK,
      { userBrief: brief },
    );
    expect(hoursItems(sun)).toEqual(BY_APPOINTMENT);
    const sat = repairSitePlan(
      planWithHours([{ day: "Saturday", hours: "9 AM – 5 PM" }]),
      PACK,
      { userBrief: brief },
    );
    expect(hoursItems(sat)).toEqual([{ day: "Saturday", hours: "9 AM – 5 PM" }]);
  });

  it("'We are closed Mondays.' records the closure and credits only the named day", () => {
    const { byDay, closedDays } = parseBriefHours(
      `${PREFIX}We are closed Mondays. Open Tuesday 9 AM to 5 PM.`,
    );
    expect(closedDays.has(0)).toBe(true);
    expect(byDay.get(1)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(0)).toBeUndefined();
  });
});

describe("round-8 composer — collectives, exceptions, subtraction", () => {
  it("'every day' credits all seven days", () => {
    const { byDay } = parseBriefHours(`${PREFIX}Open every day 9 AM to 5 PM.`);
    for (const d of [0, 1, 2, 3, 4, 5, 6]) {
      expect(byDay.get(d)).toEqual(new Set(["540-1020"]));
    }
  });

  it("'seven days' minus a named closure credits six days", () => {
    const { byDay, closedDays } = parseBriefHours(
      `${PREFIX}Open seven days 9 AM to 5 PM. Closed Sundays.`,
    );
    expect(closedDays.has(6)).toBe(true);
    expect(byDay.get(5)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(6)).toBeUndefined();
  });

  it("a per-day exception range stands beside the collective it excepts", () => {
    const { byDay } = parseBriefHours(
      `${PREFIX}Open weekdays 9 AM to 5 PM; Saturday 10 AM to 2 PM.`,
    );
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(5)).toEqual(new Set(["600-840"]));
  });

  it("'weekdays' minus a named closure sentence loses only that day", () => {
    const { byDay, closedDays } = parseBriefHours(
      `${PREFIX}Open weekdays 9 AM to 5 PM. Closed Friday.`,
    );
    expect(closedDays.has(4)).toBe(true);
    expect(byDay.get(3)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(4)).toBeUndefined();
  });

  it("'weekends' minus its own closure clause keeps Saturday only", () => {
    const { byDay, closedDays } = parseBriefHours(
      `${PREFIX}Open weekends 10 AM to 2 PM; closed Sundays.`,
    );
    expect(closedDays.has(6)).toBe(true);
    expect(byDay.get(5)).toEqual(new Set(["600-840"]));
    expect(byDay.get(6)).toBeUndefined();
  });

  it("repair: a Friday row collapses under 'weekdays … Closed Friday.', a Thursday row survives", () => {
    const brief = `${PREFIX}Open weekdays 9 AM to 5 PM. Closed Friday.`;
    const fri = repairSitePlan(
      planWithHours([{ day: "Friday", hours: "9 AM – 5 PM" }]),
      PACK,
      { userBrief: brief },
    );
    expect(hoursItems(fri)).toEqual(BY_APPOINTMENT);
    const thu = repairSitePlan(
      planWithHours([{ day: "Thursday", hours: "9 AM – 5 PM" }]),
      PACK,
      { userBrief: brief },
    );
    expect(hoursItems(thu)).toEqual([{ day: "Thursday", hours: "9 AM – 5 PM" }]);
  });
});
