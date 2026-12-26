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
