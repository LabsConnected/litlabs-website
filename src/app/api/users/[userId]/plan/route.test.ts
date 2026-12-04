import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * 2026-12-03 Studio reliability audit: a route-level test, one level more
 * real than the supabase-admin.ts unit test already covering this fix —
 * this invokes the actual GET handler end to end, reproducing the exact
 * live symptom (a 500 on this route) by simulating the real condition
 * that caused it: supabase-admin.ts resolving its module graph before
 * .env.local finishes loading, then the route being hit once env is
 * actually present. No real Supabase project is used — @supabase/supabase-js
 * is mocked at the SDK boundary (not the internal fix under test) so this
 * exercises route.ts's own call sequence (auth -> isAdmin/isOwnerClerkId ->
 * isAdminSupabaseConfigured -> getAdminSupabase -> the actual query chain)
 * without a real network dependency.
 */

const mockAuthUserId = "user_test_123";

vi.mock("@/lib/auth", () => ({
  auth: async () => ({ userId: mockAuthUserId }),
}));
vi.mock("@/lib/roles", () => ({
  isAdmin: async () => false,
}));
vi.mock("@/lib/owner-identity", () => ({
  isOwnerClerkId: () => false,
}));

const singleMock = vi.fn().mockResolvedValue({ data: null, error: null });
vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(() => ({
    from: () => ({
      select: () => ({
        eq: () => ({ single: singleMock }),
      }),
    }),
  })),
}));

describe("GET /api/users/[userId]/plan — real 500 reproduced, then resolved", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    singleMock.mockClear();
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SECRET_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("does not 500 when env finishes loading after this module graph's first import — the exact live race", async () => {
    // Import supabase-admin.ts (transitively, via route.ts) while env is
    // still empty — this is the real dev-boot race, reproduced exactly.
    const { GET } = await import("./route");

    // Env finishes loading after import, before the first real request —
    // exactly what happens on a live, already-running dev server.
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://fake-project.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-role-key-0123456789";

    const req = new NextRequest(`http://localhost/api/users/${mockAuthUserId}/plan`);
    const res = await GET(req, { params: Promise.resolve({ userId: mockAuthUserId }) });

    // The original bug: this threw inside getAdminSupabase() as an
    // unhandled exception, which Next.js surfaces as a 500. It must not.
    expect(res.status).not.toBe(500);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.plan).toBe("free"); // no subscription row (mocked single() -> null)
  });
});
