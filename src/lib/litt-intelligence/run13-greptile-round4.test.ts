import { describe, it, expect } from "vitest";
import { repairSitePlan, parseBriefHours } from "./site-compose";
import { getPack } from "./topic-packs";

/**
 * PR #1362 Greptile round-4 triage (2026-12-22) — thread
 * PRRT_kwDOSpoYD87HzCIU, reproduced against the round-3 package:
 * a bare 12:xx endpoint paired with an unambiguous (24-hour)
 * companion resolved AM-first, so the brief "Monday 12:00–14:00"
 * parsed as midnight–2 PM — the correct "12 PM – 2 PM" row
 * collapsed in repair while the wrong "12 AM – 2 PM" row traced.
 * The resolution rule now reads a bare twelve in the companion's
 * half-day first (noon next to a PM companion). Neighboring forms
 * that already resolved correctly (twelve as the close, a
 * meridiem carried on the companion, an explicit meridiem on the
 * twelve itself, a meridiem AM companion) are pinned unchanged.
 */

const PACK = getPack("pets-animals")!;

type Sec = Record<string, unknown>;
const planWithHours = (items: unknown[]) => ({
  title: "Lakeside Paws",
  hero: { heading: "Dog grooming in Spring Lake" },
  sections: [{ kind: "hours", heading: "Hours", items }],
});
const keptItems = (brief: string, items: unknown[]) => {
  const repaired = repairSitePlan(planWithHours(items), PACK, { userBrief: brief });
  const sec = (repaired.sections as Sec[]).find((s) => s.kind === "hours")!;
  return sec.items as unknown[];
};
const briefOf = (hoursSentence: string) =>
  `Build a website for my dog grooming business in Spring Lake. We are open ${hoursSentence}.`;
const BY_APPOINTMENT = [
  { day: "Visit", hours: "By appointment — book online for current hours" },
];

describe("round-4 — a bare twelve next to a 24-hour companion is noon, not midnight", () => {
  const BRIEF = briefOf("Monday 12:00–14:00");

  it("parses the brief range as noon–2 PM", () => {
    expect([...(parseBriefHours(BRIEF).byDay.get(0) ?? [])]).toEqual(["720-840"]);
  });

  it("keeps the correct row ('12 PM – 2 PM')", () => {
    expect(keptItems(BRIEF, [{ day: "Monday", hours: "12 PM – 2 PM" }])).toEqual([
      { day: "Monday", hours: "12 PM – 2 PM" },
    ]);
  });

  it("collapses the midnight row the brief never stated ('12 AM – 2 PM')", () => {
    expect(keptItems(BRIEF, [{ day: "Monday", hours: "12 AM – 2 PM" }])).toEqual(BY_APPOINTMENT);
  });

  it("still collapses an unrelated invented row ('9 AM – 5 PM')", () => {
    expect(keptItems(BRIEF, [{ day: "Monday", hours: "9 AM – 5 PM" }])).toEqual(BY_APPOINTMENT);
  });

  it("reads a bare 12:30 open the same way ('12:30–14:00' keeps '12:30 PM – 2 PM')", () => {
    const brief = briefOf("Monday 12:30–14:00");
    expect([...(parseBriefHours(brief).byDay.get(0) ?? [])]).toEqual(["750-840"]);
    expect(keptItems(brief, [{ day: "Monday", hours: "12:30 PM – 2 PM" }])).toEqual([
      { day: "Monday", hours: "12:30 PM – 2 PM" },
    ]);
    expect(keptItems(brief, [{ day: "Monday", hours: "12:30 AM – 2 PM" }])).toEqual(BY_APPOINTMENT);
  });
});

describe("round-4 — neighboring twelve forms that already resolved correctly stay put", () => {
  it("twelve as the close ('09:00–12:00' keeps '9 AM – 12 PM')", () => {
    const brief = briefOf("Monday 09:00–12:00");
    expect([...(parseBriefHours(brief).byDay.get(0) ?? [])]).toEqual(["540-720"]);
    expect(keptItems(brief, [{ day: "Monday", hours: "9 AM – 12 PM" }])).toEqual([
      { day: "Monday", hours: "9 AM – 12 PM" },
    ]);
  });

  it("12:30 as the close ('09:00–12:30' keeps '9 AM – 12:30 PM')", () => {
    const brief = briefOf("Monday 09:00–12:30");
    expect([...(parseBriefHours(brief).byDay.get(0) ?? [])]).toEqual(["540-750"]);
    expect(keptItems(brief, [{ day: "Monday", hours: "9 AM – 12:30 PM" }])).toEqual([
      { day: "Monday", hours: "9 AM – 12:30 PM" },
    ]);
  });

  it("bare twelve borrowing a meridiem companion ('12–2 PM' keeps '12 PM – 2 PM')", () => {
    const brief = briefOf("Monday 12–2 PM");
    expect([...(parseBriefHours(brief).byDay.get(0) ?? [])]).toEqual(["720-840"]);
    expect(keptItems(brief, [{ day: "Monday", hours: "12 PM – 2 PM" }])).toEqual([
      { day: "Monday", hours: "12 PM – 2 PM" },
    ]);
  });

  it("explicit meridiem on the twelve itself ('12:00 PM–14:00' keeps '12 PM – 2 PM')", () => {
    const brief = briefOf("Monday 12:00 PM–14:00");
    expect([...(parseBriefHours(brief).byDay.get(0) ?? [])]).toEqual(["720-840"]);
    expect(keptItems(brief, [{ day: "Monday", hours: "12 PM – 2 PM" }])).toEqual([
      { day: "Monday", hours: "12 PM – 2 PM" },
    ]);
  });

  it("a meridiem AM companion still reads the twelve as midnight ('12:00–5 AM' keeps '12 AM – 5 AM')", () => {
    const brief = briefOf("Monday 12:00–5 AM");
    expect([...(parseBriefHours(brief).byDay.get(0) ?? [])]).toEqual(["0-300"]);
    expect(keptItems(brief, [{ day: "Monday", hours: "12 AM – 5 AM" }])).toEqual([
      { day: "Monday", hours: "12 AM – 5 AM" },
    ]);
    expect(keptItems(brief, [{ day: "Monday", hours: "12 PM – 5 AM" }])).toEqual(BY_APPOINTMENT);
  });
});
