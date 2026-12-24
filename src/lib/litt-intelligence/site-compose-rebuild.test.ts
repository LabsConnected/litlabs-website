import { describe, it, expect } from "vitest";
import { repairSitePlan, parseBriefHours } from "./site-compose";
import { getPack } from "./topic-packs";

/**
 * PR #1362 architectural rebuild (2026-12-22) — the composer
 * halves of the round-8 re-review's four claims (probe:
 * triage-1362-round8b). parseBriefHours is now a projection of
 * the shared parser (src/lib/business-hours.ts), so the
 * composer and the publish guard read the same normalized
 * schedule from the same text. The guard halves live in
 * fabrication-guard-rebuild.test.ts.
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

describe("rebuild claim 1 — two collectives in one statement (composer)", () => {
  it("parse: each collective's days carry only its own range", () => {
    const { byDay } = parseBriefHours(
      `${PREFIX}Open weekdays 9 AM to 5 PM, weekends 10 AM to 2 PM`,
    );
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(4)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(5)).toEqual(new Set(["600-840"]));
    expect(byDay.get(6)).toEqual(new Set(["600-840"]));
    expect(byDay.size).toBe(7);
  });

  it("repair: a Saturday row carrying the weekday range collapses", () => {
    const repaired = repairSitePlan(
      planWithHours([{ day: "Saturday", hours: "9 AM – 5 PM" }]),
      PACK,
      { userBrief: `${PREFIX}Open weekdays 9 AM to 5 PM, weekends 10 AM to 2 PM` },
    );
    expect(hoursItems(repaired)).toEqual(BY_APPOINTMENT);
  });
});

describe("rebuild claim 2 — a closure range closes every day in it (composer)", () => {
  it("parse: 'Closed Monday through Wednesday' closes Monday, Tuesday and Wednesday", () => {
    const { byDay, closedDays } = parseBriefHours(
      `${PREFIX}Closed Monday through Wednesday. Open Thursday 9 AM to 5 PM.`,
    );
    expect(closedDays).toEqual(new Set([0, 1, 2]));
    expect(byDay.get(3)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(0)).toBeUndefined();
  });

  it("repair: a Tuesday 'Closed' row is kept, a Thursday 'Closed' row collapses", () => {
    const brief = `${PREFIX}Closed Monday through Wednesday.`;
    const tue = repairSitePlan(
      planWithHours([{ day: "Tuesday", hours: "Closed" }]),
      PACK,
      { userBrief: brief },
    );
    expect(hoursItems(tue)).toEqual([{ day: "Tuesday", hours: "Closed" }]);
    const thu = repairSitePlan(
      planWithHours([{ day: "Thursday", hours: "Closed" }]),
      PACK,
      { userBrief: brief },
    );
    expect(hoursItems(thu)).toEqual(BY_APPOINTMENT);
  });
});

describe("rebuild claim 3 — a per-day exception overrides the collective (composer)", () => {
  it("parse: 'daily ... except Saturday ...' leaves Saturday with only its own range", () => {
    const { byDay } = parseBriefHours(
      `${PREFIX}Open daily 9 AM to 5 PM except Saturday 10 AM to 2 PM.`,
    );
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(5)).toEqual(new Set(["600-840"]));
  });

  it("parse: 'weekends ...; Sunday ...' leaves Sunday with only its own range", () => {
    const { byDay } = parseBriefHours(
      `${PREFIX}Open weekends 10 AM to 2 PM; Sunday 11 AM to 1 PM.`,
    );
    expect(byDay.get(5)).toEqual(new Set(["600-840"]));
    expect(byDay.get(6)).toEqual(new Set(["660-780"]));
  });

  it("repair: a Saturday row carrying the daily range collapses, the exception row survives", () => {
    const brief = `${PREFIX}Open daily 9 AM to 5 PM except Saturday 10 AM to 2 PM.`;
    const sat = repairSitePlan(
      planWithHours([{ day: "Saturday", hours: "9 AM – 5 PM" }]),
      PACK,
      { userBrief: brief },
    );
    expect(hoursItems(sat)).toEqual(BY_APPOINTMENT);
    const satOwn = repairSitePlan(
      planWithHours([{ day: "Saturday", hours: "10 AM – 2 PM" }]),
      PACK,
      { userBrief: brief },
    );
    expect(hoursItems(satOwn)).toEqual([{ day: "Saturday", hours: "10 AM – 2 PM" }]);
  });
});

describe("rebuild claim 4 — split hours under a collective (composer)", () => {
  it("parse: the afternoon range belongs to weekdays only, not Saturday or Sunday", () => {
    const { byDay } = parseBriefHours(
      `${PREFIX}Open weekdays 9 AM to 1 PM, 2 PM to 5 PM`,
    );
    expect(byDay.get(0)).toEqual(new Set(["540-780", "840-1020"]));
    expect(byDay.get(4)).toEqual(new Set(["540-780", "840-1020"]));
    expect(byDay.get(5)).toBeUndefined();
    expect(byDay.get(6)).toBeUndefined();
  });

  it("repair: a Sunday afternoon row collapses, a Monday afternoon row survives", () => {
    const brief = `${PREFIX}Open weekdays 9 AM to 1 PM, 2 PM to 5 PM`;
    const sun = repairSitePlan(
      planWithHours([{ day: "Sunday", hours: "2 PM – 5 PM" }]),
      PACK,
      { userBrief: brief },
    );
    expect(hoursItems(sun)).toEqual(BY_APPOINTMENT);
    const mon = repairSitePlan(
      planWithHours([{ day: "Monday", hours: "2 PM – 5 PM" }]),
      PACK,
      { userBrief: brief },
    );
    expect(hoursItems(mon)).toEqual([{ day: "Monday", hours: "2 PM – 5 PM" }]);
  });
});

/**
 * PR #1362 round 14 (Larry order, 2026-12-23): coverage in the
 * composer. Rules, stated before the fix:
 *  R1 EVERY range in a plan hours row must trace to the brief,
 *     not only the first pair — a row carrying any unsupported
 *     range does not survive repair. Repair drops the row
 *     (the existing honest fallback: surviving rows stand, and
 *     if none survive the section collapses to by-appointment);
 *     it never trims a row's text to the supported ranges,
 *     because repair does not rewrite model row copy and a
 *     trimmed split shift would misstate the day.
 *  R2 A row is the whole rendered claim: days or times stated
 *     in either rendered field (day or hours) are checked, a
 *     mixed closed-plus-times row never survives, and an odd
 *     time count (an unpaired time) never traces.
 */
