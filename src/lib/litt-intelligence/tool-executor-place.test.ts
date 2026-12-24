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
  detectToolIntent,
  detectWeatherIntent,
  extractExplicitPlace,
  parsePlaceAnswer,
} from "@/lib/litt-intelligence/tool-executor";
import type { UserContext } from "@/lib/litt-intelligence/user-context";
import { detectTimeIntent } from "@/lib/litt-intelligence/time-tool";
import {
  countryMatches,
  countryNameFor,
  normalizeCountry,
  normalizeRegion,
  regionMatchesAdmin1,
  splitPlacePhrase,
} from "@/lib/litt-intelligence/place-region";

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
      const lowerName = name.toLowerCase();
      const results =
        name === "49456"
          ? [SPRING_LAKES[2]]
          : name === "32501"
            ? [{ name: "Pensacola", latitude: 30.42, longitude: -87.22, country: "United States", admin1: "Florida", timezone: "America/Chicago" }]
            : lowerName === "florida"
              ? [{ name: "Florida", latitude: -34.1, longitude: -56.21, country: "Uruguay", admin1: "Florida", timezone: "America/Montevideo" }]
              : lowerName === "windsor"
                ? [
                    { name: "Windsor", latitude: 51.48, longitude: -0.61, country: "United Kingdom", admin1: "England", timezone: "Europe/London" },
                    { name: "Windsor", latitude: 42.32, longitude: -83.03, country: "Canada", admin1: "Ontario", timezone: "America/Toronto" },
                  ]
                : lowerName === "perth"
                  ? [
                      { name: "Perth", latitude: 56.4, longitude: -3.43, country: "United Kingdom", admin1: "Scotland", timezone: "Europe/London" },
                      { name: "Perth", latitude: -31.95, longitude: 115.86, country: "Australia", admin1: "Western Australia", timezone: "Australia/Perth" },
                    ]
                  : lowerName === "combe"
                  ? [{ name: "Combe", latitude: 51.8, longitude: -1.4, country: "United Kingdom", admin1: "England", timezone: "Europe/London" }]
                  : lowerName === "alert"
                    ? [{ name: "Alert", latitude: 82.5, longitude: -62.3, country: "Canada", admin1: "Nunavut", timezone: "America/Iqaluit" }]
                    : lowerName === "toronto"
                    ? [{ name: "Toronto", latitude: 43.7, longitude: -79.42, country: "Canada", admin1: "Ontario", timezone: "America/Toronto" }]
                    : lowerName === "tromsø"
                      ? [{ name: "Tromsø", latitude: 69.65, longitude: 18.96, country: "Norway", admin1: "Troms", timezone: "Europe/Oslo" }]
                      : lowerName === "são paulo"
                        ? [{ name: "São Paulo", latitude: -23.55, longitude: -46.64, country: "Brazil", admin1: "São Paulo", timezone: "America/Sao_Paulo" }]
                        : lowerName === "münchen"
                          ? [{ name: "München", latitude: 48.14, longitude: 11.58, country: "Germany", admin1: "Bavaria", timezone: "Europe/Berlin" }]
                          : lowerName === "prague"
                            ? [
                                { name: "Prague", latitude: 35.49, longitude: -96.69, country: "United States", country_code: "US", admin1: "Oklahoma", timezone: "America/Chicago" },
                                { name: "Prague", latitude: 50.09, longitude: 14.42, country: "Czechia", country_code: "CZ", admin1: "Prague", timezone: "Europe/Prague" },
                              ]
                            : lowerName === "pristina"
                              ? [{ name: "Pristina", latitude: 42.67, longitude: 21.16, country: "Kosovo", country_code: "XK", admin1: "Pristina", timezone: "Europe/Belgrade" }]
                          : name.toLowerCase().includes("spring lake") && !name.toLowerCase().includes("michigan")
            ? SPRING_LAKES
            : name.toLowerCase().includes("grand haven")
              ? [{ name: "Grand Haven", latitude: 43.0631, longitude: -86.2284, country: "United States", admin1: "Michigan", timezone: "America/Detroit" }]
              : name.toLowerCase().includes("new york")
                ? [{ name: "New York", latitude: 40.71427, longitude: -74.00597, country: "United States", admin1: "New York", timezone: "America/New_York" }]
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
          daily: {
            time: ["2026-12-23", "2026-12-24", "2026-12-25"],
            temperature_2m_max: [2, 4, 0],
            temperature_2m_min: [-2, -1, -5],
            weather_code: [71, 3, 71],
            precipitation_sum: [1.2, 0, 2.0],
            precipitation_probability_max: [80, 20, 90],
            wind_speed_10m_max: [18, 12, 22],
            sunrise: ["2026-12-23T08:05", "2026-12-24T08:06", "2026-12-25T08:06"],
            sunset: ["2026-12-23T17:12", "2026-12-24T17:13", "2026-12-25T17:14"],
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

describe("detectAndExecuteTool — uncertain place asks, never confident wrong weather (Larry Dec 24)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(makeCtx());
    stubProviderFetch();
  });

  it.each([
    "weather in Combe Down England",
    "yes, Spring Lake Michigan weather",
    "Spring Lake Michigan weather alert",
    "weather in two days",
    "weather in Zzzville Michigan",
  ])("residual/invalid shape clarifies instead of answering: %s", async (q) => {
    const result = await detectAndExecuteTool("user_test1", q);
    expect(result.executed).toBe(true);
    expect(result.text).not.toMatch(/°F/);
    expect(result.text.toLowerCase()).toMatch(/which|what city|clarify|confirm/);
  });

  it("ambiguous same-name city without a region asks which one", async () => {
    const result = await detectAndExecuteTool("user_test1", "weather in Spring Lake");
    expect(result.text).not.toMatch(/°F/);
    expect(result.text).toContain("Michigan");
    expect(result.text).toContain("North Carolina");
  });

  it("weather disabled: permission checked before any location leaves the building", async () => {
    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeCtx({
        capabilities: { "weather.daily": "disabled" } as UserContext["capabilities"],
      }),
    );
    const result = await detectAndExecuteTool(
      "user_test1",
      "weather forecast tomorrow in Spring Lake",
    );
    expect(result.text).toContain("disabled");
    expect(result.text).not.toMatch(/which city|more than one/i);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("clarification reply completes the original forecast, type and day carried", async () => {
    const result = await detectAndExecuteTool(
      "user_test1",
      "Spring Lake, Michigan",
      {
        history: [
          {
            role: "user" as const,
            content: "weather forecast tomorrow in Spring Lake",
          },
          {
            role: "assistant" as const,
            content:
              "There is more than one Spring Lake — did you mean Spring Lake, North Carolina, or Spring Lake, Michigan? Tell me the state or country and I will check that one.",
          },
        ],
      },
    );
    expect(result.executed).toBe(true);
    expect(result.toolId).toBe("weather");
    expect(result.text).toContain("Spring Lake");
    expect(result.text).toContain("Michigan");
    expect(result.text).toMatch(/°F/);
    // Tomorrow's daily forecast (dayOffset 1: high 4C = 39F), never
    // today's current reading (1C = 34F).
    expect(result.text).toContain("39");
    expect(result.text).not.toContain("34");
  });

  it("uncertain-place clarification reply also completes the forecast", async () => {
    const result = await detectAndExecuteTool(
      "user_test1",
      "Spring Lake, Michigan",
      {
        history: [
          {
            role: "user" as const,
            content: "weather forecast tomorrow in Zzzville Michigan",
          },
          {
            role: "assistant" as const,
            content:
              'I want to get the right place — I could not find "Zzzville" in Michigan. Which city and state or country should I use?',
          },
        ],
      },
    );
    expect(result.toolId).toBe("weather");
    expect(result.text).toContain("Michigan");
    expect(result.text).toContain("39");
  });

  const AMBIGUOUS_SPRING_LAKE_HISTORY = [
    {
      role: "user" as const,
      content: "weather forecast tomorrow in Spring Lake",
    },
    {
      role: "assistant" as const,
      content:
        "There is more than one Spring Lake — did you mean Spring Lake, North Carolina, or Spring Lake, Michigan? Tell me the state or country and I will check that one.",
    },
  ];

  it("city followed by state: state-only reply recombines with pending city", async () => {
    const result = await detectAndExecuteTool("user_test1", "Michigan", {
      history: AMBIGUOUS_SPRING_LAKE_HISTORY,
    });
    expect(result.toolId).toBe("weather");
    expect(result.text).toContain("Spring Lake");
    expect(result.text).toContain("Michigan");
    expect(result.text).toMatch(/°F/);
  });

  it("city followed by country: country-only reply recombines with pending city", async () => {
    const result = await detectAndExecuteTool("user_test1", "Canada", {
      history: [
        {
          role: "user" as const,
          content: "weather forecast tomorrow in Windsor",
        },
        {
          role: "assistant" as const,
          content:
            "There is more than one Windsor — did you mean Windsor, England, or Windsor, Ontario? Tell me the state or country and I will check that one.",
        },
      ],
    });
    expect(result.toolId).toBe("weather");
    expect(result.text).toContain("Windsor");
    expect(result.text).toContain("Ontario");
    expect(result.text).toMatch(/°F/);
  });

  it("full location replacement wins over the pending city", async () => {
    const result = await detectAndExecuteTool(
      "user_test1",
      "Grand Haven, Michigan",
      { history: AMBIGUOUS_SPRING_LAKE_HISTORY },
    );
    expect(result.toolId).toBe("weather");
    expect(result.text).toContain("Grand Haven");
    expect(result.text).not.toContain("Spring Lake");
    expect(result.text).toMatch(/°F/);
  });

  it("forecast duration retained across the clarification reply", async () => {
    const result = await detectAndExecuteTool("user_test1", "Michigan", {
      history: [
        {
          role: "user" as const,
          content: "weather forecast day after tomorrow in Spring Lake",
        },
        AMBIGUOUS_SPRING_LAKE_HISTORY[1],
      ],
    });
    expect(result.toolId).toBe("weather");
    // Day-offset 2 daily high (0C = 32F), never tomorrow (39F)
    // or today's current reading (34F).
    expect(result.text).toContain("32");
    expect(result.text).not.toContain("39");
    expect(result.text).not.toContain("34");
  });

  it("permissions preserved across turns: disabled weather sends no location", async () => {
    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeCtx({
        capabilities: { "weather.daily": "disabled" } as UserContext["capabilities"],
      }),
    );
    const result = await detectAndExecuteTool("user_test1", "Michigan", {
      history: AMBIGUOUS_SPRING_LAKE_HISTORY,
    });
    expect(result.text).toContain("disabled");
    expect(result.text).not.toMatch(/°F/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("Larry's exact sentences still answer Spring Lake, Michigan", async () => {
    for (const q of [
      "all right what is the weather like for in Spring Lake Michigan",
      "Spring Lake Michigan what's the weather like",
    ]) {
      const result = await detectAndExecuteTool("user_test1", q);
      expect(result.text).toContain("Spring Lake");
      expect(result.text).toContain("Michigan");
      expect(result.text).toMatch(/°F/);
    }
  });
});

/**
 * Clarification hostile matrix (Larry, Dec 24, 2026): one
 * explicit pending-clarification state bound to its prompt —
 * original city, intent, forecast duration, permission status.
 * Prompt types (ambiguous city, uncertain/no-match, city ask,
 * time ask) × reply types (state, country, full place, city,
 * polite suffix, correction) × history shapes (stale cities,
 * completed exchanges, cancellation, multi-turn chains).
 * Stale history never recombines; ambiguity never resolves by
 * first geographic match.
 */
describe("clarification hostile matrix — pending state bound to its prompt", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(makeCtx());
    stubProviderFetch();
  });

  const AMBIGUOUS = [
    { role: "user" as const, content: "weather forecast tomorrow in Spring Lake" },
    {
      role: "assistant" as const,
      content:
        "There is more than one Spring Lake — did you mean Spring Lake, North Carolina, or Spring Lake, Michigan? Tell me the state or country and I will check that one.",
    },
  ];
  const WINDSOR = [
    { role: "user" as const, content: "weather forecast tomorrow in Windsor" },
    {
      role: "assistant" as const,
      content:
        "There is more than one Windsor — did you mean Windsor, England, or Windsor, Ontario? Tell me the state or country and I will check that one.",
    },
  ];

  it("defect 1: time reply never reuses a stale weather city", async () => {
    const result = await detectAndExecuteTool("user_test1", "France", {
      history: [
        { role: "user" as const, content: "weather in Grand Haven Michigan" },
        { role: "assistant" as const, content: "Grand Haven, Michigan is 34°F." },
        { role: "user" as const, content: "what time is it" },
        {
          role: "assistant" as const,
          content: "Sure — which city should I use? I compute the time from the server clock, so I need a place to pin it to.",
        },
      ],
    });
    expect(result.text).not.toContain("Grand Haven");
    expect(result.toolId).not.toBe("time");
  });

  it("defect 2: polite state reply keeps the pending city", async () => {
    for (const reply of ["Michigan, thanks", "Michigan, thank you", "Michigan thanks a lot"]) {
      const result = await detectAndExecuteTool("user_test1", reply, {
        history: AMBIGUOUS,
      });
      expect(result.text).toContain("Spring Lake");
      expect(result.text).toContain("Michigan");
      expect(result.text).toMatch(/°F/);
    }
  });

  it("defect 3: state correction replaces only the region, never restores an old city", async () => {
    const result = await detectAndExecuteTool("user_test1", "Michigan", {
      history: [
        { role: "user" as const, content: "weather in Spring Lake Michigan" },
        { role: "assistant" as const, content: "Spring Lake, Michigan is 34°F." },
        { role: "user" as const, content: "weather in Grand Haven, Wisconsin" },
        {
          role: "assistant" as const,
          content:
            'I want to get the right place — I could not find "Grand Haven" in Wisconsin. Which city and state or country should I use?',
        },
      ],
    });
    expect(result.text).toContain("Grand Haven");
    expect(result.text).toContain("Michigan");
    expect(result.text).not.toContain("Spring Lake");
    expect(result.text).toMatch(/°F/);
  });

  it("defect 4: country reply never picks the first ambiguous match", async () => {
    const result = await detectAndExecuteTool("user_test1", "United States", {
      history: AMBIGUOUS,
    });
    expect(result.text).toMatch(/more than one Spring Lake/i);
    expect(result.text).not.toMatch(/°F/);
  });

  it("multi-turn chain: country clarification then state completes the original forecast", async () => {
    const result = await detectAndExecuteTool("user_test1", "Michigan", {
      history: [
        ...AMBIGUOUS,
        { role: "user" as const, content: "United States" },
        {
          role: "assistant" as const,
          content:
            "There is more than one Spring Lake — did you mean Spring Lake, North Carolina, or Spring Lake, Michigan? Tell me the state or country and I will check that one.",
        },
      ],
    });
    expect(result.text).toContain("Spring Lake");
    expect(result.text).toContain("Michigan");
    expect(result.text).toContain("39");
  });

  it("completed clarification clears pending state; a new city ask has no city to refine", async () => {
    const result = await detectAndExecuteTool("user_test1", "North Carolina", {
      history: [
        ...AMBIGUOUS,
        { role: "user" as const, content: "Michigan" },
        { role: "assistant" as const, content: "Spring Lake, Michigan tomorrow: 39°F." },
        { role: "user" as const, content: "how is the weather today" },
        { role: "assistant" as const, content: "Sure — what city should I check?" },
      ],
    });
    expect(result.text).not.toContain("Spring Lake");
    expect(result.text).not.toMatch(/°F/);
  });

  it("cancellation/new request invalidates stale clarification state", async () => {
    const result = await detectAndExecuteTool("user_test1", "Michigan", {
      history: [
        ...AMBIGUOUS,
        { role: "user" as const, content: "never mind, what time is it" },
        {
          role: "assistant" as const,
          content: "Sure — which city should I use? I compute the time from the server clock, so I need a place to pin it to.",
        },
      ],
    });
    expect(result.text).not.toContain("Spring Lake");
    expect(result.toolId).not.toBe("time");
    expect(result.text).not.toMatch(/°F/);
  });

  it("polite country reply refines the pending city", async () => {
    const result = await detectAndExecuteTool("user_test1", "Canada, thanks", {
      history: WINDSOR,
    });
    expect(result.text).toContain("Windsor");
    expect(result.text).toContain("Ontario");
    expect(result.text).toMatch(/°F/);
  });

  it("polite full replacement wins over the pending city", async () => {
    const result = await detectAndExecuteTool(
      "user_test1",
      "Grand Haven, Michigan, thanks",
      { history: AMBIGUOUS },
    );
    expect(result.text).toContain("Grand Haven");
    expect(result.text).not.toContain("Spring Lake");
    expect(result.text).toMatch(/°F/);
  });

  it("city reply to a fresh city ask is ambiguity-checked, never the stale city", async () => {
    const result = await detectAndExecuteTool("user_test1", "Spring Lake", {
      history: [
        { role: "user" as const, content: "weather in Grand Haven Michigan" },
        { role: "assistant" as const, content: "Grand Haven, Michigan is 34°F." },
        { role: "user" as const, content: "how is the weather tomorrow" },
        { role: "assistant" as const, content: "Sure — what city should I check?" },
      ],
    });
    expect(result.text).toMatch(/more than one Spring Lake/i);
    expect(result.text).not.toMatch(/°F/);
  });

  it("state-only reply to a plain weather city ask asserts no city", async () => {
    const result = await detectAndExecuteTool("user_test1", "Michigan", {
      history: ASK_HISTORY,
    });
    expect(result.text).not.toMatch(/°F/);
  });

  it("state-only reply to a plain time city ask asserts no city", async () => {
    const result = await detectAndExecuteTool("user_test1", "Michigan", {
      history: [
        { role: "user" as const, content: "what time is it" },
        {
          role: "assistant" as const,
          content: "Sure — which city should I use? I compute the time from the server clock, so I need a place to pin it to.",
        },
      ],
    });
    expect(result.toolId).not.toBe("time");
  });

  it("correction after no-match keeps the corrected city and forecast day", async () => {
    const result = await detectAndExecuteTool("user_test1", "Michigan", {
      history: [
        { role: "user" as const, content: "weather forecast tomorrow in Spring Lake, Wisconsin" },
        {
          role: "assistant" as const,
          content:
            'I want to get the right place — I could not find "Spring Lake" in Wisconsin. Which city and state or country should I use?',
        },
      ],
    });
    expect(result.text).toContain("Spring Lake");
    expect(result.text).toContain("Michigan");
    expect(result.text).toContain("39");
    expect(result.text).not.toContain("Wisconsin");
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

/**
 * PR #1364 review round (Greptile, seven claims, all triaged REAL
 * by execution). Rules as written
 * before the fix:
 *
 * R1 ONE region normalization path. Every region source — parsed
 *    from the message, saved in preferences, platform geo header,
 *    abbreviation, any case — normalizes through the same function
 *    to the full state name before any admin1 comparison. Claims 1
 *    (saved "MI") and 6 (time "Spring Lake, MI") are one defect at
 *    two doors.
 * R2 Completing a pending ask answers the question that was asked:
 *    the place-answer branch carries the pending ask's weather type
 *    and day offset ("weather tomorrow?" + city = tomorrow's
 *    forecast, never current). Claim 2.
 * R3 Place-answer acceptance is conservative: URLs, links, emails,
 *    and domain-shaped text never parse as places, and a fresh
 *    fetch intent wins over the pending ask. Claim 3.
 * R4 The extractor capture grammar terminates a place at
 *    forecast-time words (today, tomorrow, tonight, this/next +
 *    week/weekend, day names): "weather in New York this week"
 *    captures "New York". Claim 4.
 * R5 "<state> City" is a city name, not city + region: a leading
 *    state is stripped only when the remainder is a real place,
 *    never when it is a lone generic suffix (City/Town/Village).
 *    "New York City" parses as that city with no region asserted —
 *    the phrase states none, and asserting one would misdirect
 *    "Michigan City" (Indiana) to Michigan. Claim 5.
 * R6 Direct time questions split city + trailing region with or
 *    without a comma, through the same phrase splitter and R1
 *    normalization. Claim 6.
 * (Claim 7, banner suppression keyed on settlement kind, is pinned
 * in turn-silence.test.ts and the cancelled-quiet hook tests.)
 */
describe("PR #1364 review round — place machinery edges", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(makeCtx());
    stubProviderFetch();
  });

  it("claim 4: forecast-time words terminate the captured place", () => {
    expect(extractExplicitPlace("weather in New York this week")).toEqual({
      city: "New York",
      region: null,
    });
    expect(extractExplicitPlace("weather in Austin tomorrow")).toEqual({
      city: "Austin",
      region: null,
    });
    expect(extractExplicitPlace("weather in Paris tonight")).toEqual({
      city: "Paris",
      region: null,
    });
    expect(
      extractExplicitPlace("weather in Spring Lake Michigan this week"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(extractExplicitPlace("forecast for Grand Haven on Friday")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(extractExplicitPlace("weather in Grand Haven next weekend")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    // Controls: plain captures unchanged.
    expect(extractExplicitPlace("weather in New York")).toEqual({
      city: "New York",
      region: null,
    });
    expect(extractExplicitPlace("what is the weather like in Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
  });

  it("claim 5: region-suffixed cities parse as the city they are", () => {
    expect(parsePlaceAnswer("New York City")).toEqual({
      city: "New York City",
      region: null,
    });
    expect(parsePlaceAnswer("Kansas City")).toEqual({
      city: "Kansas City",
      region: null,
    });
    expect(parsePlaceAnswer("Oklahoma City")).toEqual({
      city: "Oklahoma City",
      region: null,
    });
    expect(parsePlaceAnswer("Michigan City")).toEqual({
      city: "Michigan City",
      region: null,
    });
    expect(parsePlaceAnswer("Texas City")).toEqual({
      city: "Texas City",
      region: null,
    });
    // Controls: state-first spoken shapes still strip.
    expect(parsePlaceAnswer("Michigan Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("Texas Austin")).toEqual({
      city: "Austin",
      region: "Texas",
    });
    expect(parsePlaceAnswer("New York Albany")).toEqual({
      city: "Albany",
      region: "New York",
    });
  });

  it("claim 3: links, emails, and domains never parse as places", () => {
    expect(parsePlaceAnswer("https://example.com")).toBeNull();
    expect(parsePlaceAnswer("http://example.com/weather")).toBeNull();
    expect(parsePlaceAnswer("www.example.com")).toBeNull();
    expect(parsePlaceAnswer("example.com")).toBeNull();
    expect(parsePlaceAnswer("larry@example.com")).toBeNull();
    expect(parsePlaceAnswer("12345")).toEqual({ city: "12345", region: null });
    expect(parsePlaceAnswer("123")).toBeNull();
  });

  it("claim 3: a fresh fetch intent wins over the pending weather ask", () => {
    const intent = detectToolIntent("https://example.com", ASK_HISTORY);
    expect(intent?.tool).toBe("web_fetch");
  });

  it("claim 2: completing a pending forecast ask keeps type and day offset", () => {
    const tomorrowAsk = [
      { role: "user" as const, content: "What's the weather tomorrow?" },
      { role: "assistant" as const, content: "Sure — what city should I check?" },
    ];
    expect(detectToolIntent("Grand Haven", tomorrowAsk)).toMatchObject({
      tool: "weather",
      weatherType: "daily",
      weatherDayOffset: 1,
    });
    expect(detectToolIntent("49456", tomorrowAsk)).toMatchObject({
      tool: "weather",
      weatherType: "daily",
      weatherDayOffset: 1,
    });
    expect(detectToolIntent("Spring Lake Michigan", tomorrowAsk)).toMatchObject({
      tool: "weather",
      weatherType: "daily",
      weatherDayOffset: 1,
    });

    const weekAsk = [
      { role: "user" as const, content: "What's the weather this week?" },
      { role: "assistant" as const, content: "Sure — what city should I check?" },
    ];
    expect(detectToolIntent("Grand Haven", weekAsk)).toMatchObject({
      tool: "weather",
      weatherType: "daily",
      weatherDayOffset: 0,
    });

    // Control: a pending current-weather ask still completes current.
    expect(detectToolIntent("Grand Haven", ASK_HISTORY)).toMatchObject({
      tool: "weather",
      weatherType: "current",
      weatherDayOffset: 0,
    });
  });

  it("claim 2: the completed forecast answer is tomorrow's, not current", async () => {
    const result = await detectAndExecuteTool("user_test1", "Grand Haven", {
      history: [
        { role: "user" as const, content: "What's the weather tomorrow?" },
        { role: "assistant" as const, content: "Sure — what city should I check?" },
      ],
    });
    expect(result.executed).toBe(true);
    expect(result.toolId).toBe("weather");
    expect(result.text).toContain("Tomorrow");
    expect(result.text).toContain("Grand Haven");
  });

  it("claim 1: a saved region as abbreviation, lowercase, or full name all match", async () => {
    for (const region of ["MI", "mi", "Michigan", "michigan"]) {
      (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeCtx({
          location: {
            city: "Spring Lake",
            region,
            country: "US",
            latitude: null,
            longitude: null,
            source: "confirmed",
          },
        }),
      );
      const result = await detectAndExecuteTool(
        "user_test1",
        "how is the weather today",
      );
      expect(result.executed).toBe(true);
      expect(result.text).toContain("Spring Lake");
      expect(result.text).toContain("Michigan");
      expect(result.text).not.toContain("couldn't find");
    }
  });

  it("claim 6: direct time questions split city + region, comma or not", async () => {
    for (const q of [
      "what time is it in Spring Lake Michigan",
      "what time is it in Spring Lake, MI",
      "what time is it in Spring Lake, mi",
      "what time is it in Spring Lake, Michigan",
    ]) {
      const result = await detectAndExecuteTool("user_test1", q, {
        now: new Date("2026-12-23T21:12:00.000Z"),
      });
      expect(result.executed).toBe(true);
      expect(result.toolId).toBe("time");
      expect(result.text).toContain("4:12 PM EST");
      expect(result.text).toContain("America/Detroit");
    }
  });
});

/**
 * PR #1364 review round 2 (four claims, all triaged REAL):
 *  1. "Windsor, Ontario" swallowed the comma region into the city
 *     because Ontario is not a US state; the geocoder got
 *     "Windsor Ontario" and returned nothing.
 *  2. ASCII-only cleanup stripped ZIPs ("32501, Florida" became
 *     the city "Florida") and non-ASCII letters ("Tromsø" became
 *     "Troms").
 *  3. normalizeRegion("WA") expanded to "Washington" with no
 *     country awareness: Perth/WA/AU rendered and matched as
 *     Perth, Washington, AU.
 *  4. A test comment carried a local filesystem path banned by
 *     the repo rules (removed above; no behavior).
 * Rules as written before the fix:
 *
 * R8 COUNTRY AWARENESS. Region normalization knows the country
 *    context. A US state alias expands only in US context, or
 *    when no country is stated (stated precedence: with no
 *    country, a colliding alias reads as the US state — "Perth,
 *    WA" alone is Washington and fails honestly rather than
 *    guessing Australia). With a non-US country present the
 *    region passes through exactly as stated, never rewritten to
 *    a US state: Perth, WA, AU stays Perth, WA, AU. Admin1
 *    matching expands the stated code inside its own country
 *    (WA/AU matches "Western Australia", ON/CA matches
 *    "Ontario") without rewriting the stated value.
 * R9 THE COMMA SLOT IS A REGION SLOT regardless of country:
 *    "Windsor, Ontario" splits city/region and the region is
 *    carried to the geocoder match as admin1 context, never
 *    swallowed into the city name. A trailing known country
 *    ("Perth, WA, AU", "Paris, France") is country context,
 *    matched against the geocoder's country, not a region.
 * R10 NOTHING IS STRIPPED SILENTLY. A stated ZIP survives as a
 *    ZIP and resolves as one, with a stated region kept as the
 *    cross-check, in either order ("32501, Florida" and
 *    "Florida 32501"). Unicode place names survive intact to
 *    the geocoder ("Tromsø", "São Paulo", "München"). Cleanup
 *    removes punctuation and spacing, never letters or digits
 *    that carry place meaning.
 * R11 HONESTY. No wrong-country or wrong-state guessing: when
 *    the stated region/country cannot be matched, the answer
 *    says so plainly instead of serving a same-named place
 *    elsewhere. R1–R7 behavior is preserved throughout.
 */
describe("PR #1364 review round 2 — country-aware place machinery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(makeCtx());
    stubProviderFetch();
  });

  it("claim 1/R9: the comma slot is a region slot regardless of country", () => {
    expect(splitPlacePhrase("Windsor, Ontario")).toEqual({
      city: "Windsor",
      region: "Ontario",
      country: "CA",
    });
    expect(splitPlacePhrase("Windsor Ontario")).toEqual({
      city: "Windsor",
      region: "Ontario",
      country: "CA",
    });
    expect(splitPlacePhrase("Toronto, ON")).toEqual({
      city: "Toronto",
      region: "Ontario",
      country: "CA",
    });
    expect(splitPlacePhrase("Toronto, ON, CA")).toEqual({
      city: "Toronto",
      region: "ON",
      country: "CA",
    });
    expect(splitPlacePhrase("Vancouver, British Columbia")).toEqual({
      city: "Vancouver",
      region: "British Columbia",
      country: "CA",
    });
    expect(splitPlacePhrase("Paris, France")).toEqual({
      city: "Paris",
      region: null,
      country: "FR",
    });
  });

  it("claim 3/R8: a non-US country keeps the region exactly as stated", () => {
    expect(splitPlacePhrase("Perth, WA, AU")).toEqual({
      city: "Perth",
      region: "WA",
      country: "AU",
    });
    expect(splitPlacePhrase("Perth WA AU")).toEqual({
      city: "Perth",
      region: "WA",
      country: "AU",
    });
    expect(splitPlacePhrase("Sydney, NSW, AU")).toEqual({
      city: "Sydney",
      region: "NSW",
      country: "AU",
    });
    // No country stated: unique AU/CA codes still read as their
    // own region; a colliding alias reads as the US state (R8
    // precedence), so "Perth, WA" alone never guesses Australia.
    expect(splitPlacePhrase("Sydney, NSW")).toEqual({
      city: "Sydney",
      region: "New South Wales",
      country: "AU",
    });
    expect(splitPlacePhrase("Adelaide, SA")).toEqual({
      city: "Adelaide",
      region: "South Australia",
      country: "AU",
    });
    expect(splitPlacePhrase("Perth, WA")).toEqual({
      city: "Perth",
      region: "Washington",
    });
    // Controls: US shapes unchanged.
    expect(splitPlacePhrase("Spring Lake, MI")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(splitPlacePhrase("Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(splitPlacePhrase("Kansas City")).toEqual({
      city: "Kansas City",
      region: null,
    });
  });

  it("claim 3/R8: normalizeRegion and admin1 matching are country-aware", () => {
    expect(normalizeRegion("WA", "AU")).toBe("WA");
    expect(normalizeRegion("WA", "US")).toBe("Washington");
    expect(normalizeRegion("WA")).toBe("Washington");
    expect(normalizeRegion("MI", "US")).toBe("Michigan");
    expect(normalizeRegion("ON", "CA")).toBe("ON");
    expect(normalizeRegion("ON")).toBe("Ontario");
    expect(normalizeRegion("NSW", "AU")).toBe("NSW");
    expect(normalizeRegion("NSW")).toBe("New South Wales");
    expect(normalizeRegion("Ontario")).toBe("Ontario");
    expect(normalizeRegion("Ontario", "CA")).toBe("Ontario");

    expect(regionMatchesAdmin1("WA", "Western Australia", "AU")).toBe(true);
    expect(regionMatchesAdmin1("WA", "Washington", "AU")).toBe(false);
    expect(regionMatchesAdmin1("WA", "Washington", "US")).toBe(true);
    expect(regionMatchesAdmin1("ON", "Ontario", "CA")).toBe(true);
    expect(regionMatchesAdmin1("NT", "Northern Territory", "AU")).toBe(true);
    expect(regionMatchesAdmin1("NT", "Northwest Territories", "CA")).toBe(true);
    expect(regionMatchesAdmin1("Ontario", "Ontario")).toBe(true);
    expect(regionMatchesAdmin1("MI", "Michigan", "US")).toBe(true);
  });

  it("claim 2/R10: ZIPs survive as ZIPs, region kept as cross-check, either order", () => {
    for (const phrase of [
      "32501, Florida",
      "Florida, 32501",
      "32501 Florida",
      "Florida 32501",
    ]) {
      expect(splitPlacePhrase(phrase)).toEqual({
        city: "32501",
        region: "Florida",
      });
    }
    expect(extractExplicitPlace("weather in 32501, Florida")).toEqual({
      city: "32501",
      region: "Florida",
    });
    expect(extractExplicitPlace("weather in Florida 32501")).toEqual({
      city: "32501",
      region: "Florida",
    });
    expect(parsePlaceAnswer("32501, Florida")).toEqual({
      city: "32501",
      region: "Florida",
    });
    expect(parsePlaceAnswer("Florida 32501")).toEqual({
      city: "32501",
      region: "Florida",
    });
    // Controls: Larry's exact shapes still complete.
    expect(parsePlaceAnswer("49456 Spring Lake Michigan")).toEqual({
      city: "49456",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("Michigan Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
  });

  it("claim 2/R10: unicode place names survive intact", () => {
    expect(splitPlacePhrase("Tromsø")).toEqual({ city: "Tromsø", region: null });
    expect(splitPlacePhrase("São Paulo")).toEqual({
      city: "São Paulo",
      region: null,
    });
    expect(splitPlacePhrase("München")).toEqual({ city: "München", region: null });
    expect(extractExplicitPlace("weather in Tromsø")).toEqual({
      city: "Tromsø",
      region: null,
    });
    expect(extractExplicitPlace("weather in São Paulo")).toEqual({
      city: "São Paulo",
      region: null,
    });
    expect(extractExplicitPlace("weather in München")).toEqual({
      city: "München",
      region: null,
    });
    expect(parsePlaceAnswer("Tromsø")).toEqual({ city: "Tromsø", region: null });
    expect(parsePlaceAnswer("Montréal, QC")).toEqual({
      city: "Montréal",
      region: "Quebec",
      country: "CA",
    });
  });

  it("crosses: Canadian provinces and AU state codes parse as regions", () => {
    const cases: Array<[string, string, string]> = [
      ["Toronto, ON", "Ontario", "CA"],
      ["Vancouver, BC", "British Columbia", "CA"],
      ["Montreal, QC", "Quebec", "CA"],
      ["Calgary, AB", "Alberta", "CA"],
      ["Winnipeg, MB", "Manitoba", "CA"],
      ["Regina, SK", "Saskatchewan", "CA"],
      ["Halifax, NS", "Nova Scotia", "CA"],
      ["Fredericton, NB", "New Brunswick", "CA"],
      ["Charlottetown, PE", "Prince Edward Island", "CA"],
      ["Whitehorse, YT", "Yukon", "CA"],
      ["Iqaluit, NU", "Nunavut", "CA"],
      ["Sydney, NSW", "New South Wales", "AU"],
      ["Melbourne, VIC", "Victoria", "AU"],
      ["Brisbane, QLD", "Queensland", "AU"],
      ["Adelaide, SA", "South Australia", "AU"],
      ["Hobart, TAS", "Tasmania", "AU"],
      ["Canberra, ACT", "Australian Capital Territory", "AU"],
    ];
    for (const [phrase, region, country] of cases) {
      expect(splitPlacePhrase(phrase)).toMatchObject({ region, country });
    }
    // NT collides (AU Northern Territory / CA Northwest
    // Territories): with no country it stays exactly as stated
    // and the city + admin1 match disambiguate.
    expect(splitPlacePhrase("Darwin, NT")).toEqual({
      city: "Darwin",
      region: "NT",
    });
    expect(splitPlacePhrase("Yellowknife, NT")).toEqual({
      city: "Yellowknife",
      region: "NT",
    });
    expect(splitPlacePhrase("Darwin, NT, AU")).toEqual({
      city: "Darwin",
      region: "NT",
      country: "AU",
    });
  });

  it("claim 1: weather in Windsor, Ontario answers Windsor, Ontario — never England", async () => {
    expect(extractExplicitPlace("weather in Windsor, Ontario")).toEqual({
      city: "Windsor",
      region: "Ontario",
      country: "CA",
    });
    const result = await detectAndExecuteTool(
      "user_test1",
      "weather in Windsor, Ontario",
    );
    expect(result.executed).toBe(true);
    expect(result.toolId).toBe("weather");
    expect(result.text).toContain("Windsor");
    expect(result.text).toContain("Ontario");
    expect(result.text).not.toContain("England");
    expect(result.text).not.toContain("couldn't find");
  });

  it("claim 3: weather in Perth, WA, AU answers Western Australia — never Washington", async () => {
    expect(extractExplicitPlace("weather in Perth, WA, AU")).toEqual({
      city: "Perth",
      region: "WA",
      country: "AU",
    });
    const result = await detectAndExecuteTool(
      "user_test1",
      "weather in Perth, WA, AU",
    );
    expect(result.executed).toBe(true);
    expect(result.text).toContain("Perth");
    expect(result.text).toContain("Western Australia");
    expect(result.text).not.toContain("Washington");
    expect(result.text).not.toContain("Scotland");
  });

  it("claim 2: a stated ZIP resolves as a ZIP, never as the region name", async () => {
    for (const q of ["weather in 32501, Florida", "weather in Florida 32501"]) {
      const result = await detectAndExecuteTool("user_test1", q);
      expect(result.executed).toBe(true);
      expect(result.text).toContain("Pensacola");
      expect(result.text).toContain("Florida");
      expect(result.text).not.toContain("Uruguay");
    }
  });

  it("claim 2: unicode cities reach the geocoder intact", async () => {
    const tromso = await detectAndExecuteTool("user_test1", "weather in Tromsø");
    expect(tromso.text).toContain("Tromsø");
    const saoPaulo = await detectAndExecuteTool(
      "user_test1",
      "weather in São Paulo",
    );
    expect(saoPaulo.text).toContain("São Paulo");
  });

  it("claim 3: saved Perth/WA/AU and Windsor/Ontario/CA match their own country", async () => {
    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeCtx({
        location: {
          city: "Perth",
          region: "WA",
          country: "AU",
          latitude: null,
          longitude: null,
          source: "confirmed",
        },
      }),
    );
    const perth = await detectAndExecuteTool(
      "user_test1",
      "how is the weather today",
    );
    expect(perth.text).toContain("Western Australia");
    expect(perth.text).not.toContain("couldn't find");

    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeCtx({
        location: {
          city: "Windsor",
          region: "Ontario",
          country: "CA",
          latitude: null,
          longitude: null,
          source: "confirmed",
        },
      }),
    );
    const windsor = await detectAndExecuteTool(
      "user_test1",
      "how is the weather today",
    );
    expect(windsor.text).toContain("Ontario");
    expect(windsor.text).not.toContain("couldn't find");

    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeCtx({
        location: {
          city: "Toronto",
          region: "ON",
          country: "CA",
          latitude: null,
          longitude: null,
          source: "confirmed",
        },
      }),
    );
    const toronto = await detectAndExecuteTool(
      "user_test1",
      "how is the weather today",
    );
    expect(toronto.text).toContain("Toronto");
    expect(toronto.text).not.toContain("couldn't find");
  });

  it("spoken order: leading country/region answers and county segments", () => {
    expect(parsePlaceAnswer("Canada Toronto")).toEqual({
      city: "Toronto",
      region: null,
      country: "CA",
    });
    expect(parsePlaceAnswer("Australia Perth WA")).toEqual({
      city: "Perth",
      region: "WA",
      country: "AU",
    });
    expect(parsePlaceAnswer("Ontario Windsor")).toEqual({
      city: "Windsor",
      region: "Ontario",
      country: "CA",
    });
    expect(splitPlacePhrase("Spring Lake, Ottawa County, Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
  });

  it("R11: a stated region with no match still says so plainly", async () => {
    const result = await detectAndExecuteTool(
      "user_test1",
      "weather in Windsor, Texas",
    );
    expect(result.executed).toBe(true);
    expect(result.text).toContain("Texas");
    expect(result.text).not.toMatch(/°F/);
  });
});

/**
 * PR #1364 review round 3 — city names eaten by label matching.
 * Claims (all executed against the round-2 head):
 *  1. parsePlaceAnswer("De Pere") became city "Pere", country
 *     "DE": the leading-country strip matched the capitalized
 *     word "De" to the Germany code, case-insensitively.
 *  2. A saved Prague/CZ without coordinates rejected the valid
 *     geocoder result: the country table had no CZ entry and
 *     geocodeCity exposed the country NAME ("Czechia") while
 *     dropping Open-Meteo's country_code, so code-vs-name
 *     matching depended on table completeness.
 *  3. parsePlaceAnswer flattened commas, then the leading
 *     region/country strip ate the city: "Victoria, BC" became
 *     city "BC", "Peru, Indiana" city "Indiana", "Mexico,
 *     Missouri" city "Missouri".
 * Rules as written before the fix:
 *
 * R12 COMMA STRUCTURE WINS. When the answer already carries
 *    comma slots, the first slot is the city and the rest are
 *    region/country slots (R9) — leading region/country
 *    stripping applies only to comma-free spoken order
 *    ("Michigan Spring Lake Michigan"), never against explicit
 *    comma structure.
 * R13 CODE FORM. A two/three-letter country or region code
 *    matches as a code only in code form: written uppercase,
 *    or sitting in an explicit code slot (a comma segment, a
 *    saved/platform field). A capitalized or lowercase word
 *    ("De", "de") is a name, not a code. Country/region NAMES
 *    match in any case. Limit: an all-caps leading code
 *    ("DE Berlin") reads as the code — that is what code form
 *    means; "De Berlin" keeps "De" as part of the name.
 * R14 A LABEL NEVER EATS A LABEL. A leading region/country
 *    strip (comma-free spoken order) fires only when the
 *    remainder is a plausible city — not when the remainder is
 *    itself only a region/country label ("Victoria BC",
 *    "Peru Indiana", "Mexico Missouri" read city-first, the
 *    standard order). A remainder carrying its own region/
 *    country context ("Spring Lake Michigan", "Perth WA")
 *    is a city reading and strips normally. Limit: label+
 *    label spoken region-first ("Indiana Peru") reads in
 *    standard city-first order; the comma form ("Peru,
 *    Indiana") is unambiguous and always wins (R12).
 * R15 CODE-TO-CODE COUNTRY MATCHING. The geocoder's
 *    country_code is carried through and a stated country
 *    code matches it code-to-code; the name table is only the
 *    fallback for name-form input, so a country missing from
 *    the table (CZ before this round, XK still) matches
 *    whenever both sides carry a code. A missing table entry
 *    degrades to honest no-match only when neither side
 *    carries a code (R11).
 */
describe("PR #1364 review round 3 — city names are not labels", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(makeCtx());
    stubProviderFetch();
  });

  it("claim 1/R13: 'De Pere' keeps its name; a code matches only in code form", () => {
    for (const city of ["De Pere", "De Soto", "De Kalb", "De Witt", "De Leon"]) {
      expect(parsePlaceAnswer(city)).toEqual({ city, region: null });
      expect(splitPlacePhrase(city)).toEqual({ city, region: null });
    }
    expect(parsePlaceAnswer("De Pere, Wisconsin")).toEqual({
      city: "De Pere",
      region: "Wisconsin",
    });
    expect(parsePlaceAnswer("de pere")).toEqual({
      city: "de pere",
      region: null,
    });
    expect(extractExplicitPlace("weather in De Pere")).toEqual({
      city: "De Pere",
      region: null,
    });
    expect(extractExplicitPlace("weather in De Pere, Wisconsin")).toEqual({
      city: "De Pere",
      region: "Wisconsin",
    });
    // Code-form controls: uppercase code strips, name strips,
    // capitalized word does not.
    expect(countryNameFor("De")).toBeNull();
    expect(countryNameFor("de")).toBeNull();
    expect(countryNameFor("DE")).toBe("DE");
    expect(countryNameFor("Germany")).toBe("DE");
    expect(countryNameFor("Peru")).toBe("PE");
    expect(parsePlaceAnswer("DE Berlin")).toEqual({
      city: "Berlin",
      region: null,
      country: "DE",
    });
    expect(parsePlaceAnswer("Germany Berlin")).toEqual({
      city: "Berlin",
      region: null,
      country: "DE",
    });
    expect(parsePlaceAnswer("De Berlin")).toEqual({
      city: "De Berlin",
      region: null,
    });
    // Comma slot is a code slot: lowercase codes read as codes
    // there (R13), exactly as "Spring Lake, mi" already did.
    expect(splitPlacePhrase("Paris, fr")).toEqual({
      city: "Paris",
      region: null,
      country: "FR",
    });
    expect(splitPlacePhrase("Spring Lake, mi")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
  });

  it("claim 3/R12: comma structure wins — the first slot is the city", () => {
    expect(parsePlaceAnswer("Victoria, BC")).toEqual({
      city: "Victoria",
      region: "British Columbia",
      country: "CA",
    });
    expect(parsePlaceAnswer("Peru, Indiana")).toEqual({
      city: "Peru",
      region: "Indiana",
    });
    expect(parsePlaceAnswer("Mexico, Missouri")).toEqual({
      city: "Mexico",
      region: "Missouri",
    });
    expect(parsePlaceAnswer("Paris, Texas")).toEqual({
      city: "Paris",
      region: "Texas",
    });
    expect(parsePlaceAnswer("London, Ontario")).toEqual({
      city: "London",
      region: "Ontario",
      country: "CA",
    });
    expect(parsePlaceAnswer("Berlin, New Hampshire")).toEqual({
      city: "Berlin",
      region: "New Hampshire",
    });
    expect(extractExplicitPlace("weather in Victoria, BC")).toEqual({
      city: "Victoria",
      region: "British Columbia",
      country: "CA",
    });
    expect(extractExplicitPlace("weather in Peru, Indiana")).toEqual({
      city: "Peru",
      region: "Indiana",
    });
    // Controls: round-2 comma shapes unchanged.
    expect(parsePlaceAnswer("Spring Lake, Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("Perth, WA, AU")).toEqual({
      city: "Perth",
      region: "WA",
      country: "AU",
    });
    expect(parsePlaceAnswer("Windsor, Ontario")).toEqual({
      city: "Windsor",
      region: "Ontario",
      country: "CA",
    });
    expect(parsePlaceAnswer("32501, Florida")).toEqual({
      city: "32501",
      region: "Florida",
    });
  });

  it("claim 3/R14: comma-free label+label reads city-first; spoken strips still work", () => {
    expect(parsePlaceAnswer("Victoria BC")).toEqual({
      city: "Victoria",
      region: "British Columbia",
      country: "CA",
    });
    expect(parsePlaceAnswer("Peru Indiana")).toEqual({
      city: "Peru",
      region: "Indiana",
    });
    expect(parsePlaceAnswer("Mexico Missouri")).toEqual({
      city: "Mexico",
      region: "Missouri",
    });
    expect(parsePlaceAnswer("Paris Texas")).toEqual({
      city: "Paris",
      region: "Texas",
    });
    expect(parsePlaceAnswer("London Ontario")).toEqual({
      city: "London",
      region: "Ontario",
      country: "CA",
    });
    expect(parsePlaceAnswer("Berlin New Hampshire")).toEqual({
      city: "Berlin",
      region: "New Hampshire",
    });
    // Spoken region/country-first strips still fire when the
    // remainder is a plausible city.
    expect(parsePlaceAnswer("Michigan Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("Texas Austin")).toEqual({
      city: "Austin",
      region: "Texas",
    });
    expect(parsePlaceAnswer("Ontario Windsor")).toEqual({
      city: "Windsor",
      region: "Ontario",
      country: "CA",
    });
    expect(parsePlaceAnswer("Canada Toronto")).toEqual({
      city: "Toronto",
      region: null,
      country: "CA",
    });
    expect(parsePlaceAnswer("Australia Perth WA")).toEqual({
      city: "Perth",
      region: "WA",
      country: "AU",
    });
    expect(parsePlaceAnswer("New York Albany")).toEqual({
      city: "Albany",
      region: "New York",
    });
    expect(parsePlaceAnswer("Peru Lima")).toEqual({
      city: "Lima",
      region: null,
      country: "PE",
    });
    expect(parsePlaceAnswer("Victoria Melbourne")).toEqual({
      city: "Melbourne",
      region: "Victoria",
      country: "AU",
    });
    expect(parsePlaceAnswer("49456 Spring Lake Michigan")).toEqual({
      city: "49456",
      region: "Michigan",
    });
  });

  it("claim 2/R15: country matching is code-to-code, table is only the name fallback", () => {
    // The claim itself: stated code, geocoder name + code.
    expect(countryMatches("CZ", "Czechia", "CZ")).toBe(true);
    expect(countryMatches("CZ", "Czechia")).toBe(true);
    expect(countryMatches("Czechia", "Czechia", "CZ")).toBe(true);
    expect(countryMatches("Czech Republic", "Czechia", "CZ")).toBe(true);
    expect(normalizeCountry("CZ")).toBe("CZ");
    expect(normalizeCountry("Czechia")).toBe("CZ");
    // A code absent from the table still matches code-to-code,
    // and only code-to-code.
    expect(countryMatches("XK", "Kosovo", "XK")).toBe(true);
    expect(countryMatches("XK", "Kosovo")).toBe(false);
    expect(countryMatches("Kosovo", "Kosovo", "XK")).toBe(true);
    // Wrong country still fails, code or name.
    expect(countryMatches("CZ", "Poland", "PL")).toBe(false);
    expect(countryMatches("CZ", "United States", "US")).toBe(false);
    expect(countryMatches("France", "Germany", "DE")).toBe(false);
    // Table-audit gap class: name-form stated countries that
    // were missing now resolve; colliding/word codes stay
    // name-only so they cannot eat words or region slots.
    expect(normalizeCountry("Austria")).toBe("AT");
    expect(normalizeCountry("Hungary")).toBe("HU");
    expect(normalizeCountry("Slovakia")).toBe("SK");
    expect(normalizeCountry("Iceland")).toBe("IS");
    expect(countryMatches("AT", "Austria", "AT")).toBe(true);
    expect(countryMatches("Austria", "Austria")).toBe(true);
    expect(splitPlacePhrase("Prague, Czechia")).toEqual({
      city: "Prague",
      region: null,
      country: "CZ",
    });
    expect(splitPlacePhrase("Vienna, Austria")).toEqual({
      city: "Vienna",
      region: null,
      country: "AT",
    });
    expect(splitPlacePhrase("Baltimore, MD")).toEqual({
      city: "Baltimore",
      region: "Maryland",
    });
    expect(splitPlacePhrase("Atlanta, Georgia")).toEqual({
      city: "Atlanta",
      region: "Georgia",
    });
    // Name-only codes still read as codes in an explicit comma
    // code slot (R13), and an unknown uppercase leading code
    // strips like a known one — "De" never does (claim 1).
    expect(splitPlacePhrase("Vienna, at")).toEqual({
      city: "Vienna",
      region: null,
      country: "AT",
    });
    expect(splitPlacePhrase("Reykjavik, is")).toEqual({
      city: "Reykjavik",
      region: null,
      country: "IS",
    });
    expect(parsePlaceAnswer("AT Vienna")).toEqual({
      city: "Vienna",
      region: null,
      country: "AT",
    });
    expect(parsePlaceAnswer("XK Pristina")).toEqual({
      city: "Pristina",
      region: null,
      country: "XK",
    });
    expect(parsePlaceAnswer("Austria Vienna")).toEqual({
      city: "Vienna",
      region: null,
      country: "AT",
    });
  });

  it("claim 2: saved Prague/CZ and Pristina/XK answer their own country", async () => {
    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeCtx({
        location: {
          city: "Prague",
          region: null,
          country: "CZ",
          latitude: null,
          longitude: null,
          source: "confirmed",
        },
      }),
    );
    const prague = await detectAndExecuteTool(
      "user_test1",
      "how is the weather today",
    );
    expect(prague.text).toContain("Prague");
    expect(prague.text).not.toContain("Oklahoma");
    expect(prague.text).not.toContain("couldn't find");

    // XK is deliberately absent from the country table: this
    // passes only if the geocoder's country_code is carried
    // through and matched code-to-code (R15).
    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeCtx({
        location: {
          city: "Pristina",
          region: null,
          country: "XK",
          latitude: null,
          longitude: null,
          source: "confirmed",
        },
      }),
    );
    const pristina = await detectAndExecuteTool(
      "user_test1",
      "how is the weather today",
    );
    expect(pristina.text).toContain("Pristina");
    expect(pristina.text).not.toContain("couldn't find");
  });
});

/**
 * PR #1364 review round 4 — leading strips still over-accept in
 * comma-free spoken order. Claims (both executed against the
 * round-3 head):
 *  1. parsePlaceAnswer("FT Worth Texas") became city
 *     "Worth Texas", country "FT": FT is not a country code,
 *     but the unknown-uppercase fallback accepted it as one,
 *     so Texas was never recognized as the region.
 *  2. parsePlaceAnswer("Malta Bend Missouri") became city
 *     "Bend Missouri", country "MT": the leading country-name
 *     strip ate the Missouri town's first word because the
 *     remainder "Bend Missouri" parses as city + state.
 * Controls correct: "Fort Worth Texas", "Ft Worth Texas",
 * "Malta Bend, Missouri" (R12), "Michigan Spring Lake
 * Michigan", "De Pere", "Victoria, BC", "Perth, WA, AU".
 * Rules as written before the fix:
 *
 * R16 A LEADING STRIP MUST EARN ITS PLACE (accounting).
 *    Comma-free spoken order only (R12). Before stripping a
 *    leading region/country label, read the whole phrase
 *    city-first. If that reading already places a recognized
 *    trailing region/country, every word is accounted, and
 *    the leading label strips only when it is consistent
 *    with the trailing label: it duplicates it ("Michigan
 *    Spring Lake Michigan"), governs it (a country over its
 *    own region: "Australia Perth WA", "Canada Toronto
 *    Ontario"), or is governed by it (a region under its
 *    country: "Ontario Windsor Canada", "Michigan Spring
 *    Lake US"). Otherwise the city-first reading wins and
 *    the leading word belongs to the city name ("Malta Bend
 *    Missouri", "FT Worth Texas", "Delaware Water Gap
 *    Pennsylvania", "Kansas City Missouri"). If the
 *    city-first reading places no trailing label, the strip
 *    fires as before when the remainder is a real place
 *    ("Texas Austin", "Canada Toronto", "DE Berlin") — and
 *    that is the only door for the unknown-code fallback: an
 *    unknown uppercase token reads as a country code only
 *    when the remainder carries no recognized trailing
 *    region/country structure of its own ("XK Pristina"
 *    strips; "FT Worth Texas" does not).
 * R17 A GENERIC WORD IS NEVER THE WHOLE REMAINDER CITY.
 *    Extends the claim-5/R14 guard: the remainder after a
 *    strip must not reduce to a lone generic place word as
 *    its city ("City" in "Texas City Texas", "Beach" in
 *    "Virginia Beach Virginia", "Bend" in "Malta Bend") —
 *    that word belongs to the city name in front of it, so
 *    the phrase reads city-first. Limit: the generic list
 *    is a heuristic, not a gazetteer — a real lone-generic
 *    city spoken region-first ("Oregon Bend") also reads
 *    city-first; the fuller name goes to the geocoder
 *    instead of a shortened one.
 */
describe("PR #1364 review round 4 — a leading strip must earn its place", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(makeCtx());
    stubProviderFetch();
  });

  it("claim 1/R16: a city abbreviation is not a country when a trailing region accounts for the phrase", () => {
    expect(parsePlaceAnswer("FT Worth Texas")).toEqual({
      city: "FT Worth",
      region: "Texas",
    });
    // Controls: the spelled-out and capitalized forms already
    // parsed city-first.
    expect(parsePlaceAnswer("Fort Worth Texas")).toEqual({
      city: "Fort Worth",
      region: "Texas",
    });
    expect(parsePlaceAnswer("Ft Worth Texas")).toEqual({
      city: "Ft Worth",
      region: "Texas",
    });
    // Same door, saint abbreviation: "ST" is no country code
    // either, and Missouri already accounts for the phrase.
    expect(parsePlaceAnswer("ST Louis Missouri")).toEqual({
      city: "ST Louis",
      region: "Missouri",
    });
    // No trailing structure: "Worth" alone is a generic word,
    // never the whole remainder city (R17), so nothing strips.
    expect(parsePlaceAnswer("FT Worth")).toEqual({
      city: "FT Worth",
      region: null,
    });
    expect(extractExplicitPlace("weather in FT Worth Texas")).toEqual({
      city: "FT Worth",
      region: "Texas",
    });
    // The unknown-code fallback still fires where it should:
    // no recognized trailing structure of its own (R16).
    expect(parsePlaceAnswer("XK Pristina")).toEqual({
      city: "Pristina",
      region: null,
      country: "XK",
    });
    expect(parsePlaceAnswer("AT Vienna")).toEqual({
      city: "Vienna",
      region: null,
      country: "AT",
    });
    expect(parsePlaceAnswer("DE Berlin")).toEqual({
      city: "Berlin",
      region: null,
      country: "DE",
    });
  });

  it("claim 2/R16: a town first-word that is also a country name stays in the city", () => {
    expect(parsePlaceAnswer("Malta Bend Missouri")).toEqual({
      city: "Malta Bend",
      region: "Missouri",
    });
    // Controls: comma structure already won (R12), and the
    // standard-order reading needs no strip at all.
    expect(parsePlaceAnswer("Malta Bend, Missouri")).toEqual({
      city: "Malta Bend",
      region: "Missouri",
    });
    expect(extractExplicitPlace("weather in Malta Bend Missouri")).toEqual({
      city: "Malta Bend",
      region: "Missouri",
    });
    // No trailing state: "Bend" alone is generic (R17), so
    // the town name stays whole instead of becoming a Malta
    // search.
    expect(parsePlaceAnswer("Malta Bend")).toEqual({
      city: "Malta Bend",
      region: null,
    });
    // Round-3 label+label shapes still read city-first.
    expect(parsePlaceAnswer("Peru Indiana")).toEqual({
      city: "Peru",
      region: "Indiana",
    });
    expect(parsePlaceAnswer("Mexico Missouri")).toEqual({
      city: "Mexico",
      region: "Missouri",
    });
    expect(parsePlaceAnswer("Victoria Texas")).toEqual({
      city: "Victoria",
      region: "Texas",
    });
  });

  it("R16 sibling doors: an inconsistent leading label never eats the city", () => {
    // Region name as town first-word, different trailing
    // state: the city-first reading accounts for every word.
    expect(parsePlaceAnswer("Delaware Water Gap Pennsylvania")).toEqual({
      city: "Delaware Water Gap",
      region: "Pennsylvania",
    });
    expect(parsePlaceAnswer("Kansas City Missouri")).toEqual({
      city: "Kansas City",
      region: "Missouri",
    });
    expect(parsePlaceAnswer("Michigan City Indiana")).toEqual({
      city: "Michigan City",
      region: "Indiana",
    });
    expect(parsePlaceAnswer("Georgia Bend Oregon")).toEqual({
      city: "Georgia Bend",
      region: "Oregon",
    });
    expect(parsePlaceAnswer("Ontario Windsor Michigan")).toEqual({
      city: "Ontario Windsor",
      region: "Michigan",
    });
  });

  it("R16: consistent leading labels still strip — duplicate, governing, governed", () => {
    // Duplicate trailing label (Larry's exact shape).
    expect(parsePlaceAnswer("Michigan Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("49456 Spring Lake Michigan")).toEqual({
      city: "49456",
      region: "Michigan",
    });
    // Country governing its own trailing region.
    expect(parsePlaceAnswer("Australia Perth WA")).toEqual({
      city: "Perth",
      region: "WA",
      country: "AU",
    });
    expect(parsePlaceAnswer("Canada Toronto Ontario")).toEqual({
      city: "Toronto",
      region: "Ontario",
      country: "CA",
    });
    expect(parsePlaceAnswer("US Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
      country: "US",
    });
    // Region governed by its trailing country.
    expect(parsePlaceAnswer("Ontario Windsor Canada")).toEqual({
      city: "Windsor",
      region: "Ontario",
      country: "CA",
    });
    expect(parsePlaceAnswer("Michigan Spring Lake US")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
      country: "US",
    });
    // Duplicate country, code then name.
    expect(parsePlaceAnswer("DE Berlin Germany")).toEqual({
      city: "Berlin",
      region: null,
      country: "DE",
    });
    // Region repeated as its code: the trailing code reads
    // inside the leading region's country.
    expect(parsePlaceAnswer("Western Australia Perth WA")).toEqual({
      city: "Perth",
      region: "Western Australia",
      country: "AU",
    });
    // No trailing structure: genuine spoken strips unchanged.
    expect(parsePlaceAnswer("Texas Austin")).toEqual({
      city: "Austin",
      region: "Texas",
    });
    expect(parsePlaceAnswer("Canada Toronto")).toEqual({
      city: "Toronto",
      region: null,
      country: "CA",
    });
    expect(parsePlaceAnswer("Ontario Windsor")).toEqual({
      city: "Windsor",
      region: "Ontario",
      country: "CA",
    });
    expect(parsePlaceAnswer("New York Albany")).toEqual({
      city: "Albany",
      region: "New York",
    });
    expect(parsePlaceAnswer("Victoria Melbourne")).toEqual({
      city: "Melbourne",
      region: "Victoria",
      country: "AU",
    });
    expect(parsePlaceAnswer("Peru Lima")).toEqual({
      city: "Lima",
      region: null,
      country: "PE",
    });
    // Controls that never strip.
    expect(parsePlaceAnswer("Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("De Pere")).toEqual({
      city: "De Pere",
      region: null,
    });
    expect(parsePlaceAnswer("Victoria, BC")).toEqual({
      city: "Victoria",
      region: "British Columbia",
      country: "CA",
    });
    expect(parsePlaceAnswer("Perth, WA, AU")).toEqual({
      city: "Perth",
      region: "WA",
      country: "AU",
    });
  });

  it("R17: a generic word is never the whole remainder city", () => {
    expect(parsePlaceAnswer("Virginia Beach Virginia")).toEqual({
      city: "Virginia Beach",
      region: "Virginia",
    });
    expect(parsePlaceAnswer("Virginia Beach")).toEqual({
      city: "Virginia Beach",
      region: null,
    });
    expect(parsePlaceAnswer("Texas City Texas")).toEqual({
      city: "Texas City",
      region: "Texas",
    });
    // Region-first with the full city name still strips.
    expect(parsePlaceAnswer("Virginia Virginia Beach")).toEqual({
      city: "Virginia Beach",
      region: "Virginia",
    });
    expect(parsePlaceAnswer("Florida Miami Beach")).toEqual({
      city: "Miami Beach",
      region: "Florida",
    });
    // Documented limit (R17): Bend, Oregon is a real
    // lone-generic city; spoken region-first it reads
    // city-first and the fuller name goes to the geocoder.
    expect(parsePlaceAnswer("Oregon Bend")).toEqual({
      city: "Oregon Bend",
      region: null,
    });
  });
});

