// @vitest-environment node
import { describe, it, expect } from "vitest";
import { selectForecastDay, periodDayIndex } from "./tool-registry";
import type { ForecastPeriod } from "@litt/agent-core";

/**
 * Larry, 2026-12-16: "current asks current conditions; tomorrow asks
 * tomorrow forecast with date/day labeled; never substitute one for the
 * other." The weather.forecast tool used to hand the model six raw NWS
 * periods with no day selection at all — these pin the fix: selecting
 * the exact day's period(s), never a mix.
 */

function period(over: Partial<ForecastPeriod>): ForecastPeriod {
  return {
    number: 1,
    name: "Today",
    startTime: "2026-12-16T06:00:00-05:00",
    endTime: "2026-12-16T18:00:00-05:00",
    isDaytime: true,
    temperature: 40,
    temperatureUnit: "F",
    windSpeed: "10 mph",
    windDirection: "NW",
    shortForecast: "Sunny",
    detailedForecast: null,
    probabilityOfPrecipitation: 0,
    ...over,
  };
}

// A realistic 6-period NWS response spanning three calendar days.
const SIX_DAY_PERIODS: ForecastPeriod[] = [
  period({ number: 1, name: "Today", startTime: "2026-12-16T06:00:00-05:00", isDaytime: true }),
  period({ number: 2, name: "Tonight", startTime: "2026-12-16T18:00:00-05:00", isDaytime: false }),
  period({ number: 3, name: "Tomorrow", startTime: "2026-12-17T06:00:00-05:00", isDaytime: true }),
  period({ number: 4, name: "Tomorrow Night", startTime: "2026-12-17T18:00:00-05:00", isDaytime: false }),
  period({ number: 5, name: "Thursday", startTime: "2026-12-18T06:00:00-05:00", isDaytime: true }),
  period({ number: 6, name: "Thursday Night", startTime: "2026-12-18T18:00:00-05:00", isDaytime: false }),
];

describe("periodDayIndex", () => {
  it("gives the same index to periods on the same calendar day regardless of time of day", () => {
    expect(periodDayIndex(SIX_DAY_PERIODS[0])).toBe(periodDayIndex(SIX_DAY_PERIODS[1]));
  });

  it("increases by exactly 1 for the next calendar day", () => {
    expect(periodDayIndex(SIX_DAY_PERIODS[2]) - periodDayIndex(SIX_DAY_PERIODS[0])).toBe(1);
    expect(periodDayIndex(SIX_DAY_PERIODS[4]) - periodDayIndex(SIX_DAY_PERIODS[0])).toBe(2);
  });
});

describe("selectForecastDay", () => {
  it("day offset 0 (today) returns only Today/Tonight, never Tomorrow's periods", () => {
    const picked = selectForecastDay(SIX_DAY_PERIODS, 0);
    expect(picked.map((p) => p.name)).toEqual(["Today", "Tonight"]);
  });

  it("day offset 1 (tomorrow) returns only Tomorrow/Tomorrow Night, never today's", () => {
    const picked = selectForecastDay(SIX_DAY_PERIODS, 1);
    expect(picked.map((p) => p.name)).toEqual(["Tomorrow", "Tomorrow Night"]);
  });

  it("day offset 2 (day after tomorrow) returns only that day's named periods", () => {
    const picked = selectForecastDay(SIX_DAY_PERIODS, 2);
    expect(picked.map((p) => p.name)).toEqual(["Thursday", "Thursday Night"]);
  });

  it("a late-night response (first period is already 'Tonight') still isolates today correctly", () => {
    const lateNight = [
      period({ number: 1, name: "Tonight", startTime: "2026-12-16T22:00:00-05:00", isDaytime: false }),
      period({ number: 2, name: "Tomorrow", startTime: "2026-12-17T06:00:00-05:00", isDaytime: true }),
      period({ number: 3, name: "Tomorrow Night", startTime: "2026-12-17T18:00:00-05:00", isDaytime: false }),
    ];
    expect(selectForecastDay(lateNight, 0).map((p) => p.name)).toEqual(["Tonight"]);
    expect(selectForecastDay(lateNight, 1).map((p) => p.name)).toEqual(["Tomorrow", "Tomorrow Night"]);
  });

  it("an offset past the end of the data returns an empty list (caller falls back honestly, never fakes a day)", () => {
    expect(selectForecastDay(SIX_DAY_PERIODS, 5)).toEqual([]);
  });

  it("empty input returns empty output", () => {
    expect(selectForecastDay([], 0)).toEqual([]);
  });
});
