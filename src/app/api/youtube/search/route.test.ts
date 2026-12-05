// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  // withRateLimit wraps GET at module load; clearAllMocks() in
  // beforeEach would erase a vi.fn call record, so args are captured
  // in a plain array that survives mock clearing.
  rateLimitCalls: [] as unknown[][],
  withRateLimit: vi.fn((...args: unknown[]) => args[0]),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/rate-limiter", () => ({
  withRateLimit: (...args: unknown[]) => {
    mocks.rateLimitCalls.push(args);
    return mocks.withRateLimit(...args);
  },
}));

import { GET } from "./route";

describe("GET /api/youtube/search", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("YOUTUBE_DATA_API_KEY", "test-key");
    globalThis.fetch = vi.fn();
  });

  it("rejects unauthenticated quota consumption before calling YouTube", async () => {
    mocks.auth.mockResolvedValue({ userId: null });
    const response = await GET(new NextRequest("http://localhost/api/youtube/search?q=jazz"));

    expect(response.status).toBe(401);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("is wrapped in a bounded rate limiter", () => {
    expect(mocks.rateLimitCalls).toHaveLength(1);
    expect(mocks.rateLimitCalls[0]?.[0]).toEqual(expect.any(Function));
    expect(mocks.rateLimitCalls[0]?.slice(1)).toEqual([30, 60]);
  });
});
