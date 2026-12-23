import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/supabase-admin", () => ({
  getAdminSupabase: () => {
    throw new Error("not configured");
  },
}));

vi.mock("@/lib/connectors/connector-repository", () => ({
  getUserPreferences: vi.fn(),
  getCapabilityStatus: vi.fn().mockResolvedValue(null),
}));

import {
  buildUserContextBlock,
  getUserContext,
  hasCapability,
  hasLocation,
  formatTemperature,
  type UserContext,
} from "@/lib/litt-intelligence/user-context";
import { getUserPreferences } from "@/lib/connectors/connector-repository";
import type { CapabilityId, CapabilityStatus } from "@/lib/connectors/provider-registry";

// ── Helpers ────────────────────────────────────────────────────────────

function makeCtx(
  caps: Partial<Record<CapabilityId, CapabilityStatus>> = {},
  overrides: Partial<UserContext> = {},
): UserContext {
  return {
    userId: "test-user",
    displayName: null,
    email: null,
    timezone: null,
    locale: null,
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
    capabilities: caps,
    fetchedAt: Date.now(),
    ...overrides,
  };
}

// ── Tests ──────────────────────────────────────────────────────────────

describe("hasCapability — fail closed for private data", () => {
  it("returns true when status is 'ready' for any capability", () => {
    const ctx = makeCtx({ "gmail_read": "ready" });
    expect(hasCapability(ctx, "gmail_read")).toBe(true);
  });

  it("returns false when status is 'needs_permission' for private data", () => {
    const ctx = makeCtx({ "gmail_read": "needs_permission" });
    expect(hasCapability(ctx, "gmail_read")).toBe(false);
  });

  it("returns false when status is 'needs_connection' for private data", () => {
    const ctx = makeCtx({ "gmail_send": "needs_connection" });
    expect(hasCapability(ctx, "gmail_send")).toBe(false);
  });

  it("returns false when status is 'disabled' for private data", () => {
    const ctx = makeCtx({ "google_calendar_write": "disabled" });
    expect(hasCapability(ctx, "google_calendar_write")).toBe(false);
  });

  it("returns false when status is 'unavailable' for private data", () => {
    const ctx = makeCtx({ "contacts_read": "unavailable" });
    expect(hasCapability(ctx, "contacts_read")).toBe(false);
  });

  // ── CRITICAL: 'unknown' must NOT grant access to private data ──────

  it("returns false when status is 'unknown' for gmail_read (sensitive)", () => {
    const ctx = makeCtx({ "gmail_read": "unknown" });
    expect(hasCapability(ctx, "gmail_read")).toBe(false);
  });

  it("returns false when status is 'unknown' for gmail_send (explicit approval)", () => {
    const ctx = makeCtx({ "gmail_send": "unknown" });
    expect(hasCapability(ctx, "gmail_send")).toBe(false);
  });

  it("returns false when status is 'unknown' for contacts_read (connection consent)", () => {
    const ctx = makeCtx({ "contacts_read": "unknown" });
    expect(hasCapability(ctx, "contacts_read")).toBe(false);
  });

  it("returns false when status is 'unknown' for google_calendar_write (explicit approval)", () => {
    const ctx = makeCtx({ "google_calendar_write": "unknown" });
    expect(hasCapability(ctx, "google_calendar_write")).toBe(false);
  });

  it("returns false when status is 'unknown' for microsoft_mail_read (sensitive)", () => {
    const ctx = makeCtx({ "microsoft_mail_read": "unknown" });
    expect(hasCapability(ctx, "microsoft_mail_read")).toBe(false);
  });

  // ── Public-data capabilities: 'unknown' is still allowed ──────────

  it("returns true when status is 'unknown' for weather.current (public data)", () => {
    const ctx = makeCtx({ "weather.current": "unknown" });
    expect(hasCapability(ctx, "weather.current")).toBe(true);
  });

  it("returns true when status is 'unknown' for web.search (public data)", () => {
    const ctx = makeCtx({ "web.search": "unknown" });
    expect(hasCapability(ctx, "web.search")).toBe(true);
  });

  it("returns true when status is 'unknown' for profile.read (public data)", () => {
    const ctx = makeCtx({ "profile.read": "unknown" });
    expect(hasCapability(ctx, "profile.read")).toBe(true);
  });

  // ── Missing capability entirely ───────────────────────────────────

  it("returns false when capability is not in the context at all", () => {
    const ctx = makeCtx({});
    expect(hasCapability(ctx, "gmail_read")).toBe(false);
  });
});

