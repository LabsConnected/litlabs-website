import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/supabase-admin", () => ({
  getAdminSupabase: () => { throw new Error("not configured"); },
}));

vi.mock("@/lib/connectors/connector-repository", () => ({
  getUserPreferences: vi.fn().mockResolvedValue(null),
  getCapabilityStatus: vi.fn().mockResolvedValue(null),
  upsertCapability: vi.fn().mockResolvedValue(true),
  logConnectorAction: vi.fn().mockResolvedValue(undefined),
}));

import { fetchWeatherForUser } from "@/lib/litt-intelligence/weather-tool";
import type { UserContext } from "@/lib/litt-intelligence/user-context";

function makeCtx(overrides: Partial<UserContext> = {}): UserContext {
  return {
    userId: "user_test1",
    displayName: "Larry",
    email: "larry@test.com",
    timezone: "America/New_York",
    locale: "en-US",
    temperatureUnit: "fahrenheit",
    distanceUnit: "imperial",
    location: {
      city: "New York",
      region: "NY",
      country: "US",
      latitude: 40.71,
      longitude: -74.01,
      source: "manual_city",
    },
    newsInterests: [],
    dailyBriefingEnabled: false,
    dailyBriefingTime: null,
    capabilities: { "weather.current": "ready" },
    fetchedAt: Date.now(),
    ...overrides,
  };
}

const mockFetch = vi.fn();

vi.stubGlobal("fetch", mockFetch);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function mockGeocodeResponse(name: string, lat: number, lon: number) {
  return {
    results: [
      {
        name,
        latitude: lat,
        longitude: lon,
        country: "US",
        admin1: "NY",
        timezone: "America/New_York",
      },
    ],
  };
}

function mockCurrentWeatherResponse(tempC: number, weatherCode: number) {
  return {
    current: {
      time: "2026-08-02T10:00",
      temperature_2m: tempC,
      apparent_temperature: tempC + 2,
      relative_humidity_2m: 65,
      wind_speed_10m: 12,
      wind_direction_10m: 180,
      weather_code: weatherCode,
      is_day: 1,
    },
  };
}

