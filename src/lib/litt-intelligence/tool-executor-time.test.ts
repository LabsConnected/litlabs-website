import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock supabase-admin before importing modules that depend on it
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
  hasLocation: (ctx: { location: { city: string | null } }) =>
    ctx.location.city != null,
}));

import {
  detectToolIntent,
  detectAndExecuteTool,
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
    capabilities: {},
    fetchedAt: Date.now(),
    ...overrides,
  } as UserContext;
}

// The incident instant: 2026-12-05 23:01 UTC — London was 11:01 PM GMT.
const INCIDENT_NOW = new Date("2026-12-05T23:01:00.000Z");

describe("detectToolIntent — time routing", () => {
  it("routes current-time questions to the deterministic time tool", () => {
    expect(detectToolIntent("What time is it in London right now?")).toEqual({
      tool: "time",
      timePlace: "London",
    });
    expect(detectToolIntent("What time is it?")).toEqual({
      tool: "time",
      timePlace: null,
    });
  });

  it("does not steal weather, explicit-search, or schedule questions", () => {
    expect(detectToolIntent("What's the weather in London?")?.tool).toBe("weather");
    // The pinned contract: an explicit "search the web" directive
    // outranks every keyword shortcut, including this one.
    expect(
      detectToolIntent("Search the web for the current time in London")?.tool,
    ).toBe("web_search");
    expect(detectToolIntent("What time does the store open?")?.tool).toBe("web_search");
    expect(detectToolIntent("What is the capital of France?")).toBeNull();
  });
});

describe("detectAndExecuteTool — time execution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(makeCtx());
    // Geocoder (only reached for places outside the curated table):
    // default to "no results".
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ results: [] }),
    });
  });

  it("answers the incident question by computation, at the fixed clock", async () => {
    const result = await detectAndExecuteTool(
      "user_test1",
      "What time is it in London right now?",
      { now: INCIDENT_NOW },
    );
    expect(result.executed).toBe(true);
    expect(result.toolId).toBe("time");
    expect(result.metadata.provider).toBe("server_clock");
    expect(result.text).toContain("11:01 PM GMT");
    expect(result.text).toContain("Saturday, December 5, 2026");
  });

  it("answers a placeless ask in the user's saved timezone", async () => {
    const result = await detectAndExecuteTool("user_test1", "What time is it?", {
      now: INCIDENT_NOW,
    });
    expect(result.executed).toBe(true);
    expect(result.toolId).toBe("time");
    expect(result.text).toContain("6:01 PM EST");
    expect(result.text).toContain("America/New_York");
  });

  it("settles honestly — never guesses — when the place cannot be resolved", async () => {
    const result = await detectAndExecuteTool(
      "user_test1",
      "What time is it in Atlantis right now?",
      { now: INCIDENT_NOW },
    );
    expect(result.executed).toBe(true);
    expect(result.toolId).toBe("time");
    expect(result.text).toContain("won't guess");
    expect(result.text).not.toMatch(/\d{1,2}:\d{2}\s?(AM|PM)/);
  });
});

describe("store hours intent", () => {
  it("routes Best Buy hours to web search", async () => {
    const { detectStoreHoursIntent, detectToolIntent } = await import("@/lib/litt-intelligence/tool-executor");
    expect(detectStoreHoursIntent("what time does Best Buy open tomorrow")).toBe(true);
    expect(detectToolIntent("what time does Best Buy open tomorrow")?.tool).toBe("web_search");
    expect(detectStoreHoursIntent("what time is it")).toBe(false);
  });

  it("routes possessive and fragment store-hours to web search", async () => {
    const { detectStoreHoursIntent, detectToolIntent } = await import("@/lib/litt-intelligence/tool-executor");
    expect(detectStoreHoursIntent("What are Best Buy's hours today?")).toBe(true);
    expect(detectToolIntent("What are Best Buy's hours today?")?.tool).toBe("web_search");
    expect(detectStoreHoursIntent("Best Buy hours tomorrow")).toBe(true);
    expect(detectToolIntent("Best Buy hours tomorrow")?.tool).toBe("web_search");
  });

  it("keeps planning, preview, and website-edit hours out of search", async () => {
    const { detectStoreHoursIntent, detectToolIntent, detectExplicitWebSearchIntent } = await import("@/lib/litt-intelligence/tool-executor");
    for (const msg of [
      "How many hours for a simple one-page website?",
      "How many hours for this project?",
      "When does the preview open?",
      "Change the business hours for my website",
    ]) {
      expect(detectStoreHoursIntent(msg)).toBe(false);
      expect(detectExplicitWebSearchIntent(msg)).toBe(false);
      expect(detectToolIntent(msg)?.tool).not.toBe("web_search");
    }
  });

  it("planning, timesheet, explicit-search, unrelated-history cases", async () => {
    const { detectStoreHoursIntent, detectToolIntent, detectExplicitWebSearchIntent, buildSearchQuery } = await import("@/lib/litt-intelligence/tool-executor");
    for (const msg of [
      "how many hours of work for this feature",
      "when does this page open",
      "when you open the file",
      "I worked eight hours today; summarize that for my timesheet",
    ]) {
      expect(detectStoreHoursIntent(msg)).toBe(false);
      expect(detectToolIntent(msg)?.tool).not.toBe("web_search");
    }
    expect(detectExplicitWebSearchIntent("How many hours is the Louvre open on Sunday? Look it up online.")).toBe(true);
    expect(detectToolIntent("How many hours is the Louvre open on Sunday? Look it up online.")?.tool).toBe("web_search");
    const history = [{ role: "user" as const, content: "Tell me about Grand Haven Library" }];
    expect(buildSearchQuery("will it rain in Rome tomorrow", history)).not.toContain("Grand Haven Library");
    expect(buildSearchQuery("Is it open tomorrow?", history)).toContain("Grand Haven Library");
  });

  it("resolves follow-up referent from history", async () => {
    const { detectToolIntent, buildSearchQuery } = await import("@/lib/litt-intelligence/tool-executor");
    const history = [
      { role: "user" as const, content: "Tell me about Grand Haven Library" },
      { role: "assistant" as const, content: "It is a public library." },
    ];
    expect(detectToolIntent("Is it open tomorrow?", history)?.tool).toBe("web_search");
    expect(buildSearchQuery("Is it open tomorrow?", history)).toContain("Grand Haven Library");
    expect(buildSearchQuery("What time does it close that day?", history)).toContain("Grand Haven Library");
  });
});