describe("round 14 claim 2 — every range in a plan row must trace (composer)", () => {
  const brief = `${PREFIX}Monday 9 AM to 1 PM`;
  it("a stitched row with an unsupported afternoon collapses to by-appointment", () => {
    const repaired = repairSitePlan(
      planWithHours([{ day: "Monday", hours: "9 AM – 1 PM, 2 PM – 5 PM" }]),
      PACK,
      { userBrief: brief },
    );
    expect(hoursItems(repaired)).toEqual(BY_APPOINTMENT);
  });
  it("an unsupported range first or middle also drops the row", () => {
    const first = repairSitePlan(
      planWithHours([{ day: "Monday", hours: "2 PM – 5 PM, 9 AM – 1 PM" }]),
      PACK,
      { userBrief: brief },
    );
    expect(hoursItems(first)).toEqual(BY_APPOINTMENT);
    const splitBrief = `${PREFIX}Monday: 9 AM to 1 PM, 2 PM to 5 PM`;
    const middle = repairSitePlan(
      planWithHours([{ day: "Monday", hours: "9 AM – 1 PM, 6 PM – 8 PM, 2 PM – 5 PM" }]),
      PACK,
      { userBrief: splitBrief },
    );
    expect(hoursItems(middle)).toEqual(BY_APPOINTMENT);
  });
  it("a fully supported split-shift row survives verbatim (preserved behaviour)", () => {
    const splitBrief = `${PREFIX}Monday: 9 AM to 1 PM, 2 PM to 5 PM`;
    const repaired = repairSitePlan(
      planWithHours([{ day: "Monday", hours: "9 AM – 1 PM, 2 PM – 5 PM" }]),
      PACK,
      { userBrief: splitBrief },
    );
    expect(hoursItems(repaired)).toEqual([
      { day: "Monday", hours: "9 AM – 1 PM, 2 PM – 5 PM" },
    ]);
  });
  it("other supported rows survive when a stitched row drops", () => {
    const twoDayBrief = `${PREFIX}Monday 9 AM to 1 PM. Tuesday 10 AM to 2 PM.`;
    const repaired = repairSitePlan(
      planWithHours([
        { day: "Monday", hours: "9 AM – 1 PM, 2 PM – 5 PM" },
        { day: "Tuesday", hours: "10 AM – 2 PM" },
      ]),
      PACK,
      { userBrief: twoDayBrief },
    );
    expect(hoursItems(repaired)).toEqual([{ day: "Tuesday", hours: "10 AM – 2 PM" }]);
  });
  it("an unpaired third time never traces", () => {
    const repaired = repairSitePlan(
      planWithHours([{ day: "Monday", hours: "9 AM – 1 PM, 2 PM" }]),
      PACK,
      { userBrief: brief },
    );
    expect(hoursItems(repaired)).toEqual(BY_APPOINTMENT);
  });
  it("a mixed closed-plus-times row never survives", () => {
    const closedBrief = `${PREFIX}Closed on Mondays.`;
    const repaired = repairSitePlan(
      planWithHours([{ day: "Monday", hours: "Closed, 9 AM – 5 PM" }]),
      PACK,
      { userBrief: closedBrief },
    );
    expect(hoursItems(repaired)).toEqual(BY_APPOINTMENT);
  });
  it("days or times stated in the other rendered field are checked too", () => {
    const otherDay = repairSitePlan(
      planWithHours([{ day: "Monday", hours: "Tuesday 9 AM – 1 PM" }]),
      PACK,
      { userBrief: brief },
    );
    expect(hoursItems(otherDay)).toEqual(BY_APPOINTMENT);
    const dayFieldTimes = repairSitePlan(
      planWithHours([{ day: "Monday 8 AM – 8 PM", hours: "9 AM – 1 PM" }]),
      PACK,
      { userBrief: brief },
    );
    expect(hoursItems(dayFieldTimes)).toEqual(BY_APPOINTMENT);
  });
});

