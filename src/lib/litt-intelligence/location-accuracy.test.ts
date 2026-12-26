import { describe, it, expect, vi } from "vitest";

// user-context imports server-only + connector repository; stub the
// boundaries so the pure coordinate validation is testable in isolation.
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase-admin", () => ({
  getAdminSupabase: () => {
    throw new Error("not configured");
  },
}));
vi.mock("@/lib/connectors/connector-repository", () => ({
  getUserPreferences: vi.fn().mockResolvedValue(null),
  getCapabilityStatus: vi.fn().mockResolvedValue(null),
}));

import { getUserContext, parseCoordinate } from "./user-context";

describe("parseCoordinate", () => {
  it("accepts valid coordinates and rejects NaN/out-of-range/empty", () => {
    expect(parseCoordinate("43.08", -90, 90)).toBe(43.08);
    expect(parseCoordinate("-86.2", -180, 180)).toBe(-86.2);
    expect(parseCoordinate("not-a-number", -90, 90)).toBeNull();
    expect(parseCoordinate("999", -90, 90)).toBeNull();
    expect(parseCoordinate("-181", -180, 180)).toBeNull();
    expect(parseCoordinate("", -90, 90)).toBeNull();
    expect(parseCoordinate(null, -90, 90)).toBeNull();
  });
});

describe("Vercel geo header accuracy", () => {
  it("decodes the URL-encoded city and keeps valid coordinates", async () => {
    const headers = new Headers({
      "x-vercel-ip-city": "Grand%20Haven",
      "x-vercel-ip-country-code": "US",
      "x-vercel-ip-country-region": "MI",
      "x-vercel-ip-latitude": "43.06",
      "x-vercel-ip-longitude": "-86.23",
    });
    const ctx = await getUserContext("user_1", { headers, capabilities: [] });
    expect(ctx.location.city).toBe("Grand Haven");
    expect(ctx.location.latitude).toBe(43.06);
    expect(ctx.location.longitude).toBe(-86.23);
    expect(ctx.location.source).toBe("vercel");
  });

  it("drops invalid coordinates instead of trusting them", async () => {
    const headers = new Headers({
      "x-vercel-ip-city": "Spring%20Lake",
      "x-vercel-ip-latitude": "9999",
      "x-vercel-ip-longitude": "garbage",
    });
    const ctx = await getUserContext("user_1", { headers, capabilities: [] });
    expect(ctx.location.city).toBe("Spring Lake");
    expect(ctx.location.latitude).toBeNull();
    expect(ctx.location.longitude).toBeNull();
  });

  it("drops a lone latitude with no longitude", async () => {
    const headers = new Headers({
      "x-vercel-ip-city": "Spring%20Lake",
      "x-vercel-ip-latitude": "43.08",
    });
    const ctx = await getUserContext("user_1", { headers, capabilities: [] });
    expect(ctx.location.latitude).toBeNull();
    expect(ctx.location.longitude).toBeNull();
  });
});
