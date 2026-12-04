/**
 * date-context — deterministic calendar authority.
 *
 * The whole point of this module is that "tomorrow" means the SAME
 * calendar date for every caller, computed from the runtime clock —
 * never from a model's memory. These tests pin that determinism:
 * fixed instants, fixed zones, exact expected ISO dates.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  buildDateContext,
  resolveRelativeDate,
  extractRelativeDate,
  zonedDateParts,
  isoDateOf,
  addDaysToDate,
  todayIso,
} from "../date-context.js";
import { buildDefaultSystemPrompt } from "../agent-loop.js";
import type { ToolDefinition } from "../types.js";

// A Saturday: 2026-12-05T15:00Z = 10:00 EST (America/New_York) = 15:00 UTC.
const FRIDAY = new Date("2026-12-05T15:00:00Z");

describe("zonedDateParts", () => {
  it("reads wall-clock parts in the requested zone", () => {
    const p = zonedDateParts(FRIDAY, "America/New_York");
    assert.equal(p.year, 2026);
    assert.equal(p.month, 12);
    assert.equal(p.day, 5);
    assert.equal(p.weekday, 6); // Saturday
    assert.equal(p.hhmm, "10:00");
    assert.equal(p.offsetMinutes, -300);
  });

  it("reads the same instant differently per zone", () => {
    const utc = zonedDateParts(FRIDAY, "UTC");
    assert.equal(utc.hhmm, "15:00");
    assert.equal(utc.offsetMinutes, 0);
    // Tokyo is UTC+9 — same instant, next calendar day is still Dec 5.
    const tokyo = zonedDateParts(FRIDAY, "Asia/Tokyo");
    assert.equal(tokyo.hhmm, "00:00");
    assert.equal(tokyo.day, 6); // midnight Dec 6 in Tokyo
    assert.equal(tokyo.offsetMinutes, 540);
  });

  it("falls back to the local zone for an unknown zone name", () => {
    const p = zonedDateParts(FRIDAY, "Not/AZone");
    const local = zonedDateParts(FRIDAY, null);
    assert.equal(p.year, local.year);
    assert.equal(p.month, local.month);
    assert.equal(p.day, local.day);
  });
});

describe("resolveRelativeDate — deterministic anchors", () => {
  it("tomorrow is the next calendar day", () => {
    const r = resolveRelativeDate("tomorrow", FRIDAY, "UTC");
    assert.equal(r?.isoDate, "2026-12-06");
    assert.equal(r?.weekday, "Sunday");
    assert.equal(r?.label, "Sunday, December 6, 2026");
    assert.equal(r?.dayOffset, 1);
  });

  it("day after tomorrow", () => {
    const r = resolveRelativeDate("day after tomorrow", FRIDAY, "UTC");
    assert.equal(r?.isoDate, "2026-12-07");
    assert.equal(r?.weekday, "Monday");
  });

  it("today and tonight resolve to the same day", () => {
    for (const phrase of ["today", "tonight"]) {
      const r = resolveRelativeDate(phrase, FRIDAY, "UTC");
      assert.equal(r?.isoDate, "2026-12-05", phrase);
      assert.equal(r?.dayOffset, 0);
    }
  });

  it("yesterday", () => {
    const r = resolveRelativeDate("yesterday", FRIDAY, "UTC");
    assert.equal(r?.isoDate, "2026-12-04");
    assert.equal(r?.weekday, "Friday");
  });

  it("in N days", () => {
    const r = resolveRelativeDate("in 3 days", FRIDAY, "UTC");
    assert.equal(r?.isoDate, "2026-12-08");
    assert.equal(r?.weekday, "Tuesday");
    const r2 = resolveRelativeDate("5 days from now", FRIDAY, "UTC");
    assert.equal(r2?.isoDate, "2026-12-10");
    assert.equal(r2?.weekday, "Thursday");
  });

  it("bare weekday means the NEXT occurrence — Friday asked on Friday is +7", () => {
    const r = resolveRelativeDate("friday", FRIDAY, "UTC");
    assert.equal(r?.isoDate, "2026-12-11");
    assert.equal(r?.weekday, "Friday");
    assert.equal(r?.dayOffset, 6);
  });

  it("this <weekday> may be today", () => {
    // Dec 5 is a Saturday — "this saturday" is today.
    const r = resolveRelativeDate("this saturday", FRIDAY, "UTC");
    assert.equal(r?.isoDate, "2026-12-05");
    assert.equal(r?.dayOffset, 0);
    // "this friday" on a Saturday is the upcoming Friday.
    const r2 = resolveRelativeDate("this friday", FRIDAY, "UTC");
    assert.equal(r2?.isoDate, "2026-12-11");
  });

  it("next <weekday> on a different day is the upcoming occurrence", () => {
    // FRIDAY is Dec 5 (Sat). "next monday" → Dec 7.
    const r = resolveRelativeDate("next monday", FRIDAY, "UTC");
    assert.equal(r?.isoDate, "2026-12-07");
    assert.equal(r?.weekday, "Monday");
  });

  it("weekday abbreviations resolve", () => {
    const r = resolveRelativeDate("sat", FRIDAY, "UTC");
    assert.equal(r?.isoDate, "2026-12-12"); // next Saturday
    const r2 = resolveRelativeDate("thursday", FRIDAY, "UTC");
    assert.equal(r2?.isoDate, "2026-12-10"); // upcoming Thursday
  });

  it("next week is a deterministic 7-day anchor", () => {
    const r = resolveRelativeDate("next week", FRIDAY, "UTC");
    assert.equal(r?.isoDate, "2026-12-12");
  });

  it("is DST-proof: date math never touches local time", () => {
    // 2026-03-08 is the US spring-forward date. "tomorrow" must still be
    // Mar 9 — pure calendar arithmetic, no elapsed-hours math.
    const dst = new Date("2026-03-08T12:00:00Z");
    const r = resolveRelativeDate("tomorrow", dst, "America/New_York");
    assert.equal(r?.isoDate, "2026-03-09");
    assert.equal(r?.weekday, "Monday");
  });

  it("zone-aware: the same instant can be different days per zone", () => {
    // 2026-12-06T02:00Z is Dec 5 in New York but Dec 6 in Tokyo.
    const inst = new Date("2026-12-06T02:00:00Z");
    const ny = resolveRelativeDate("today", inst, "America/New_York");
    const tokyo = resolveRelativeDate("today", inst, "Asia/Tokyo");
    assert.equal(ny?.isoDate, "2026-12-05");
    assert.equal(tokyo?.isoDate, "2026-12-06");
  });

  it("returns null for unrecognized phrases — never guesses", () => {
    for (const bad of ["", "soon", "next fortnight", "fridayish", "in a while", "42"]) {
      assert.equal(resolveRelativeDate(bad, FRIDAY, "UTC"), null, JSON.stringify(bad));
    }
  });
});

describe("extractRelativeDate", () => {
  it("finds the first date phrase inside free text", () => {
    const r = extractRelativeDate("what's the weather tomorrow in 49456", FRIDAY, "UTC");
    assert.equal(r?.isoDate, "2026-12-06");
  });

  it("prefers the more specific phrase over a later weekday", () => {
    const r = extractRelativeDate("forecast for tomorrow, not friday", FRIDAY, "UTC");
    assert.equal(r?.isoDate, "2026-12-06");
  });

  it("returns null when no date phrase exists", () => {
    assert.equal(extractRelativeDate("what's the weather in 49456", FRIDAY, "UTC"), null);
    assert.equal(extractRelativeDate("is it raining", FRIDAY, "UTC"), null);
  });
});

describe("buildDateContext", () => {
  it("embeds today/tomorrow/yesterday anchors and the zone", () => {
    const ctx = buildDateContext(FRIDAY, "UTC");
    assert.match(ctx, /authoritative/i);
    assert.match(ctx, /Today: 2026-12-05 \(Saturday\)/);
    assert.match(ctx, /Tomorrow: 2026-12-06 \(Sunday\)/);
    assert.match(ctx, /Yesterday: 2026-12-04 \(Friday\)/);
    assert.match(ctx, /in UTC/);
    assert.match(ctx, /never guess or invent dates/i);
  });

  it("includes the verbatim-facts rule for tool results", () => {
    const ctx = buildDateContext(FRIDAY, "UTC");
    assert.match(ctx, /quote their numbers, dates, and statuses verbatim/i);
  });
});

describe("prompt injection", () => {
  const fakeTool: ToolDefinition = {
    id: "project.status",
    name: "status",
    description: "Project status",
    inputSchema: { type: "object", properties: {} },
    readOnly: true,
  };

  it("buildDefaultSystemPrompt (compact) embeds the date context", () => {
    const prompt = buildDefaultSystemPrompt([fakeTool], null, "linux", true);
    assert.match(prompt, /Current date and time \(authoritative/);
    assert.match(prompt, /Today: \d{4}-\d{2}-\d{2}/);
  });

  it("buildDefaultSystemPrompt (full) embeds the date context", () => {
    const prompt = buildDefaultSystemPrompt([fakeTool], null, "linux", false);
    assert.match(prompt, /Current date and time \(authoritative/);
    assert.match(prompt, /never guess or invent dates/i);
  });
});

describe("calendar primitives", () => {
  it("isoDateOf / addDaysToDate / todayIso agree", () => {
    assert.equal(isoDateOf(2026, 12, 5), "2026-12-05");
    const d = addDaysToDate(2026, 12, 31, 1); // year rollover
    assert.equal(isoDateOf(d.year, d.month, d.day), "2027-01-01");
    assert.equal(d.weekday, 5); // Friday
    assert.match(todayIso(FRIDAY, "UTC"), /^\d{4}-\d{2}-\d{2}$/);
  });
});
