import { describe, it, expect } from "vitest";
import { repairSitePlan, parseBriefHours } from "./site-compose";
import { getPack } from "./topic-packs";

/**
 * PR #1362 Greptile round 7 (2026-12-22) — the composer half of
 * threads PRRT_kwDOSpoYD87H1ZBg / PRRT_kwDOSpoYD87H1ZBn. The
 * claims were filed against the publish guard, but the same
 * cross-day contamination reproduced in parseBriefHours: its
 * lookback pooled every weekday named in the sentence, so
 * "Open Monday 9 AM to 5 PM, and on Tuesday: 10 AM to 2 PM"
 * credited Monday with BOTH ranges, and a range stated before
 * its day ("9 AM to 5 PM on Monday, Tuesday: 10 AM to 2 PM")
 * found no days behind it and fell back to all seven days.
 * parseBriefHours now attributes each range under the same
 * claim-ownership principles as the guard (see
 * fabrication-guard-round7.test.ts for the full phrasing
 * matrix): a range owns the day mentions it directly trails,
 * else the mentions it precedes; a forward claim is
 * provisional on its last mention; a range that claims no
 * mention joins a neighbouring claimed range (split hours).
 * The no-day fallback (a range whose statement names no day
 * applies to every day) and the collective words (weekdays /
 * weekends / daily) are preserved — both are pinned below.
 * The guard-side red-green cases live in
 * fabrication-guard-round7.test.ts; these composer cases fail
 * on the pre-fix tree for the two claim shapes.
 */

const PACK = getPack("pets-animals")!;

const planWithHours = (items: unknown[]) => ({
  title: "Lakeside Paws",
  hero: { heading: "Dog grooming in Spring Lake" },
  sections: [{ kind: "hours", heading: "Hours", items }],
});
const hoursItems = (plan: Record<string, unknown>) =>
  (plan.sections as Array<Record<string, unknown>>).find((s) => s.kind === "hours")!.items;

const BRIEF_PREFIX = "Build a website for my dog grooming business in Spring Lake. ";
const CLAIM1 = "Open Monday 9 AM to 5 PM, and on Tuesday: 10 AM to 2 PM";
const CLAIM2 = "9 AM to 5 PM on Monday, Tuesday: 10 AM to 2 PM";

describe("round-7 composer — each range is attributed to its own unit's days", () => {
  it("claim 1 facts: Monday gets only 9–5, Tuesday only 10–2", () => {
    const { byDay } = parseBriefHours(`${BRIEF_PREFIX}${CLAIM1}.`);
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(1)).toEqual(new Set(["600-840"]));
    expect(byDay.get(2)).toBeUndefined();
  });

  it("claim 2 facts: Monday gets only 9–5, Tuesday only 10–2, no all-days spill", () => {
    const { byDay } = parseBriefHours(`${BRIEF_PREFIX}${CLAIM2}.`);
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(1)).toEqual(new Set(["600-840"]));
    expect(byDay.get(2)).toBeUndefined();
    expect(byDay.get(5)).toBeUndefined();
  });

  it("bare range-first pairs attribute per day", () => {
    const { byDay } = parseBriefHours(
      `${BRIEF_PREFIX}9 AM to 5 PM Monday, 10 AM to 2 PM Tuesday.`,
    );
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(1)).toEqual(new Set(["600-840"]));
  });

  it("range-first pairs with 'on' attribute per day", () => {
    const { byDay } = parseBriefHours(
      `${BRIEF_PREFIX}Open 9 AM to 5 PM on Monday and 10 AM to 2 PM on Tuesday.`,
    );
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(1)).toEqual(new Set(["600-840"]));
  });

  it("a shared trailing range credits every listed day and no other", () => {
    const { byDay } = parseBriefHours(
      `${BRIEF_PREFIX}Open Monday and Wednesday, 9 AM to 5 PM.`,
    );
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(2)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(1)).toBeUndefined();
  });

  it("a range stated before a day list credits the whole list", () => {
    const { byDay } = parseBriefHours(
      `${BRIEF_PREFIX}Open 9 AM to 5 PM on Monday and Tuesday.`,
    );
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(1)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(2)).toBeUndefined();
  });

  it("a day range expands, stated before or after its range", () => {
    const after = parseBriefHours(`${BRIEF_PREFIX}Monday through Friday, 9 AM to 5 PM.`);
    expect(after.byDay.get(2)).toEqual(new Set(["540-1020"]));
    expect(after.byDay.get(5)).toBeUndefined();
    const before = parseBriefHours(`${BRIEF_PREFIX}9 AM to 5 PM Monday through Friday.`);
    expect(before.byDay.get(2)).toEqual(new Set(["540-1020"]));
    expect(before.byDay.get(5)).toBeUndefined();
  });

  it("split hours for one day both credit that day", () => {
    const { byDay } = parseBriefHours(
      `${BRIEF_PREFIX}Monday: 9 AM to 1 PM, 2 PM to 5 PM.`,
    );
    expect(byDay.get(0)).toEqual(new Set(["540-780", "840-1020"]));
    expect(byDay.get(1)).toBeUndefined();
  });

  it("preserved: a range whose statement names no day applies to every day", () => {
    const { byDay } = parseBriefHours(`${BRIEF_PREFIX}Open 9 AM to 5 PM.`);
    for (const d of [0, 1, 2, 3, 4, 5, 6]) {
      expect(byDay.get(d)).toEqual(new Set(["540-1020"]));
    }
  });

  it("preserved: the collective word 'weekdays' names Monday–Friday", () => {
    const { byDay } = parseBriefHours(`${BRIEF_PREFIX}Open weekdays 9 AM to 5 PM.`);
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(4)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(5)).toBeUndefined();
  });
});

describe("round-7 composer — repair keeps each day's own row under the claim briefs", () => {
  const brief = `${BRIEF_PREFIX}${CLAIM1}.`;

  it("keeps Monday's own row and Tuesday's own row", () => {
    const mon = repairSitePlan(
      planWithHours([{ day: "Monday", hours: "9 AM – 5 PM" }]),
      PACK,
      { userBrief: brief },
    );
    expect(hoursItems(mon)).toEqual([{ day: "Monday", hours: "9 AM – 5 PM" }]);
    const tue = repairSitePlan(
      planWithHours([{ day: "Tuesday", hours: "10 AM – 2 PM" }]),
      PACK,
      { userBrief: brief },
    );
    expect(hoursItems(tue)).toEqual([{ day: "Tuesday", hours: "10 AM – 2 PM" }]);
  });

  it("collapses a Monday row carrying Tuesday's range (the claim-1 contamination)", () => {
    const repaired = repairSitePlan(
      planWithHours([{ day: "Monday", hours: "10 AM – 2 PM" }]),
      PACK,
      { userBrief: brief },
    );
    expect(JSON.stringify(hoursItems(repaired))).not.toContain("10 AM");
    expect(hoursItems(repaired)).toEqual([
      { day: "Visit", hours: "By appointment — book online for current hours" },
    ]);
  });
});
