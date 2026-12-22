import { describe, it, expect } from "vitest";
import { repairSitePlan, parseBriefHours } from "./site-compose";
import { getPack } from "./topic-packs";

/**
 * PR #1362 Greptile round-5 triage (2026-12-22) — the composer
 * half of thread PRRT_kwDOSpoYD87Hz0oA. The claim was about the
 * publish guard (class 11 pooled times and weekdays); the task
 * also asked whether the composer-side repair path has the same
 * cross-day independence. It does not: parseBriefHours builds a
 * per-day map of "open-close" pairs (round 2), and
 * hoursRowTracesToBrief requires the row's exact pair under the
 * row's own day. These tests pin that already-correct behavior
 * against the claim's exact facts — they pass on the pre-fix
 * tree too, by design; the red-green cases live in
 * fabrication-guard-round5.test.ts.
 */

const PACK = getPack("pets-animals")!;

const planWithHours = (items: unknown[]) => ({
  title: "Lakeside Paws",
  hero: { heading: "Dog grooming in Spring Lake" },
  sections: [{ kind: "hours", heading: "Hours", items }],
});
const hoursItems = (plan: Record<string, unknown>) =>
  (plan.sections as Array<Record<string, unknown>>).find((s) => s.kind === "hours")!.items;

const BRIEF =
  "Build a website for my dog grooming business in Spring Lake. " +
  "Monday 12:00–14:00. Tuesday 09:00–11:00.";

describe("round-5 — composer repair already pairs each row's day with that day's times", () => {
  it("parseBriefHours attributes the noon range to Monday and the morning range to Tuesday", () => {
    const { byDay } = parseBriefHours(BRIEF);
    expect(byDay.get(0)).toEqual(new Set(["720-840"]));
    expect(byDay.get(1)).toEqual(new Set(["540-660"]));
  });

  it("collapses a Tuesday row carrying Monday's noon hours", () => {
    const repaired = repairSitePlan(
      planWithHours([{ day: "Tuesday", hours: "12 PM – 2 PM" }]),
      PACK,
      { userBrief: BRIEF },
    );
    expect(JSON.stringify(hoursItems(repaired))).not.toContain("12 PM");
    expect(hoursItems(repaired)).toEqual([
      { day: "Visit", hours: "By appointment — book online for current hours" },
    ]);
  });

  it("keeps each day's own row", () => {
    const tue = repairSitePlan(
      planWithHours([{ day: "Tuesday", hours: "9 AM – 11 AM" }]),
      PACK,
      { userBrief: BRIEF },
    );
    expect(hoursItems(tue)).toEqual([{ day: "Tuesday", hours: "9 AM – 11 AM" }]);
    const mon = repairSitePlan(
      planWithHours([{ day: "Monday", hours: "12 PM – 2 PM" }]),
      PACK,
      { userBrief: BRIEF },
    );
    expect(hoursItems(mon)).toEqual([{ day: "Monday", hours: "12 PM – 2 PM" }]);
  });
});
