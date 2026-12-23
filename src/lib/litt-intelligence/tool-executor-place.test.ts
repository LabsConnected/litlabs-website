import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Weather/time place handling (Larry's live voice test, 2026-12-23):
 *  - "what is the weather like in Spring Lake Michigan" re-asked
 *    "what city should I check?" — the stated place was dropped.
 *  - A bare place answer to that ask ("Michigan Spring Lake
 *    Michigan", "49456 Spring Lake Michigan") started over instead
 *    of completing the pending ask.
 *  - "what time is it" interrogated for a city instead of answering
 *    in the user's (device) timezone.
 * Geocoding facts pinned here (verified against Open-Meteo):
 * "Spring Lake" alone resolves North Carolina first; the Michigan
 * Spring Lake is third (admin1 Michigan, ZIP 49456); the phrase
 * "Spring Lake Michigan" geocodes to nothing; "49456" geocodes to
 * Spring Lake, Michigan. Region-aware selection is therefore part
 * of honoring a stated place — never silently the wrong state.
 */

vi.mock("@/lib/supabase-admin", () => ({
  getAdminSupabase: () => {
    throw new Error("not configured");
  },
  isAdminSupabaseConfigured: () => false,
}));

vi.mock("@/lib/connectors/connector-repository", () => ({
  getUserPreferences: vi.fn().mockResolvedValue(null),
  getCapabilityStatus: vi.fn().mockResolvedValue(null),
  upsertCapability: vi.fn().mockResolvedValue(true),
  logConnectorAction: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/litt-intelligence/user-context", () => ({
  getUserContext: vi.fn(),
  formatTemperature: (ctx: { temperatureUnit: string }, tempC: number) =>
    ctx.temperatureUnit === "celsius"
      ? `${Math.round(tempC)}°C`
      : `${Math.round((tempC * 9) / 5 + 32)}°F`,
  hasLocation: (ctx: { location: { city: string | null; source: string } }) =>
    ctx.location.source !== "none" && ctx.location.city != null,
}));

import {
  detectAndExecuteTool,
  extractExplicitPlace,
  parsePlaceAnswer,
} from "@/lib/litt-intelligence/tool-executor";
import type { UserContext } from "@/lib/litt-intelligence/user-context";

const { getUserContext } = await import(
  "@/lib/litt-intelligence/user-context"
);

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

function makeCtx(overrides: Partial<UserContext> = {}): UserContext {
  return {
    userId: "user_test1",
    displayName: "Larry",
    email: "larry@test.com",
    timezone: null,
    locale: "en-US",
    temperatureUnit: "fahrenheit",
    distanceUnit: "imperial",
    location: {
      city: null,
      region: null,
      country: null,
      latitude: null,
      longitude: null,
      source: "none",
    },
    newsInterests: [],
    dailyBriefingEnabled: false,
    dailyBriefingTime: null,
    capabilities: {},
    fetchedAt: Date.now(),
    ...overrides,
  } as UserContext;
}

const SPRING_LAKES = [
  { name: "Spring Lake", latitude: 35.16794, longitude: -78.97281, country: "United States", admin1: "North Carolina", timezone: "America/New_York" },
  { name: "Spring Lake", latitude: 40.15345, longitude: -74.02819, country: "United States", admin1: "New Jersey", timezone: "America/New_York" },
  { name: "Spring Lake", latitude: 43.07696, longitude: -86.197, country: "United States", admin1: "Michigan", timezone: "America/Detroit" },
];

function stubProviderFetch() {
  mockFetch.mockImplementation(async (input: unknown) => {
    const url = String(input);
    if (url.includes("geocoding-api")) {
      const name = decodeURIComponent(new URL(url).searchParams.get("name") ?? "");
      const results =
        name === "49456"
          ? [SPRING_LAKES[2]]
          : name.toLowerCase().includes("spring lake") && !name.toLowerCase().includes("michigan")
            ? SPRING_LAKES
            : name.toLowerCase().includes("grand haven")
              ? [{ name: "Grand Haven", latitude: 43.0631, longitude: -86.2284, country: "United States", admin1: "Michigan", timezone: "America/Detroit" }]
              : [];
      return { ok: true, json: async () => ({ results }) };
    }
    if (url.includes("api.open-meteo.com")) {
      return {
        ok: true,
        json: async () => ({
          current: {
            time: "2026-12-23T16:12",
            temperature_2m: 1,
            apparent_temperature: -3,
            relative_humidity_2m: 80,
            wind_speed_10m: 14,
            wind_direction_10m: 270,
            weather_code: 71,
            is_day: 1,
          },
        }),
      };
    }
    return { ok: true, json: async () => ({ results: [] }) };
  });
}

const ASK_HISTORY = [
  { role: "user" as const, content: "how is the weather today" },
  { role: "assistant" as const, content: "Sure — what city should I check?" },
];

describe("extractExplicitPlace", () => {
  it("keeps a stated city + state, even when the city starts with a season word", () => {
    expect(extractExplicitPlace("what is the weather like in Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(extractExplicitPlace("weather in Grand Haven")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(extractExplicitPlace("weather in Spring Lake, MI")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
  });

  it("still rejects non-places", () => {
    expect(extractExplicitPlace("weather in spring")).toBeNull();
    expect(extractExplicitPlace("weather in the morning")).toBeNull();
    expect(extractExplicitPlace("how is the weather today")).toBeNull();
  });

  it("extracts a stated ZIP", () => {
    expect(extractExplicitPlace("weather in 49456")).toEqual({
      city: "49456",
      region: null,
    });
  });
});

describe("parsePlaceAnswer", () => {
  it("parses the shapes Larry actually answered with", () => {
    expect(parsePlaceAnswer("Michigan Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("49456 Spring Lake Michigan")).toEqual({
      city: "49456",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("Spring Lake")).toEqual({
      city: "Spring Lake",
      region: null,
    });
  });

  it("rejects non-place replies", () => {
    expect(parsePlaceAnswer("never mind")).toBeNull();
    expect(parsePlaceAnswer("yes")).toBeNull();
    expect(parsePlaceAnswer("what can you do for me")).toBeNull();
  });
});

describe("detectAndExecuteTool — stated place is honored", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(makeCtx());
    stubProviderFetch();
  });

  it("answers weather for the stated Spring Lake, Michigan — no re-ask, no wrong state", async () => {
    const result = await detectAndExecuteTool(
      "user_test1",
      "what is the weather like in Spring Lake Michigan",
    );
    expect(result.executed).toBe(true);
    expect(result.toolId).toBe("weather");
    expect(result.text).not.toContain("what city");
    expect(result.text).toContain("Spring Lake");
    expect(result.text).toContain("Michigan");
  });

  it("says so plainly when the stated state has no such place — never another state's weather", async () => {
    const result = await detectAndExecuteTool(
      "user_test1",
      "what is the weather like in Spring Lake Texas",
    );
    expect(result.executed).toBe(true);
    expect(result.text).toContain("Texas");
    expect(result.text).not.toContain("North Carolina");
    expect(result.text).not.toMatch(/°F/);
  });

  it("a bare place answer completes the pending weather ask", async () => {
    const result = await detectAndExecuteTool(
      "user_test1",
      "Michigan Spring Lake Michigan",
      { history: ASK_HISTORY },
    );
    expect(result.executed).toBe(true);
    expect(result.toolId).toBe("weather");
    expect(result.text).toContain("Michigan");
    expect(result.text).not.toContain("what city");
  });

  it("a ZIP answer completes the pending weather ask", async () => {
    const result = await detectAndExecuteTool(
      "user_test1",
      "49456 Spring Lake Michigan",
      { history: ASK_HISTORY },
    );
    expect(result.executed).toBe(true);
    expect(result.toolId).toBe("weather");
    expect(result.text).toContain("Spring Lake");
    expect(result.text).toContain("Michigan");
  });

  it("control: no place anywhere still asks once", async () => {
    const result = await detectAndExecuteTool(
      "user_test1",
      "how is the weather today",
    );
    expect(result.executed).toBe(true);
    expect(result.text).toContain("what city should I check?");
  });

  it("control: a non-place reply after the ask does not fire weather", async () => {
    const result = await detectAndExecuteTool("user_test1", "never mind", {
      history: ASK_HISTORY,
    });
    expect(result.toolId).not.toBe("weather");
  });
});

describe("detectAndExecuteTool — bare time question", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(makeCtx());
    stubProviderFetch();
  });

  it("answers in the device timezone instead of interrogating for a city", async () => {
    const result = await detectAndExecuteTool("user_test1", "what time is it", {
      now: new Date("2026-12-23T21:12:00.000Z"),
      clientTimeZone: "America/Detroit",
    });
    expect(result.executed).toBe(true);
    expect(result.toolId).toBe("time");
    expect(result.text).toContain("4:12 PM EST");
    expect(result.text).toContain("America/Detroit");
    expect(result.text).not.toContain("which city");
  });

  it("a bare place answer completes the pending time ask", async () => {
    const result = await detectAndExecuteTool(
      "user_test1",
      "Spring Lake Michigan",
      {
        now: new Date("2026-12-23T21:12:00.000Z"),
        history: [
          { role: "user" as const, content: "what time is it" },
          {
            role: "assistant" as const,
            content:
              "Sure — which city should I use? I compute the time from the server clock, so I need a place to pin it to.",
          },
        ],
      },
    );
    expect(result.executed).toBe(true);
    expect(result.toolId).toBe("time");
    expect(result.text).toContain("4:12 PM EST");
  });

  it("control: no timezone known anywhere still asks", async () => {
    const result = await detectAndExecuteTool("user_test1", "what time is it", {
      now: new Date("2026-12-23T21:12:00.000Z"),
    });
    expect(result.executed).toBe(true);
    expect(result.text).toContain("which city should I use?");
  });

  it("an invalid client timezone is ignored, never computed with", async () => {
    const result = await detectAndExecuteTool("user_test1", "what time is it", {
      now: new Date("2026-12-23T21:12:00.000Z"),
      clientTimeZone: "Not/AZone",
    });
    expect(result.text).toContain("which city should I use?");
  });
});
