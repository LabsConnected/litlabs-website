import { describe, it, expect } from "vitest";
import { parseBriefHours } from "./site-compose";

/**
 * PR #1362 round 10 (2026-12-23) — composer halves of the four
 * claims Greptile opened against the architectural rebuild
 * (triage-1362-round10, all REAL by executed probe).
 * parseBriefHours is a projection of the shared parser, so
 * these expectations are the same normalized schedules the
 * parser tests assert (business-hours-round10.test.ts) and the
 * guard tests check finished pages against
 * (fabrication-guard-round10.test.ts).
 */

const PREFIX = "Build a website for my dog grooming business in Spring Lake. ";

describe("round-10 claim 1 — '; closed on Sunday' closes Sunday only (composer)", () => {
  it("parse: weekdays keep their range, Sunday is closed with no hours", () => {
    const { byDay, closedDays } = parseBriefHours(
      `${PREFIX}Open 9 AM to 5 PM on weekdays; closed on Sunday.`,
    );
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(4)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(6)).toBeUndefined();
    expect(closedDays).toEqual(new Set([6]));
  });
});

describe("round-10 claim 2 — the split continuation stays with the weekdays (composer)", () => {
  it("parse: Monday carries both halves; the weekend gets nothing", () => {
    const { byDay } = parseBriefHours(
      `${PREFIX}Open 9 AM to 1 PM on weekdays, and again 2 PM to 5 PM.`,
    );
    expect(byDay.get(0)).toEqual(new Set(["540-780", "840-1020"]));
    expect(byDay.get(4)).toEqual(new Set(["540-780", "840-1020"]));
    expect(byDay.get(5)).toBeUndefined();
    expect(byDay.get(6)).toBeUndefined();
  });
});

describe("round-10 claim 3 — the weekend exception's own range stands (composer)", () => {
  it("parse: Saturday carries only the exception range", () => {
    const { byDay } = parseBriefHours(
      `${PREFIX}Open daily 9 AM to 5 PM except weekends: 10 AM to 2 PM.`,
    );
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(5)).toEqual(new Set(["600-840"]));
    expect(byDay.get(6)).toEqual(new Set(["600-840"]));
  });
});

describe("round-10 claim 4a — a closure subtracts a range-implied day (composer)", () => {
  it("parse: Wednesday is closed with no hours; Thursday keeps the range", () => {
    const { byDay, closedDays } = parseBriefHours(
      `${PREFIX}Open Monday to Saturday 9 AM to 5 PM. Closed Wednesday.`,
    );
    expect(closedDays).toEqual(new Set([2]));
    expect(byDay.get(2)).toBeUndefined();
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(3)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(5)).toEqual(new Set(["540-1020"]));
  });
});

describe("round-10 claim 4b — an exception replaces range-implied hours (composer)", () => {
  it("parse: Wednesday carries only the exception range", () => {
    const { byDay } = parseBriefHours(
      `${PREFIX}Open Monday through Friday 9 AM to 5 PM, except Wednesday 10 AM to 2 PM`,
    );
    expect(byDay.get(2)).toEqual(new Set(["600-840"]));
    expect(byDay.get(3)).toEqual(new Set(["540-1020"]));
  });
});

describe("round-10 claim 4c — an interrupting 'except' carves its day out (composer)", () => {
  it("parse: Sunday gets nothing; the other days keep the daily range", () => {
    const { byDay } = parseBriefHours(
      `${PREFIX}Open daily except Sunday 9 AM to 5 PM`,
    );
    expect(byDay.get(6)).toBeUndefined();
    expect(byDay.get(0)).toEqual(new Set(["540-1020"]));
    expect(byDay.get(5)).toEqual(new Set(["540-1020"]));
  });
});
