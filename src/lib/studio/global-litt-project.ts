import { supabaseAdmin } from "@/lib/supabase";

export interface GlobalLittProject {
  id: string;
  name: string;
  slug: string;
  created_at: string;
  updated_at: string;
}

/**
 * Get or create the authenticated user's Global LiTT system project
 * (is_system=true, system_type='global_litt') — the canonical home for
 * memories/conversations that aren't scoped to a specific project.
 *
 * Extracted from the GET /api/global-litt route handler (Brain V1 Slice 1)
 * so other server-side code — the legacy-shaped /api/memory write path in
 * particular — can resolve the same project id without a second
 * implementation of the race-handling insert below.
 */
export async function getOrCreateGlobalLittProject(userId: string): Promise<{
  project: GlobalLittProject | null;
  error: string | null;
}> {
  const { data: existing, error: findError } = await supabaseAdmin
    .from("studio_projects")
    .select("id, name, slug, created_at, updated_at")
    .eq("user_id", userId)
    .eq("is_system", true)
    .eq("system_type", "global_litt")
    .maybeSingle();

  if (findError) {
    return { project: null, error: findError.message };
  }

  if (existing) {
    return { project: existing as GlobalLittProject, error: null };
  }

  // Not found — create it with a normal INSERT.
  // The partial unique index UNIQUE (user_id, system_type) WHERE is_system=true
  // guarantees exactly one Global LiTT project per user. If two requests race,
  // the loser gets a 23505 unique violation — we then fetch the winner's row.
  const { data: created, error: createError } = await supabaseAdmin
    .from("studio_projects")
    .insert({
      user_id: userId,
      name: "Global LiTT",
      slug: "global-litt",
      is_system: true,
      system_type: "global_litt",
      source_type: "blank",
      access_mode: "private",
      scan_status: "pending",
    })
    .select("id, name, slug, created_at, updated_at")
    .single();

  if (createError) {
    if (createError.code === "23505") {
      const { data: retry, error: retryError } = await supabaseAdmin
        .from("studio_projects")
        .select("id, name, slug, created_at, updated_at")
        .eq("user_id", userId)
        .eq("is_system", true)
        .eq("system_type", "global_litt")
        .single();

      if (retry && !retryError) {
        return { project: retry as GlobalLittProject, error: null };
      }
    }
    return { project: null, error: createError.message };
  }

  return { project: created as GlobalLittProject, error: null };
}
