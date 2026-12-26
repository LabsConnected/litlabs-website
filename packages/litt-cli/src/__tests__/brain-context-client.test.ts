/**
 * Brain V1 shared-context client — additive, gated, local-fallback.
 * Covers: disabled gate, signed-out, offline, auth-expired, malformed
 * body refusal, happy-path pull with Bearer token, and block formatting
 * (parked named as parked, evidence state kept exact).
 */

import { describe, expect, it, vi } from "vitest";

const mockGetAccessTokenStrict = vi.fn<() => Promise<string | null>>();
vi.mock("../lib/auth/auth-session.js", () => ({
  getAuthSession: vi.fn(() => ({
    getAccessTokenStrict: mockGetAccessTokenStrict,
  })),
}));

import {
  formatBrainContextBlock,
  getStartupBrainContextBlock,
  pullBrainContext,
  type BrainContextPayload,
} from "../lib/brain-context-client.js";

const PAYLOAD: BrainContextPayload = {
  project: { id: "global_1", name: "Global LiTT" },
  decisions: [{ content: "Free-first only.", decidedAt: "2026-12-25T00:00:00Z", source: "memory" }],
  releaseState: {
    content: "Current commit: abc1234 on branch main. Deploy state unknown.",
    source: "github:repo@abc1234",
    revision: "abc1234",
    updatedAt: "2026-12-25T00:00:00Z",
  },
  openItems: [{ content: "Voice 10-turn bar", source: "ledger", updatedAt: "t" }],
  projectFacts: [],
  nextTasks: [{ title: "Voice test", status: "queued", priority: "P0", nextStep: null, blockedOn: null }],
  parkedTasks: [{ title: "P0-4 editing", status: "parked" }],
  evidence: [
    { subject: "Global LiTT", provenState: "built", source: "github:repo@abc1234", observedAt: "2026-12-25T00:00:00Z" },
  ],
  generatedAt: "2026-12-25T12:00:00Z",
};

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

describe("pullBrainContext", () => {
  it("is disabled by default and makes no request", async () => {
    const fetchFn = vi.fn();
    const result = await pullBrainContext({ env: {}, fetchFn: fetchFn as never });
    expect(result).toEqual({ ok: false, reason: "disabled" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("local-only mode makes no request even when enabled", async () => {
    const fetchFn = vi.fn();
    for (const env of [
      { LITT_BRAIN_CONTEXT: "1", LITT_LOCAL_ONLY: "1" },
      { LITT_BRAIN_CONTEXT: "1", LITT_LOCAL_MODE: "1" },
    ]) {
      expect(await pullBrainContext({ env, accessToken: "t", fetchFn: fetchFn as never }))
        .toEqual({ ok: false, reason: "disabled" });
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("pulls context with the Clerk Bearer token when enabled and signed in", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(PAYLOAD));
    const result = await pullBrainContext({
      env: { LITT_BRAIN_CONTEXT: "1" },
      accessToken: "token-123",
      appUrl: "https://example.test",
      fetchFn: fetchFn as never,
    });
    expect(result.ok).toBe(true);
    expect(fetchFn).toHaveBeenCalledWith(
      "https://example.test/api/brain/context",
      expect.objectContaining({
        headers: { Authorization: "Bearer token-123" },
      }),
    );
  });

  it("reports signed_out, offline, and auth_expired without throwing", async () => {
    mockGetAccessTokenStrict.mockResolvedValue(null);
    expect(
      await pullBrainContext({ env: { LITT_BRAIN_CONTEXT: "1" }, fetchFn: vi.fn() as never }),
    ).toEqual({ ok: false, reason: "signed_out" });

    const offline = await pullBrainContext({
      env: { LITT_BRAIN_CONTEXT: "1" },
      accessToken: "t",
      fetchFn: vi.fn().mockRejectedValue(new Error("network")) as never,
    });
    expect(offline).toEqual({ ok: false, reason: "offline" });

    const expired = await pullBrainContext({
      env: { LITT_BRAIN_CONTEXT: "1" },
      accessToken: "t",
      fetchFn: vi.fn().mockResolvedValue(jsonResponse({}, 401)) as never,
    });
    expect(expired).toEqual({ ok: false, reason: "auth_expired", status: 401 });
  });

  it("refuses a malformed body instead of trusting it", async () => {
    const result = await pullBrainContext({
      env: { LITT_BRAIN_CONTEXT: "1" },
      accessToken: "t",
      fetchFn: vi.fn().mockResolvedValue(jsonResponse({ hello: "world" })) as never,
    });
    expect(result).toEqual({ ok: false, reason: "http_error" });
  });
});

describe("formatBrainContextBlock", () => {
  it("keeps decisions, parked, and evidence state exact", () => {
    const block = formatBrainContextBlock(PAYLOAD);
    expect(block).toContain("Decision (2026-12-25T00:00:00Z): Free-first only.");
    expect(block).toContain("Parked (never present as active): P0-4 editing");
    expect(block).toContain("Evidence: Global LiTT is built");
    expect(block).not.toContain("is deployed");
  });

  it("bounds the block to the context budget", () => {
    const block = formatBrainContextBlock(PAYLOAD, 120);
    expect(block.length).toBeLessThan(200);
    expect(block).toContain("[truncated to context budget]");
  });
});

describe("getStartupBrainContextBlock (CLI session-start wiring)", () => {
  it("returns null and makes no request when gated off", async () => {
    const fetchFn = vi.fn();
    expect(
      await getStartupBrainContextBlock({ env: {}, fetchFn: fetchFn as never }),
    ).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("returns the formatted prompt block when enabled and signed in", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(PAYLOAD));
    const block = await getStartupBrainContextBlock({
      env: { LITT_BRAIN_CONTEXT: "1" },
      accessToken: "token-123",
      appUrl: "https://example.test",
      fetchFn: fetchFn as never,
    });
    expect(block).toContain("Decision (2026-12-25T00:00:00Z): Free-first only.");
    expect(block).toContain("Parked (never present as active): P0-4 editing");
    expect(block).toContain("Evidence: Global LiTT is built");
  });

  it("returns null on signed-out, offline, and malformed responses (local fallback stays)", async () => {
    mockGetAccessTokenStrict.mockResolvedValue(null);
    expect(
      await getStartupBrainContextBlock({
        env: { LITT_BRAIN_CONTEXT: "1" },
        fetchFn: vi.fn() as never,
      }),
    ).toBeNull();

    const offline = await getStartupBrainContextBlock({
      env: { LITT_BRAIN_CONTEXT: "1" },
      accessToken: "t",
      fetchFn: vi.fn().mockRejectedValue(new Error("network")) as never,
    });
    expect(offline).toBeNull();

    const malformed = await getStartupBrainContextBlock({
      env: { LITT_BRAIN_CONTEXT: "1" },
      accessToken: "t",
      fetchFn: vi.fn().mockResolvedValue(jsonResponse({ hello: "world" })) as never,
    });
    expect(malformed).toBeNull();
  });
});
