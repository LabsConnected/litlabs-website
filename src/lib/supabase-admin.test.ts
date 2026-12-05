import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// 2026-12-03 Studio reliability audit: reproduces the real live 500 on
// GET /api/users/{userId}/plan. The module was previously imported once
// while env was still empty (a real Next.js/Turbopack dev-boot race —
// module graphs can resolve before .env.local finishes loading), caching
// an empty url/key in top-level consts forever. isAdminSupabaseConfigured()
// re-reads process.env fresh every call, so it reported "configured" once
// env finished loading — but getAdminSupabase() still threw, because it
// was still using the stale empty snapshot from import time.
describe("supabase-admin — env read at call time, not import time", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SECRET_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("agrees with isAdminSupabaseConfigured() even when env is set AFTER this module's first import", async () => {
    // Import while env is still empty — simulates the module graph
    // resolving before .env.local is fully loaded.
    const mod = await import("./supabase-admin");
    expect(mod.isAdminSupabaseConfigured()).toBe(false);

    // Env finishes loading after import.
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key-0123456789";

    // isAdminSupabaseConfigured() re-reads process.env fresh, so it now
    // reports true — getAdminSupabase() must agree, not throw.
    expect(mod.isAdminSupabaseConfigured()).toBe(true);
    expect(() => mod.getAdminSupabase()).not.toThrow();
  });

  it("still throws its documented error when env is genuinely never configured", async () => {
    const mod = await import("./supabase-admin");
    expect(mod.isAdminSupabaseConfigured()).toBe(false);
    expect(() => mod.getAdminSupabase()).toThrow(/Admin Supabase not configured/);
  });
});
