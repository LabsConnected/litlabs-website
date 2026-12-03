// Server-side Supabase admin client
// Uses SERVICE_ROLE_KEY to bypass RLS (auth handled by Clerk in API routes)
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { getSupabaseSecretKey } from "@/lib/supabase";

// url/key are read fresh on every call, not cached at module-import time.
// 2026-12-03 Studio reliability audit: this module previously cached both
// in top-level `const`s evaluated once, on first import — while
// isAdminSupabaseConfigured() below always re-read process.env fresh. A
// dev-server module that imports this before .env.local is fully loaded
// (a real Next.js/Turbopack dev-boot race, not a production concern where
// env is static before the process starts) would cache empty strings here
// forever, while isAdminSupabaseConfigured() would correctly report
// "configured" once env finished loading — so a route that checks the
// latter before calling getAdminSupabase() would pass the check and then
// hit this function's throw anyway, as an unhandled exception (observed
// live as a real 500 on GET /api/users/{userId}/plan). Reading fresh each
// call makes the two functions agree by construction.
let _client: SupabaseClient | null = null;
let _clientKey: string | null = null;

export function getAdminSupabase(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const key = getSupabaseSecretKey();
  if (!url || !key) {
    throw new Error("Admin Supabase not configured. Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.");
  }
  // Rebuild the cached client if the resolved key changes (e.g. between
  // test runs, or a corrected env value) rather than ever serving a client
  // built from a stale/empty snapshot.
  if (!_client || _clientKey !== key) {
    _client = createClient(url, key, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    _clientKey = key;
  }
  return _client;
}

export const isAdminSupabaseConfigured = () => {
  const u = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const k = getSupabaseSecretKey();
  return !!(u && k && !u.includes("your-project") && !k.includes("your-anon"));
};
