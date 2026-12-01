// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { authMock, isOwnerClerkIdMock, generateContentMock, withRateLimitMock } = vi.hoisted(() => ({
  authMock: vi.fn(async () => ({ userId: "clerk-owner-1" })),
  isOwnerClerkIdMock: vi.fn(() => true),
  generateContentMock: vi.fn(async () => ({
    response: { text: () => "OK" },
  })),
  withRateLimitMock: vi.fn((handler: unknown) => handler),
}));

vi.mock("@/lib/auth", () => ({ auth: authMock }));
vi.mock("@/lib/owner-identity", () => ({ isOwnerClerkId: isOwnerClerkIdMock }));
// The rate limiter itself is exercised separately (src/lib/rate-limiter.test.ts);
// here we test the route's own logic unwrapped, same convention as
// src/app/api/forms/submit/route.test.ts.
vi.mock("@/lib/rate-limiter", () => ({
  withRateLimit: withRateLimitMock,
}));
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: vi.fn().mockImplementation(() => ({
    getGenerativeModel: () => ({ generateContent: generateContentMock }),
  })),
}));

import { GET } from "@/app/api/admin/gemini-probe/route";

// withRateLimit runs once at module-load time (export const GET =
// withRateLimit(...)), so its call args must be captured before any
// test's afterEach clears mock history.
const rateLimitCallArgs = withRateLimitMock.mock.calls[0] as unknown as [
  unknown,
  number,
  number,
];

function req(): Request {
  return new Request("https://example.litlabs.net/api/admin/gemini-probe");
}

describe("/api/admin/gemini-probe", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv, GEMINI_API_KEY: "test-key-should-never-appear" };
    isOwnerClerkIdMock.mockReturnValue(true);
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.clearAllMocks();
  });

  it("rejects a non-owner with 403 and never calls Gemini", async () => {
    isOwnerClerkIdMock.mockReturnValue(false);
    const res = await GET(req() as never);
    expect(res.status).toBe(403);
    expect(generateContentMock).not.toHaveBeenCalled();
  });

  it("reports GEMINI_API_KEY not set without calling Gemini", async () => {
    delete (process.env as Record<string, string | undefined>).GEMINI_API_KEY;
    const res = await GET(req() as never);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.reason).toContain("GEMINI_API_KEY");
    expect(generateContentMock).not.toHaveBeenCalled();
  });

  it("reports success with live latency and never echoes the key", async () => {
    const res = await GET(req() as never);
    const body = await res.json();
    const raw = JSON.stringify(body);
    expect(body.ok).toBe(true);
    expect(typeof body.elapsedMs).toBe("number");
    expect(raw).not.toContain("test-key-should-never-appear");
  });

  it("classifies a 402 as billing-likely-depleted and redacts the key from the message", async () => {
    generateContentMock.mockRejectedValueOnce(
      Object.assign(new Error("quota exceeded for key test-key-should-never-appear"), {
        status: 402,
      }),
    );
    const res = await GET(req() as never);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.billingLikelyStillDepleted).toBe(true);
    expect(body.message).not.toContain("test-key-should-never-appear");
    expect(body.message).toContain("[redacted]");
  });

  it("never reads or mutates GEMINI_DISABLED", async () => {
    process.env.GEMINI_DISABLED = "true";
    const res = await GET(req() as never);
    await res.json();
    expect(process.env.GEMINI_DISABLED).toBe("true");
  });

  it("is wrapped with a tight rate limit (owner or not — one real Gemini call per invocation)", () => {
    const [, limit, windowSeconds] = rateLimitCallArgs;
    expect(limit).toBeLessThanOrEqual(5);
    expect(windowSeconds).toBeGreaterThanOrEqual(60);
  });
});