describe("LiTT Weather Tool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("denies when location is not set", async () => {
    const ctx = makeCtx({
      capabilities: { "weather.current": "ready" },
      location: {
        city: null,
        region: null,
        country: null,
        latitude: null,
        longitude: null,
        source: "none",
      },
    });
    const result = await fetchWeatherForUser(ctx);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("city");
    }
  });

  it("denies when capability is disabled", async () => {
    const ctx = makeCtx({
      capabilities: { "weather.current": "disabled" },
    });
    const result = await fetchWeatherForUser(ctx);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("disabled");
    }
  });

  it("fetches weather using lat/lon from context", async () => {
    const ctx = makeCtx();
    mockFetch.mockImplementation(async () => jsonResponse(mockCurrentWeatherResponse(25, 1)));

    const result = await fetchWeatherForUser(ctx);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.current.temperature).toBe(25);
      expect(result.formatted).toContain("77\u00B0F");
      expect(result.formatted).toContain("New York");
    }
  });

  it("geocodes city when lat/lon not available", async () => {
    const ctx = makeCtx({
      location: {
        city: "Tokyo",
        region: null,
        country: null,
        latitude: null,
        longitude: null,
        source: "manual_city",
      },
    });
    mockFetch
      .mockResolvedValueOnce(jsonResponse(mockGeocodeResponse("Tokyo", 35.68, 139.69)))
      .mockImplementation(async () => jsonResponse(mockCurrentWeatherResponse(30, 0)));

    const result = await fetchWeatherForUser(ctx);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.current.temperature).toBe(30);
      expect(result.formatted).toContain("Tokyo");
    }
  });

  it("returns error when geocode finds no results", async () => {
    const ctx = makeCtx({
      location: {
        city: "Nonexistent City XYZ123",
        region: null,
        country: null,
        latitude: null,
        longitude: null,
        source: "manual_city",
      },
    });
    mockFetch.mockResolvedValueOnce(jsonResponse({ results: [] }));

    const result = await fetchWeatherForUser(ctx);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("Could not find");
    }
  });

  it("returns error when weather API fails", async () => {
    const ctx = makeCtx();
    mockFetch.mockImplementation(async () => jsonResponse({}, 500));

    const result = await fetchWeatherForUser(ctx);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("failed");
    }
  });

  it("uses celsius when user preference is celsius", async () => {
    const ctx = makeCtx({ temperatureUnit: "celsius" });
    mockFetch.mockImplementation(async () => jsonResponse(mockCurrentWeatherResponse(25, 1)));

    const result = await fetchWeatherForUser(ctx);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.formatted).toContain("25\u00B0C");
    }
  });

  function mockDailyWeatherResponse() {
    const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
    return {
      daily: {
        time: [day(0), day(1)],
        weather_code: [3, 61],
        temperature_2m_max: [8, 12],
        temperature_2m_min: [1, 4],
        precipitation_sum: [0, 2.1],
        precipitation_probability_max: [10, 80],
        wind_speed_10m_max: [15, 22],
        sunrise: [`${day(0)}T07:45`, `${day(1)}T07:46`],
        sunset: [`${day(0)}T17:05`, `${day(1)}T17:04`],
      },
    };
  }

  it("daily forecast answers the day asked about (tomorrow), not today", async () => {
    const ctx = makeCtx({
      capabilities: { "weather.current": "ready", "weather.daily": "ready" },
    });
    mockFetch.mockImplementation(async () => jsonResponse(mockDailyWeatherResponse()));

    const result = await fetchWeatherForUser(ctx, {
      type: "daily",
      dayOffset: 1,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      // Tomorrow is code 61 "Slight rain", 12°C/4°C → 54°F/39°F, 80% rain
      expect(result.formatted).toContain("Tomorrow");
      expect(result.formatted).toContain("Slight rain");
      expect(result.formatted).toContain("54\u00B0F");
      expect(result.formatted).toContain("39\u00B0F");
      expect(result.formatted).toContain("80%");
      // Tomorrow's numbers lead; today appears only as a reference line
      expect(result.formatted.indexOf("Slight rain")).toBeLessThan(
        result.formatted.indexOf("Overcast"),
      );
      // Daily data has no humidity reading — none may be printed
      expect(result.formatted).not.toContain("Humidity");
    }
  });

  it("daily forecast for today labels today and shows today's numbers", async () => {
    const ctx = makeCtx({
      capabilities: { "weather.current": "ready", "weather.daily": "ready" },
    });
    mockFetch.mockImplementation(async () => jsonResponse(mockDailyWeatherResponse()));

    const result = await fetchWeatherForUser(ctx, {
      type: "daily",
      dayOffset: 0,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.formatted).toContain("Today");
      expect(result.formatted).toContain("Overcast");
      expect(result.formatted).not.toContain("Humidity");
    }
  });
});

describe("current/hourly period honesty", () => {
  it("current shows tonight first period, hourly shows hourly rows", async () => {
    const ctx = makeCtx({ capabilities: { "weather.current": "ready", "weather.hourly": "ready" } });
    const tonight = new Date(); tonight.setHours(20, 0, 0, 0);
    const iso = (d: Date) => d.toISOString().replace("Z", "-05:00");
    mockFetch.mockImplementation(async (url: string) => {
      if (String(url).includes("api.weather.gov/points/")) {
        return jsonResponse({ properties: {
          forecast: "https://api.weather.gov/gridpoints/OKX/33,37/forecast",
          forecastHourly: "https://api.weather.gov/gridpoints/OKX/33,37/forecast/hourly",
        }});
      }
      if (String(url).includes("forecast/hourly")) {
        return jsonResponse({ properties: { periods: [0, 1, 2].map((n) => ({
          number: n + 1, name: "", startTime: iso(new Date(tonight.getTime() + n * 3600000)),
          endTime: iso(new Date(tonight.getTime() + (n + 1) * 3600000)), isDaytime: false,
          temperature: 30 - n, temperatureUnit: "F", windSpeed: "5 mph",
          shortForecast: "Clear", probabilityOfPrecipitation: { value: 0 },
        })) }});
      }
      return jsonResponse({ properties: { periods: [
        { number: 1, name: "Tonight", startTime: iso(tonight), endTime: iso(new Date(tonight.getTime() + 12 * 3600000)),
          isDaytime: false, temperature: 28, temperatureUnit: "F", windSpeed: "5 mph", shortForecast: "Clear tonight" },
        { number: 2, name: "Tomorrow", startTime: iso(new Date(tonight.getTime() + 12 * 3600000)),
          endTime: iso(new Date(tonight.getTime() + 24 * 3600000)), isDaytime: true,
          temperature: 45, temperatureUnit: "F", windSpeed: "5 mph", shortForecast: "Sunny tomorrow" },
      ] }});
    });
    const current = await fetchWeatherForUser(ctx, { type: "current" });
    expect(current.success).toBe(true);
    if (current.success) {
      expect(current.formatted).toContain("Tonight");
      expect(current.formatted).toContain("Clear tonight");
      expect(current.formatted).not.toContain("Sunny tomorrow");
    }
    const hourly = await fetchWeatherForUser(ctx, { type: "hourly" });
    expect(hourly.success).toBe(true);
    if (hourly.success) {
      expect(hourly.formatted).toContain("Hourly forecast");
      expect(hourly.data.hourly?.length).toBe(3);
    }
  });
});