describe("hasLocation", () => {
  it("returns false when source is 'none'", () => {
    const ctx = makeCtx({}, {
      location: { city: "Test", region: null, country: null, latitude: null, longitude: null, source: "none" },
    });
    expect(hasLocation(ctx)).toBe(false);
  });

  it("returns false when city is null", () => {
    const ctx = makeCtx({}, {
      location: { city: null, region: null, country: null, latitude: null, longitude: null, source: "vercel" },
    });
    expect(hasLocation(ctx)).toBe(false);
  });

  it("returns true when city is set and source is not 'none'", () => {
    const ctx = makeCtx({}, {
      location: { city: "Spring Lake", region: "MI", country: "US", latitude: null, longitude: null, source: "confirmed" },
    });
    expect(hasLocation(ctx)).toBe(true);
  });
});

describe("formatTemperature", () => {
  it("formats as Fahrenheit when unit is fahrenheit", () => {
    const ctx = makeCtx({}, { temperatureUnit: "fahrenheit" });
    expect(formatTemperature(ctx, 0)).toBe("32°F");
    expect(formatTemperature(ctx, 100)).toBe("212°F");
  });

  it("formats as Celsius when unit is celsius", () => {
    const ctx = makeCtx({}, { temperatureUnit: "celsius" });
    expect(formatTemperature(ctx, 0)).toBe("0°C");
    expect(formatTemperature(ctx, 25)).toBe("25°C");
  });
});

describe("saved/platform region — country awareness (PR #1364 round 2, claim 3)", () => {
  function prefsWith(
    saved_city: string,
    saved_region: string,
    country_code: string | null,
  ) {
    return {
      id: "pref_1",
      user_id: "test-user",
      timezone: null,
      locale: "en-US",
      temperature_unit: "fahrenheit" as const,
      distance_unit: "imperial" as const,
      location_mode: "confirmed" as const,
      saved_city,
      saved_region,
      country_code,
      news_interests: [],
      daily_briefing_enabled: false,
      daily_briefing_time: null,
      default_calendar_provider: null,
      default_email_provider: null,
      metadata: {},
      created_at: "2026-12-23T00:00:00Z",
      updated_at: "2026-12-23T00:00:00Z",
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("Perth/WA/AU stays Perth, WA, AU — never Washington", async () => {
    (getUserPreferences as ReturnType<typeof vi.fn>).mockResolvedValue(
      prefsWith("Perth", "WA", "AU"),
    );
    const ctx = await getUserContext("test-user");
    expect(ctx.location).toMatchObject({
      city: "Perth",
      region: "WA",
      country: "AU",
    });
    expect(buildUserContextBlock(ctx)).toContain("Location: Perth, WA, AU");
    expect(buildUserContextBlock(ctx)).not.toContain("Washington");
  });

  it("Toronto/ON/CA and Sydney/NSW/AU pass through as stated", async () => {
    (getUserPreferences as ReturnType<typeof vi.fn>).mockResolvedValue(
      prefsWith("Toronto", "ON", "CA"),
    );
    expect((await getUserContext("test-user")).location.region).toBe("ON");

    (getUserPreferences as ReturnType<typeof vi.fn>).mockResolvedValue(
      prefsWith("Sydney", "NSW", "AU"),
    );
    expect((await getUserContext("test-user")).location.region).toBe("NSW");
  });

  it("US saved codes still expand; no-country colliding alias reads US (R8 precedence)", async () => {
    (getUserPreferences as ReturnType<typeof vi.fn>).mockResolvedValue(
      prefsWith("Spring Lake", "MI", "US"),
    );
    expect((await getUserContext("test-user")).location.region).toBe("Michigan");

    (getUserPreferences as ReturnType<typeof vi.fn>).mockResolvedValue(
      prefsWith("Seattle", "WA", null),
    );
    expect((await getUserContext("test-user")).location.region).toBe("Washington");
  });

  it("platform geo headers are country-aware too", async () => {
    (getUserPreferences as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    const headers = new Headers({
      "x-vercel-ip-city": "Perth",
      "x-vercel-ip-country-region": "WA",
      "x-vercel-ip-country-code": "AU",
      "x-vercel-ip-latitude": "-31.95",
      "x-vercel-ip-longitude": "115.86",
    });
    const ctx = await getUserContext("test-user", { headers });
    expect(ctx.location).toMatchObject({
      city: "Perth",
      region: "WA",
      country: "AU",
    });

    const usHeaders = new Headers({
      "x-vercel-ip-city": "Spring Lake",
      "x-vercel-ip-country-region": "MI",
      "x-vercel-ip-country-code": "US",
      "x-vercel-ip-latitude": "43.08",
      "x-vercel-ip-longitude": "-86.20",
    });
    const usCtx = await getUserContext("test-user", { headers: usHeaders });
    expect(usCtx.location.region).toBe("Michigan");
  });
});
