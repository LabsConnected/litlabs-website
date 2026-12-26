import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/supabase-admin", () => ({
  getAdminSupabase: () => {
    throw new Error("not configured");
  },
}));

vi.mock("@/lib/connectors/connector-repository", () => ({
  getUserPreferences: vi.fn().mockResolvedValue(null),
  getCapabilityStatus: vi.fn().mockResolvedValue(null),
  upsertCapability: vi.fn().mockResolvedValue(true),
  logConnectorAction: vi.fn().mockResolvedValue(undefined),
}));

import { formatSearchResults } from "@/lib/litt-intelligence/web-search-provider";
import { formatCoreSearchResults } from "@/lib/litt-intelligence/web-search-tool";
import { fetchWeatherForUser } from "@/lib/litt-intelligence/weather-tool";
import { searchProvenanceLine } from "@/lib/litt-intelligence/search-text";
import type { UserContext } from "@/lib/litt-intelligence/user-context";

/**
 * Live-data provenance (2026-12-05 accuracy defect): every live-data
 * answer must carry its source and a timestamp, and a search answer
 * must say when it was fetched plus warn that snippets are page text
 * as published — the two properties whose absence let a stale
 * snippet pose as a live London clock.
 */

const FETCHED_AT = Date.parse("2026-12-05T23:01:00.000Z");

describe("searchProvenanceLine", () => {
  it("stamps the fetch instant in UTC and warns about snippet age", () => {
    const line = searchProvenanceLine(FETCHED_AT);
    expect(line).toContain("fetched 2026-12-05 23:01 UTC");
    expect(line).toContain("as published");
  });
});

describe("formatSearchResults (Brave)", () => {
  it("ends with the provenance line, no inline source dump", () => {
    const text = formatSearchResults({
      query: "time in london",
      fetchedAt: FETCHED_AT,
      results: [
        {
          title: "Time in London",
          url: "https://example.com/london",
          description: "Current local time in London.",
        },
      ],
    });
    expect(text).not.toContain("Sources:");
    expect(text).not.toContain("https://");
    expect(text.indexOf("Current local time")).toBeLessThan(text.indexOf("Live web search"));
    expect(text).toContain("fetched 2026-12-05 23:01 UTC");
  });
});

describe("formatCoreSearchResults (keyless)", () => {
  it("ends with the provenance line stamped at the fetch instant", () => {
    const text = formatCoreSearchResults(
      {
        query: "time in london",
        answer: null,
        abstract: null,
        abstractSource: null,
        abstractUrl: null,
        relatedTopics: [{ text: "Time in London — 10:39 PM", url: "https://example.com" }],
        empty: false,
      },
      FETCHED_AT,
    );
    expect(text).not.toContain("Sources:");
    expect(text).toContain("fetched 2026-12-05 23:01 UTC");
  });
});

describe("weather answers carry source + timestamps", () => {
  const mockFetch = vi.fn();
  vi.stubGlobal("fetch", mockFetch);

  function makeCtx(): UserContext {
    return {
      userId: "user_test1",
      displayName: "Larry",
      email: "larry@test.com",
      timezone: "America/Detroit",
      locale: "en-US",
      temperatureUnit: "fahrenheit",
      distanceUnit: "imperial",
      location: {
        city: "Grand Haven",
        region: "MI",
        country: "US",
        latitude: 43.06,
        longitude: -86.22,
        source: "manual_city",
      },
      newsInterests: [],
      dailyBriefingEnabled: false,
      dailyBriefingTime: null,
      capabilities: { "weather.current": "ready" },
      fetchedAt: Date.now(),
    } as UserContext;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockImplementation(async () =>
      new Response(
        JSON.stringify({
          current: {
            time: "2026-12-05T18:00",
            temperature_2m: 7.8,
            apparent_temperature: 3.3,
            relative_humidity_2m: 89,
            wind_speed_10m: 19.8,
            wind_direction_10m: 270,
            weather_code: 3,
            is_day: 0,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  });

  it("current-weather output names Open-Meteo, the observation time, and the retrieval time", async () => {
    const result = await fetchWeatherForUser(makeCtx(), { type: "current" });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.formatted).toContain("Weather for Grand Haven");
      expect(result.formatted).toContain("Source: Open-Meteo");
      expect(result.formatted).toContain("observed 2026-12-05 18:00 local");
      expect(result.formatted).toMatch(/retrieved \d{2}:\d{2} UTC/);
    }
  });
});