describe("Greptile weather threads (PR #1377)", () => {
  function openMeteoSydney() {
    return {
      utc_offset_seconds: 39600,
      timezone: "Australia/Sydney",
      current: {
        time: "2026-12-27T02:00", temperature_2m: 24, apparent_temperature: 24,
        relative_humidity_2m: 80, wind_speed_10m: 10, wind_direction_10m: 90,
        weather_code: 61, is_day: 0,
      },
      hourly: {
        time: ["2026-12-27T02:00", "2026-12-27T03:00"],
        temperature_2m: [24, 23], precipitation_probability: [80, 70],
        weather_code: [61, 63], wind_speed_10m: [10, 9], is_day: [0, 0],
      },
      daily: {
        time: ["2026-12-27", "2026-12-28"],
        weather_code: [61, 0],
        temperature_2m_max: [29, 31], temperature_2m_min: [21, 22],
        precipitation_probability_max: [80, 0], wind_speed_10m_max: [18, 12],
      },
    };
  }

  function sydneyCtx() {
    return makeCtx({
      capabilities: { "weather.current": "ready", "weather.daily": "ready", "weather.hourly": "ready" },
      location: {
        city: "Sydney", region: "NSW", country: "Australia",
        latitude: -33.87, longitude: 151.21, source: "manual_city",
      },
    });
  }

  it("Sydney at 15:00 UTC: today is Sydney's Dec 27, tomorrow is Dec 28", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T15:00:00Z")); // 02:00 Dec 27 AEDT
    try {
      mockFetch.mockImplementation(async () => jsonResponse(openMeteoSydney()));
      const today = await fetchWeatherForUser(sydneyCtx(), { type: "daily", dayOffset: 0 });
      expect(today.success).toBe(true);
      if (today.success) {
        expect(today.formatted).toContain("Today");
        expect(today.formatted).toContain("Slight rain"); // Dec 27 code 61
        expect(today.formatted).toContain("84°F"); // 29°C high
      }
      const tomorrow = await fetchWeatherForUser(sydneyCtx(), { type: "daily", dayOffset: 1 });
      expect(tomorrow.success).toBe(true);
      if (tomorrow.success) {
        expect(tomorrow.formatted).toContain("Tomorrow");
        expect(tomorrow.formatted).toContain("Clear sky"); // Dec 28 code 0
        expect(tomorrow.formatted).toContain("88°F"); // 31°C high
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("hourly/current/daily structured weatherCode carries the Open-Meteo WMO code, not 0", async () => {
    mockFetch.mockImplementation(async () => jsonResponse(openMeteoSydney()));
    const result = await fetchWeatherForUser(sydneyCtx(), { type: "hourly" });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.current.weatherCode).toBe(61);
      expect(result.data.hourly?.map((h) => h.weatherCode)).toEqual([61, 63]);
      expect(result.data.daily?.[0].weatherCode).toBe(61);
      expect(result.data.daily?.[1].weatherCode).toBe(0);
      expect(result.formatted).toContain("Slight rain");
    }
  });

  it("daily structured forecast uses the daily code/high, not clear current conditions", async () => {
    const payload = openMeteoSydney();
    // Daytime, clear right now; the day's forecast is still rain (61).
    payload.current = { ...payload.current, time: "2026-12-27T10:00", temperature_2m: 26, weather_code: 0, is_day: 1 };
    mockFetch.mockImplementation(async () => jsonResponse(payload));
    const result = await fetchWeatherForUser(sydneyCtx(), { type: "daily", dayOffset: 0 });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.current.weatherCode).toBe(0);
      expect(result.data.daily?.[0].weatherCode).toBe(61);
      expect(result.data.daily?.[0].tempMax).toBe(29);
    }
  });
});