describe("round 17 — collective plan rows read their whole day group (composer)", () => {
  it("an 'Each day' row survives over daily facts and collapses over a closed Sunday", () => {
    const row = [{ day: "Each day", hours: "9 AM – 5 PM" }];
    const daily = repairSitePlan(planWithHours(row), PACK, {
      userBrief: `${PREFIX}Open daily 9 AM to 5 PM`,
    });
    expect(hoursItems(daily)).toEqual(row);
    const closedSunday = repairSitePlan(planWithHours(row), PACK, {
      userBrief: `${PREFIX}Monday 9 AM to 5 PM. Closed Sunday.`,
    });
    expect(hoursItems(closedSunday)).toEqual(BY_APPOINTMENT);
  });

  it("an 'All days' row is checked against every day, not dropped as day-less", () => {
    const row = [{ day: "All days", hours: "9 AM – 5 PM" }];
    const daily = repairSitePlan(planWithHours(row), PACK, {
      userBrief: `${PREFIX}Open daily 9 AM to 5 PM`,
    });
    expect(hoursItems(daily)).toEqual(row);
  });
});

describe("round 18 — the brief reads the same collective grammar as the claim (composer)", () => {
  it("an 'Each day' row survives over an 'each day' brief and collapses when Sunday is closed", () => {
    const row = [{ day: "Each day", hours: "9 AM – 5 PM" }];
    const eachDay = repairSitePlan(planWithHours(row), PACK, {
      userBrief: `${PREFIX}Open each day 9 AM to 5 PM`,
    });
    expect(hoursItems(eachDay)).toEqual(row);
    const closedSunday = repairSitePlan(planWithHours(row), PACK, {
      userBrief: `${PREFIX}Open each day 9 AM to 5 PM. Closed Sunday.`,
    });
    expect(hoursItems(closedSunday)).toEqual(BY_APPOINTMENT);
  });
});