/**
 * Larry's live retest on production 632ce3db (2026-12-23 ~19:47
 * ET, voice turns): "all right what is the weather like for in
 * Spring Lake Michigan" answered "I couldn't find 'in Spring
 * Lake' in Michigan" — the extractor's lazy pattern matched the
 * FIRST preposition ("for") and captured the second one ("in")
 * into the city. "Spring Lake Michigan what's the weather like"
 * got the same error: the place-first shape extracted nothing,
 * so history reuse inherited the bad capture from the prior turn.
 *
 * R18 A CAPTURED CITY NEVER BEGINS WITH A SENTENCE WORD. A
 *    preposition/filler stack before a place ("for in", "over
 *    in", "near in", "at in", "around", "like in") belongs to
 *    the sentence, not the place; capture starts after the
 *    whole stack, at every door — weather extraction, time
 *    intent, and the bare place answer. Every word accounted:
 *    sentence words are not place words. Tradeoff stated
 *    plainly: a genuine multi-word city whose first word is one
 *    of these prepositions would lose that word; no such city
 *    is known in the test corpus, and single-token names
 *    ("Overland Park", "Atwater") are untouched because the
 *    strip is whole-word only.
 * R19 A PLACE STATED FIRST IS THE STATED PLACE. "Spring Lake
 *    Michigan what's the weather like" names its place before
 *    the weather question; extraction reads it instead of
 *    falling back to history or saved location. Conservative:
 *    the leading phrase must parse as a place with no sentence
 *    words in it, and the tail must be a weather question.
 */
describe("fast-lane retest — preposition captured into the city", () => {
  it("R18: Larry's exact first sentence captures Spring Lake, not 'in Spring Lake'", () => {
    expect(
      extractExplicitPlace(
        "all right what is the weather like for in Spring Lake Michigan",
      ),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
  });

  it("R19: Larry's exact second sentence states its place first", () => {
    expect(
      extractExplicitPlace("Spring Lake Michigan what's the weather like"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
  });

  it("R18: a stacked preposition stack belongs to the sentence", () => {
    expect(extractExplicitPlace("weather for in Grand Haven")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(
      extractExplicitPlace("forecast for in Grand Haven Michigan"),
    ).toEqual({ city: "Grand Haven", region: "Michigan" });
    expect(extractExplicitPlace("weather near in Grand Haven")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(extractExplicitPlace("what's the weather at in Grand Haven")).toEqual(
      { city: "Grand Haven", region: null },
    );
    expect(extractExplicitPlace("weather in in Grand Haven")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(extractExplicitPlace("weather over in Grand Haven")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(extractExplicitPlace("weather around Grand Haven")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(extractExplicitPlace("weather for Spring Lake")).toEqual({
      city: "Spring Lake",
      region: null,
    });
    expect(
      extractExplicitPlace(
        "hey so what is the weather like for in Spring Lake Michigan",
      ),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
  });

  it("R19: place-first weather questions, with and without a leading preposition", () => {
    expect(
      extractExplicitPlace("Grand Haven Michigan, what's the weather like"),
    ).toEqual({ city: "Grand Haven", region: "Michigan" });
    expect(
      extractExplicitPlace("in Spring Lake Michigan what's the weather like"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(
      extractExplicitPlace("Grand Haven what's the weather like"),
    ).toEqual({ city: "Grand Haven", region: null });
    // Controls: no stated place, no extraction.
    expect(extractExplicitPlace("tomorrow what's the weather like")).toBeNull();
    expect(extractExplicitPlace("hey what's the weather like")).toBeNull();
    expect(extractExplicitPlace("what's the weather like")).toBeNull();
    expect(extractExplicitPlace("how is the weather today")).toBeNull();
  });

  it("R18: the time door reads the same stack", () => {
    expect(detectTimeIntent("what time is it in Spring Lake Michigan")).toEqual(
      { place: "Spring Lake Michigan" },
    );
    expect(
      detectTimeIntent("what time is it for in Spring Lake Michigan"),
    ).toEqual({ place: "Spring Lake Michigan" });
    expect(detectTimeIntent("what time is it over in Grand Haven")).toEqual({
      place: "Grand Haven",
    });
    expect(detectTimeIntent("what time is it around Grand Haven")).toEqual({
      place: "Grand Haven",
    });
  });

  it("R18: a bare place answer never begins with a sentence word", () => {
    expect(parsePlaceAnswer("in Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("for Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("over in Grand Haven")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(parsePlaceAnswer("in Spring Lake, Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
  });

  it("R18 sibling doors: forecast words and a preposition before the region", () => {
    expect(
      extractExplicitPlace(
        "what is the weather for tomorrow in Grand Haven Michigan",
      ),
    ).toEqual({ city: "Grand Haven", region: "Michigan" });
    expect(
      extractExplicitPlace("Spring Lake in Michigan what's the weather like"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(
      extractExplicitPlace("weather in Spring Lake in Michigan"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(parsePlaceAnswer("Spring Lake in Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("hey Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
  });

  it("preserved: genuine multi-word cities and non-places", () => {
    expect(extractExplicitPlace("weather in New York City")).toEqual({
      city: "New York City",
      region: null,
    });
    expect(extractExplicitPlace("weather in Kansas City Missouri")).toEqual({
      city: "Kansas City",
      region: "Missouri",
    });
    expect(extractExplicitPlace("weather in De Pere, Wisconsin")).toEqual({
      city: "De Pere",
      region: "Wisconsin",
    });
    expect(extractExplicitPlace("weather in Malta Bend Missouri")).toEqual({
      city: "Malta Bend",
      region: "Missouri",
    });
    expect(extractExplicitPlace("weather in the morning")).toBeNull();
    expect(extractExplicitPlace("weather in spring")).toBeNull();
    expect(parsePlaceAnswer("Michigan Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
  });
});

/**
 * PR #1365 review (seven claims, triaged by execution; claim 3
 * refuted as stated, its longer-stack sibling real). The
 * R18/R19 doors accepted sentence words as places and never
 * retried past a rejected first capture.
 *
 * R20 SENTENCE WORDS ARE NEVER PLACES, FULL CLASS. R18's class
 *    extends beyond prepositions: adjectives (local, hourly,
 *    current, daily), time words (noon, midnight, morning,
 *    afternoon, evening, tonight, today, tomorrow), deictics
 *    (here, there, home, me), and filler (well, all right,
 *    hey, so, okay) belong to the sentence at every door. A
 *    capture consisting of or beginning with such words is
 *    never accepted as-is: the reader strips the stack where
 *    that reading is unambiguous, retries past it (R21), or
 *    falls through to saved location, device timezone, or the
 *    city ask, in that order. Limits stated plainly: whole-
 *    word only; a time/deictic word strips only when a
 *    preposition follows it, so genuine names keep their
 *    first word ("Morning Sun Iowa", "Home Pennsylvania");
 *    an adjective/filler first-word city would lose that
 *    word (none known in the corpus); a lone sentence word
 *    is never a place, however it is capitalized.
 * R21 RETRY PAST A REJECTED CAPTURE. The weather scan tries
 *    every preposition after the keyword, in order; the
 *    first clean capture wins. A capture that needed
 *    sentence-word stripping is a fallback only, so a later
 *    clean capture carrying the stated region beats an
 *    earlier truncated stack ("weather for tomorrow morning
 *    in Kansas City KS" keeps Kansas). Every word accounted:
 *    the stated place wins over sentence furniture ("weather
 *    for a run in Grand Haven" finds Grand Haven).
 * R22 PLACE-FIRST PUNCTUATION BOUNDS THE PLACE. Sentence
 *    terminators (period, exclamation, question mark,
 *    em-dash) bound the leading place like comma does:
 *    "Spring Lake Michigan. What's the weather like" states
 *    its place first.
 */
describe("PR #1365 review — sentence words are never places", () => {
  it("claim 1: local/hourly/current weather states no place", () => {
    expect(extractExplicitPlace("local weather")).toBeNull();
    expect(extractExplicitPlace("hourly weather")).toBeNull();
    expect(extractExplicitPlace("current weather")).toBeNull();
    expect(extractExplicitPlace("daily forecast")).toBeNull();
    expect(extractExplicitPlace("what's the local weather")).toBeNull();
    // A stated place after the adjective still wins.
    expect(extractExplicitPlace("local weather in Grand Haven")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(extractExplicitPlace("hourly weather for Grand Haven")).toEqual({
      city: "Grand Haven",
      region: null,
    });
  });

  it("claim 2: noon is a time, never the city", () => {
    expect(
      extractExplicitPlace("What's the weather around noon?"),
    ).toBeNull();
    expect(
      extractExplicitPlace("Boston, what's the weather around noon?"),
    ).toEqual({ city: "Boston", region: null });
    expect(extractExplicitPlace("weather at noon")).toBeNull();
    expect(extractExplicitPlace("weather around midnight")).toBeNull();
    expect(
      extractExplicitPlace("Grand Haven, what's the weather around noon?"),
    ).toEqual({ city: "Grand Haven", region: null });
  });

  it("claim 3 sibling: a longer sentence stack keeps the stated region", () => {
    expect(
      extractExplicitPlace("weather for tomorrow morning in Kansas City KS"),
    ).toEqual({ city: "Kansas City", region: "Kansas" });
    expect(
      extractExplicitPlace("weather for tomorrow morning in Kansas City MO"),
    ).toEqual({ city: "Kansas City", region: "Missouri" });
    expect(
      extractExplicitPlace(
        "weather for tomorrow morning in Grand Haven Michigan",
      ),
    ).toEqual({ city: "Grand Haven", region: "Michigan" });
    // Refuted-as-stated control stays correct.
    expect(
      extractExplicitPlace("weather for tomorrow in Kansas City KS"),
    ).toEqual({ city: "Kansas City", region: "Kansas" });
  });

  it("claim 4: here/home time asks fall through to the device timezone", () => {
    expect(detectTimeIntent("what time is it around here")).toEqual({
      place: null,
    });
    expect(detectTimeIntent("what's the time over here")).toEqual({
      place: null,
    });
    expect(detectTimeIntent("what time is it near here")).toEqual({
      place: null,
    });
    expect(detectTimeIntent("what time is it at home")).toEqual({
      place: null,
    });
    expect(detectTimeIntent("what time is it near me")).toEqual({
      place: null,
    });
    // Stated places still read as places at the time door.
    expect(detectTimeIntent("what time is it in Grand Haven")).toEqual({
      place: "Grand Haven",
    });
    expect(detectTimeIntent("what time is it around Grand Haven")).toEqual({
      place: "Grand Haven",
    });
  });

  it("claim 5: the scan retries past furniture to the stated city", () => {
    expect(extractExplicitPlace("weather for a run in Grand Haven")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(
      extractExplicitPlace("weather near the lake in Grand Haven"),
    ).toEqual({ city: "Grand Haven", region: null });
    expect(
      extractExplicitPlace("weather around here in Grand Haven"),
    ).toEqual({ city: "Grand Haven", region: null });
    expect(
      extractExplicitPlace("weather around noon in Grand Haven"),
    ).toEqual({ city: "Grand Haven", region: null });
    expect(
      extractExplicitPlace("weather for the morning in Grand Haven Michigan"),
    ).toEqual({ city: "Grand Haven", region: "Michigan" });
  });

  it("claim 6: filler never becomes a city at any door", () => {
    expect(parsePlaceAnswer("well, Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("hey, Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("all right, Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("well Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(extractExplicitPlace("all right what's the weather like")).toBeNull();
    expect(extractExplicitPlace("well what's the weather like")).toBeNull();
    expect(parsePlaceAnswer("at home")).toBeNull();
    expect(parsePlaceAnswer("around here")).toBeNull();
  });

  it("claim 7: place-first punctuation bounds the leading place", () => {
    expect(
      extractExplicitPlace("Spring Lake Michigan. What's the weather like"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(
      extractExplicitPlace("Spring Lake Michigan! What's the weather like"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(
      extractExplicitPlace("Spring Lake Michigan — what's the weather like"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(
      extractExplicitPlace("Grand Haven. Weather?"),
    ).toEqual({ city: "Grand Haven", region: null });
    // Sibling: an abbreviation period is not a sentence bound.
    expect(extractExplicitPlace("weather in St. Louis Missouri")).toEqual({
      city: "St Louis",
      region: "Missouri",
    });
    expect(
      extractExplicitPlace("St. Louis Missouri. What's the weather like"),
    ).toEqual({ city: "St Louis", region: "Missouri" });
    expect(extractExplicitPlace("weather in Boston. It is cold")).toEqual({
      city: "Boston",
      region: null,
    });
    // Sibling: the time door retries past furniture too (R21).
    expect(
      detectTimeIntent("what time is it for a run in Grand Haven"),
    ).toEqual({ place: "Grand Haven" });
    expect(
      detectTimeIntent("what time is it in Spring Lake in Michigan"),
    ).toEqual({ place: "Spring Lake Michigan" });
  });

  it("preserved: genuine cities, Larry's sentences, honest fallthrough", () => {
    expect(
      extractExplicitPlace(
        "all right what is the weather like for in Spring Lake Michigan",
      ),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(
      extractExplicitPlace("Spring Lake Michigan what's the weather like"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(extractExplicitPlace("weather in New York City")).toEqual({
      city: "New York City",
      region: null,
    });
    expect(extractExplicitPlace("weather in Kansas City Missouri")).toEqual({
      city: "Kansas City",
      region: "Missouri",
    });
    expect(extractExplicitPlace("weather in De Pere, Wisconsin")).toEqual({
      city: "De Pere",
      region: "Wisconsin",
    });
    expect(extractExplicitPlace("weather in Malta Bend Missouri")).toEqual({
      city: "Malta Bend",
      region: "Missouri",
    });
    expect(extractExplicitPlace("weather in Grand Haven")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    // Time/deictic first words keep genuine names (R20 limit).
    expect(extractExplicitPlace("weather in Morning Sun Iowa")).toEqual({
      city: "Morning Sun",
      region: "Iowa",
    });
    expect(extractExplicitPlace("weather in Home Pennsylvania")).toEqual({
      city: "Home",
      region: "Pennsylvania",
    });
    expect(parsePlaceAnswer("Home, Pennsylvania")).toEqual({
      city: "Home",
      region: "Pennsylvania",
    });
    expect(extractExplicitPlace("weather around here")).toBeNull();
    expect(extractExplicitPlace("weather near me")).toBeNull();
    expect(parsePlaceAnswer("local")).toBeNull();
    expect(parsePlaceAnswer("noon")).toBeNull();
    expect(parsePlaceAnswer("Michigan Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("49456 Spring Lake Michigan")).toEqual({
      city: "49456",
      region: "Michigan",
    });
  });
});

/**
 * PR #1365 review round 2 (five claims, triaged by execution).
 * The R18–R22 doors still disagreed about sentence boundaries,
 * tail vocabulary, and genuine names/codes.
 *
 * R23 SENTENCE BOUNDARIES BOUND BOTH SIDES. A place-first
 *    reading starts after the last sentence boundary before
 *    the weather tail; an earlier sentence never enters the
 *    city. A sentence-ending region/country code ends the
 *    capture — the abbreviation exception is for "St. Louis"
 *    shapes at the start of a place, never for swallowing the
 *    following sentence ("Portland OR. Thanks!").
 * R24 TAIL-VOCABULARY PARITY, FIRST KEYWORD WINS. The
 *    place-first door accepts the same weather-question
 *    vocabulary as the main extractor (rain, snow, how
 *    hot/cold, is-it forms, forecast forms) and cuts at the
 *    first tail keyword, never the last ("Spring Lake
 *    Michigan weather forecast" states Spring Lake).
 * R25 DOOR PARITY FOR GENUINE NAMES AND CODES. Whatever the
 *    extract door accepts, the place-first door accepts:
 *    a genuine sentence-word name carrying its region
 *    ("Home Pennsylvania") and a lowercase code in its comma
 *    slot ("Springfield, il") read the same at every door;
 *    comma structure survives validation intact.
 */
describe("PR #1365 review round 2 — boundaries and door parity", () => {
  it("claim 1: a sentence-ending state code ends the capture", () => {
    expect(extractExplicitPlace("Weather in Portland OR. Thanks!")).toEqual({
      city: "Portland",
      region: "Oregon",
    });
    expect(
      extractExplicitPlace("weather in Portland, OR. Thanks!"),
    ).toEqual({ city: "Portland", region: "Oregon" });
    expect(
      extractExplicitPlace("weather in Springfield IL. Thanks"),
    ).toEqual({ city: "Springfield", region: "Illinois" });
    expect(
      extractExplicitPlace("weather in Springfield il. Thanks"),
    ).toEqual({ city: "Springfield", region: "Illinois" });
    // Controls: no following sentence, and the abbreviation
    // exception still keeps "St. Louis" whole.
    expect(extractExplicitPlace("weather in Portland OR")).toEqual({
      city: "Portland",
      region: "Oregon",
    });
    expect(
      extractExplicitPlace("weather in St. Louis Missouri. Thanks"),
    ).toEqual({ city: "St Louis", region: "Missouri" });
    expect(
      extractExplicitPlace("weather in Mt. Pleasant Michigan. Thanks"),
    ).toEqual({ city: "Mt Pleasant", region: "Michigan" });
    // Sibling doors: the time and bare-answer doors bound the
    // following sentence the same way.
    expect(
      detectTimeIntent("what time is it in Portland OR. Thanks"),
    ).toEqual({ place: "Portland OR" });
    expect(parsePlaceAnswer("Portland OR. Thanks")).toEqual({
      city: "Portland",
      region: "Oregon",
    });
  });

  it("claim 2: lowercase comma-slot codes survive at every door", () => {
    expect(
      extractExplicitPlace("Springfield, il, what's the weather?"),
    ).toEqual({ city: "Springfield", region: "Illinois" });
    expect(
      extractExplicitPlace("Springfield, IL, what's the weather?"),
    ).toEqual({ city: "Springfield", region: "Illinois" });
    expect(extractExplicitPlace("Springfield, il weather")).toEqual({
      city: "Springfield",
      region: "Illinois",
    });
    expect(
      extractExplicitPlace("weather in Springfield, il"),
    ).toEqual({ city: "Springfield", region: "Illinois" });
    expect(parsePlaceAnswer("Springfield, il")).toEqual({
      city: "Springfield",
      region: "Illinois",
    });
    expect(
      detectTimeIntent("what time is it in Springfield, il"),
    ).toEqual({ place: "Springfield, il" });
    // Earlier sentence plus lowercase code, together.
    expect(
      extractExplicitPlace("Thanks. Springfield, il, what's the weather?"),
    ).toEqual({ city: "Springfield", region: "Illinois" });
  });

  it("claim 3: Home Pennsylvania reads the same place-first", () => {
    expect(
      extractExplicitPlace("Home Pennsylvania, what's the weather?"),
    ).toEqual({ city: "Home", region: "Pennsylvania" });
    expect(
      extractExplicitPlace("Home, Pennsylvania, what's the weather?"),
    ).toEqual({ city: "Home", region: "Pennsylvania" });
    expect(extractExplicitPlace("Home Pennsylvania weather")).toEqual({
      city: "Home",
      region: "Pennsylvania",
    });
    expect(
      extractExplicitPlace("weather in Home Pennsylvania"),
    ).toEqual({ city: "Home", region: "Pennsylvania" });
    expect(parsePlaceAnswer("Home Pennsylvania")).toEqual({
      city: "Home",
      region: "Pennsylvania",
    });
    // A lone sentence word still states no place.
    expect(extractExplicitPlace("Home weather")).toBeNull();
    expect(extractExplicitPlace("Morning Sun Iowa weather")).toEqual({
      city: "Morning Sun",
      region: "Iowa",
    });
  });

  it("claim 4: an earlier sentence never enters the city", () => {
    expect(
      extractExplicitPlace(
        "Good morning. Spring Lake Michigan. What's the weather like",
      ),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(
      extractExplicitPlace(
        "It's cold. Spring Lake Michigan. What's the weather like",
      ),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(extractExplicitPlace("Thanks. Grand Haven weather")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(extractExplicitPlace("No. Grand Haven weather")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(
      extractExplicitPlace("Good morning! Spring Lake Michigan weather"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(
      extractExplicitPlace("Thanks — Grand Haven weather"),
    ).toEqual({ city: "Grand Haven", region: null });
    // Abbreviation periods inside the place segment are not
    // boundaries, even after an earlier sentence.
    expect(
      extractExplicitPlace("Thanks. St. Louis Missouri weather"),
    ).toEqual({ city: "St Louis", region: "Missouri" });
    // Sibling door: a bare answer's earlier sentence likewise.
    expect(parsePlaceAnswer("Thanks. Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
  });

  it("claim 5: place-first tails speak the full weather vocabulary", () => {
    const springLake = { city: "Spring Lake", region: "Michigan" };
    expect(
      extractExplicitPlace("Spring Lake Michigan, is it going to rain?"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan, is it going to snow?"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan how hot is it?"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan how cold is it?"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan, is it raining?"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan, is it snowing?"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan weather forecast"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan rain forecast"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan forecast"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan. What's the weather like"),
    ).toEqual(springLake);
    // A non-weather tail still states no weather place.
    expect(
      extractExplicitPlace("Spring Lake Michigan is nice"),
    ).toBeNull();
  });

  it("sibling audit: boundary and parity asymmetries between doors", () => {
    const springLake = { city: "Spring Lake", region: "Michigan" };
    // Filler sentences around the place statement, both sides.
    expect(
      extractExplicitPlace("Spring Lake Michigan. Thanks. What's the weather like"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Thanks. Spring Lake Michigan, is it going to rain?"),
    ).toEqual(springLake);
    expect(extractExplicitPlace("Thanks; Grand Haven weather")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(
      extractExplicitPlace("Dr. Smith called. Grand Haven weather"),
    ).toEqual({ city: "Grand Haven", region: null });
    // Lowercase boundary codes at the other doors.
    expect(
      extractExplicitPlace("Springfield il. What's the weather like"),
    ).toEqual({ city: "Springfield", region: "Illinois" });
    expect(parsePlaceAnswer("Springfield il. Thanks")).toEqual({
      city: "Springfield",
      region: "Illinois",
    });
    expect(
      detectTimeIntent("what time is it in Springfield il. Thanks"),
    ).toEqual({ place: "Springfield IL" });
    // Tail vocabulary beyond the claim shapes.
    expect(extractExplicitPlace("Spring Lake Michigan wind")).toEqual(
      springLake,
    );
    expect(extractExplicitPlace("Spring Lake Michigan humidity")).toEqual(
      springLake,
    );
    expect(
      extractExplicitPlace("Spring Lake Michigan, what should i wear?"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan, do i need an umbrella?"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan forecast weather"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Grand Haven weather around noon"),
    ).toEqual({ city: "Grand Haven", region: null });
    // Keyword-bearing and conditional-word city names survive.
    expect(extractExplicitPlace("Snow Hill Maryland weather")).toEqual({
      city: "Snow Hill",
      region: "Maryland",
    });
    expect(extractExplicitPlace("Wind Gap Pennsylvania weather")).toEqual({
      city: "Wind Gap",
      region: "Pennsylvania",
    });
    expect(extractExplicitPlace("Evening Shade Arkansas weather")).toEqual({
      city: "Evening Shade",
      region: "Arkansas",
    });
    // Initialism codes read like their code form at both doors.
    expect(extractExplicitPlace("Washington D.C. weather")).toEqual({
      city: "Washington",
      region: "District of Columbia",
    });
    expect(
      extractExplicitPlace("weather in Washington D.C. Thanks"),
    ).toEqual({ city: "Washington", region: "District of Columbia" });
    // Lowercase country code keeps its comma slot place-first.
    expect(extractExplicitPlace("Vienna, at, what's the weather?")).toEqual({
      city: "Vienna",
      region: null,
      country: "AT",
    });
    // A bare answer with two non-filler sentences is a new topic.
    expect(parsePlaceAnswer("It is cold. Spring Lake Michigan")).toBeNull();
    // An earlier weather sentence never blocks a later
    // place-first statement, and natural rain tails read too.
    expect(
      extractExplicitPlace("What's the weather like. Spring Lake Michigan weather"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan, how is it going to rain?"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan, any rain?"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan, rain coming?"),
    ).toEqual(springLake);
    expect(extractExplicitPlace("what's the weather forecast")).toBeNull();
    expect(extractExplicitPlace("noon weather forecast")).toBeNull();
  });

  it("preserved: Larry's sentences and genuine cities at every door", () => {
    expect(
      extractExplicitPlace(
        "all right what is the weather like for in Spring Lake Michigan",
      ),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(
      extractExplicitPlace("Spring Lake Michigan what's the weather like"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(extractExplicitPlace("New York City weather")).toEqual({
      city: "New York City",
      region: null,
    });
    expect(extractExplicitPlace("Kansas City Missouri weather")).toEqual({
      city: "Kansas City",
      region: "Missouri",
    });
    expect(extractExplicitPlace("De Pere Wisconsin weather")).toEqual({
      city: "De Pere",
      region: "Wisconsin",
    });
    expect(extractExplicitPlace("Malta Bend Missouri weather")).toEqual({
      city: "Malta Bend",
      region: "Missouri",
    });
    expect(extractExplicitPlace("St. Louis Missouri weather")).toEqual({
      city: "St Louis",
      region: "Missouri",
    });
    expect(parsePlaceAnswer("Michigan Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("49456 Spring Lake Michigan")).toEqual({
      city: "49456",
      region: "Michigan",
    });
  });
});

/**
 * PR #1365 review round 3 (five claims, triaged by execution).
 * Filler captured as cities, spoken-form tails distorted names,
 * polite suffixes lost cities, and mid-name abbreviations cut
 * names short.
 *
 * R26 FILLER/GREETING PHRASES ARE NEVER PLACES. A leading
 *    filler phrase ("thanks", "thank you", "good morning",
 *    "hello", "I wonder", and kin) is skipped when a place
 *    follows it and rejected when none does — the same at
 *    the place-first, extract, bare-answer, and time doors.
 *    A placeless question with filler on it falls through to
 *    saved/history location or the city ask, honestly; the
 *    filler never captures as the city.
 * R27 SPOKEN-FORM TAILS AND POLITE SUFFIXES. Apostrophe-less
 *    question words ("whats", "hows") are tail vocabulary
 *    exactly like "what's"/"how's", and polite suffixes end
 *    a bare tail with or without their comma ("weather,
 *    please" reads like "weather please"; ", thanks" kin).
 * R28 MID-NAME ABBREVIATIONS. "St."/"Mt."/"Ft." after a
 *    directional or name word ("North St. Paul", "Port St.
 *    Lucie") keeps its period mid-name, not only at place
 *    start. A sentence starter after the abbreviation
 *    ("Main St. Thanks") and a sentence-ending code
 *    ("Portland OR. Thanks") still bound the capture (R23).
 */
describe("PR #1365 review round 3 — filler, spoken tails, abbreviations", () => {
  it("claim 1: mid-name St. keeps the whole city at every door", () => {
    expect(parsePlaceAnswer("North St. Paul, Minnesota")).toEqual({
      city: "North St Paul",
      region: "Minnesota",
    });
    expect(parsePlaceAnswer("East St. Louis, Illinois")).toEqual({
      city: "East St Louis",
      region: "Illinois",
    });
    expect(parsePlaceAnswer("Port St. Lucie, Florida")).toEqual({
      city: "Port St Lucie",
      region: "Florida",
    });
    expect(
      detectTimeIntent("What time is it in North St. Paul, Minnesota?"),
    ).toEqual({ place: "North St. Paul, Minnesota" });
    expect(
      extractExplicitPlace("weather in North St. Paul, Minnesota"),
    ).toEqual({ city: "North St Paul", region: "Minnesota" });
    expect(
      extractExplicitPlace("North St. Paul, Minnesota, what's the weather?"),
    ).toEqual({ city: "North St Paul", region: "Minnesota" });
    expect(
      extractExplicitPlace("North St. Paul Minnesota weather"),
    ).toEqual({ city: "North St Paul", region: "Minnesota" });
    // Lowercase transcription shape reads the same way.
    expect(
      extractExplicitPlace("weather in north st. paul, minnesota"),
    ).toEqual({ city: "north st paul", region: "Minnesota" });
    // Controls: place-start abbreviation, and R23 boundaries
    // a sentence starter / sentence-ending code still make.
    expect(parsePlaceAnswer("St. Paul, Minnesota")).toEqual({
      city: "St Paul",
      region: "Minnesota",
    });
    expect(extractExplicitPlace("Weather in Portland OR. Thanks!")).toEqual({
      city: "Portland",
      region: "Oregon",
    });
    expect(
      extractExplicitPlace("weather in St. Louis Missouri. Thanks"),
    ).toEqual({ city: "St Louis", region: "Missouri" });
  });

  it("claim 2: apostrophe-less whats/hows are tail vocabulary", () => {
    expect(extractExplicitPlace("Boston whats the weather like?")).toEqual({
      city: "Boston",
      region: null,
    });
    expect(extractExplicitPlace("Boston hows the weather?")).toEqual({
      city: "Boston",
      region: null,
    });
    expect(
      extractExplicitPlace("Spring Lake Michigan whats the weather like"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(extractExplicitPlace("Boston, whats the weather like?")).toEqual({
      city: "Boston",
      region: null,
    });
    expect(extractExplicitPlace("Boston whats the temperature?")).toEqual({
      city: "Boston",
      region: null,
    });
    // Curly-apostrophe transcription form reads the same.
    expect(extractExplicitPlace("Boston what’s the weather like?")).toEqual({
      city: "Boston",
      region: null,
    });
    // Spoken gonna-rain tail, and the extract door unchanged.
    expect(extractExplicitPlace("Boston gonna rain?")).toEqual({
      city: "Boston",
      region: null,
    });
    expect(extractExplicitPlace("whats the weather in Boston")).toEqual({
      city: "Boston",
      region: null,
    });
    expect(extractExplicitPlace("Boston what's the weather like?")).toEqual({
      city: "Boston",
      region: null,
    });
  });

  it("claim 3: filler never replaces the saved location", () => {
    expect(extractExplicitPlace("I wonder, is it going to rain?")).toBeNull();
    expect(extractExplicitPlace("is it going to rain?")).toBeNull();
    expect(
      extractExplicitPlace("Just wondering, is it going to rain?"),
    ).toBeNull();
    expect(
      extractExplicitPlace("I was wondering, what's the weather like?"),
    ).toBeNull();
    // The same filler with a stated place reads the place.
    expect(extractExplicitPlace("I wonder, Grand Haven weather")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(
      extractExplicitPlace("I wonder what the weather is in Grand Haven"),
    ).toEqual({ city: "Grand Haven", region: null });
  });

  it("claim 4: greetings are never cities, at any door", () => {
    expect(extractExplicitPlace("Thanks! What's the weather like?")).toBeNull();
    expect(
      extractExplicitPlace("Good morning. What's the weather like?"),
    ).toBeNull();
    expect(extractExplicitPlace("Thanks, Grand Haven weather")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(extractExplicitPlace("Good morning, Grand Haven weather")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(extractExplicitPlace("Hello, Grand Haven weather")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(extractExplicitPlace("Thank you, Grand Haven weather")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(extractExplicitPlace("Hello! What's the weather like?")).toBeNull();
    // Bare-answer and time doors read filler the same way.
    expect(parsePlaceAnswer("Thanks, Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("Good morning, Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("Thanks")).toBeNull();
    expect(detectTimeIntent("thanks, what time is it")).toEqual({
      place: null,
    });
    expect(detectTimeIntent("what time is it in Grand Haven, thanks")).toEqual(
      { place: "Grand Haven" },
    );
  });

  it("claim 5: polite suffixes end a bare tail, comma or not", () => {
    const springLake = { city: "Spring Lake", region: "Michigan" };
    expect(
      extractExplicitPlace("Spring Lake Michigan weather, please"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan forecast, please"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan weather please"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan weather, thanks"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan weather, thank you"),
    ).toEqual(springLake);
    expect(extractExplicitPlace("Grand Haven weather, please!")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    // Sibling doors: polite suffixes after a stated place.
    expect(parsePlaceAnswer("Spring Lake Michigan, please")).toEqual(
      springLake,
    );
    expect(parsePlaceAnswer("Spring Lake Michigan, thanks")).toEqual(
      springLake,
    );
    expect(extractExplicitPlace("weather in Grand Haven, thanks")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(detectTimeIntent("what time is it in Grand Haven, please")).toEqual(
      { place: "Grand Haven" },
    );
  });

  it("sibling audit: filler and spoken forms across the doors", () => {
    const springLake = { city: "Spring Lake", region: "Michigan" };
    // Filler before a place-first statement, every shape.
    expect(
      extractExplicitPlace("Thanks, Spring Lake Michigan, is it going to rain?"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Good evening, Spring Lake Michigan weather"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Excuse me, Spring Lake Michigan weather"),
    ).toEqual(springLake);
    expect(extractExplicitPlace("Please, Grand Haven weather")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(extractExplicitPlace("Sorry, Grand Haven weather")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(
      extractExplicitPlace("Thanks so much, Grand Haven weather"),
    ).toEqual({ city: "Grand Haven", region: null });
    expect(
      extractExplicitPlace("Good morning everyone, Grand Haven weather"),
    ).toEqual({ city: "Grand Haven", region: null });
    expect(extractExplicitPlace("Hi there, Grand Haven weather")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(extractExplicitPlace("Hello there, Grand Haven weather")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    // Filler with no place stated falls through honestly.
    expect(extractExplicitPlace("Good evening. Is it going to snow?")).toBeNull();
    expect(extractExplicitPlace("Hello, is it raining?")).toBeNull();
    // Genuine names the filler class must not eat.
    expect(extractExplicitPlace("Good Hope Alabama weather")).toEqual({
      city: "Good Hope",
      region: "Alabama",
    });
    expect(extractExplicitPlace("Morning Sun Iowa weather")).toEqual({
      city: "Morning Sun",
      region: "Iowa",
    });
    expect(extractExplicitPlace("Home Pennsylvania weather")).toEqual({
      city: "Home",
      region: "Pennsylvania",
    });
    // Mid-name abbreviation kin.
    expect(parsePlaceAnswer("South St. Paul, Minnesota")).toEqual({
      city: "South St Paul",
      region: "Minnesota",
    });
    expect(
      extractExplicitPlace("weather in West St. Paul, Minnesota. Thanks"),
    ).toEqual({ city: "West St Paul", region: "Minnesota" });
  });

  it("preserved: Larry's sentences and genuine cities at every door", () => {
    expect(
      extractExplicitPlace(
        "all right what is the weather like for in Spring Lake Michigan",
      ),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(
      extractExplicitPlace("Spring Lake Michigan what's the weather like"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(extractExplicitPlace("New York City weather")).toEqual({
      city: "New York City",
      region: null,
    });
    expect(extractExplicitPlace("Kansas City Missouri weather")).toEqual({
      city: "Kansas City",
      region: "Missouri",
    });
    expect(extractExplicitPlace("De Pere Wisconsin weather")).toEqual({
      city: "De Pere",
      region: "Wisconsin",
    });
    expect(extractExplicitPlace("Malta Bend Missouri weather")).toEqual({
      city: "Malta Bend",
      region: "Missouri",
    });
    expect(extractExplicitPlace("St. Louis Missouri weather")).toEqual({
      city: "St Louis",
      region: "Missouri",
    });
  });
});

/**
 * PR #1365 review round 4 (four claims, triaged by execution).
 * Code-form codes were lowercased into sentence words at the
 * greeting and sentence-only checks, a comma-slot state code
 * was read as Mount, and forecast days captured as cities.
 *
 * R29 CODE FORM WINS AT EVERY CHECK. No check lowercases
 *    before the code check: an all-uppercase known region/
 *    country code (HI, ME, IN, OK, NO, AT, IT) is a code,
 *    never a sentence, greeting, filler, or non-place word,
 *    wherever it stands. A lowercase code reads as a code
 *    only in its explicit comma slot (R13/R25), place-first
 *    included ("Honolulu, hi, what's the weather?").
 * R30 A COMMA-SLOT CODE IS NEVER A MID-NAME ABBREVIATION.
 *    "Helena, MT. Could you…" — MT in the comma slot is
 *    Montana and its period ends the sentence; an all-
 *    uppercase known code after a city ("Helena MT. Could
 *    you…") is likewise the trailing code, never Mount.
 *    Genuine titlecase mid-name St./Mt./Ft. with no comma
 *    before it (North St. Paul, Port St. Lucie) keeps its
 *    period (R28).
 * R31 FORECAST-TIME WORDS ARE NEVER CITIES. Day names and
 *    abbreviations and next/this week/weekend/month forms
 *    join today/tomorrow in the sentence-word class: they
 *    strip from a capture before a preposition or another
 *    forecast word, a capture of only forecast words states
 *    no place, and a stated place after the stack wins. A
 *    day name before a name word keeps its place in a
 *    genuine name (Friday Harbor, Sunday River). A capture
 *    whose second word is a preposition ("Christmas in
 *    Spring Lake") is never the clean capture — the stated
 *    place after the preposition wins, the whole phrase
 *    surviving as fallback only (Lake in the Hills).
 */
describe("PR #1365 review round 4 — code form, comma-slot codes, forecast days", () => {
  it("claim 1: a comma-slot state code ends the sentence, never reads as Mount", () => {
    expect(
      extractExplicitPlace("Weather in Helena, MT. Could you bring a jacket?"),
    ).toEqual({ city: "Helena", region: "Montana" });
    expect(
      detectTimeIntent("What time is it in Helena, MT. Could you check?"),
    ).toEqual({ place: "Helena, MT" });
    // No comma: the all-uppercase code after the city is the
    // trailing code, not Mount (R30).
    expect(
      extractExplicitPlace("Weather in Helena MT. Could you bring a jacket?"),
    ).toEqual({ city: "Helena", region: "Montana" });
    // Controls: sentence starter after the code, bare answer,
    // and genuine mid-name abbreviations keep their reading.
    expect(extractExplicitPlace("Weather in Great Falls, MT. Thanks!")).toEqual(
      { city: "Great Falls", region: "Montana" },
    );
    expect(parsePlaceAnswer("Helena, MT. Thanks!")).toEqual({
      city: "Helena",
      region: "Montana",
    });
    expect(
      extractExplicitPlace("Weather in Port St. Lucie, FL. Could you check?"),
    ).toEqual({ city: "Port St Lucie", region: "Florida" });
    expect(
      extractExplicitPlace("Weather in North St. Paul. Could you check?"),
    ).toEqual({ city: "North St Paul", region: null });
  });

  it("claim 2: a trailing state code is not a greeting at the place-first door", () => {
    expect(extractExplicitPlace("Honolulu HI weather")).toEqual({
      city: "Honolulu",
      region: "Hawaii",
    });
    expect(extractExplicitPlace("Honolulu, hi, what is the weather?")).toEqual({
      city: "Honolulu",
      region: "Hawaii",
    });
    expect(extractExplicitPlace("Honolulu, HI weather")).toEqual({
      city: "Honolulu",
      region: "Hawaii",
    });
    // Sibling codes the greeting check also ate: OK, IT.
    expect(extractExplicitPlace("Tulsa OK weather")).toEqual({
      city: "Tulsa",
      region: "Oklahoma",
    });
    expect(extractExplicitPlace("Tulsa, ok, what's the weather?")).toEqual({
      city: "Tulsa",
      region: "Oklahoma",
    });
    expect(extractExplicitPlace("Rome IT weather")).toEqual({
      city: "Rome",
      region: null,
      country: "IT",
    });
    expect(extractExplicitPlace("Rome, it, what's the weather?")).toEqual({
      city: "Rome",
      region: null,
      country: "IT",
    });
    // Name-only country codes are codes in code form too.
    expect(extractExplicitPlace("Reykjavik IS weather")).toEqual({
      city: "Reykjavik",
      region: null,
      country: "IS",
    });
    // Controls: the other doors already read it; a lowercase
    // code with no comma slot is not code form (R13).
    expect(parsePlaceAnswer("Honolulu HI")).toEqual({
      city: "Honolulu",
      region: "Hawaii",
    });
    expect(detectTimeIntent("what time is it in Honolulu HI")).toEqual({
      place: "Honolulu HI",
    });
    expect(extractExplicitPlace("Honolulu hi weather")).toBeNull();
  });

  it("claim 3: forecast days and stacks never capture as the city", () => {
    expect(extractExplicitPlace("what's the weather for Monday?")).toBeNull();
    expect(extractExplicitPlace("weather for Sunday")).toBeNull();
    expect(extractExplicitPlace("what's the weather for next week?")).toBeNull();
    expect(extractExplicitPlace("Monday weather")).toBeNull();
    expect(parsePlaceAnswer("Monday")).toBeNull();
    expect(detectTimeIntent("what time is it in Monday")).toEqual({
      place: null,
    });
    // A stated place after the stack wins.
    expect(
      extractExplicitPlace("weather for next week in Spring Lake"),
    ).toEqual({ city: "Spring Lake", region: null });
    expect(extractExplicitPlace("weather for Friday in Spring Lake")).toEqual({
      city: "Spring Lake",
      region: null,
    });
    expect(
      extractExplicitPlace("weather for next weekend in Spring Lake"),
    ).toEqual({ city: "Spring Lake", region: null });
    expect(extractExplicitPlace("weather for Mon in Spring Lake")).toEqual({
      city: "Spring Lake",
      region: null,
    });
    expect(
      extractExplicitPlace("weather for next month in Spring Lake"),
    ).toEqual({ city: "Spring Lake", region: null });
    // Unknown forecast word before a stated place: the stated
    // place wins, the whole phrase is fallback only (R31).
    expect(
      extractExplicitPlace("weather for Christmas in Spring Lake"),
    ).toEqual({ city: "Spring Lake", region: null });
    expect(extractExplicitPlace("weather in Lake in the Hills")).toEqual({
      city: "Lake in the Hills",
      region: null,
    });
    // Genuine day-name cities keep their name.
    expect(extractExplicitPlace("Friday Harbor Washington weather")).toEqual({
      city: "Friday Harbor",
      region: "Washington",
    });
    expect(parsePlaceAnswer("Friday Harbor, Washington")).toEqual({
      city: "Friday Harbor",
      region: "Washington",
    });
  });

  it("claim 4: uppercase place codes are codes at every door", () => {
    expect(detectTimeIntent("what time is it in HI")).toEqual({ place: "HI" });
    expect(extractExplicitPlace("weather in HI")).toEqual({
      city: "HI",
      region: null,
    });
    expect(extractExplicitPlace("weather in ME")).toEqual({
      city: "ME",
      region: null,
    });
    expect(extractExplicitPlace("weather in IN")).toEqual({
      city: "IN",
      region: null,
    });
    expect(parsePlaceAnswer("HI")).toEqual({ city: "HI", region: null });
    // Sibling codes the lowercase-first checks ate: OK (non-
    // place answer), NO (filler sentence), AT (preposition).
    expect(parsePlaceAnswer("OK")).toEqual({ city: "OK", region: null });
    expect(parsePlaceAnswer("NO")).toEqual({ city: "NO", region: null });
    expect(parsePlaceAnswer("AT")).toEqual({ city: "AT", region: null });
    expect(extractExplicitPlace("weather in OK")).toEqual({
      city: "OK",
      region: null,
    });
    expect(extractExplicitPlace("weather in NO")).toEqual({
      city: "NO",
      region: null,
    });
    expect(detectTimeIntent("what time is it in ME")).toEqual({ place: "ME" });
    // The comma region slot reads ME/OK as codes too.
    expect(extractExplicitPlace("weather in Portland, ME")).toEqual({
      city: "Portland",
      region: "Maine",
    });
    expect(extractExplicitPlace("weather in Tulsa, OK")).toEqual({
      city: "Tulsa",
      region: "Oklahoma",
    });
    // Lowercase forms stay sentence words.
    expect(parsePlaceAnswer("ok")).toBeNull();
    expect(parsePlaceAnswer("no")).toBeNull();
    expect(extractExplicitPlace("weather in hi")).toBeNull();
    expect(extractExplicitPlace("weather in me")).toBeNull();
  });

  it("preserved shapes stand", () => {
    expect(
      extractExplicitPlace(
        "all right what is the weather like for in Spring Lake Michigan",
      ),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(
      extractExplicitPlace("Spring Lake Michigan what's the weather like"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(extractExplicitPlace("North St. Paul, Minnesota weather")).toEqual({
      city: "North St Paul",
      region: "Minnesota",
    });
    expect(extractExplicitPlace("Weather in Portland OR. Thanks!")).toEqual({
      city: "Portland",
      region: "Oregon",
    });
    expect(extractExplicitPlace("Home Pennsylvania, what's the weather?")).toEqual(
      { city: "Home", region: "Pennsylvania" },
    );
    expect(extractExplicitPlace("Morning Sun Iowa weather")).toEqual({
      city: "Morning Sun",
      region: "Iowa",
    });
    expect(extractExplicitPlace("St. Louis Missouri weather")).toEqual({
      city: "St Louis",
      region: "Missouri",
    });
    expect(extractExplicitPlace("weather in AT Vienna")).toEqual({
      city: "Vienna",
      region: null,
    });
  });
});

/**
 * PR #1365 review round 5 (three claims, triaged by execution).
 * Fallback classification let the scan replace a stated city
 * with its own region, bare-tail time phrases with a
 * preposition hid the place, and genuine verb-led names were
 * rejected at the place-first and bare-answer doors.
 *
 * R32 A STATED CITY-PLUS-REGION IS NEVER DEMOTED BELOW ITS
 *    OWN REGION. Fallback classification (a forecast-word or
 *    code-form first word: "Friday Harbor", "DE Pere") must
 *    not let a later clean capture that is only that place's
 *    stated region or country ("…in Washington", "…in
 *    Canada", "…in Washington state") replace the full
 *    stated place. A later clean capture carrying its own
 *    city still wins ("Christmas in Spring Lake Michigan"
 *    states Spring Lake, R31).
 * R33 BARE-TAIL TIME PHRASES ARE TAIL FORMS. "for
 *    tomorrow/tonight/today/Friday", "on Friday", "this/
 *    next weekend/week", "for the weekend" end a bare tail
 *    exactly like the plain forms ("weather tomorrow",
 *    "weather this week"), polite suffixes included.
 * R34 GENUINE NAMES CARRYING THEIR REGION READ AT EVERY
 *    DOOR (R25 parity). An imperative-verb or question word
 *    that heads a name carrying its region/country ("Tell
 *    City Indiana", "Show Low Arizona", "Why Arizona")
 *    reads as the name place-first and as a bare answer,
 *    exactly as the extract and time doors already read it.
 *    Without a stated region/country the same word remains
 *    sentence furniture ("tell me a joke", "show me Grand
 *    Haven weather" state no place), and a sentence word
 *    inside the city ("Show me Grand Haven Michigan") still
 *    rejects.
 */
describe("PR #1365 review round 5 — regions, time tails, verb-led names", () => {
  it("claim 1: the scan never replaces a stated city with its own region", () => {
    expect(
      extractExplicitPlace("Weather in Friday Harbor in Washington"),
    ).toEqual({ city: "Friday Harbor", region: "Washington" });
    expect(extractExplicitPlace("Weather in DE Pere in Wisconsin")).toEqual({
      city: "DE Pere",
      region: "Wisconsin",
    });
    // Comma forms already read whole; preposition forms now match.
    expect(extractExplicitPlace("weather in Friday Harbor, Washington")).toEqual(
      { city: "Friday Harbor", region: "Washington" },
    );
    expect(extractExplicitPlace("weather in DE Pere, Wisconsin")).toEqual({
      city: "DE Pere",
      region: "Wisconsin",
    });
    // Sibling demotions: conditional-word and day-name cities,
    // country instead of region, "<region> state", other
    // prepositions, code-form region.
    expect(extractExplicitPlace("weather in Morning Sun in Iowa")).toEqual({
      city: "Morning Sun",
      region: "Iowa",
    });
    expect(extractExplicitPlace("weather in Home in Pennsylvania")).toEqual({
      city: "Home",
      region: "Pennsylvania",
    });
    expect(extractExplicitPlace("weather in Sunday River in Maine")).toEqual({
      city: "Sunday River",
      region: "Maine",
    });
    expect(extractExplicitPlace("weather in Friday Harbor in Canada")).toEqual({
      city: "Friday Harbor",
      region: null,
      country: "CA",
    });
    expect(
      extractExplicitPlace("weather in Friday Harbor in Washington state"),
    ).toEqual({ city: "Friday Harbor", region: "Washington" });
    expect(
      extractExplicitPlace("weather in Friday Harbor near Washington"),
    ).toEqual({ city: "Friday Harbor", region: "Washington" });
    expect(extractExplicitPlace("weather in DE Pere in WI")).toEqual({
      city: "DE Pere",
      region: "Wisconsin",
    });
    // Other doors already read the full stated place.
    expect(
      detectTimeIntent("what time is it in Friday Harbor in Washington"),
    ).toEqual({ place: "Friday Harbor Washington" });
    expect(parsePlaceAnswer("Friday Harbor in Washington")).toEqual({
      city: "Friday Harbor",
      region: "Washington",
    });
    expect(extractExplicitPlace("Friday Harbor in Washington weather")).toEqual(
      { city: "Friday Harbor", region: "Washington" },
    );
    expect(extractExplicitPlace("Home in Pennsylvania weather")).toEqual({
      city: "Home",
      region: "Pennsylvania",
    });
    expect(parsePlaceAnswer("Home in Pennsylvania")).toEqual({
      city: "Home",
      region: "Pennsylvania",
    });
    // Controls: a later clean capture carrying its own city
    // still wins (R31), and a leading code label still retries.
    expect(
      extractExplicitPlace("weather in Christmas in Spring Lake Michigan"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(extractExplicitPlace("weather in AT Vienna")).toEqual({
      city: "Vienna",
      region: null,
    });
    expect(
      extractExplicitPlace("weather for tomorrow in Grand Haven Michigan"),
    ).toEqual({ city: "Grand Haven", region: "Michigan" });
  });

  it("claim 2: bare-tail time phrases end the tail like the plain forms", () => {
    const springLake = { city: "Spring Lake", region: "Michigan" };
    expect(extractExplicitPlace("Spring Lake Michigan weather for tomorrow")).toEqual(springLake);
    expect(extractExplicitPlace("Spring Lake Michigan weather this weekend")).toEqual(springLake);
    expect(extractExplicitPlace("Spring Lake Michigan forecast for tonight")).toEqual(springLake);
    // Sibling phrases: for/on + day or stack, this/next forms,
    // the-weekend forms, polite suffixes after the phrase.
    expect(extractExplicitPlace("Spring Lake Michigan weather for today")).toEqual(springLake);
    expect(extractExplicitPlace("Spring Lake Michigan weather for Friday")).toEqual(springLake);
    expect(extractExplicitPlace("Spring Lake Michigan weather on Friday")).toEqual(springLake);
    expect(extractExplicitPlace("Spring Lake Michigan weather this Friday")).toEqual(springLake);
    expect(extractExplicitPlace("Spring Lake Michigan weather next Friday")).toEqual(springLake);
    expect(extractExplicitPlace("Spring Lake Michigan weather Friday")).toEqual(springLake);
    expect(extractExplicitPlace("Spring Lake Michigan weather next week")).toEqual(springLake);
    expect(extractExplicitPlace("Spring Lake Michigan weather for next week")).toEqual(springLake);
    expect(extractExplicitPlace("Spring Lake Michigan weather next weekend")).toEqual(springLake);
    expect(extractExplicitPlace("Spring Lake Michigan weather for this weekend")).toEqual(springLake);
    expect(extractExplicitPlace("Spring Lake Michigan weather for the weekend")).toEqual(springLake);
    expect(extractExplicitPlace("Spring Lake Michigan weather over the weekend")).toEqual(springLake);
    expect(extractExplicitPlace("Spring Lake Michigan weather for tomorrow morning")).toEqual(springLake);
    expect(extractExplicitPlace("Spring Lake Michigan weather for tomorrow, please")).toEqual(springLake);
    expect(extractExplicitPlace("Spring Lake Michigan weather in the morning")).toEqual(springLake);
    expect(extractExplicitPlace("Grand Haven weather for tomorrow please")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    // Controls: plain forms already read; a non-tail sentence
    // after the keyword still states no weather place.
    expect(extractExplicitPlace("Spring Lake Michigan weather tomorrow")).toEqual(springLake);
    expect(extractExplicitPlace("Spring Lake Michigan weather this week")).toEqual(springLake);
    expect(extractExplicitPlace("Grand Haven weather is nice")).toBeNull();
  });

  it("claim 3: verb-led genuine names read at every door", () => {
    expect(extractExplicitPlace("Tell City Indiana weather")).toEqual({
      city: "Tell City",
      region: "Indiana",
    });
    expect(extractExplicitPlace("Show Low Arizona weather")).toEqual({
      city: "Show Low",
      region: "Arizona",
    });
    expect(parsePlaceAnswer("Tell City Indiana")).toEqual({
      city: "Tell City",
      region: "Indiana",
    });
    expect(parsePlaceAnswer("Show Low Arizona")).toEqual({
      city: "Show Low",
      region: "Arizona",
    });
    // Comma forms and polite suffixes read the same.
    expect(extractExplicitPlace("Tell City, Indiana weather")).toEqual({
      city: "Tell City",
      region: "Indiana",
    });
    expect(extractExplicitPlace("Show Low, Arizona weather")).toEqual({
      city: "Show Low",
      region: "Arizona",
    });
    expect(parsePlaceAnswer("Tell City, Indiana")).toEqual({
      city: "Tell City",
      region: "Indiana",
    });
    expect(parsePlaceAnswer("Tell City Indiana, please")).toEqual({
      city: "Tell City",
      region: "Indiana",
    });
    // Sibling question-word name; extract/time doors already read these.
    expect(extractExplicitPlace("Why Arizona weather")).toEqual({
      city: "Why",
      region: "Arizona",
    });
    expect(extractExplicitPlace("Why, Arizona weather")).toEqual({
      city: "Why",
      region: "Arizona",
    });
    expect(parsePlaceAnswer("Why Arizona")).toEqual({
      city: "Why",
      region: "Arizona",
    });
    expect(extractExplicitPlace("weather in Tell City Indiana")).toEqual({
      city: "Tell City",
      region: "Indiana",
    });
    expect(detectTimeIntent("what time is it in Tell City Indiana")).toEqual({
      place: "Tell City Indiana",
    });
    expect(detectTimeIntent("what time is it in Show Low Arizona")).toEqual({
      place: "Show Low Arizona",
    });
    // Controls: no stated region, the verb stays furniture;
    // a sentence word inside the city still rejects.
    expect(extractExplicitPlace("Tell me the weather")).toBeNull();
    expect(extractExplicitPlace("Show me Grand Haven weather")).toBeNull();
    expect(extractExplicitPlace("Show me Grand Haven Michigan weather")).toBeNull();
    expect(parsePlaceAnswer("tell me a joke")).toBeNull();
    expect(parsePlaceAnswer("show me")).toBeNull();
    expect(parsePlaceAnswer("Tell me")).toBeNull();
  });

  it("preserved shapes stand", () => {
    expect(
      extractExplicitPlace(
        "all right what is the weather like for in Spring Lake Michigan",
      ),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(
      extractExplicitPlace("Spring Lake Michigan what's the weather like"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(extractExplicitPlace("North St. Paul, Minnesota weather")).toEqual({
      city: "North St Paul",
      region: "Minnesota",
    });
    expect(extractExplicitPlace("Weather in Portland OR. Thanks!")).toEqual({
      city: "Portland",
      region: "Oregon",
    });
    expect(extractExplicitPlace("Home Pennsylvania, what's the weather?")).toEqual(
      { city: "Home", region: "Pennsylvania" },
    );
    expect(extractExplicitPlace("Morning Sun Iowa weather")).toEqual({
      city: "Morning Sun",
      region: "Iowa",
    });
    expect(extractExplicitPlace("Honolulu HI weather")).toEqual({
      city: "Honolulu",
      region: "Hawaii",
    });
    expect(
      extractExplicitPlace("Weather in Helena, MT. Could you bring a jacket?"),
    ).toEqual({ city: "Helena", region: "Montana" });
  });
});

/**
 * PR #1365 review round 6 (three claims, triaged by execution).
 * A shared helper dropped a code-form state before the
 * splitter, request phrases captured as places after a city
 * prompt, and a leading preposition survived label removal
 * in bare answers.
 *
 * R35 CODE FORM IS NEVER A PREPOSITION. No helper or scan
 *    consumes an all-uppercase known code as "in"/"at"
 *    (R29 at the last lowercase-first check):
 *    dropPrepositionBeforeRegion keeps a code that is the
 *    region assertion under a trailing country ("Columbus
 *    IN US" reads Columbus, Indiana, US at every door) and
 *    keeps a foreign code rather than guessing ("Columbus
 *    IN Canada" never becomes Columbus, Canada). The code
 *    drops only when it asserts nothing the trailing label
 *    does not already place — a trailing region ("Columbus
 *    IN Indiana", "Spring Lake IN Michigan") or its own
 *    country ("Vienna AT Austria"). Lowercase "in" still
 *    drops ("Spring Lake in Michigan", R18). The weather
 *    scan likewise never takes a code-form preposition
 *    whose capture is only a country label ("weather
 *    Columbus IN US" states no city capture, never city
 *    "US"); an all-caps stated place still reads ("WEATHER
 *    IN SPRING LAKE MICHIGAN").
 * R36 REQUEST PHRASES ARE NEVER PLACES. A verb-led city
 *    carrying determiner or request-noun furniture ("Build
 *    a website", "Build website", "Make an app", "Show
 *    the", "Change the") is a request, not a name: it
 *    states no place at the bare-answer, place-first,
 *    extract, and time doors and falls through honestly,
 *    so a build request after a city prompt never triggers
 *    the pending lookup. Genuine verb-led names carrying
 *    their region still read at every door (R34: Tell City
 *    Indiana, Show Low Arizona, Why Arizona), and a lone
 *    noun city keeps reading ("Page Arizona") — the
 *    furniture list is finite, like the filler class.
 * R37 LABEL REMOVAL LEAVES NO PREPOSITION RESIDUE. A bare
 *    answer strips the preposition stack left after a
 *    leading region/country label is removed ("Michigan
 *    in Spring Lake" reads Spring Lake, Michigan;
 *    "Florida near Miami" reads Miami, Florida; "Canada
 *    in Toronto" reads Toronto, CA), and a remainder that
 *    is only sentence words states no place ("Michigan
 *    in the morning", "Florida near" complete no ask).
 *    Genuine remainders keep their names ("Pennsylvania
 *    Home", "Iowa Morning Sun").
 */
describe("PR #1365 review round 6 — state codes, requests, label residue", () => {
  it("claim 1: a code-form state survives a trailing country at every door", () => {
    const columbus = { city: "Columbus", region: "Indiana", country: "US" };
    expect(extractExplicitPlace("Weather in Columbus IN US")).toEqual(columbus);
    expect(extractExplicitPlace("Weather in Columbus IN USA")).toEqual(columbus);
    expect(extractExplicitPlace("Columbus IN US weather")).toEqual(columbus);
    expect(detectTimeIntent("what time is it in Columbus IN US")).toEqual({
      place: "Columbus IN US",
    });
    expect(detectTimeIntent("what time is it in Columbus IN USA")).toEqual({
      place: "Columbus IN USA",
    });
    expect(parsePlaceAnswer("Columbus IN US")).toEqual(columbus);
    expect(parsePlaceAnswer("Columbus IN USA")).toEqual(columbus);
    // Comma forms already read whole; bare forms now match.
    expect(extractExplicitPlace("Weather in Columbus, IN, US")).toEqual(columbus);
    expect(extractExplicitPlace("Weather in Columbus IN, US")).toEqual(columbus);
    expect(extractExplicitPlace("Weather in Columbus, Indiana, US")).toEqual(columbus);
    // Sibling code-plus-country shapes already read; they stand.
    expect(parsePlaceAnswer("Toronto ON CA")).toEqual({
      city: "Toronto",
      region: "ON",
      country: "CA",
    });
    expect(parsePlaceAnswer("Perth WA AU")).toEqual({
      city: "Perth",
      region: "WA",
      country: "AU",
    });
    expect(parsePlaceAnswer("Austin TX US")).toEqual({
      city: "Austin",
      region: "Texas",
      country: "US",
    });
    // Controls: the code alone, lowercase preposition drops,
    // a redundant code before its own label drops clean.
    expect(extractExplicitPlace("Weather in Columbus IN")).toEqual({
      city: "Columbus",
      region: "Indiana",
    });
    expect(extractExplicitPlace("Weather in Spring Lake in Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(extractExplicitPlace("Weather in Columbus in US")).toEqual({
      city: "Columbus",
      region: null,
      country: "US",
    });
    expect(parsePlaceAnswer("Columbus IN Indiana")).toEqual({
      city: "Columbus",
      region: "Indiana",
    });
    expect(parsePlaceAnswer("Vienna AT Austria")).toEqual({
      city: "Vienna",
      region: null,
      country: "AT",
    });
    // The scan never eats the code as its preposition and
    // serves the bare country as the city; all-caps stated
    // places still read.
    expect(extractExplicitPlace("weather Columbus IN US")).toBeNull();
    expect(extractExplicitPlace("WEATHER IN SPRING LAKE MICHIGAN")).toEqual({
      city: "SPRING LAKE",
      region: "Michigan",
    });
  });

  it("claim 2: request phrases state no place at any door", () => {
    // Bare answers after a city prompt: a build request is a
    // new topic, never the pending lookup's city.
    expect(parsePlaceAnswer("Build a website for Michigan")).toBeNull();
    expect(parsePlaceAnswer("Build a website in Michigan")).toBeNull();
    expect(parsePlaceAnswer("Build a site for Michigan")).toBeNull();
    expect(parsePlaceAnswer("Make an app for Michigan")).toBeNull();
    expect(parsePlaceAnswer("Build website for Michigan")).toBeNull();
    expect(parsePlaceAnswer("Change the Michigan")).toBeNull();
    expect(parsePlaceAnswer("Read the Michigan")).toBeNull();
    expect(parsePlaceAnswer("A website for Michigan")).toBeNull();
    // Place-first and extract doors reject the same shape.
    expect(extractExplicitPlace("Show the Indiana weather")).toBeNull();
    expect(extractExplicitPlace("Show the Michigan weather")).toBeNull();
    expect(
      extractExplicitPlace("Build a website for Michigan weather"),
    ).toBeNull();
    expect(
      extractExplicitPlace("weather in Build a website Michigan"),
    ).toBeNull();
    // Time door falls through to the placeless reading.
    expect(detectTimeIntent("what time is it in Show the Michigan")).toEqual({
      place: null,
    });
    // Controls: genuine verb-led names carrying their region
    // still read everywhere (R34); a lone noun city reads.
    expect(parsePlaceAnswer("Tell City Indiana")).toEqual({
      city: "Tell City",
      region: "Indiana",
    });
    expect(parsePlaceAnswer("Show Low Arizona")).toEqual({
      city: "Show Low",
      region: "Arizona",
    });
    expect(parsePlaceAnswer("Why Arizona")).toEqual({
      city: "Why",
      region: "Arizona",
    });
    expect(extractExplicitPlace("Tell City Indiana weather")).toEqual({
      city: "Tell City",
      region: "Indiana",
    });
    expect(extractExplicitPlace("Show Low Arizona weather")).toEqual({
      city: "Show Low",
      region: "Arizona",
    });
    expect(parsePlaceAnswer("Page Arizona")).toEqual({
      city: "Page",
      region: "Arizona",
    });
  });

  it("claim 3: label removal leaves no preposition residue", () => {
    expect(parsePlaceAnswer("Michigan in Spring Lake")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("Florida near Miami")).toEqual({
      city: "Miami",
      region: "Florida",
    });
    // Sibling prepositions, country label, repeated region.
    expect(parsePlaceAnswer("Michigan near Spring Lake")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("Michigan around Spring Lake")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("Canada in Toronto")).toEqual({
      city: "Toronto",
      region: null,
      country: "CA",
    });
    expect(parsePlaceAnswer("Michigan in Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    // Residue with no city stated completes no ask.
    expect(parsePlaceAnswer("Michigan in the morning")).toBeNull();
    expect(parsePlaceAnswer("Florida near")).toBeNull();
    // Controls: genuine remainders keep their names, plain
    // and repeated-region answers stand.
    expect(parsePlaceAnswer("Pennsylvania Home")).toEqual({
      city: "Home",
      region: "Pennsylvania",
    });
    expect(parsePlaceAnswer("Iowa Morning Sun")).toEqual({
      city: "Morning Sun",
      region: "Iowa",
    });
    expect(parsePlaceAnswer("Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
    expect(parsePlaceAnswer("Michigan Spring Lake Michigan")).toEqual({
      city: "Spring Lake",
      region: "Michigan",
    });
  });

  it("preserved shapes stand", () => {
    expect(
      extractExplicitPlace(
        "all right what is the weather like for in Spring Lake Michigan",
      ),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(
      extractExplicitPlace("Spring Lake Michigan what's the weather like"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(extractExplicitPlace("Weather in Friday Harbor in Washington")).toEqual(
      { city: "Friday Harbor", region: "Washington" },
    );
    expect(extractExplicitPlace("North St. Paul, Minnesota weather")).toEqual({
      city: "North St Paul",
      region: "Minnesota",
    });
    expect(extractExplicitPlace("Weather in Columbus IN")).toEqual({
      city: "Columbus",
      region: "Indiana",
    });
    expect(
      extractExplicitPlace("Weather in Helena, MT. Could you bring a jacket?"),
    ).toEqual({ city: "Helena", region: "Montana" });
  });
});

/**
 * PR #1365 review round 7 (three claims, triaged by execution).
 * An uppercase introducer lost its country, forecast phrases
 * left their last word in the city, and bare weather tails
 * omitted "now" and day-part endings.
 *
 * R38 CODE FORM WINS ONLY WHERE IT FOLLOWS THE CITY. A
 *    code-shaped word that introduces a location is the
 *    preposition, not the code: the weather scan's R35
 *    guard fires only when a plausible city word precedes
 *    the code in its sentence ("weather Columbus IN US"
 *    still states no city capture, never city "US"), while
 *    sentence furniture before it ("WEATHER IN JAPAN",
 *    "weather like IN JAPAN", "how hot is it IN JAPAN")
 *    reads the stated country. A leading IN/AT before an
 *    exact region/country label strips the same way at
 *    every door ("IN JAPAN", "AT Austria"); before a city
 *    name the code stands ("AT Vienna" is Austria,
 *    "Columbus IN US" is Columbus, Indiana, US — R35).
 * R39 FORECAST PHRASES STRIP WHOLE. "next/this
 *    week/weekend/month/year", "next/this <day>" with an
 *    optional day-part, and "<day>/today/tomorrow/tonight
 *    <morning/afternoon/evening/night>" are one sentence
 *    unit before a stated place at every door, so no
 *    forecast word ever enters the city ("weather for
 *    next week Spring Lake Michigan" states Spring Lake,
 *    never city "week Spring Lake" — R18/R31/R33 parity).
 *    A genuine day-name city keeps its name ("Friday
 *    Harbor", "Sunday River"), and a forecast phrase with
 *    no place after it states no place.
 * R40 BARE-TAIL NOW AND DAY-PART ENDINGS. "weather now",
 *    "weather Friday morning", "weather on Monday
 *    morning", "weather this Friday morning", and
 *    "weather Friday night" end a bare tail like the
 *    plain forms (R33), so a place stated first keeps
 *    its place (R19) instead of falling back to history.
 *    A non-tail ending still states no weather place
 *    ("Grand Haven weather is nice").
 */
describe("PR #1365 review round 7 — introducers, forecast phrases, bare tails", () => {
  it("claim 1: an uppercase introducer reads its stated country", () => {
    expect(extractExplicitPlace("WEATHER IN JAPAN")).toEqual({
      city: "JAPAN",
      region: null,
    });
    expect(extractExplicitPlace("weather in Japan")).toEqual({
      city: "Japan",
      region: null,
    });
    expect(extractExplicitPlace("WEATHER IN FRANCE")).toEqual({
      city: "FRANCE",
      region: null,
    });
    // Sentence furniture before the code still introduces.
    expect(extractExplicitPlace("weather like IN JAPAN")).toEqual({
      city: "JAPAN",
      region: null,
    });
    expect(extractExplicitPlace("how hot is it IN JAPAN")).toEqual({
      city: "JAPAN",
      region: null,
    });
    expect(extractExplicitPlace("weather forecast IN JAPAN")).toEqual({
      city: "JAPAN",
      region: null,
    });
    expect(extractExplicitPlace("weather around noon IN JAPAN")).toEqual({
      city: "JAPAN",
      region: null,
    });
    // The leading introducer strips at the other doors too.
    expect(parsePlaceAnswer("IN JAPAN")).toEqual({
      city: "JAPAN",
      region: null,
    });
    expect(parsePlaceAnswer("AT Austria")).toEqual({
      city: "Austria",
      region: null,
    });
    expect(extractExplicitPlace("IN JAPAN weather")).toEqual({
      city: "JAPAN",
      region: null,
    });
    expect(detectTimeIntent("WHAT TIME IS IT IN JAPAN")).toEqual({
      place: "JAPAN",
    });
    // Controls: a code after the city is the code (R35),
    // and a code before a city name stands (R13/R29).
    expect(extractExplicitPlace("weather Columbus IN US")).toBeNull();
    expect(extractExplicitPlace("Weather in Columbus IN US")).toEqual({
      city: "Columbus",
      region: "Indiana",
      country: "US",
    });
    expect(parsePlaceAnswer("Columbus IN US")).toEqual({
      city: "Columbus",
      region: "Indiana",
      country: "US",
    });
    expect(parsePlaceAnswer("AT Vienna")).toEqual({
      city: "Vienna",
      region: null,
      country: "AT",
    });
    expect(extractExplicitPlace("weather in AT Vienna")).toEqual({
      city: "Vienna",
      region: null,
    });
  });

  it("claim 2: forecast phrases strip whole at every door", () => {
    const springLake = { city: "Spring Lake", region: "Michigan" };
    expect(
      extractExplicitPlace(
        "what is the weather for next week Spring Lake Michigan",
      ),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("weather for this weekend Spring Lake Michigan"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace(
        "weather for tomorrow morning Spring Lake Michigan",
      ),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("weather for Friday morning Spring Lake Michigan"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace(
        "weather for next Friday morning Spring Lake Michigan",
      ),
    ).toEqual(springLake);
    expect(detectTimeIntent("what time is it for next week Grand Haven")).toEqual(
      { place: "Grand Haven" },
    );
    expect(
      detectTimeIntent("what time is it for this weekend Grand Haven"),
    ).toEqual({ place: "Grand Haven" });
    expect(
      detectTimeIntent("what time is it next week in Grand Haven"),
    ).toEqual({ place: "Grand Haven" });
    expect(parsePlaceAnswer("next week Spring Lake Michigan")).toEqual(
      springLake,
    );
    expect(parsePlaceAnswer("this weekend Grand Haven")).toEqual({
      city: "Grand Haven",
      region: null,
    });
    expect(parsePlaceAnswer("tomorrow morning Spring Lake Michigan")).toEqual(
      springLake,
    );
    expect(parsePlaceAnswer("Friday morning Spring Lake Michigan")).toEqual(
      springLake,
    );
    // Controls: genuine day-name cities keep their names,
    // and a forecast phrase alone states no place.
    expect(extractExplicitPlace("weather in Friday Harbor in Washington")).toEqual(
      { city: "Friday Harbor", region: "Washington" },
    );
    expect(parsePlaceAnswer("Sunday River Maine")).toEqual({
      city: "Sunday River",
      region: "Maine",
    });
    expect(extractExplicitPlace("weather for next week")).toBeNull();
    expect(parsePlaceAnswer("next week")).toBeNull();
  });

  it("claim 3: bare tails end on now and day-part endings", () => {
    const springLake = { city: "Spring Lake", region: "Michigan" };
    expect(extractExplicitPlace("Spring Lake Michigan weather now")).toEqual(
      springLake,
    );
    expect(
      extractExplicitPlace("Spring Lake Michigan weather Friday morning"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan weather on Monday morning"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan weather Friday night"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan weather this Friday morning"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan weather now please"),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan weather later today"),
    ).toEqual(springLake);
    // Controls: a non-tail ending states no weather place,
    // and the preserved shapes stand.
    expect(extractExplicitPlace("Grand Haven weather is nice")).toBeNull();
    expect(
      extractExplicitPlace(
        "all right what is the weather like for in Spring Lake Michigan",
      ),
    ).toEqual(springLake);
    expect(
      extractExplicitPlace("Spring Lake Michigan what's the weather like"),
    ).toEqual(springLake);
    expect(extractExplicitPlace("Tell City Indiana weather")).toEqual({
      city: "Tell City",
      region: "Indiana",
    });
    expect(extractExplicitPlace("Show Low Arizona weather")).toEqual({
      city: "Show Low",
      region: "Arizona",
    });
    expect(extractExplicitPlace("North St. Paul Minnesota weather")).toEqual({
      city: "North St Paul",
      region: "Minnesota",
    });
    expect(
      extractExplicitPlace("Weather in Helena, MT. Could you bring a jacket?"),
    ).toEqual({ city: "Helena", region: "Montana" });
  });
});

describe("PR #1365 review — execute-level fallthrough", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(makeCtx());
    stubProviderFetch();
  });

  it("claim 1: local weather uses the saved place, never a city named local", async () => {
    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeCtx({
        location: {
          city: "Spring Lake",
          region: "Michigan",
          country: "US",
          latitude: null,
          longitude: null,
          source: "manual_city",
        },
      }),
    );
    const result = await detectAndExecuteTool("user_test1", "local weather");
    expect(result.executed).toBe(true);
    expect(result.toolId).toBe("weather");
    expect(result.text).toContain("Spring Lake");
    expect(result.text).not.toContain("what city");
  });

  it("claim 1 control: local weather with nothing saved still asks once", async () => {
    const result = await detectAndExecuteTool("user_test1", "local weather");
    expect(result.executed).toBe(true);
    expect(result.text).toContain("what city should I check?");
  });

  it("claim 4: around here answers in the device timezone", async () => {
    const result = await detectAndExecuteTool(
      "user_test1",
      "what time is it around here",
      {
        now: new Date("2026-12-23T21:12:00.000Z"),
        clientTimeZone: "America/Detroit",
      },
    );
    expect(result.executed).toBe(true);
    expect(result.toolId).toBe("time");
    expect(result.text).toContain("4:12 PM EST");
    expect(result.text).not.toContain("which city");
  });
});

/**
 * CONVERGENCE AUDIT MATRIX (Larry's directive, 2026-12-24:
 * audit the entire parser against a comprehensive regression
 * matrix instead of fixing individual examples repeatedly).
 * This describe block is that matrix: every rule family
 * R1–R40, every claim shape from review rounds 1–8, and
 * systematic crosses generated by class across all four
 * doors (extract, place-first inside extract, time intent,
 * bare answer). It ran red on c15bd7a by failure CLASS:
 *
 *  F1 Forecast day-part amputation: "next Friday Morning
 *     Sun Iowa" / "tomorrow Evening Shade Arkansas" lost
 *     the capitalized day-part-led name word.
 *  F2 Trailing time/weather furniture ("at noon", "in the
 *     morning", "later today", "storm") corrupted or lost
 *     a stated city-plus-region at every door.
 *  F3 Placeless question/imperative shapes invented cities
 *     ("Should I bring an umbrella" → city "Should I bring
 *     an"); bare answers stole weather phrases ("Weather
 *     report" → city "Weather report").
 *  F4 Possessive forecast words ("today's", "this
 *     weekend's", spoken "todays") distorted city names.
 *  F5 Place-first tails narrower than the intent detector
 *     ("weather report", "wind speed", "current
 *     temperature", "rainy") ignored the named place.
 *  F6 Label accounting: "New Mexico" amputated to Mexico;
 *     determiner name "The Dalles Oregon" unread; locality
 *     furniture ("downtown", "the city of", trailing
 *     "area") corrupted the city; "Sault Ste. Marie" split
 *     at the abbreviation.
 *  F7 Keyword-adjacent places unread ("Weather Spring
 *     Lake Michigan", "Weather tomorrow Spring Lake
 *     Michigan", "what should I wear in …", "umbrella to
 *     …").
 *
 * Rules written before code, extending R1–R40:
 * R41 A CAPITALIZED DAY-PART-LED NAME IS NEVER AMPUTATED
 *    BY A FORECAST PHRASE: when the forecast phrase's
 *    optional day-part is capitalized, follows lowercase
 *    forecast furniture, and heads a capitalized name
 *    ("next Friday Morning Sun Iowa", "tomorrow Evening
 *    Shade Arkansas"), the phrase strips without the
 *    day-part. Lowercase day-part is forecast furniture
 *    ("next Friday morning Spring Lake Michigan").
 * R42 TRAILING FURNITURE NEVER ENTERS OR BREAKS A STATED
 *    PLACE: time furniture (at/around noon/midnight, clock
 *    forms "at 5pm"/"at five", in the morning, later
 *    today/tonight, right now, "all day", "during/over the
 *    weekend"),
 *    possessive forecast words (today's/tonight's/
 *    Monday's/this weekend's, spoken todays), and weather
 *    nouns after the place terminate the capture at every
 *    door. Genuine apostrophe names keep their words
 *    ("Martha's Vineyard").
 * R43 PLACELESS QUESTION/IMPERATIVE SHAPES STATE NO
 *    PLACE: modal/pronoun/determiner furniture in a
 *    leading phrase rejects it; a bare answer carrying
 *    weather/question vocabulary rejects, except a
 *    weather tail after a stated place, which reads the
 *    place ("Grand Haven Michigan weather").
 * R44 TAIL-VOCABULARY PARITY WITH INTENT: modifier-plus-
 *    keyword ("current temperature", "local weather",
 *    "hourly forecast") and keyword-plus-suffix ("weather
 *    report/conditions/outlook/update/advisory/warning/
 *    watch", "wind speed", "humidity level") tails and
 *    adjective tails the intent detector fires on
 *    ("rainy", "snowy", "windy") read the place stated
 *    first, exactly like the plain keyword tail.
 * R45 LABEL ACCOUNTING: a multiword region name wins over
 *    country amputation ("Las Cruces New Mexico" is New
 *    Mexico, never Mexico); a determiner-led genuine name
 *    carrying its region reads ("The Dalles Oregon");
 *    locality furniture strips ("downtown Grand Haven",
 *    "the city of Grand Haven", "Grand Haven Michigan
 *    area").
 * R46 KEYWORD-ADJACENT PLACES READ: a place directly
 *    after the weather keyword, or after forecast
 *    furniture following it, is the stated place
 *    ("Weather Spring Lake Michigan", "Weather tomorrow
 *    Spring Lake Michigan"); anchor phrases ("what should
 *    I wear in …") and "umbrella to …" state their place.
 * R47 MID-NAME ABBREVIATIONS INCLUDE STE.: "Sault Ste.
 *    Marie Michigan" keeps its name whole at every door,
 *    extending R28.
 *
 * Convergence round 2 (batched class fix, 2026-12-24):
 * eight review claims, all outside L1–L8, fixed by class:
 * R48 BARE-DOOR STRUCTURE BEFORE FURNITURE FILTERS: a
 *    code-form trailing region ("Columbus IN", "Toronto
 *    ON"), a comma-slot code in any case ("Portland, me",
 *    "Columbus, in"), and a modal word inside a name
 *    carrying its stated region ("Cape May, NJ", "May
 *    Oklahoma") are read as place structure before the
 *    modal/pronoun/ending-preposition filters; a filter
 *    never rejects a token the splitter places as the
 *    region/country. Region-less shapes keep rejecting
 *    ("May" alone, request phrases, questions).
 * R49 WEATHER-WORD NAMES CARRYING THEIR REGION READ:
 *    hurricane/tornado/storm/lightning/rainy/snowy/windy/
 *    rain/snow/wind/level/speed heading or forming a name
 *    with a stated region/country read at every door
 *    ("Hurricane, Utah", "Storm Lake Iowa", "Speed
 *    Indiana"); without a region they remain topic words
 *    stating no place. A terminator word followed by a
 *    stated region/country label is a name word and never
 *    amputates ("Sea Level North Carolina", "Mount Snow
 *    Vermont"); trailing weather nouns after a stated
 *    place still terminate (R42).
 * R50 A SUB-COUNTRY REGION IS KEPT: Wales, Scotland,
 *    England, and Northern Ireland stated after a city
 *    are the region constraint with country GB, never
 *    collapsed to country alone ("Newport, Wales" cannot
 *    resolve to Newport, England). As city names carrying
 *    another region they stay the city ("England
 *    Arkansas", "Wales Alaska").
 * R51 TRAILING FORECAST STACKS STRIP WHOLE AT EVERY
 *    DOOR: "on Friday", "for tomorrow", "on Monday
 *    morning", "for the weekend", "for next week" after
 *    a stated place are trailing furniture exactly like
 *    the plain forms, bare-answer and time doors included
 *    (R33/R42 parity).
 * R52 QUESTION/FORECAST FURNITURE STATES NO PLACE:
 *    "looking like", "supposed to be like", and chance
 *    forms ("chance/likelihood/probability/risk of rain",
 *    "rain chance", percent-chance) never enter or invent
 *    a city; they terminate a capture or tail a stated
 *    place. Genuine names carrying their region keep
 *    their words ("Looking Glass Michigan", "Chance
 *    Oklahoma").
 *
 * Convergence round 3 (batched class fix 2, 2026-12-24):
 * four review claims, all outside L1–L8, fixed by class:
 * R53 COMMA-FORM NAMES KEEP FURNITURE WORDS CARRYING
 *    THEIR REGION: a weather/furniture name word ending
 *    the city comma segment before a stated region
 *    segment is a name word, never an amputation ("Last
 *    Chance, Colorado", "Sea Level, North Carolina",
 *    "Mount Snow, Vermont" — R49/R52 parity with the
 *    comma-free forms). Time terminators still cut
 *    ("Grand Haven today, Michigan" states Grand Haven).
 *    A trailing furniture comma segment (polite suffix,
 *    chance form) is never the region slot ("Spring
 *    Lake, Michigan, chance of rain" states Michigan,
 *    never region "chance of").
 * R54 LEADING WEATHER-TOPIC PHRASES NEVER ENTER THE
 *    CITY: a keyword-plus-suffix topic phrase ("Wind
 *    Speed", "Humidity Level", "Rain Forecast", "Rain
 *    Chance", "Snow Forecast", "Current Conditions")
 *    strips whole before a stated place in any casing,
 *    exactly like its lowercase form. The suffix word
 *    is load-bearing only when stripping it leaves a
 *    bare region label or a generic lone city ("Weather
 *    Speed Indiana", "Weather Level Plains Alabama"
 *    keep their names, R49).
 * R55 FILLER COMMAS NEVER BREAK A NAME: a comma after
 *    filler only ("hey,", "well,", "thanks,") is not a
 *    region slot, so a leading name abbreviation after
 *    it keeps its period at every door ("hey, St. Louis
 *    Missouri weather" states St Louis; "Helena, MT."
 *    still ends the sentence, R30). A "the" inside a
 *    name carrying its stated region reads at the bare
 *    door ("Lake in the Hills, Illinois").
 * R56 POLITE-SUFFIX COMMA SEGMENTS STRIP AT EVERY DOOR:
 *    the shared splitter drops trailing polite segments
 *    ("Grand Haven, MI, please" / ", thanks" / ", thank
 *    you", stacked or not), so the extract door reads
 *    exactly what the bare and time doors read (R27
 *    parity). No weather word, no extract: a bare
 *    "Grand Haven, MI, please" alone is the bare door's
 *    shape, not a weather ask (L3 intent scope).
 *
 * Convergence round 4 (batched class fix 3, 2026-12-24):
 * six review claims, all outside L1–L8, fixed by class.
 * (The prior round's polite-endings thread also carried
 * the L3-pinned "Grand Haven, MI, please" extract-null;
 * that behavior stands exactly as pinned.)
 * R57 FURNITURE SEGMENTS NEVER MAKE NAME WORDS: the
 *    R53 region-follows reading fires only when a later
 *    comma segment actually states a region/country
 *    slot. A trailing weather word before a furniture
 *    segment terminates the stated place exactly as
 *    comma-free ("Grand Haven rain, tomorrow" states
 *    Grand Haven, never city "Grand Haven rain"), and a
 *    region-carried name word keeps its word only as
 *    the second word of the city segment ("Last
 *    Chance, Colorado", "Sea Level, North Carolina");
 *    after a fuller city it is trailing weather
 *    furniture ("Grand Haven rain, Michigan" states
 *    Grand Haven, Michigan).
 * R58 TOPIC PHRASES STRIP BEFORE A STATED PLACE: a
 *    keyword-plus-suffix topic phrase strips whole
 *    before a stated city-plus-region even when the
 *    city is a short generic-shaped genuine name
 *    ("wind speed Bend Oregon", "rain forecast Bend
 *    Oregon" state Bend, Oregon), and before a bare
 *    region label or lone city when the suffix is a
 *    topic word, never a name word ("Weather report
 *    Maine" states Maine, "weather report Bend" states
 *    Bend). The load-bearing guard protects only a
 *    capitalized region-carried name word heading a
 *    genuine name ("Weather Speed Indiana", "Weather
 *    Level Plains Alabama", R49/R54) — never a topic
 *    word, and never a lowercase suffix before a
 *    stated place ("wind speed Maine" states Maine).
 * R59 REQUEST-SHAPED BARE ANSWERS NEVER COMPLETE THE
 *    ASK: a bare answer led by a request verb ("Find
 *    the airport in Michigan", "Search for jobs in
 *    Michigan", "Get directions to Grand Haven",
 *    "Order pizza in Grand Haven", "Look up
 *    restaurants in Michigan") or by a request noun
 *    before a preposition and place ("directions to
 *    Michigan", "hotels in Michigan", "airport in
 *    Michigan") is a new request, never the pending
 *    weather/time answer. Established verb-led names
 *    carrying their region still read (R34: "Tell City
 *    Indiana"); region-first answers still read
 *    ("Florida near Miami"); a stated city before its
 *    region preposition still reads ("Grand Haven in
 *    Michigan").
 * R60 PERCENT CHANCE FORMS STRIP WHOLE AT EVERY DOOR:
 *    "50% chance of rain" (also "50 %", "100% chance
 *    of snow", "30% likelihood of rain", "50% rain
 *    chance") is the R52 chance form with its percent
 *    sign: it tails a stated place, strips as a comma
 *    segment, and never becomes a region ("Spring
 *    Lake, Michigan, 50% chance of rain" states
 *    Michigan, never region "50"). A bare number is
 *    never a region slot.
 * R61 INTERROGATIVE WEATHER TAILS READ THE STATED
 *    PLACE: "is it windy/humid", "will it be windy",
 *    "is it going to be windy", and "how humid is it"
 *    tail a place stated first exactly like "is it
 *    raining" (R24/R44 parity with the anchor
 *    vocabulary), comma form included ("Spring Lake,
 *    Michigan is it windy?" states Spring Lake,
 *    Michigan — never region "Michigan is it"). At
 *    the bare door the question is a new topic and
 *    completes no ask.
 * R62 LONG POLITE ENDINGS STRIP AT EVERY DOOR: "thank
 *    you very much", "thank you so much", "thanks a
 *    lot", and "thanks so much" are the R27/R56 polite
 *    suffix in long form — comma segment, bare tail,
 *    weather tail, and time-door place all strip them
 *    whole ("weather in Grand Haven, thank you very
 *    much", "Grand Haven thanks a lot", "what time is
 *    it in Grand Haven, thanks a lot" state Grand
 *    Haven), exactly like "please" and "thanks".
 *
 * Convergence round 5 (batched class fix 4, 2026-12-24):
 * five review claims, all outside L1–L8, fixed by class:
 * R63 FORECAST TAILS NEVER AMPUTATE A COMMA-FORM NAME:
 *    a region segment carrying forecast, weather, or
 *    polite furniture ("Sea Level, North Carolina
 *    tomorrow", "Last Chance, Colorado please") still
 *    states its region slot, so the city segment keeps
 *    its furniture name word exactly as without the
 *    tail (R53). Forecast furniture leading the region
 *    segment ("Sea Level, tomorrow North Carolina")
 *    is sentence furniture, never part of the region.
 *    A fuller city keeps the R57 reading ("Grand Haven
 *    rain, Michigan tomorrow" states Grand Haven).
 * R64 WEATHER INTENT REQUIRES A WEATHER TOPIC WORD: a
 *    keyword fires only standing as a word (plural
 *    topic nouns included — "rains", "forecasts"),
 *    never as the stem of a compound noun sharing it
 *    ("How humidifiers work", "raincoats",
 *    "snowboards", "windmills", "weatherproof" state
 *    no weather intent and no fast-lane place).
 * R65 QUESTION FURNITURE NEVER REPLACES A STATED
 *    PLACE: predicate tails ("Spring Lake Michigan,
 *    is the weather nice?", "Spring Lake Michigan
 *    wind chill?", "Spring Lake Michigan weather
 *    outside") read the place stated first (R19/L6),
 *    and a predicate-only keyword-adjacent remainder
 *    ("is the weather nice?", "wind chill", "is rain
 *    expected") states no place — no furniture word
 *    asserts as a city. A predicate word carrying its
 *    region is a genuine name ("Weather Nice France"
 *    states Nice, France).
 * R66 TIME-DOOR LOCALITY AND TIME FURNITURE FALL
 *    THROUGH: the time door returns a place only when
 *    the shared splitter reads the capture as one;
 *    region-less locality phrases ("the Detroit
 *    area", "Detroit area", "the Bay Area", "the
 *    Upper Peninsula", "the suburbs") and determiner
 *    time/generic furniture ("the morning", "the
 *    city", "the region") state no place and fall
 *    through to saved/device time (L4). A region-
 *    carried area still reads ("the Grand Haven
 *    Michigan area", "Bay Area California").
 * R67 CONTRACTION AND LEAD-IN BARE ANSWERS READ THE
 *    STATED PLACE: a pronoun-be, live-in, or city-is
 *    lead-in ("I'm in Spring Lake Michigan", "we're
 *    in Grand Haven", "I am in …", "we live in …",
 *    "my city is …", spoken "Im in …" / "were in …")
 *    strips whole with its preposition at every door;
 *    the contraction never enters the city. A lead-in
 *    with no stated place ("I'm home", "we're in the
 *    morning", "I'm in the Detroit area") rejects
 *    honestly and completes no ask.
 *
 * Convergence round 6 (batched class fix 5, 2026-12-24):
 * four review claims, all outside L1–L8, fixed by class:
 * R68 REGION-PLUS-COUNTRY IN ONE COMMA SEGMENT KEEPS
 *    BOTH: a region slot stating its region and country
 *    in one segment ("Columbus, IN US", "Toronto, ON
 *    CA", "Vancouver, British Columbia Canada",
 *    "London, England UK", "Columbus, Indiana United
 *    States") reads exactly as the two-comma form
 *    ("Columbus, IN, US") at every door — the code or
 *    name is the region constraint, never dropped as a
 *    preposition, never glued to the country into a
 *    corrupt region value, and a colliding code reads
 *    inside its stated country ("Toronto, ON CA" is
 *    Ontario, Canada, never California). Name, code,
 *    and multiword forms all read; forecast/polite
 *    furniture after the pair still strips (R63).
 * R69 NON-PLACE BARE REPLIES REJECT WHOLE: an answer
 *    stating uncertainty ("not sure", "no idea"),
 *    negation ("not home", "not in Grand Haven"),
 *    activity or state ("at work", "I'm busy",
 *    "on vacation", "I'm tired"), or a generic
 *    locality noun with no stated region ("work",
 *    "town", "school", "in town") completes no ask
 *    and invents no city, with or without a lead-in
 *    (R67). A region-carried genuine name keeps its
 *    word ("Work Michigan", "Home Pennsylvania",
 *    "Town Michigan" read), and a stated place after
 *    the furniture still reads.
 * R70 LEADING SENTENCE-WORD STACKS STRIP AT BARE AND
 *    TIME DOORS: an intensifier/directional stack
 *    before its preposition ("right in", "all in",
 *    "just in", "down in", "up in", "out in", "back
 *    in", "way over in", "right here in", "all the
 *    way in", "close to", "just outside") belongs to
 *    the sentence at every door (R18 parity); listed
 *    sentence words never enter the city, and the
 *    time door reads the stated place after the stack
 *    exactly as the extract door does.
 * R71 PLACE-FIRST TAILS COVER EVERY INTENT TOPIC: a
 *    what's/how's-the question tail over every topic
 *    the intent detector fires on ("Spring Lake
 *    Michigan, what's the humidity/wind/rain/snow/
 *    chance of rain/wind speed?") reads the place
 *    stated first exactly like "what's the weather"
 *    (R24/R44 parity with intent), and a going/about/
 *    expected/supposed-to rain/snow tail reads it the
 *    same way — never null, never a corrupted city or
 *    region. Topics intent does not fire on stay
 *    model-lane (L3).
 *
 * Convergence round 7 (batched class fix 6, 2026-12-24):
 * five review claims, all outside L1–L8, fixed by class:
 * R72 CONVERSION AND DIFFERENCE QUESTIONS NEVER ENTER
 *    THE TIME TOOL: a convert/conversion, time-
 *    difference, or hours-ahead/behind ask ("How do I
 *    convert local time to UTC?", "Convert local time
 *    to UTC", "What is the time difference between
 *    London and Tokyo?") is a how-to for the model lane
 *    — the time tool asserts no conversion target as a
 *    place and steals no turn placeless. Current-time
 *    asks ("What time is it in UTC?", "local time in
 *    Grand Haven") still read.
 * R73 CONTRACTION/PRONOUN LEAD-INS STATE NO PLACE: a
 *    placeless forecast statement led by a contraction
 *    ("It's supposed to rain?", "It's gonna rain",
 *    "It'll rain", "That's going to snow") invents no
 *    contraction city; saved/history location answers.
 *    Code form still wins ("Rome IT weather" is Italy).
 * R74 FILLER STACKS STRIP BEFORE OVER/ON: an
 *    intensifier/directional stack ending on over/on
 *    ("all over Grand Haven", "right on Grand Haven",
 *    "all the way over …", "down on …") belongs to the
 *    sentence at every door (R70 parity); listed filler
 *    never enters the city.
 * R75 IS-IT FORECAST TAILS READ THE STATED PLACE: an
 *    is-it/will-it going/about/expected/supposed-to
 *    rain/snow tail after a stated place ("Spring Lake
 *    Michigan is it supposed to rain", comma form
 *    included) reads that place exactly like the bare
 *    supposed-to tail (R71) — never null, never a
 *    region corrupted by the tail.
 * R76 KEYWORD-ADJACENT COMMA-SLOT CODES READ: a code
 *    in its comma slot after the weather keyword
 *    ("Weather Grand Haven, MI", "Weather Columbus, IN
 *    US") is the stated region/country, reading exactly
 *    like its lowercase and in forms (R25/R46 parity).
 *    A code before the first comma or with no comma
 *    ("weather Columbus IN US") still states no
 *    adjacent capture (R35/R38 preserved control).
 *
 * Convergence round 8 (batched class fix 7, 2026-12-24):
 * four review claims, all outside L1–L8, fixed by class:
 * R77 DATE PHRASES NEVER ENTER THE PLACE: a month-day,
 *    day-of-month, ISO, or holiday date is sentence
 *    furniture like a forecast phrase — leading
 *    ("local time on July 4 in London", "on Christmas
 *    in London") and trailing ("Grand Haven on July
 *    4", "London on Christmas") at every door. A month
 *    or holiday word alone is not furniture ("Cape
 *    May", "Christmas Florida" keep their names); a
 *    holiday before an exact region label keeps its
 *    name-plus-region reading (R32 parity).
 * R78 A STATED PLACE BEATS A TRAILING PURPOSE PHRASE:
 *    a for/near/by capture that is purpose/locality
 *    furniture ("Grand Haven weather for work" / "for
 *    the commute" / "for driving" / "near the lake")
 *    is never the place; the stated place reads
 *    place-first, and with none stated ("weather for
 *    work") the turn falls through honestly. A
 *    determiner name ("for the Dalles") and a purpose
 *    word carrying its region still read.
 * R79 PLACE-FIRST TAILS COVER PURPOSE AND CHANCE
 *    FORMS: take/carry-an-umbrella, any-chance-of-rain,
 *    and weather-for-activity tails after a stated
 *    place read that place exactly like their listed
 *    siblings (R71) — never null to history.
 * R80 TRAILING PURPOSE/LOCALITY PHRASES TERMINATE
 *    THE CAPTURE: "weather in Grand Haven for a run"
 *    / "near the lake" / "by the lake" / "near Lake
 *    Michigan" state Grand Haven at extract, time,
 *    and bare doors; the phrase never rides in the
 *    city. "for"/"near" before an exact region label
 *    is the region's preposition and never cuts;
 *    "by" cuts only before determiner furniture
 *    ("Stoke by Nayland" keeps its words).
 *
 * Convergence round 9 (batched class fix 8, 2026-12-24):
 * four review claims, all outside L1–L8, fixed by class:
 * R81 NEAR BEFORE AN EXACT REGION/COUNTRY LABEL IS
 *    THE REGION'S PREPOSITION at every door: "London
 *    near Ontario" is London, Ontario at extract,
 *    time, and bare — never London, England. The
 *    trailing strip, the shared splitter, and the
 *    extract retry demotion all preserve the stated
 *    label, region-plus-country included ("Windsor
 *    near Ontario Canada"); a reference place that
 *    is no label still terminates ("Bay City near
 *    Saginaw").
 * R82 BY-THE-SEA/OCEAN NAME FORMS SURVIVE: "Carmel
 *    by the Sea" keeps its name at every door, comma
 *    form, keyword-adjacent, place-first, and
 *    lowercase-with-region forms included; the
 *    inside-"the" checks exempt the name form and
 *    region-carried names. By-the-lake locality
 *    still terminates ("Grand Haven by the lake").
 * R83 PURPOSE NOUNS REJECT STANDALONE PURPOSE ONLY:
 *    a multiword town name headed by a purpose noun
 *    reads ("Weather for Church Point", "Golf
 *    Manor", lowercase "church point"); standalone
 *    purpose and purpose furniture state no place
 *    ("weather for church", "for church service").
 * R84 TRAILING DATE PHRASES TERMINATE WHOLE: "on
 *    the 4th of July", "on the weekend/holiday",
 *    "on the 4th", and holiday-Day forms ("on
 *    Christmas Day") end the capture at extract,
 *    time, and bare doors with no sentence-word
 *    residue ("London on the" never asserts).
 *
 * Convergence round 10 (batched class fix 9, 2026-12-24):
 * two review claims, both outside L1–L8, fixed by class:
 * R85 CAPITALIZED PURPOSE PHRASES NEVER READ AS TOWNS:
 *    a purpose noun followed by activity/forecast
 *    furniture is purpose in any casing ("for Work
 *    Tomorrow", "for Church Service", "for Golf
 *    Tournament", "for the Commute") — it never
 *    outranks a stated place ("London weather for
 *    Work Tomorrow" states London) and never reads
 *    standalone. A purpose noun heading a genuine
 *    multiword name still reads ("Church Point",
 *    R83), and carrying its region it is a name
 *    ("for Work Texas").
 * R86 TRAILING DISCOURSE FILLER ENDS THE TAIL: anyway,
 *    though, as well, also, too, and actually after a
 *    place-first weather tail belong to the sentence
 *    ("Grand Haven weather anyway", "Spring Lake
 *    Michigan weather though", "Grand Haven weather
 *    as well" state their place, R19) and never
 *    assert as a city at the keyword-adjacent, bare,
 *    or time doors.
 *
 * Convergence round 11 (batched class fix 10, 2026-12-24):
 * three review claims, all outside L1–L8, fixed by class:
 * R87 WELL IS NAME-FINAL UNLESS DISCOURSE PAIR: only
 *    "as well" pops as trailing filler; a name-final
 *    "well" keeps its name at every door ("Weather
 *    in Jacobs Well, Queensland", bare and place-
 *    first forms included, never amputated to
 *    Jacobs). A lone trailing "well" after a stated
 *    place reads as a name word, never stripped.
 * R88 ON/FOR PLUS THE FULL HOLIDAY CLASS IS A DATE at
 *    every door: multiword holidays terminate the
 *    capture whole ("weather in London on
 *    Valentine's Day" / "on Independence Day" /
 *    "for Labor Day" state London, curly apostrophe
 *    included), a "for" date capture never demotes
 *    the stated place or asserts as the city, and a
 *    lone date/holiday states no place. A holiday
 *    carrying its region is a name ("Christmas
 *    Florida" reads, R77).
 * R89 DISCOURSE FILLER IS SINGLE-SOURCED: anyway,
 *    though, also, too, and actually strip leading a
 *    stated place exactly as they trail one
 *    ("Actually Grand Haven weather", bare "also
 *    Grand Haven Michigan", time "in actually Grand
 *    Haven" state Grand Haven) and reject alone;
 *    one vocabulary feeds every door's list, so a
 *    listed filler can never enter the city at one
 *    door while stripping at another.
 *
 * Convergence round 12 (batched class fix 11, 2026-12-24):
 * four review claims, all outside L1–L8, fixed by class:
 * R90 A HOLIDAY TOWN CARRYING ITS REGION READS AT
 *    THE FOR DOOR: "Weather for Christmas FL" and
 *    "for Christmas in Florida" state Christmas,
 *    Florida; the R88 date skip fires only when the
 *    capture states no region/country, and a date-led
 *    "for" capture never demotes a place already
 *    stated ("weather in London for Christmas
 *    Florida" keeps London, L6).
 * R91 A REGION-PLUS-COUNTRY SLOT SURVIVES TRAILING
 *    FILLER: "Columbus, IN US as well" keeps Indiana
 *    at extract, adjacent, bare, and time doors —
 *    the as-well pair pops before the slot reading
 *    and the code-preposition scan guard sees
 *    through trailing filler, so IN never reads as
 *    the preposition it spells.
 * R92 FORECAST-TIME PHRASES ARE NEVER CITIES, FULL
 *    CLASS: next/coming/following few days/weeks,
 *    this coming weekend, and into/after forecast
 *    forms ("weather into next week", "weather
 *    after today") are sentence furniture at every
 *    door — exact phrases state no place, trailing
 *    ones terminate a stated place, leading ones
 *    strip whole before it.
 * R93 PLACE-FIRST FORECAST TAILS READ THE STATED
 *    PLACE: "Spring Lake Michigan weather for/over
 *    the next few days", "…this coming weekend",
 *    "…into next week", and "…after today" state
 *    Spring Lake, Michigan (R19), never null to
 *    history and never the forecast words as city.
 * R94 ONE VALIDATION GATE (consolidation, Larry
 *    Dec 24): every door proposes candidates; only
 *    validateAssertedPlace asserts — name-shaped city,
 *    never sentence words, predicate ("be nice"),
 *    request phrase, purpose capture, or a preposition
 *    stack inside the city ("Christmas over in
 *    London"); genuine single-preposition names read
 *    ("Lake in the Hills", "Carmel by the Sea").
 *    Predicate vocabulary single-sourced
 *    (PREDICATE_WORDS). A date-led capture carrying a
 *    later stated place ("for Christmas Day over in
 *    London, England") states that place, never the
 *    holiday wearing its region; will-the-weather-be
 *    and chances-of-rain tails read place-first.
 *    Unlisted forms (L2) fall through honestly at the
 *    gate instead of asserting a wrong place.
 * R95 FINAL GATE BATCH (Larry bound decision Dec 24):
 *    lead-in/request phrases never assert ("quick
 *    question" falls through; a stated place after one
 *    reads); a predicate-named town explicitly stated
 *    after in/at reads ("weather in Nice", time door
 *    alike) while bare/lowercase predicate rejects; an
 *    extra directional/preposition stack terminates
 *    the city before its region ("Grand Haven over in
 *    Michigan" states Grand Haven, Michigan at every
 *    door). All three live in the gate/consolidated
 *    layer — no new door grammars. Merge bar stands:
 *    CI 8/8, threads resolved, new claims inside
 *    L1-L8 or honest fall-through; a wrong-place
 *    assertion outside the limits stops for Larry.
 *
 * CLOSED LIMITS LIST — input classes deliberately not
 * read, each honest (no place / ask / fall through)
 * rather than wrong. A reviewer claim inside a limit is
 * a limit, not a defect; a claim outside it is a defect:
 *  L1 Lowercase/all-caps forecast-plus-name ambiguity:
 *    "next friday morning sun iowa" reads the forecast
 *    phrase (city Sun, Iowa); casing is the only signal
 *    separating it from "next Friday morning" + a place,
 *    and guessing the name would break the forecast
 *    reading. Titlecase-every-word input likewise.
 *  L2 Finite vocabularies: filler, forecast, request,
 *    tail, and furniture word lists are finite classes,
 *    like R20/R26/R36. An unlisted lead-in ("quick
 *    question,"), forecast form ("in a while",
 *    holiday forms), or tail noun states no
 *    place-first place and falls through honestly.
 *  L3 Intent scope: weather words the intent detector
 *    does not fire on ("storm", "sunny", "heat index",
 *    "humid" alone, "current conditions" alone) state no
 *    fast-lane place; the model
 *    lane owns them. Trailing such words after a stated
 *    place still terminate the capture (R42).
 *  L4 Determiner furniture without a name signal: "the
 *    city of …" strips (R45), but a bare "City of
 *    Industry California" keeps its genuine name; "the
 *    Grand Haven Michigan area" reads via R45, while
 *    region-less determiner phrases ("the dalles" alone)
 *    and region-less locality phrases ("the Bay Area",
 *    "the Detroit area", "the Upper Peninsula") fall
 *    through.
 *  L5 Verb/question/weather-word-led names without a
 *    stated region ("Tell City weather", bare "Show
 *    Low", "weather in Hurricane", bare "Storm") reject
 *    or state no place (R34/R49): region-less, they are
 *    indistinguishable from commands and weather topics.
 *    Carrying a stated region they read at every door.
 *    Round 4 addition, stated plainly: a bare answer
 *    led by a request verb outside the established
 *    name-leading class rejects even carrying a region
 *    (bare "Call Texas" completes no ask, R59) — at
 *    the pending-ask door a new request must never
 *    steal the answer, and the extract/time doors
 *    still read the stated place in a weather/time
 *    ask. The request verb/noun vocabulary is finite
 *    (L2).
 *  L6 First stated place wins; an earlier non-filler
 *    sentence between place and tail reads no place;
 *    region-first order outside the bare-answer door is
 *    unsupported; a lone day name before a place
 *    ("Monday Spring Lake Michigan") enters the city
 *    under the Friday Harbor ambiguity (R31).
 *  L7 Code-form asymmetry pinned by preserved tests:
 *    "weather in AT Vienna" reads Vienna with no country
 *    asserted; the bare answer "AT Vienna" asserts AT.
 *    All-caps country-only asks read the country as the
 *    city ("WEATHER IN CANADA" → CANADA), geocoder-owned.
 *  L8 Capture bounds: leading phrases over five tokens
 *    and bare answers over six words (after furniture
 *    stripping) state no place; longer statements belong
 *    to the model lane, never a truncated guess.
 *  L9 Accepted residual extraction class (Larry bound
 *    decision Dec 24, 2026): directional-final town names
 *    may shorten ("Combe Down, England" extracts Combe);
 *    unlisted discourse filler may enter captures ("yes,
 *    Spring Lake Michigan", "as well Spring Lake
 *    Michigan"); unlisted forecast/alert nouns may assert
 *    or drop a stated place ("Spring Lake Michigan
 *    weather alert", "weather in two days"). Extraction
 *    limits stand; answer-time validation owns safety —
 *    an uncertain or invalid asserted location asks for
 *    clarification and never produces confident
 *    wrong-location weather or time. A gazetteer-backed
 *    rewrite is the scoped remedy if revisited; no
 *    further vocabulary patch rounds.
 *  L10 Accepted residual clarification class (Larry
 *    bound decision Dec 24, 2026): a weather follow-up
 *    ("What about tomorrow?") may reuse the city
 *    supplied for an intervening time question instead
 *    of the weather prompt's city; a country-named city
 *    answer ("Singapore") to a fresh city ask may be
 *    dropped as a country-only qualifier; standalone
 *    lowercase code-shaped replies ("mi", "de") may
 *    read as Michigan/Delaware and pair the pending
 *    city with a wrong region; a region+country reply
 *    ("Michigan, US", "Ontario, Canada") may look up
 *    the region as a city instead of refining the
 *    pending city. Pending-clarification state is
 *    derived from transcript shape, not persisted. A
 *    gazetteer-backed or persisted-state rewrite is
 *    the scoped remedy if revisited; no further
 *    clarification patch rounds.
 */
describe("convergence audit matrix — whole place parser", () => {
  type Expected = [string, string | null, (string | null)?] | null;
  const check = (actual: unknown, expected: Expected, input = "") => {
    if (expected === null) {
      expect(actual, input).toBeNull();
      return;
    }
    const [city, region, country] = expected;
    expect(actual, input).toEqual(
      country ? { city, region, country } : { city, region },
    );
  };
  const extractCases: Array<[string, Expected]> = [
    // Larry's exact sentences + preserved shapes (R18/R19)
    ["all right what is the weather like for in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan what's the weather like", ["Spring Lake", "Michigan"]],
    ["what is the weather like in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Weather in Tell City Indiana", ["Tell City", "Indiana"]],
    ["Tell City Indiana weather", ["Tell City", "Indiana"]],
    ["Weather in Show Low Arizona", ["Show Low", "Arizona"]],
    ["Show Low Arizona weather", ["Show Low", "Arizona"]],
    ["Weather in Why Arizona", ["Why", "Arizona"]],
    ["Weather in Friday Harbor Washington", ["Friday Harbor", "Washington"]],
    ["Weather in Friday Harbor in Washington", ["Friday Harbor", "Washington"]],
    ["Weather in Morning Sun Iowa", ["Morning Sun", "Iowa"]],
    ["Morning Sun Iowa weather", ["Morning Sun", "Iowa"]],
    ["Weather in North St. Paul Minnesota", ["North St Paul", "Minnesota"]],
    ["Weather in Helena, MT. Could you bring a jacket?", ["Helena", "Montana"]],
    ["Weather in Columbus IN US", ["Columbus", "Indiana", "US"]],
    ["WEATHER IN JAPAN", ["JAPAN", null]],
    ["weather in Japan", ["Japan", null]],
    ["Weather in DE Pere in Wisconsin", ["DE Pere", "Wisconsin"]],
    ["Weather in Home Pennsylvania", ["Home", "Pennsylvania"]],
    ["Home Pennsylvania, what's the weather?", ["Home", "Pennsylvania"]],
    ["Weather in Honolulu HI", ["Honolulu", "Hawaii"]],
    ["Honolulu HI weather", ["Honolulu", "Hawaii"]],
    ["Honolulu, hi, what is the weather?", ["Honolulu", "Hawaii"]],
    ["Weather in Tulsa OK", ["Tulsa", "Oklahoma"]],
    ["Weather in Rome IT", ["Rome", null, "IT"]],
    ["Weather in Portland OR. Thanks!", ["Portland", "Oregon"]],
    ["Springfield, il, what's the weather?", ["Springfield", "Illinois"]],
    ["Weather in Windsor Ontario Canada", ["Windsor", "Ontario", "CA"]],
    ["Weather in Perth WA AU", ["Perth", "WA", "AU"]],
    ["Weather in Toronto ON CA", ["Toronto", "ON", "CA"]],
    ["Weather in Paris France", ["Paris", null, "FR"]],
    ["Weather in Prague CZ", ["Prague", null, "CZ"]],
    ["Weather in Victoria BC", ["Victoria", "British Columbia", "CA"]],
    ["Weather in Peru Indiana", ["Peru", "Indiana"]],
    ["Weather in Mexico Missouri", ["Mexico", "Missouri"]],
    ["Weather in Virginia Beach Virginia", ["Virginia Beach", "Virginia"]],
    ["Weather in Malta Bend Missouri", ["Malta Bend", "Missouri"]],
    ["Weather in FT Worth Texas", ["FT Worth", "Texas"]],
    ["Weather in New York City", ["New York City", null]],
    ["Weather in Kansas City KS", ["Kansas City", "Kansas"]],
    ["weather for tomorrow morning in Kansas City KS", ["Kansas City", "Kansas"]],
    ["Weather in 49456", ["49456", null]],
    ["Weather in São Paulo Brazil", ["São Paulo", null, "BR"]],
    ["Weather in Tromsø Norway", ["Tromsø", null, "NO"]],
    ["Weather in Martha's Vineyard Massachusetts", ["Martha's Vineyard", "Massachusetts"]],
    ["Weather in Lake in the Hills Illinois", ["Lake in the Hills", "Illinois"]],
    ["Weather in Stratford on Avon", ["Stratford on Avon", null]],
    ["Weather in King of Prussia Pennsylvania", ["King of Prussia", "Pennsylvania"]],
    ["Weather in Cut Bank Montana", ["Cut Bank", "Montana"]],
    ["Weather in Christmas Florida", ["Christmas", "Florida"]],
    ["Weather for Christmas in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Weather in Weatherford Texas", ["Weatherford", "Texas"]],
    ["Weatherford Texas weather", ["Weatherford", "Texas"]],
    ["Snow Hill Maryland weather", ["Snow Hill", "Maryland"]],
    ["Wind Gap Pennsylvania weather", ["Wind Gap", "Pennsylvania"]],
    // F1/R41 forecast day-part amputation class
    ["Weather for next Friday Morning Sun Iowa", ["Morning Sun", "Iowa"]],
    ["Weather for tomorrow Morning Sun Iowa", ["Morning Sun", "Iowa"]],
    ["Weather for Monday Morning Sun Iowa", ["Morning Sun", "Iowa"]],
    ["Weather for Friday Morning Sun Iowa", ["Morning Sun", "Iowa"]],
    ["Weather for this Morning Sun Iowa", ["Morning Sun", "Iowa"]],
    ["Weather for tomorrow Evening Shade Arkansas", ["Evening Shade", "Arkansas"]],
    ["Weather in Evening Shade Arkansas", ["Evening Shade", "Arkansas"]],
    ["Weather for next Friday morning Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Weather for tomorrow morning Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Weather for Friday morning Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Weather for this weekend Morning Sun Iowa", ["Morning Sun", "Iowa"]],
    ["Weather for next week Friday Harbor Washington", ["Friday Harbor", "Washington"]],
    ["Weather for next Friday Sunday River Maine", ["Sunday River", "Maine"]],
    // L1 pinned limit: lowercase ambiguity reads forecast
    ["Weather for next friday morning sun iowa", ["sun", "Iowa"]],
    // F2/R42 trailing furniture class (extract door)
    ["Weather in New York City New York at noon", ["New York City", "New York"]],
    ["Weather in Spring Lake Michigan at noon", ["Spring Lake", "Michigan"]],
    ["Weather in Spring Lake Michigan around noon", ["Spring Lake", "Michigan"]],
    ["Weather in Spring Lake Michigan around midnight", ["Spring Lake", "Michigan"]],
    ["Weather in Grand Haven Michigan at midnight", ["Grand Haven", "Michigan"]],
    ["Weather in Spring Lake Michigan in the morning", ["Spring Lake", "Michigan"]],
    ["Weather in Spring Lake Michigan in the afternoon", ["Spring Lake", "Michigan"]],
    ["Weather in Spring Lake Michigan later today", ["Spring Lake", "Michigan"]],
    ["Weather in Spring Lake Michigan later tonight", ["Spring Lake", "Michigan"]],
    ["Weather in Spring Lake Michigan right now", ["Spring Lake", "Michigan"]],
    ["Weather in Spring Lake Michigan at noon tomorrow", ["Spring Lake", "Michigan"]],
    ["Weather in Spring Lake Michigan storm", ["Spring Lake", "Michigan"]],
    ["Weather in Spring Lake Michigan rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan at noon weather", ["Spring Lake", "Michigan"]],
    ["New York City New York at noon weather", ["New York City", "New York"]],
    // F3/R43 placeless question/imperative class
    ["Should I bring an umbrella Friday morning", null],
    ["Will I need an umbrella Friday morning", null],
    ["Should I pack an umbrella later today", null],
    ["Do I need an umbrella tomorrow", null],
    ["Should we bring an umbrella", null],
    ["Is an umbrella needed Friday morning", null],
    ["Umbrella needed Friday morning", null],
    ["Bring an umbrella Friday morning", null],
    ["Pack an umbrella for tomorrow", null],
    ["Need an umbrella tomorrow", null],
    ["Should I wear a jacket umbrella", null],
    ["Later today umbrella", null],
    ["Friday morning umbrella", null],
    ["Tomorrow morning umbrella", null],
    ["This weekend umbrella", null],
    ["Will it rain Friday morning", null],
    ["Is it going to rain tomorrow", null],
    ["How hot is it Friday morning", null],
    ["Any rain Friday morning", null],
    ["Rain coming Friday morning", null],
    ["Gonna rain tomorrow", null],
    ["What should I wear Friday morning", null],
    ["Weather report", null],
    ["Current temperature", null],
    ["Wind speed", null],
    ["local weather", null],
    ["hourly weather", null],
    ["weather around noon", null],
    ["what's the weather for Monday?", null],
    ["Thanks! What's the weather like?", null],
    ["Show the Indiana weather", null],
    ["Build a website for Michigan", null],
    // stated place inside question shapes still reads
    ["Should I bring an umbrella in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Should I bring an umbrella to Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Will it rain in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Is it raining in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["How hot is it in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["What should I wear in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan should I bring an umbrella", ["Spring Lake", "Michigan"]],
    // F4/R42 possessive forecast class
    ["Spring Lake Michigan today's weather", ["Spring Lake", "Michigan"]],
    ["Grand Haven tonight's weather", ["Grand Haven", null]],
    ["Spring Lake Michigan tomorrow's weather", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan Monday's weather", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan this weekend's weather", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan weekend's weather", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan week's weather", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan this morning's weather", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan tomorrow morning's weather", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan today's forecast", ["Spring Lake", "Michigan"]],
    ["today's Spring Lake Michigan weather", ["Spring Lake", "Michigan"]],
    ["this morning's Spring Lake Michigan weather", ["Spring Lake", "Michigan"]],
    ["today’s weather in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Monday's weather in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Weather in Grand Haven today's forecast", ["Grand Haven", null]],
    ["Spring Lake Michigan todays weather", ["Spring Lake", "Michigan"]],
    // F6/R45/R47 label accounting class
    ["Weather in Las Cruces New Mexico", ["Las Cruces", "New Mexico"]],
    ["Weather in Santa Fe New Mexico", ["Santa Fe", "New Mexico"]],
    ["Weather in Truth or Consequences New Mexico", ["Truth or Consequences", "New Mexico"]],
    ["Weather in The Dalles Oregon", ["The Dalles", "Oregon"]],
    ["The Dalles Oregon weather", ["The Dalles", "Oregon"]],
    ["Weather in The Hague Netherlands", ["The Hague", null, "NL"]],
    ["The Hague Netherlands weather", ["The Hague", null, "NL"]],
    ["Weather in The Bronx New York", ["The Bronx", "New York"]],
    ["Weather in downtown Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["downtown Grand Haven Michigan weather", ["Grand Haven", "Michigan"]],
    ["Weather in the city of Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["Weather in the town of Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["Weather in Grand Haven Michigan area", ["Grand Haven", "Michigan"]],
    ["Weather in the Grand Haven Michigan area", ["Grand Haven", "Michigan"]],
    ["Weather in Bay Area California", ["Bay Area", "California"]],
    ["Weather in Sault Ste. Marie Michigan", ["Sault Ste Marie", "Michigan"]],
    ["Sault Ste. Marie Michigan weather", ["Sault Ste Marie", "Michigan"]],
    // F7/R46 keyword-adjacent class
    ["Weather Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Weather: Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Temperature Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Forecast Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Weather tomorrow Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Weather Friday Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Weather tomorrow Morning Sun Iowa", ["Morning Sun", "Iowa"]],
    ["Weather report Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Weather conditions in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Current weather in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Hourly forecast for Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Wind speed in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    // casing / punctuation crosses
    ["WEATHER IN SPRING LAKE MICHIGAN", ["SPRING LAKE", "Michigan"]],
    ["weather in spring lake michigan", ["spring lake", "Michigan"]],
    ["Weather in Spring Lake, Michigan!", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan weather?", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan — weather", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan; weather", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan: weather", ["Spring Lake", "Michigan"]],
    ["hey what's the weather in Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["well, Grand Haven Michigan weather", ["Grand Haven", "Michigan"]],
    ["Thanks, Grand Haven Michigan weather", ["Grand Haven", "Michigan"]],
    ["Good morning. Spring Lake Michigan. What's the weather like", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan weather, please", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan weather now", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan weather Friday morning", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan weather on Monday morning", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan weather is nice", null],
    ["weather around Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["weather for a run in Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["weather around noon in Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    // clock-time and duration furniture (R42 crosses)
    ["Spring Lake Michigan weather at 5", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan weather report at 5pm", ["Spring Lake", "Michigan"]],
    ["Weather in Spring Lake Michigan at five", ["Spring Lake", "Michigan"]],
    ["Weather in Grand Haven Michigan during the weekend", ["Grand Haven", "Michigan"]],
    ["Weather in Grand Haven Michigan over the weekend", ["Grand Haven", "Michigan"]],
    ["Weather in Spring Lake Michigan all day", ["Spring Lake", "Michigan"]],
    ["Weather in Spring Lake Michigan all weekend", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan all day weather", ["Spring Lake", "Michigan"]],
    ["Weather for next Friday Morning Sun", ["Morning Sun", null]],
    ["Weather in The Woodlands Texas", ["The Woodlands", "Texas"]],
    ["Weather in City of Industry California", ["City of Industry", "California"]],
    ["Will County Illinois weather", ["Will County", "Illinois"]],
    ["Spring Texas weather", ["Spring", "Texas"]],
    ["Fall River Massachusetts weather", ["Fall River", "Massachusetts"]],
    ["weather outside Detroit Michigan", ["Detroit", "Michigan"]],
    ["weather in London England", ["London", "England", "GB"]],
    // Convergence round 2, R52 question/forecast furniture
    ["What's the weather looking like?", null],
    ["what is the weather looking like", null],
    ["What's the weather supposed to be like?", null],
    ["how's the weather looking", null],
    ["weather looking like tomorrow", null],
    ["What's the weather gonna be like?", null],
    ["Weather in Looking Glass Michigan", ["Looking Glass", "Michigan"]],
    ["Looking Glass Michigan weather", ["Looking Glass", "Michigan"]],
    ["Weather in Chance Oklahoma", ["Chance", "Oklahoma"]],
    ["Spring Lake Michigan chance of rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan chance of snow", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan likelihood of rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan probability of rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan risk of rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan rain chance", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan 50 percent chance of rain", ["Spring Lake", "Michigan"]],
    ["Weather in Spring Lake Michigan chance of rain", ["Spring Lake", "Michigan"]],
    ["chance of rain in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    // R49 weather-word names carrying their region
    ["Weather in Hurricane, Utah", ["Hurricane", "Utah"]],
    ["Hurricane Utah weather", ["Hurricane", "Utah"]],
    ["Weather in Tornado, West Virginia", ["Tornado", "West Virginia"]],
    ["Weather in Storm Lake Iowa", ["Storm Lake", "Iowa"]],
    ["Storm Lake Iowa weather", ["Storm Lake", "Iowa"]],
    ["Weather in Lightning Ridge Australia", ["Lightning Ridge", null, "AU"]],
    ["Weather in Rainy River Minnesota", ["Rainy River", "Minnesota"]],
    ["Rainy River Minnesota weather", ["Rainy River", "Minnesota"]],
    ["Weather in Speed Indiana", ["Speed", "Indiana"]],
    ["Speed Indiana weather", ["Speed", "Indiana"]],
    ["Weather in Level Plains Alabama", ["Level Plains", "Alabama"]],
    ["Weather in Level Ohio", ["Level", "Ohio"]],
    ["Weather in Snow Vermont", ["Snow", "Vermont"]],
    ["Weather in Rain Oregon", ["Rain", "Oregon"]],
    ["Weather in Wind Pennsylvania", ["Wind", "Pennsylvania"]],
    ["Weather in Sea Level North Carolina", ["Sea Level", "North Carolina"]],
    ["Sea Level North Carolina weather", ["Sea Level", "North Carolina"]],
    ["Weather in Mount Snow Vermont", ["Mount Snow", "Vermont"]],
    ["Mount Snow Vermont weather", ["Mount Snow", "Vermont"]],
    ["Weather in Storm", null],
    ["Weather in Hurricane", null],
    // R50 sub-country region kept
    ["Weather in Newport, Wales", ["Newport", "Wales", "GB"]],
    ["Weather in Newport Wales", ["Newport", "Wales", "GB"]],
    ["Weather in Cardiff, Wales", ["Cardiff", "Wales", "GB"]],
    ["Weather in Edinburgh, Scotland", ["Edinburgh", "Scotland", "GB"]],
    ["Weather in Edinburgh Scotland", ["Edinburgh", "Scotland", "GB"]],
    ["Weather in Belfast, Northern Ireland", ["Belfast", "Northern Ireland", "GB"]],
    ["Weather in Belfast Northern Ireland", ["Belfast", "Northern Ireland", "GB"]],
    ["Newport Wales weather", ["Newport", "Wales", "GB"]],
    ["Weather in Newport, Wales, UK", ["Newport", "Wales", "GB"]],
    ["Weather in England Arkansas", ["England", "Arkansas"]],
    ["Weather in Wales Alaska", ["Wales", "Alaska"]],
    ["Weather in Scotland South Dakota", ["Scotland", "South Dakota"]],
    // R48/R51 extract-door parity controls
    ["Weather in Columbus IN", ["Columbus", "Indiana"]],
    ["Weather in Toronto ON", ["Toronto", "Ontario", "CA"]],
    ["Weather in Portland, me", ["Portland", "Maine"]],
    ["Weather in Cape May, NJ", ["Cape May", "New Jersey"]],
    ["Weather in Grand Haven on Friday", ["Grand Haven", null]],
    ["Weather in Grand Haven for tomorrow", ["Grand Haven", null]],
    ["wind speed Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["humidity level Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["May Oklahoma weather", ["May", "Oklahoma"]],
    ["Cape May New Jersey weather", ["Cape May", "New Jersey"]],
    // Convergence round 3, R53 comma-form furniture names
    ["Weather in Last Chance, Colorado", ["Last Chance", "Colorado"]],
    ["Last Chance, Colorado weather", ["Last Chance", "Colorado"]],
    ["Weather in Last Chance, CO", ["Last Chance", "Colorado"]],
    ["Weather in Sea Level, North Carolina", ["Sea Level", "North Carolina"]],
    ["Sea Level, North Carolina weather", ["Sea Level", "North Carolina"]],
    ["Weather in Mount Snow, Vermont", ["Mount Snow", "Vermont"]],
    ["Mount Snow, Vermont weather", ["Mount Snow", "Vermont"]],
    ["Weather in Looking Glass, Michigan", ["Looking Glass", "Michigan"]],
    ["Weather in Morning Sun, Iowa", ["Morning Sun", "Iowa"]],
    ["Weather in Friday Harbor, Washington", ["Friday Harbor", "Washington"]],
    ["Weather in Tell City, Indiana", ["Tell City", "Indiana"]],
    ["Weather in Hurricane, Utah", ["Hurricane", "Utah"]],
    ["Weather in Storm Lake, Iowa", ["Storm Lake", "Iowa"]],
    ["Weather in Speed, Indiana", ["Speed", "Indiana"]],
    ["Weather in Level, Ohio", ["Level", "Ohio"]],
    ["Weather in Rain, Oregon", ["Rain", "Oregon"]],
    ["Weather in Wind, Pennsylvania", ["Wind", "Pennsylvania"]],
    ["Weather in Snow, Vermont", ["Snow", "Vermont"]],
    ["Weather in Chance, Oklahoma", ["Chance", "Oklahoma"]],
    ["Weather in The Dalles, Oregon", ["The Dalles", "Oregon"]],
    ["Weather in Truth or Consequences, New Mexico", ["Truth or Consequences", "New Mexico"]],
    ["Weather in King of Prussia, Pennsylvania", ["King of Prussia", "Pennsylvania"]],
    ["Weather in Lake in the Hills, Illinois", ["Lake in the Hills", "Illinois"]],
    ["Weather in Grand Haven today, Michigan", ["Grand Haven", "Michigan"]],
    ["Weather in Grand Haven morning, Michigan", ["Grand Haven", "Michigan"]],
    ["Weather in Spring Lake, Michigan, chance of rain", ["Spring Lake", "Michigan"]],
    ["Weather in Spring Lake Michigan, chance of rain", ["Spring Lake", "Michigan"]],
    // R54 leading weather-topic phrases, any casing
    ["Wind Speed Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["wind speed Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Humidity Level Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Humidity Level Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["Rain Forecast Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Rain Chance Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Snow Forecast Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Current Conditions Spring Lake Michigan", null],
    ["Current Temperature Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Weather Report Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Weather Advisory Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Hourly Forecast Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Hourly Weather Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Local Weather Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Daily Forecast Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Temperature Outlook Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Wind Advisory Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Wind Speed Grand Haven", ["Grand Haven", null]],
    ["Wind Speed Speed Indiana", ["Speed", "Indiana"]],
    ["Wind Speed Level Plains Alabama", ["Level Plains", "Alabama"]],
    ["Weather Speed Indiana", ["Speed", "Indiana"]],
    ["Weather Level Plains Alabama", ["Level Plains", "Alabama"]],
    ["Wind Speed", null],
    ["Humidity Level", null],
    // R55 filler commas never break a name
    ["hey, St. Louis Missouri weather", ["St Louis", "Missouri"]],
    ["hey, Mt. Washington New Hampshire weather", ["Mt Washington", "New Hampshire"]],
    ["well, St. Louis Missouri weather", ["St Louis", "Missouri"]],
    ["thanks, St. Louis Missouri weather", ["St Louis", "Missouri"]],
    ["ok, St. Louis Missouri weather", ["St Louis", "Missouri"]],
    ["so, St. Louis Missouri weather", ["St Louis", "Missouri"]],
    ["hi, St. Louis Missouri weather", ["St Louis", "Missouri"]],
    ["hello, St. Louis Missouri weather", ["St Louis", "Missouri"]],
    ["please, St. Louis Missouri weather", ["St Louis", "Missouri"]],
    ["hey, Ft. Worth Texas weather", ["Ft Worth", "Texas"]],
    ["hey, Dr. Phillips Florida weather", ["Dr Phillips", "Florida"]],
    ["hey, St. Charles Missouri weather", ["St Charles", "Missouri"]],
    ["hey, North St. Paul Minnesota weather", ["North St Paul", "Minnesota"]],
    ["hey, Port St. Lucie Florida weather", ["Port St Lucie", "Florida"]],
    ["hey, Sault Ste. Marie Michigan weather", ["Sault Ste Marie", "Michigan"]],
    ["hey, Grand Haven Michigan weather", ["Grand Haven", "Michigan"]],
    ["well, Grand Haven, Michigan weather", ["Grand Haven", "Michigan"]],
    ["hey St. Louis Missouri weather", ["St Louis", "Missouri"]],
    // R56 polite-suffix comma segments, extract parity
    ["weather in Grand Haven, MI, please", ["Grand Haven", "Michigan"]],
    ["weather in Grand Haven, MI, thanks", ["Grand Haven", "Michigan"]],
    ["weather in Grand Haven, MI, thank you", ["Grand Haven", "Michigan"]],
    ["weather in Grand Haven, Michigan, please", ["Grand Haven", "Michigan"]],
    ["weather in Grand Haven Michigan, please", ["Grand Haven", "Michigan"]],
    ["weather in Grand Haven, please", ["Grand Haven", null]],
    ["weather in Grand Haven, MI, please!", ["Grand Haven", "Michigan"]],
    ["weather in Grand Haven, MI, please, thanks", ["Grand Haven", "Michigan"]],
    ["weather in Toronto, ON, please", ["Toronto", "Ontario", "CA"]],
    ["weather in Newport, Wales, please", ["Newport", "Wales", "GB"]],
    ["weather in Columbus, IN, please", ["Columbus", "Indiana"]],
    ["weather in Portland, me, please", ["Portland", "Maine"]],
    ["Grand Haven, MI, please weather", ["Grand Haven", "Michigan"]],
    ["Spring Lake, Michigan, please weather", ["Spring Lake", "Michigan"]],
    ["please, Grand Haven, MI weather", ["Grand Haven", "Michigan"]],
    ["Grand Haven, MI, please", null],
    // Convergence round 4, R57 furniture segments
    ["weather in Grand Haven rain, tomorrow", ["Grand Haven", null]],
    ["weather in Grand Haven snow, tomorrow", ["Grand Haven", null]],
    ["weather in Grand Haven storm, Friday", ["Grand Haven", null]],
    ["weather in Grand Haven wind, tomorrow", ["Grand Haven", null]],
    ["weather in Grand Haven chance, tomorrow", ["Grand Haven", null]],
    ["weather in Grand Haven level, tomorrow", ["Grand Haven", null]],
    ["weather in Grand Haven speed, tomorrow", ["Grand Haven", null]],
    ["weather in Grand Haven rain, please", ["Grand Haven", null]],
    ["weather in Grand Haven rain, this week", ["Grand Haven", null]],
    ["weather in Grand Haven rain, chance of rain", ["Grand Haven", null]],
    ["weather in Spring Lake Michigan rain, tomorrow", ["Spring Lake", "Michigan"]],
    ["weather in Grand Haven rain, Michigan", ["Grand Haven", "Michigan"]],
    // R58 topic phrases before a stated place
    ["wind speed Bend Oregon", ["Bend", "Oregon"]],
    ["Wind Speed Bend Oregon", ["Bend", "Oregon"]],
    ["humidity level Bend Oregon", ["Bend", "Oregon"]],
    ["rain forecast Bend Oregon", ["Bend", "Oregon"]],
    ["snow forecast Bend Oregon", ["Bend", "Oregon"]],
    ["weather report Maine", ["Maine", null]],
    ["weather report Bend", ["Bend", null]],
    ["wind speed Maine", ["Maine", null]],
    ["weather report Portland Maine", ["Portland", "Maine"]],
    ["weather report Beach Virginia", ["Beach", "Virginia"]],
    ["forecast Bend Oregon", ["Bend", "Oregon"]],
    ["humidity level Level Ohio", ["Level", "Ohio"]],
    // R60 percent chance forms
    ["Spring Lake Michigan 50% chance of rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan 50 % chance of rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan 100% chance of snow", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan 30% likelihood of rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan 50% rain chance", ["Spring Lake", "Michigan"]],
    ["weather in Spring Lake Michigan 50% chance of rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake, Michigan, 50% chance of rain weather", ["Spring Lake", "Michigan"]],
    // R61 interrogative weather tails
    ["Spring Lake Michigan is it windy?", ["Spring Lake", "Michigan"]],
    ["Spring Lake, Michigan is it windy?", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan is it humid?", ["Spring Lake", "Michigan"]],
    ["Spring Lake, Michigan is it humid?", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan is it raining?", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan is it hot?", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan will it be windy?", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan is it going to be windy?", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan how humid is it?", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan how windy is it?", ["Spring Lake", "Michigan"]],
    // R62 long polite endings, extract door
    ["what's the weather in Grand Haven, thank you very much?", ["Grand Haven", null]],
    ["what's the weather in Grand Haven, thanks a lot", ["Grand Haven", null]],
    ["what's the weather in Grand Haven, thank you so much", ["Grand Haven", null]],
    ["what's the weather in Grand Haven, thanks so much", ["Grand Haven", null]],
    ["weather in Grand Haven thank you very much", ["Grand Haven", null]],
    ["weather in Grand Haven, MI, thank you very much", ["Grand Haven", "Michigan"]],
    ["Grand Haven Michigan thank you very much weather", ["Grand Haven", "Michigan"]],
    ["Spring Lake Michigan weather thank you very much", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan weather, thanks a lot", ["Spring Lake", "Michigan"]],
    ["thank you very much, Grand Haven Michigan weather", ["Grand Haven", "Michigan"]],
    // Convergence round 5, R63 forecast tails on comma names
    ["Weather in Sea Level, North Carolina tomorrow", ["Sea Level", "North Carolina"]],
    ["Weather in Sea Level, North Carolina on Friday", ["Sea Level", "North Carolina"]],
    ["Weather in Sea Level, North Carolina this weekend", ["Sea Level", "North Carolina"]],
    ["Weather in Sea Level, North Carolina at noon", ["Sea Level", "North Carolina"]],
    ["Weather in Sea Level, North Carolina rain", ["Sea Level", "North Carolina"]],
    ["Weather in Sea Level, North Carolina weather", ["Sea Level", "North Carolina"]],
    ["Weather in Last Chance, Colorado tomorrow", ["Last Chance", "Colorado"]],
    ["Weather in Last Chance, Colorado please", ["Last Chance", "Colorado"]],
    ["Weather in Mount Snow, Vermont Friday morning", ["Mount Snow", "Vermont"]],
    ["Weather in Hurricane, Utah tomorrow", ["Hurricane", "Utah"]],
    ["Weather in Storm Lake, Iowa next week", ["Storm Lake", "Iowa"]],
    ["Weather in Sea Level, NC tomorrow", ["Sea Level", "North Carolina"]],
    ["Weather in Sea Level, tomorrow North Carolina", ["Sea Level", "North Carolina"]],
    ["Weather in Sea Level, tomorrow morning North Carolina", ["Sea Level", "North Carolina"]],
    ["Weather in Sea Level, next week North Carolina", ["Sea Level", "North Carolina"]],
    ["Weather in Sea Level, North Carolina tomorrow morning", ["Sea Level", "North Carolina"]],
    ["Weather in Grand Haven rain, Michigan tomorrow", ["Grand Haven", "Michigan"]],
    ["Sea Level, North Carolina tomorrow weather", ["Sea Level", "North Carolina"]],
    // R64 stem-sharing compounds state no place
    ["raincoat in Spring Lake Michigan", null],
    ["snowboard in Spring Lake Michigan", null],
    ["windmill in Spring Lake Michigan", null],
    ["weatherproof in Spring Lake Michigan", null],
    ["humidifiers in Spring Lake Michigan", null],
    // R65 predicate furniture never replaces a stated place
    ["Spring Lake Michigan, is the weather nice?", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan wind chill?", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, is the weather good?", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, is the weather bad?", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, is the weather pleasant?", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan weather outside", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, is rain expected?", ["Spring Lake", "Michigan"]],
    ["is rain expected", null],
    ["is snow expected", null],
    ["is rain likely", null],
    ["is the weather nice?", null],
    ["weather nice", null],
    ["weather good", null],
    ["weather chill", null],
    ["wind chill", null],
    ["rain expected tomorrow", null],
    ["wind expected", null],
    ["temperature expected", null],
    ["forecast expected", null],
    ["humidity expected", null],
    ["snow expected in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Weather Nice France", ["Nice", null, "FR"]],
    ["weather in Nice France", ["Nice", null, "FR"]],
    ["Weather Chilliwack British Columbia", ["Chilliwack", "British Columbia", "CA"]],
    // R67 lead-ins at the extract door
    ["I'm in Spring Lake Michigan, what's the weather?", ["Spring Lake", "Michigan"]],
    ["we're in Grand Haven Michigan weather", ["Grand Haven", "Michigan"]],
    // Convergence round 6, R68 region-plus-country segment
    ["Weather in Columbus, IN US", ["Columbus", "Indiana", "US"]],
    ["Weather in Columbus, in US", ["Columbus", "Indiana", "US"]],
    ["Weather in Columbus, IN USA", ["Columbus", "Indiana", "US"]],
    ["Weather in Columbus, IN United States", ["Columbus", "Indiana", "US"]],
    ["Weather in Columbus, Indiana US", ["Columbus", "Indiana", "US"]],
    ["Weather in Columbus, Indiana United States", ["Columbus", "Indiana", "US"]],
    ["Weather in Grand Haven, MI US", ["Grand Haven", "Michigan", "US"]],
    ["Weather in Austin, TX US", ["Austin", "Texas", "US"]],
    ["Weather in Springfield, IL US", ["Springfield", "Illinois", "US"]],
    ["Weather in Albany, New York US", ["Albany", "New York", "US"]],
    ["Weather in Toronto, ON CA", ["Toronto", "ON", "CA"]],
    ["Weather in Toronto, ON Canada", ["Toronto", "ON", "CA"]],
    ["Weather in Toronto, Ontario Canada", ["Toronto", "Ontario", "CA"]],
    ["Weather in Vancouver, British Columbia Canada", ["Vancouver", "British Columbia", "CA"]],
    ["Weather in Perth, WA AU", ["Perth", "WA", "AU"]],
    ["Weather in Sydney, NSW AU", ["Sydney", "NSW", "AU"]],
    ["Weather in Sydney, New South Wales Australia", ["Sydney", "New South Wales", "AU"]],
    ["Weather in London, England UK", ["London", "England", "GB"]],
    ["Weather in Newport, Wales UK", ["Newport", "Wales", "GB"]],
    ["Weather in Edinburgh, Scotland UK", ["Edinburgh", "Scotland", "GB"]],
    ["Weather in Belfast, Northern Ireland UK", ["Belfast", "Northern Ireland", "GB"]],
    ["Weather in Columbus, IN US tomorrow", ["Columbus", "Indiana", "US"]],
    ["Weather in Columbus, IN US please", ["Columbus", "Indiana", "US"]],
    ["Columbus, IN US weather", ["Columbus", "Indiana", "US"]],
    ["Toronto, ON CA weather", ["Toronto", "ON", "CA"]],
    ["Spring Lake, MI US weather", ["Spring Lake", "Michigan", "US"]],
    // R70 leading stacks at the extract door
    ["weather right in Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["weather all in Grand Haven", ["Grand Haven", null]],
    ["weather down in Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["weather just outside Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    // R71 place-first tails cover every intent topic
    ["Spring Lake Michigan, what's the humidity?", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan what's the humidity", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, what is the humidity", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, whats the humidity", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, how's the humidity", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, what's the wind?", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, what is the wind", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, how's the wind", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, what's the rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, what's the snow", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, what's the chance of rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, what is the chance of rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, what's the chance of snow", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, what's the wind speed", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, what's the humidity level", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, what's the rain chance", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, what's the forecast", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, what's the temperature", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan going to rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, going to rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan going to snow", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan about to rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan expected to rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan supposed to rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan, is it going to rain", ["Spring Lake", "Michigan"]],
    // Convergence round 7, R73 contraction lead-ins state no place
    ["It's supposed to rain?", null],
    ["It’s supposed to rain?", null],
    ["It's going to rain", null],
    ["It's gonna rain", null],
    ["It'll rain?", null],
    ["It's expected to snow", null],
    ["That's supposed to snow?", null],
    ["There's supposed to be rain?", null],
    ["It is supposed to rain?", null],
    ["Is it supposed to rain?", null],
    ["It's supposed to rain in Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["Rome IT weather", ["Rome", null, "IT"]],
    // R74 filler stacks before over/on, extract door
    ["weather all over Grand Haven", ["Grand Haven", null]],
    ["weather right on Grand Haven", ["Grand Haven", null]],
    ["weather all over Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["weather right on Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    // R75 is-it forecast tails read the stated place
    ["Spring Lake Michigan is it supposed to rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan is it expected to snow", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan is it about to rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan is it going to rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan is it supposed to be raining", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan will it supposed to rain", ["Spring Lake", "Michigan"]],
    ["Grand Haven, MI is it supposed to rain", ["Grand Haven", "Michigan"]],
    ["Grand Haven is it supposed to rain", ["Grand Haven", null]],
    // R76 keyword-adjacent comma-slot codes
    ["Weather Grand Haven, MI", ["Grand Haven", "Michigan"]],
    ["Weather Grand Haven, mi", ["Grand Haven", "Michigan"]],
    ["Forecast Grand Haven, MI", ["Grand Haven", "Michigan"]],
    ["Rain Grand Haven, MI", ["Grand Haven", "Michigan"]],
    ["Humidity Grand Haven, MI", ["Grand Haven", "Michigan"]],
    ["Weather report Grand Haven, MI", ["Grand Haven", "Michigan"]],
    ["Weather Columbus, IN US", ["Columbus", "Indiana", "US"]],
    ["Weather Toronto, ON", ["Toronto", "Ontario", "CA"]],
    ["Weather Grand Haven MI", null],
    ["weather Columbus IN US", null],
    // Convergence round 8, R77 dates / R78 purpose captures /
    // R79 place-first tails / R80 trailing terminators
    ["weather in Grand Haven on July 4", ["Grand Haven", null]],
    ["weather on July 4 in Grand Haven", ["Grand Haven", null]],
    ["Grand Haven weather on July 4", ["Grand Haven", null]],
    ["weather in Christmas Florida", ["Christmas", "Florida"]],
    ["Grand Haven weather for work", ["Grand Haven", null]],
    ["Grand Haven weather for the commute", ["Grand Haven", null]],
    ["Grand Haven weather for driving", ["Grand Haven", null]],
    ["Spring Lake Michigan weather for work", ["Spring Lake", "Michigan"]],
    ["Grand Haven weather for a run", ["Grand Haven", null]],
    ["Grand Haven weather for work tomorrow", ["Grand Haven", null]],
    ["weather for work", null],
    ["weather for a run", null],
    ["weather near the lake", null],
    ["weather for Grand Haven", ["Grand Haven", null]],
    ["weather for work in Grand Haven", ["Grand Haven", null]],
    ["weather for a run in Grand Haven", ["Grand Haven", null]],
    ["Spring Lake Michigan should I take an umbrella", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan should I carry an umbrella", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan any chance of rain", ["Spring Lake", "Michigan"]],
    ["Grand Haven any chance of snow", ["Grand Haven", null]],
    ["Spring Lake Michigan weather for a run", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan weather for a run tomorrow", ["Spring Lake", "Michigan"]],
    ["weather in Grand Haven for a run", ["Grand Haven", null]],
    ["weather in Grand Haven near the lake", ["Grand Haven", null]],
    ["weather in Grand Haven by the lake", ["Grand Haven", null]],
    ["weather in Grand Haven near Lake Michigan", ["Grand Haven", null]],
    ["weather in Spring Lake Michigan for work", ["Spring Lake", "Michigan"]],
    ["weather in Stratford on Avon for work", ["Stratford on Avon", null]],
    ["weather in King of Prussia Pennsylvania for work", ["King of Prussia", "Pennsylvania"]],
    ["weather in Lake in the Hills Illinois near the lake", ["Lake in the Hills", "Illinois"]],
    ["weather near Grand Haven for work", ["Grand Haven", null]],
    ["Grand Haven weather near the lake", ["Grand Haven", null]],
    ["weather in Forney Texas", ["Forney", "Texas"]],
    // Convergence round 9, R81 near-region / R82
    // by-the-sea / R83 purpose-noun towns / R84 dates
    ["weather in London near Ontario", ["London", "Ontario", "CA"]],
    ["weather in London near Ontario Canada", ["London", "Ontario", "CA"]],
    ["weather in London near ON", ["London", "Ontario", "CA"]],
    ["weather in London near England", ["London", "England", "GB"]],
    ["weather in Grand Haven near Michigan", ["Grand Haven", "Michigan"]],
    ["weather in Bay City near Saginaw", ["Bay City", null]],
    ["weather in Carmel by the Sea", ["Carmel by the Sea", null]],
    ["weather in Carmel by the Sea, California", ["Carmel by the Sea", "California"]],
    ["weather in Carmel by the Sea California", ["Carmel by the Sea", "California"]],
    ["weather in carmel by the sea california", ["carmel by the sea", "California"]],
    ["Weather Carmel by the Sea, California", ["Carmel by the Sea", "California"]],
    ["Carmel by the Sea, California weather", ["Carmel by the Sea", "California"]],
    ["weather in Lake in the Hills, Illinois", ["Lake in the Hills", "Illinois"]],
    ["Weather for Church Point", ["Church Point", null]],
    ["weather for church point", ["church point", null]],
    ["weather near Church Point", ["Church Point", null]],
    ["weather for School Creek", ["School Creek", null]],
    ["weather for Golf Manor", ["Golf Manor", null]],
    ["weather for Church Point Louisiana", ["Church Point", "Louisiana"]],
    ["weather for church", null],
    ["weather for church service", null],
    ["weather for school tomorrow", null],
    ["weather for dinner tonight", null],
    ["weather in London on the 4th of July", ["London", null]],
    ["weather in London on the weekend", ["London", null]],
    ["weather in London on Christmas Day", ["London", null]],
    ["Grand Haven on the weekend weather", ["Grand Haven", null]],
    ["Grand Haven weather on the weekend", ["Grand Haven", null]],
    ["Grand Haven weather on Christmas Day", ["Grand Haven", null]],
    // Convergence round 10, R85 capitalized purpose
    // phrases / R86 trailing discourse filler
    ["London weather for Work Tomorrow", ["London", null]],
    ["Weather for Church Service", null],
    ["Grand Haven weather for Church Service", ["Grand Haven", null]],
    ["weather for School Tomorrow", null],
    ["weather for Golf Tournament", null],
    ["weather for Dinner Tonight", null],
    ["weather for Wedding Reception", null],
    ["weather for Work Meeting", null],
    ["London weather for the Commute", ["London", null]],
    ["weather for the Commute", null],
    ["weather for Work Texas", ["Work", "Texas"]],
    ["Grand Haven weather anyway", ["Grand Haven", null]],
    ["Spring Lake Michigan weather though", ["Spring Lake", "Michigan"]],
    ["Grand Haven Michigan weather today though?", ["Grand Haven", "Michigan"]],
    ["Grand Haven weather as well", ["Grand Haven", null]],
    ["Grand Haven weather also", ["Grand Haven", null]],
    ["Grand Haven weather too", ["Grand Haven", null]],
    ["Grand Haven weather actually", ["Grand Haven", null]],
    ["Grand Haven forecast anyway", ["Grand Haven", null]],
    ["Grand Haven weather tomorrow anyway", ["Grand Haven", null]],
    ["weather anyway", null],
    ["weather though", null],
    ["weather as well", null],
    ["weather in Grand Haven anyway", ["Grand Haven", null]],
    ["weather in Grand Haven as well", ["Grand Haven", null]],
    ["Grand Haven, Michigan weather anyway", ["Grand Haven", "Michigan"]],
    ["Spring Lake Michigan weather as well though", ["Spring Lake", "Michigan"]],
    ["London weather for Work Tomorrow anyway", ["London", null]],
    ["weather for Church Service tomorrow", null],
    ["Grand Haven weather for Golf Tournament", ["Grand Haven", null]],
    // Convergence round 11, R87 name-final well /
    // R88 full holiday class / R89 leading filler
    ["Weather in Jacobs Well, Queensland", ["Jacobs Well", "Queensland", "AU"]],
    ["Weather in Jacobs Well Queensland", ["Jacobs Well", "Queensland", "AU"]],
    ["Jacobs Well, Queensland weather", ["Jacobs Well", "Queensland", "AU"]],
    ["Weather Jacobs Well, Queensland", ["Jacobs Well", "Queensland", "AU"]],
    ["weather in jacobs well queensland", ["jacobs well", "Queensland", "AU"]],
    ["weather in Grand Haven as well", ["Grand Haven", null]],
    ["weather in London on Valentine's Day", ["London", null]],
    ["weather in London on Valentine’s Day", ["London", null]],
    ["weather in London on Independence Day", ["London", null]],
    ["weather in London on Labor Day", ["London", null]],
    ["weather in London on Memorial Day", ["London", null]],
    ["weather in London on Mother's Day", ["London", null]],
    ["weather in London on Father's Day", ["London", null]],
    ["weather in London on New Year's Day", ["London", null]],
    ["weather in London on New Year's Eve", ["London", null]],
    ["weather in London on Christmas Eve", ["London", null]],
    ["weather in London for Valentine's Day", ["London", null]],
    ["weather in London for Christmas", ["London", null]],
    ["weather for Valentine's Day in London", ["London", null]],
    ["Grand Haven weather on Valentine's Day", ["Grand Haven", null]],
    ["Grand Haven weather for Valentine's Day", ["Grand Haven", null]],
    ["Grand Haven weather for July 4", ["Grand Haven", null]],
    ["weather for Valentine's Day", null],
    ["weather for Christmas Florida", ["Christmas", "Florida"]],
    ["Actually Grand Haven weather", ["Grand Haven", null]],
    ["Actually, Grand Haven Michigan weather", ["Grand Haven", "Michigan"]],
    ["actually Spring Lake Michigan what's the weather like", ["Spring Lake", "Michigan"]],
    ["weather in Actually Grand Haven", ["Grand Haven", null]],
    ["Anyway Grand Haven weather", ["Grand Haven", null]],
    ["Also Grand Haven weather", ["Grand Haven", null]],
    ["Though Grand Haven weather", ["Grand Haven", null]],
    ["Too Grand Haven weather", ["Grand Haven", null]],
    ["weather in actually", null],
    // Convergence round 12, R90 holiday towns /
    // R91 region-plus-country filler / R92-R93
    // forecast-time phrases
    ["Weather for Christmas FL", ["Christmas", "Florida"]],
    ["Weather for Christmas in Florida", ["Christmas", "Florida"]],
    ["Weather for Christmas Florida", ["Christmas", "Florida"]],
    ["Weather for Thanksgiving Texas", ["Thanksgiving", "Texas"]],
    ["Weather for Easter Pennsylvania", ["Easter", "Pennsylvania"]],
    ["weather in London for Christmas Florida", ["London", null]],
    ["Grand Haven weather for Christmas Florida", ["Grand Haven", null]],
    ["Grand Haven weather for Christmas in Florida", ["Grand Haven", null]],
    ["Weather for Christmas", null],
    ["weather in London for Christmas", ["London", null]],
    ["Weather in Columbus, IN US as well", ["Columbus", "Indiana", "US"]],
    ["Weather Columbus, IN US as well", ["Columbus", "Indiana", "US"]],
    ["Weather in Toronto, ON CA as well", ["Toronto", "ON", "CA"]],
    ["Weather in Columbus, Indiana US as well", ["Columbus", "Indiana", "US"]],
    ["Columbus, IN US as well weather", ["Columbus", "Indiana", "US"]],
    ["what's the weather next few days", null],
    ["what's the weather next few weeks", null],
    ["weather few days", null],
    ["weather coming weekend", null],
    ["weather this coming week", null],
    ["weather into next week", null],
    ["weather after today", null],
    ["weather over the next few days", null],
    ["weather for the next few days", null],
    ["Spring Lake Michigan weather into next week", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan weather after today", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan weather for the next few days", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan weather over the next few days", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan weather this coming weekend", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan weather next few days", ["Spring Lake", "Michigan"]],
    ["Grand Haven weather over the next few days", ["Grand Haven", null]],
    ["Grand Haven weather this coming weekend", ["Grand Haven", null]],
    ["weather next few days in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["weather for the next few days in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["weather in Spring Lake Michigan over the next few days", ["Spring Lake", "Michigan"]],
    ["weather in Spring Lake Michigan this coming weekend", ["Spring Lake", "Michigan"]],
    ["next few days Spring Lake Michigan weather", ["Spring Lake", "Michigan"]],
    ["Grand Haven weather in a few days", ["Grand Haven", null]],
    ["weather in Grand Haven in a few days", ["Grand Haven", null]],
  ];
  it("extract door matrix", () => {
    for (const [input, expected] of extractCases) {
      check(extractExplicitPlace(input), expected, input);
    }
  });

  it("place-first tail parity matrix (R44)", () => {
    const tails = [
      "weather", "temperature", "forecast", "rain", "snow", "wind",
      "humidity", "umbrella", "weather report", "weather conditions",
      "weather outlook", "weather update", "weather advisory",
      "weather warning", "weather watch", "wind speed", "wind report",
      "wind advisory", "humidity level", "humidity report",
      "temperature outlook", "temperature report", "forecast report",
      "rain forecast", "rain report", "snow forecast", "snow report",
      "current temperature", "current weather",
      "local weather", "local forecast", "hourly forecast",
      "hourly weather", "daily forecast", "daily weather",
      "rainy", "snowy", "windy",
      "weather report please", "weather report tomorrow",
      "weather report at noon", "weather at noon",
    ];
    for (const tail of tails) {
      check(
        extractExplicitPlace(`Spring Lake Michigan ${tail}`),
        ["Spring Lake", "Michigan"],
        tail,
      );
    }
    // Placeless tails state no place.
    for (const tail of tails) {
      expect(extractExplicitPlace(tail)).toBeNull();
    }
  });

  it("trailing furniture crosses (R42)", () => {
    const furniture = [
      "at noon", "around noon", "at midnight", "around midnight",
      "in the morning", "in the afternoon", "in the evening",
      "later today", "later tonight", "right now", "now", "today",
      "tomorrow", "tonight", "this weekend", "next week",
      "today's", "tonight's", "todays", "please", "thanks",
    ];
    for (const f of furniture) {
      check(
        extractExplicitPlace(`Weather in Spring Lake Michigan ${f}`),
        ["Spring Lake", "Michigan"],
        f,
      );
      check(
        parsePlaceAnswer(`Spring Lake Michigan ${f}`),
        ["Spring Lake", "Michigan"],
        f,
      );
    }
  });

  const bareCases: Array<[string, Expected]> = [
    ["Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Grand Haven", ["Grand Haven", null]],
    ["Michigan", ["Michigan", null]],
    ["Japan", ["Japan", null]],
    ["49456", ["49456", null]],
    ["Michigan Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Michigan in Spring Lake", ["Spring Lake", "Michigan"]],
    ["Florida near Miami", ["Miami", "Florida"]],
    ["Tell City Indiana", ["Tell City", "Indiana"]],
    ["Show Low Arizona", ["Show Low", "Arizona"]],
    ["Why Arizona", ["Why", "Arizona"]],
    ["Morning Sun Iowa", ["Morning Sun", "Iowa"]],
    ["next Friday Morning Sun Iowa", ["Morning Sun", "Iowa"]],
    ["tomorrow Morning Sun Iowa", ["Morning Sun", "Iowa"]],
    ["next week Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["Columbus IN US", ["Columbus", "Indiana", "US"]],
    ["AT Vienna", ["Vienna", null, "AT"]],
    ["The Dalles Oregon", ["The Dalles", "Oregon"]],
    ["The Hague Netherlands", ["The Hague", null, "NL"]],
    ["Las Cruces New Mexico", ["Las Cruces", "New Mexico"]],
    ["Isle of Palms South Carolina", ["Isle of Palms", "South Carolina"]],
    ["Sault Ste. Marie Michigan", ["Sault Ste Marie", "Michigan"]],
    ["downtown Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["Grand Haven Michigan area", ["Grand Haven", "Michigan"]],
    ["Grand Haven Michigan weather", ["Grand Haven", "Michigan"]],
    ["Spring Lake Michigan weather report", ["Spring Lake", "Michigan"]],
    ["Snow Hill Maryland", ["Snow Hill", "Maryland"]],
    ["Wind Gap Pennsylvania", ["Wind Gap", "Pennsylvania"]],
    ["Weatherford Texas", ["Weatherford", "Texas"]],
    ["Grand Haven today's", ["Grand Haven", null]],
    ["Spring Lake Michigan today's", ["Spring Lake", "Michigan"]],
    ["Grand Haven todays", ["Grand Haven", null]],
    ["New York City New York at noon", ["New York City", "New York"]],
    ["Grand Haven Michigan over the weekend", ["Grand Haven", "Michigan"]],
    ["Will County Illinois", ["Will County", "Illinois"]],
    ["ME", ["ME", null]],
    ["US", ["US", null]],
    // R43: bare answers never steal weather/question topics
    ["Weather report", null],
    ["Weather report please", null],
    ["Current temperature", null],
    ["Current conditions", null],
    ["Wind speed", null],
    ["Wind speed please", null],
    ["Weather conditions", null],
    ["Hourly forecast", null],
    ["Do I need an umbrella tomorrow", null],
    ["Should we bring an umbrella", null],
    ["Is an umbrella needed Friday morning", null],
    ["Umbrella needed Friday morning", null],
    ["Later today umbrella", null],
    ["Friday morning umbrella", null],
    ["Tomorrow morning umbrella", null],
    ["This weekend umbrella", null],
    ["Will it rain Friday morning", null],
    ["Any rain Friday morning", null],
    ["Rain coming Friday morning", null],
    ["Gonna rain tomorrow", null],
    ["Build a website for Michigan", null],
    ["Build a website", null],
    ["Show the Indiana", null],
    ["tell me a joke", null],
    ["yes", null],
    ["home", null],
    ["around here", null],
    ["local", null],
    // Convergence round 2, R48 bare-door structure first
    ["Columbus IN", ["Columbus", "Indiana"]],
    ["Toronto ON", ["Toronto", "Ontario", "CA"]],
    ["Columbus, IN", ["Columbus", "Indiana"]],
    ["Toronto, ON", ["Toronto", "Ontario", "CA"]],
    ["Columbus, in", ["Columbus", "Indiana"]],
    ["Toronto, on", ["Toronto", "Ontario", "CA"]],
    ["Portland, me", ["Portland", "Maine"]],
    ["Augusta, me", ["Augusta", "Maine"]],
    ["Bangor, me", ["Bangor", "Maine"]],
    ["Cape May, NJ", ["Cape May", "New Jersey"]],
    ["Cape May New Jersey", ["Cape May", "New Jersey"]],
    ["May, Oklahoma", ["May", "Oklahoma"]],
    ["May Oklahoma", ["May", "Oklahoma"]],
    ["May", null],
    ["Cape May", null],
    // R49 weather-word names, bare door
    ["Hurricane, Utah", ["Hurricane", "Utah"]],
    ["Hurricane Utah", ["Hurricane", "Utah"]],
    ["Tornado, West Virginia", ["Tornado", "West Virginia"]],
    ["Rainy River Minnesota", ["Rainy River", "Minnesota"]],
    ["Speed Indiana", ["Speed", "Indiana"]],
    ["Level Plains Alabama", ["Level Plains", "Alabama"]],
    ["Sea Level North Carolina", ["Sea Level", "North Carolina"]],
    ["Mount Snow Vermont", ["Mount Snow", "Vermont"]],
    ["Storm", null],
    ["Hurricane", null],
    // R50 sub-country region, bare door
    ["Newport, Wales", ["Newport", "Wales", "GB"]],
    ["Newport Wales", ["Newport", "Wales", "GB"]],
    ["Cardiff Wales", ["Cardiff", "Wales", "GB"]],
    ["Edinburgh, Scotland", ["Edinburgh", "Scotland", "GB"]],
    ["Aberdeen Scotland", ["Aberdeen", "Scotland", "GB"]],
    ["London, England", ["London", "England", "GB"]],
    ["York England", ["York", "England", "GB"]],
    ["Belfast, Northern Ireland", ["Belfast", "Northern Ireland", "GB"]],
    ["Derry Northern Ireland", ["Derry", "Northern Ireland", "GB"]],
    ["Wales Newport", ["Newport", "Wales", "GB"]],
    ["Scotland Edinburgh", ["Edinburgh", "Scotland", "GB"]],
    ["England Arkansas", ["England", "Arkansas"]],
    ["Wales Alaska", ["Wales", "Alaska"]],
    // R51 trailing forecast stacks, bare door
    ["Grand Haven on Friday", ["Grand Haven", null]],
    ["Grand Haven on Monday", ["Grand Haven", null]],
    ["Spring Lake Michigan on Monday morning", ["Spring Lake", "Michigan"]],
    ["Grand Haven for tomorrow", ["Grand Haven", null]],
    ["Grand Haven for Friday morning", ["Grand Haven", null]],
    ["Grand Haven for next week", ["Grand Haven", null]],
    ["Grand Haven for the weekend", ["Grand Haven", null]],
    ["Spring Lake Michigan for tomorrow morning", ["Spring Lake", "Michigan"]],
    // R52 furniture, bare door
    ["looking like", null],
    ["supposed to be like", null],
    ["chance of rain", null],
    ["Looking Glass Michigan", ["Looking Glass", "Michigan"]],
    ["Spring Lake Michigan chance of rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan looking like", ["Spring Lake", "Michigan"]],
    // Convergence round 3, R53/R55/R56 bare-door parity
    ["Last Chance, Colorado", ["Last Chance", "Colorado"]],
    ["Last Chance, CO", ["Last Chance", "Colorado"]],
    ["Sea Level, North Carolina", ["Sea Level", "North Carolina"]],
    ["Mount Snow, Vermont", ["Mount Snow", "Vermont"]],
    ["Looking Glass, Michigan", ["Looking Glass", "Michigan"]],
    ["Morning Sun, Iowa", ["Morning Sun", "Iowa"]],
    ["Friday Harbor, Washington", ["Friday Harbor", "Washington"]],
    ["Tell City, Indiana", ["Tell City", "Indiana"]],
    ["The Dalles, Oregon", ["The Dalles", "Oregon"]],
    ["Truth or Consequences, New Mexico", ["Truth or Consequences", "New Mexico"]],
    ["King of Prussia, Pennsylvania", ["King of Prussia", "Pennsylvania"]],
    ["Lake in the Hills, Illinois", ["Lake in the Hills", "Illinois"]],
    ["Lake in the Hills Illinois", ["Lake in the Hills", "Illinois"]],
    ["Isle of Palms, South Carolina", ["Isle of Palms", "South Carolina"]],
    ["hey, St. Louis Missouri", ["St Louis", "Missouri"]],
    ["hey, Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["well, Grand Haven, Michigan", ["Grand Haven", "Michigan"]],
    ["Grand Haven, MI, please", ["Grand Haven", "Michigan"]],
    ["Grand Haven, MI, thanks", ["Grand Haven", "Michigan"]],
    ["Grand Haven, please", ["Grand Haven", null]],
    ["Spring Lake, Michigan, chance of rain", ["Spring Lake", "Michigan"]],
    // Convergence round 4, R57/R59/R60/R61/R62 bare door
    ["Grand Haven rain, tomorrow", ["Grand Haven", null]],
    ["Find the airport in Michigan", null],
    ["Search for jobs in Michigan", null],
    ["Get directions to Grand Haven Michigan", null],
    ["Order pizza in Grand Haven", null],
    ["Find the nearest store in Michigan", null],
    ["Look up restaurants in Michigan", null],
    ["directions to Michigan", null],
    ["Find Michigan", null],
    ["hotels in Michigan", null],
    ["airport in Michigan", null],
    ["restaurants near Grand Haven Michigan", null],
    ["Book a flight to Michigan", null],
    ["Call a plumber in Michigan", null],
    ["Call Texas", null],
    ["Grand Haven in Michigan", ["Grand Haven", "Michigan"]],
    ["Spring Lake, Michigan, 50% chance of rain", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan 50% chance of rain", ["Spring Lake", "Michigan"]],
    ["Grand Haven, 50% chance of rain", ["Grand Haven", null]],
    ["Spring Lake Michigan is it windy", null],
    ["Spring Lake, Michigan, thank you very much", ["Spring Lake", "Michigan"]],
    ["Grand Haven thanks a lot", ["Grand Haven", null]],
    ["Grand Haven, MI, thanks a lot", ["Grand Haven", "Michigan"]],
    ["Grand Haven thank you so much", ["Grand Haven", null]],
    ["Grand Haven, thanks so much", ["Grand Haven", null]],
    // Convergence round 5, R63 comma name with forecast tail
    ["Sea Level, North Carolina tomorrow", ["Sea Level", "North Carolina"]],
    ["Last Chance, Colorado tomorrow", ["Last Chance", "Colorado"]],
    // R67 contraction and lead-in bare answers
    ["I'm in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["we're in Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["I am in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["we are in Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["I'm at Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["we're near Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["I'm from Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["we're from Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["I live in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["we live in Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["it's Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["it is Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["this is Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["that is Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["I'm over in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["we're over in Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["I'm currently in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["we are currently in Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["my city is Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["the city is Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["I’m in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["we’re in Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["Im in Spring Lake Michigan", ["Spring Lake", "Michigan"]],
    ["were in Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["I'm in Spring Lake", ["Spring Lake", null]],
    ["we're in Grand Haven", ["Grand Haven", null]],
    ["I'm in Michigan", ["Michigan", null]],
    ["we're in Michigan", ["Michigan", null]],
    ["I'm home", null],
    ["we're home", null],
    ["it's home", null],
    ["I'm in the Detroit area", null],
    ["we're in the morning", null],
    // Convergence round 6, R68 region-plus-country segment
    ["Columbus, IN US", ["Columbus", "Indiana", "US"]],
    ["Columbus, in US", ["Columbus", "Indiana", "US"]],
    ["Columbus, Indiana US", ["Columbus", "Indiana", "US"]],
    ["Grand Haven, MI US", ["Grand Haven", "Michigan", "US"]],
    ["Austin, TX US", ["Austin", "Texas", "US"]],
    ["Toronto, ON CA", ["Toronto", "ON", "CA"]],
    ["Toronto, ON Canada", ["Toronto", "ON", "CA"]],
    ["Vancouver, British Columbia Canada", ["Vancouver", "British Columbia", "CA"]],
    ["Perth, WA AU", ["Perth", "WA", "AU"]],
    ["London, England UK", ["London", "England", "GB"]],
    ["Newport, Wales UK", ["Newport", "Wales", "GB"]],
    // R69 non-place bare replies reject whole
    ["I am not sure", null],
    ["I'm not sure", null],
    ["we are not sure", null],
    ["not sure", null],
    ["no idea", null],
    ["I am at work", null],
    ["we're at work", null],
    ["at work", null],
    ["at school", null],
    ["at the store", null],
    ["I'm busy", null],
    ["I am busy", null],
    ["I'm tired", null],
    ["I'm driving", null],
    ["I'm inside", null],
    ["forget it", null],
    ["skip it", null],
    ["doesn't matter", null],
    ["anywhere", null],
    ["wherever", null],
    ["somewhere else", null],
    ["I am somewhere else", null],
    ["I am fine", null],
    ["I'm good", null],
    ["not now", null],
    ["I am lost", null],
    ["I'm lost", null],
    ["I am happy", null],
    ["I am not home", null],
    ["not home", null],
    ["not in Grand Haven", null],
    ["I am not in Grand Haven", null],
    ["I am away", null],
    ["I'm out", null],
    ["I am in town", null],
    ["in town", null],
    ["I am on vacation", null],
    ["on vacation", null],
    ["I am traveling", null],
    ["I'm traveling", null],
    ["I am visiting", null],
    ["I'm visiting family", null],
    ["I am with family", null],
    ["work", null],
    ["town", null],
    ["school", null],
    ["not", null],
    ["Grand Haven, not sure", null],
    // R69 region-carried genuine names keep their word
    ["Work Michigan", ["Work", "Michigan"]],
    ["Home Pennsylvania", ["Home", "Pennsylvania"]],
    ["Town Michigan", ["Town", "Michigan"]],
    ["School Michigan", ["School", "Michigan"]],
    ["I am in Grand Haven", ["Grand Haven", null]],
    // R70 leading sentence-word stacks, bare door
    ["right in Grand Haven", ["Grand Haven", null]],
    ["all in Grand Haven", ["Grand Haven", null]],
    ["right here in Grand Haven", ["Grand Haven", null]],
    ["just in Grand Haven", ["Grand Haven", null]],
    ["over in Grand Haven", ["Grand Haven", null]],
    ["down in Grand Haven", ["Grand Haven", null]],
    ["up in Grand Haven", ["Grand Haven", null]],
    ["out in Grand Haven", ["Grand Haven", null]],
    ["back in Grand Haven", ["Grand Haven", null]],
    ["way over in Grand Haven", ["Grand Haven", null]],
    ["right over in Grand Haven", ["Grand Haven", null]],
    ["all the way in Grand Haven", ["Grand Haven", null]],
    ["right in Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["right by Grand Haven", ["Grand Haven", null]],
    ["close to Grand Haven", ["Grand Haven", null]],
    ["just outside Grand Haven", ["Grand Haven", null]],
    ["right in Michigan", ["Michigan", null]],
    ["right in the morning", null],
    ["down in the dumps", null],
    ["close to home", null],
    // R69 furniture before a stated place still reads it
    ["maybe Grand Haven", ["Grand Haven", null]],
    ["not sure, Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["probably Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["at work in Grand Haven", ["Grand Haven", null]],
    ["I'm at work in Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["Sea Level, NC US", ["Sea Level", "North Carolina", "US"]],
    // Convergence round 7, R74 filler stacks before over/on, bare door
    ["all over Grand Haven", ["Grand Haven", null]],
    ["right on Grand Haven", ["Grand Haven", null]],
    ["right over Grand Haven", ["Grand Haven", null]],
    ["just over Grand Haven", ["Grand Haven", null]],
    ["way over Grand Haven", ["Grand Haven", null]],
    ["all the way over Grand Haven", ["Grand Haven", null]],
    ["all on Grand Haven", ["Grand Haven", null]],
    ["down on Grand Haven", ["Grand Haven", null]],
    ["up on Grand Haven", ["Grand Haven", null]],
    ["all over Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["right on Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    // Convergence round 8, R77/R80 bare door
    ["Grand Haven on July 4", ["Grand Haven", null]],
    ["Grand Haven for work", ["Grand Haven", null]],
    ["Grand Haven for a run", ["Grand Haven", null]],
    ["Grand Haven near the lake", ["Grand Haven", null]],
    ["Spring Lake Michigan for work", ["Spring Lake", "Michigan"]],
    ["Stratford on Avon", ["Stratford on Avon", null]],
    ["Forney Texas", ["Forney", "Texas"]],
    // Convergence round 9, R81/R82/R84 bare door
    ["London near Ontario", ["London", "Ontario", "CA"]],
    ["London near Ontario Canada", ["London", "Ontario", "CA"]],
    ["London near ON", ["London", "Ontario", "CA"]],
    ["London near England", ["London", "England", "GB"]],
    ["Carmel by the Sea", ["Carmel by the Sea", null]],
    ["carmel by the sea", ["carmel by the sea", null]],
    ["Carmel by the Sea, California", ["Carmel by the Sea", "California"]],
    ["Carmel by the Sea California", ["Carmel by the Sea", "California"]],
    ["Church Point", ["Church Point", null]],
    ["London on the 4th of July", ["London", null]],
    ["London on the weekend", ["London", null]],
    ["London on Christmas Day", ["London", null]],
    ["Grand Haven on the weekend", ["Grand Haven", null]],
    // Convergence round 10, R85/R86 bare door
    ["Grand Haven anyway", ["Grand Haven", null]],
    ["Grand Haven though", ["Grand Haven", null]],
    ["Grand Haven as well", ["Grand Haven", null]],
    ["Spring Lake Michigan as well", ["Spring Lake", "Michigan"]],
    ["anyway", null],
    ["though", null],
    ["as well", null],
    ["Church Service", null],
    ["Work Tomorrow", null],
    // Convergence round 11, R87/R88/R89 bare door
    ["Jacobs Well, Queensland", ["Jacobs Well", "Queensland", "AU"]],
    ["Jacobs Well Queensland", ["Jacobs Well", "Queensland", "AU"]],
    ["London on Valentine's Day", ["London", null]],
    ["London on Independence Day", ["London", null]],
    ["London for Labor Day", ["London", null]],
    ["Valentine's Day", null],
    ["Actually Grand Haven", ["Grand Haven", null]],
    ["Anyway Grand Haven", ["Grand Haven", null]],
    ["also Grand Haven Michigan", ["Grand Haven", "Michigan"]],
    ["Though Grand Haven", ["Grand Haven", null]],
    ["Too Grand Haven", ["Grand Haven", null]],
    ["actually", null],
    // Convergence round 12, R90/R91/R92 bare door
    ["Christmas FL", ["Christmas", "Florida"]],
    ["Christmas in Florida", ["Christmas", "Florida"]],
    ["Columbus, IN US as well", ["Columbus", "Indiana", "US"]],
    ["Toronto, ON CA as well", ["Toronto", "ON", "CA"]],
    ["next few days", null],
    ["into next week", null],
    ["after today", null],
    ["into", null],
    ["after", null],
    ["Spring Lake Michigan next few days", ["Spring Lake", "Michigan"]],
    ["Spring Lake Michigan this coming weekend", ["Spring Lake", "Michigan"]],
    ["next few days Spring Lake Michigan", ["Spring Lake", "Michigan"]],
  ];
  it("bare-answer door matrix", () => {
    for (const [input, expected] of bareCases) {
      check(parsePlaceAnswer(input), expected, input);
    }
  });

  it("time door matrix", () => {
    const timeCases: Array<[string, string | null]> = [
      ["what time is it in Spring Lake Michigan", "Spring Lake Michigan"],
      ["what time is it in New York City New York at noon", "New York City New York"],
      ["what time is it in Spring Lake Michigan at noon", "Spring Lake Michigan"],
      ["what time is it in Spring Lake Michigan tonight", "Spring Lake Michigan"],
      ["what time is it in Spring Lake Michigan today's", "Spring Lake Michigan"],
      ["what time is it in Spring Lake Michigan later today", "Spring Lake Michigan"],
      ["what time is it in Spring Lake Michigan in the morning", "Spring Lake Michigan"],
      ["what time is it in Tokyo Japan right now", "Tokyo Japan"],
      ["what time is it in The Dalles Oregon", "The Dalles Oregon"],
      ["what time is it in Morning Sun Iowa", "Morning Sun Iowa"],
      ["what time is it in Tell City Indiana", "Tell City Indiana"],
      ["what time is it in Columbus IN US", "Columbus IN US"],
      ["what time is it in Truth or Consequences New Mexico", "Truth or Consequences New Mexico"],
      ["what time is it in Isle of Palms South Carolina", "Isle of Palms South Carolina"],
      ["what time is it for next week Grand Haven Michigan", "Grand Haven Michigan"],
      ["what time is it next week in Grand Haven Michigan", "Grand Haven Michigan"],
      ["what time is it around here", null],
      ["what time is it at home", null],
      ["what time is it", null],
      ["what time is it in Hurricane, Utah", "Hurricane, Utah"],
      ["what time is it in Newport, Wales", "Newport, Wales"],
      ["what time is it in Sea Level North Carolina", "Sea Level North Carolina"],
      ["what time is it in Columbus IN", "Columbus IN"],
      ["what time is it in Grand Haven on Friday", "Grand Haven"],
      ["what time is it in Grand Haven for tomorrow", "Grand Haven"],
      ["what time is it in Last Chance, Colorado", "Last Chance, Colorado"],
      ["what time is it in Grand Haven, MI, please", "Grand Haven, MI"],
      ["hey, what time is it in St. Louis Missouri", "St. Louis Missouri"],
      // Convergence round 4, R62 long polite endings, time door
      ["what time is it in Grand Haven, thank you very much", "Grand Haven"],
      ["what time is it in Grand Haven, thanks a lot", "Grand Haven"],
      ["what time is it in Grand Haven thank you so much", "Grand Haven"],
      ["what time is it in Grand Haven, MI, thank you very much", "Grand Haven, MI"],
      ["what time is it in Grand Haven, thanks so much", "Grand Haven"],
      // Convergence round 5, R66 locality/time furniture
      ["what time is it in the Detroit area?", null],
      ["what time is it in the morning?", null],
      ["what time is it in the Bay Area?", null],
      ["what time is it in Detroit area?", null],
      ["what time is it in the Upper Peninsula?", null],
      ["what time is it in the Grand Haven area?", null],
      ["what time is it in Grand Haven area?", null],
      ["what time is it in the afternoon?", null],
      ["what time is it in the evening?", null],
      ["what time is it in the city?", null],
      ["what time is it in the area?", null],
      ["what time is it in the region?", null],
      ["what time is it in the suburbs?", null],
      ["what time is it in the neighborhood?", null],
      ["what time is it in the metro area?", null],
      ["what time is it in the north side?", null],
      ["what time is it in the downtown?", null],
      ["what time is it in the Grand Haven Michigan area?", "Grand Haven Michigan area"],
      ["what time is it in Bay Area California?", "Bay Area California"],
      ["what time is it in eastern time?", "eastern time"],
      ["what time is it in Europe/London?", "Europe/London"],
      // Convergence round 6, R68/R70 time door
      ["what time is it in Columbus, IN US", "Columbus, IN US"],
      ["what time is it in Toronto, ON CA", "Toronto, ON CA"],
      ["what time is it right in Grand Haven", "Grand Haven"],
      ["what time is it all in Grand Haven", "Grand Haven"],
      ["what time is it down in Grand Haven", "Grand Haven"],
      ["what time is it up in Grand Haven", "Grand Haven"],
      ["what time is it just in Grand Haven", "Grand Haven"],
      ["what time is it in right in Grand Haven", "Grand Haven"],
      ["what time is it in all in Grand Haven", "Grand Haven"],
      ["what time is it over in Grand Haven Michigan", "Grand Haven Michigan"],
      ["what time is it right now in Grand Haven", "Grand Haven"],
      // Convergence round 7, R74 stacks before over/on, time door
      ["what time is it all over Grand Haven", "Grand Haven"],
      ["what time is it right on Grand Haven", "Grand Haven"],
      ["what time is it in UTC?", "UTC"],
      ["local time in Grand Haven", "Grand Haven"],
      ["What is the local time in Grand Haven?", "Grand Haven"],
      ["current time in UTC", "UTC"],
      // Convergence round 8, R77 dates / R80 terminators, time door
      ["Local time on July 4 in London", "London"],
      ["local time on July 4th in London", "London"],
      ["what time is it on July 4 in London", "London"],
      ["local time on Christmas in London", "London"],
      ["local time on 2026-07-04 in London", "London"],
      ["local time on July 4, 2026 in London", "London"],
      ["local time on the 4th of July in London", "London"],
      ["what time is it in London on Christmas", "London"],
      ["local time in Christmas Florida", "Christmas Florida"],
      ["what time is it in Grand Haven for a run", "Grand Haven"],
      ["what time is it in Grand Haven near the lake", "Grand Haven"],
      ["what time is it in Spring Lake Michigan for work", "Spring Lake Michigan"],
      // Convergence round 9, R81/R82/R84 time door
      ["What time is it in London near Ontario?", "London Ontario"],
      ["what time is it in Windsor near Ontario Canada", "Windsor Ontario Canada"],
      ["what time is it in London near ON", "London ON"],
      ["what time is it in London near England", "London England"],
      ["what time is it in Grand Haven near Michigan", "Grand Haven Michigan"],
      ["what time is it in Bay City near Saginaw", "Bay City"],
      ["What time is it in Carmel by the Sea?", "Carmel by the Sea"],
      ["what time is it in Carmel by the Sea, California", "Carmel by the Sea, California"],
      ["what time is it in carmel by the sea california", "carmel by the sea california"],
      ["what time is it in Church Point", "Church Point"],
      ["what time is it in London on the 4th of July", "London"],
      ["what time is it in London on the weekend", "London"],
      ["what time is it in London on the holiday", "London"],
      ["what time is it in London on the 4th", "London"],
      ["what time is it in London on Christmas Day", "London"],
      ["what time is it in London on Thanksgiving Day", "London"],
      // Convergence round 10, R86 time door
      ["what time is it in Grand Haven anyway", "Grand Haven"],
      ["what time is it in Grand Haven though", "Grand Haven"],
      ["what time is it in Grand Haven as well", "Grand Haven"],
      ["what time is it anyway", null],
      // Convergence round 11, R87/R88/R89 time door
      ["what time is it in Jacobs Well, Queensland", "Jacobs Well, Queensland"],
      ["what time is it in London on Valentine's Day", "London"],
      ["what time is it in London on Independence Day", "London"],
      ["what time is it in London for Labor Day", "London"],
      ["what time is it in Actually Grand Haven", "Grand Haven"],
      ["what time is it actually", null],
      // Convergence round 12, R90/R91/R92 time door
      ["what time is it in Christmas FL", "Christmas FL"],
      ["what time is it in Columbus, IN US as well", "Columbus, IN US"],
      ["what time is it in Toronto, ON CA as well", "Toronto, ON CA"],
      ["what time is it in Spring Lake Michigan next few days", "Spring Lake Michigan"],
      ["what time is it in Spring Lake Michigan this coming weekend", "Spring Lake Michigan"],
      ["what time is it next few days in Grand Haven", "Grand Haven"],
      ["what time is it this coming weekend in Grand Haven", "Grand Haven"],
      ["what time is it next few days", null],
    ];
    for (const [input, place] of timeCases) {
      expect(detectTimeIntent(input)).toEqual({ place });
    }
  });

  it("conversion/difference questions never enter the time tool (R72)", () => {
    const excluded = [
      "How do I convert local time to UTC?",
      "How to convert local time to UTC",
      "Convert local time to UTC",
      "How do I convert UTC to local time?",
      "How do I convert 3pm EST to PST?",
      "What is the time difference between London and Tokyo?",
      "Time difference between London and Tokyo",
      "How many hours ahead is London?",
      "How many hours difference is London?",
    ];
    for (const input of excluded) {
      expect(detectTimeIntent(input), input).toBeNull();
      expect(detectToolIntent(input), input).toBeNull();
    }
  });

  it("weather intent matrix (R64)", () => {
    const intentCases: Array<[string, "current" | "hourly" | "daily" | null]> = [
      ["How humidifiers work", null],
      ["How does a humidifier work", null],
      ["dehumidifiers explained", null],
      ["How raincoats work", null],
      ["snowboard sizes", null],
      ["windmill history", null],
      ["weatherproof jackets", null],
      ["How humid is it", "current"],
      ["humidity today", "current"],
      ["rain today", "current"],
      ["rains today", "current"],
      ["snow today", "current"],
      ["wind today", "current"],
      ["forecast today", "daily"],
      ["forecasts today", "daily"],
      ["temperature today", "current"],
      ["temperatures today", "current"],
      ["umbrella today", "current"],
      ["how hot is it", "current"],
      ["hotdogs near me", null],
      ["coldplay tickets", null],
    ];
    for (const [input, expected] of intentCases) {
      expect(detectWeatherIntent(input), input).toBe(expected);
    }
  });

  it("genuine-name crosses stay whole", () => {
    const names: Array<[string, Expected]> = [
      ["Battle Creek Michigan", ["Battle Creek", "Michigan"]],
      ["Grand Rapids Michigan", ["Grand Rapids", "Michigan"]],
      ["Traverse City Michigan", ["Traverse City", "Michigan"]],
      ["Mackinaw City Michigan", ["Mackinaw City", "Michigan"]],
      ["Ann Arbor Michigan", ["Ann Arbor", "Michigan"]],
      ["East Lansing Michigan", ["East Lansing", "Michigan"]],
      ["Muskegon Heights Michigan", ["Muskegon Heights", "Michigan"]],
      ["Norton Shores Michigan", ["Norton Shores", "Michigan"]],
      ["Coeur d'Alene Idaho", ["Coeur d'Alene", "Idaho"]],
      ["Winston-Salem North Carolina", ["Winston-Salem", "North Carolina"]],
      ["Sleepy Eye Minnesota", ["Sleepy Eye", "Minnesota"]],
      ["International Falls Minnesota", ["International Falls", "Minnesota"]],
      ["Belle Fourche South Dakota", ["Belle Fourche", "South Dakota"]],
      ["De Pere Wisconsin", ["De Pere", "Wisconsin"]],
      ["St. Louis Missouri", ["St Louis", "Missouri"]],
      ["Port St. Lucie Florida", ["Port St Lucie", "Florida"]],
      ["Ft. Worth Texas", ["Ft Worth", "Texas"]],
      ["Sunday River Maine", ["Sunday River", "Maine"]],
      ["Christmas Florida", ["Christmas", "Florida"]],
      ["Hurricane Utah", ["Hurricane", "Utah"]],
      ["Storm Lake Iowa", ["Storm Lake", "Iowa"]],
      ["Rainy River Minnesota", ["Rainy River", "Minnesota"]],
      ["Speed Indiana", ["Speed", "Indiana"]],
      ["Level Plains Alabama", ["Level Plains", "Alabama"]],
      ["Sea Level North Carolina", ["Sea Level", "North Carolina"]],
      ["Mount Snow Vermont", ["Mount Snow", "Vermont"]],
      ["Cape May New Jersey", ["Cape May", "New Jersey"]],
      ["May Oklahoma", ["May", "Oklahoma"]],
      ["Newport Wales", ["Newport", "Wales", "GB"]],
      ["Edinburgh Scotland", ["Edinburgh", "Scotland", "GB"]],
      ["London England", ["London", "England", "GB"]],
      ["Belfast Northern Ireland", ["Belfast", "Northern Ireland", "GB"]],
      ["Looking Glass Michigan", ["Looking Glass", "Michigan"]],
      ["Chance Oklahoma", ["Chance", "Oklahoma"]],
      ["Last Chance Colorado", ["Last Chance", "Colorado"]],
      ["Sea Level North Carolina", ["Sea Level", "North Carolina"]],
      ["Mount Snow Vermont", ["Mount Snow", "Vermont"]],
      ["Lake in the Hills Illinois", ["Lake in the Hills", "Illinois"]],
    ];
    for (const [name, expected] of names) {
      check(extractExplicitPlace(`Weather in ${name}`), expected, name);
      check(parsePlaceAnswer(name), expected, name);
    }
  });
});

describe("R94 consolidation — validation gate and door parity", () => {
  const places: Array<[string, string, string | null]> = [
    ["Spring Lake Michigan", "Spring Lake", "Michigan"],
    ["Grand Haven Michigan", "Grand Haven", "Michigan"],
    ["London England", "London", "England"],
    ["Christmas Florida", "Christmas", "Florida"],
    ["Lake in the Hills Illinois", "Lake in the Hills", "Illinois"],
    ["Carmel by the Sea California", "Carmel by the Sea", "California"],
    ["Jacobs Well Queensland", "Jacobs Well", "Queensland"],
    ["Church Point Louisiana", "Church Point", "Louisiana"],
  ];
  it("same stated place reads the same at every door", () => {
    for (const [name, city, region] of places) {
      const expected = expect.objectContaining({ city, region });
      expect(extractExplicitPlace(`weather in ${name}`), name).toEqual(expected);
      expect(extractExplicitPlace(`${name} what's the weather like`), name).toEqual(expected);
      expect(extractExplicitPlace(`${name} will the weather be nice?`), name).toEqual(expected);
      expect(extractExplicitPlace(`${name} what are the chances of rain?`), name).toEqual(expected);
      expect(parsePlaceAnswer(name), name).toEqual(expected);
      expect(detectTimeIntent(`what time is it in ${name}`)?.place, name).toContain(city);
    }
  });
  it("round-11 claims: holiday never replaces the stated place", () => {
    for (const q of [
      "Weather for Christmas Day over in London, England",
      "Weather for Christmas over in London, England",
      "Weather for Thanksgiving Day over in London, England",
      "weather for Christmas Day in London, England",
    ]) {
      expect(extractExplicitPlace(q), q).toEqual(
        expect.objectContaining({ city: "London", region: "England" }),
      );
    }
    expect(extractExplicitPlace("Weather for Christmas FL")).toEqual(
      expect.objectContaining({ city: "Christmas", region: "Florida" }),
    );
    expect(extractExplicitPlace("Weather for Christmas Day")).toBeNull();
  });
  it("round-11 claims: predicate and chances tails state the place", () => {
    expect(
      extractExplicitPlace("Spring Lake Michigan will the weather be nice?"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(
      extractExplicitPlace("Spring Lake Michigan what are the chances of rain?"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(
      extractExplicitPlace("Grand Haven will the weather be nice tomorrow?"),
    ).toEqual(expect.objectContaining({ city: "Grand Haven" }));
  });
  it("gate: furniture never asserts at any door", () => {
    for (const q of [
      "will the weather be nice?",
      "what are the chances of rain?",
      "is the weather nice?",
    ]) {
      const place = extractExplicitPlace(q);
      expect(place?.city ?? "", q).not.toMatch(/^(be nice|nice|chances)$/i);
    }
    expect(extractExplicitPlace("weather in OK")).toEqual({
      city: "OK",
      region: null,
    });
  });
});

describe("R95 final gate batch — lead-ins, predicate towns, extra prepositions", () => {
  it("lead-in/request phrases never assert; stated place after one reads", () => {
    for (const q of [
      "Quick question, what are the chances of rain?",
      "Quick question, will the weather be nice?",
      "quick question what are the chances of rain?",
      "One question, will the weather be nice?",
      "Just a question, what are the chances of rain?",
    ]) {
      expect(extractExplicitPlace(q), q).toBeNull();
    }
    expect(
      extractExplicitPlace("Quick question, weather in Grand Haven Michigan?"),
    ).toEqual({ city: "Grand Haven", region: "Michigan" });
    expect(
      extractExplicitPlace("Quick question, Grand Haven Michigan what's the weather like?"),
    ).toEqual({ city: "Grand Haven", region: "Michigan" });
    expect(parsePlaceAnswer("Quick question")).toBeNull();
  });
  it("predicate-named town reads when explicitly stated after in/at; bare rejects", () => {
    expect(extractExplicitPlace("Weather in Nice")).toEqual({
      city: "Nice",
      region: null,
    });
    expect(extractExplicitPlace("Weather at Nice")).toEqual(
      expect.objectContaining({ city: "Nice" }),
    );
    expect(detectTimeIntent("What time is it in Nice?")?.place).toContain("Nice");
    expect(extractExplicitPlace("Weather in Nice France")).toEqual(
      expect.objectContaining({ city: "Nice", country: "FR" }),
    );
    // Bare predicate and lowercase predicate furniture still reject.
    expect(parsePlaceAnswer("Nice")).toBeNull();
    expect(extractExplicitPlace("is the weather nice?")).toBeNull();
    expect(extractExplicitPlace("weather in nice")).toBeNull();
  });
  it("extra preposition terminates city before region at every door", () => {
    const expected = expect.objectContaining({
      city: "Grand Haven",
      region: "Michigan",
    });
    expect(extractExplicitPlace("weather in Grand Haven over in Michigan")).toEqual(expected);
    expect(parsePlaceAnswer("Grand Haven over in Michigan")).toEqual(expected);
    expect(
      detectTimeIntent("what time is it in Grand Haven over in Michigan")?.place,
    ).toContain("Grand Haven");
    expect(
      detectTimeIntent("what time is it in Grand Haven over in Michigan")?.place,
    ).not.toContain("over");
    for (const q of [
      "weather in Grand Haven up in Michigan",
      "weather in Grand Haven down in Michigan",
      "weather in Grand Haven out in Michigan",
      "weather in Grand Haven back in Michigan",
    ]) {
      expect(extractExplicitPlace(q), q).toEqual(expected);
    }
    // Genuine preposition names keep their words.
    expect(extractExplicitPlace("weather in Lake in the Hills Illinois")).toEqual(
      expect.objectContaining({ city: "Lake in the Hills", region: "Illinois" }),
    );
    expect(extractExplicitPlace("weather in Carmel by the Sea California")).toEqual(
      expect.objectContaining({ city: "Carmel by the Sea", region: "California" }),
    );
  });
  it("preserved control: Larry's exact sentences", () => {
    expect(
      extractExplicitPlace("all right what is the weather like for in Spring Lake Michigan"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
    expect(
      extractExplicitPlace("Spring Lake Michigan what's the weather like"),
    ).toEqual({ city: "Spring Lake", region: "Michigan" });
  });
});
