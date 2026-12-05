/**
 * Project Design Spec — server-side persistence.
 *
 * Storage: the `settings` JSONB column on `studio_projects`, under the
 * namespaced key `designSpec`. This is the exact pattern
 * business-profile-server.ts established:
 * - The column already exists in production, so this works with ZERO
 *   new migrations — nothing to apply, nothing approval-gated.
 * - Reads/writes are ownership-scoped (id + user_id) exactly like the
 *   rest of the project repository.
 * - The project's list queries deliberately exclude the settings blob,
 *   so specs never inflate the switcher; this module issues its own
 *   targeted selects.
 *
 * The spec belongs to a project and persists across conversations and
 * runs: the generation pipeline derives + saves it on a project's
 * first full build, and every follow-up edit run loads it back (see
 * design-spec-flow.ts in litt-intelligence).
 */

import { supabaseAdmin } from "@/lib/supabase";
import {
  isDesignSpec,
  validateDesignSpec,
  type ProjectDesignSpec,
} from "./design-spec";

const TABLE = "studio_projects";
const SETTINGS_KEY = "designSpec";

type SettingsRow = {
  settings: Record<string, unknown> | null;
  updated_at?: string;
};

function readSpecFromSettings(settings: unknown): ProjectDesignSpec | null {
  if (!settings || typeof settings !== "object") return null;
  const candidate = (settings as Record<string, unknown>)[SETTINGS_KEY];
  return isDesignSpec(candidate) ? candidate : null;
}

/**
 * Get the design spec for a project. Returns null when the project
 * doesn't exist, isn't owned by the user, or has no spec yet.
 */
export async function getDesignSpecForProject(
  projectId: string,
  userId: string,
): Promise<ProjectDesignSpec | null> {
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .select("settings")
    .eq("id", projectId)
    .eq("user_id", userId)
    .eq("is_system", false)
    .maybeSingle();

  if (error || !data) return null;
  return readSpecFromSettings((data as SettingsRow).settings);
}

/**
 * Save (create or replace) the design spec for a project. Validates +
 * sanitizes first; merges into the existing settings blob so other
 * settings keys (businessProfile included) are preserved. Returns the
 * stored spec, or null when the project doesn't exist / isn't owned.
 */
export async function saveDesignSpecForProject(
  projectId: string,
  userId: string,
  input: unknown,
): Promise<{ spec: ProjectDesignSpec; errors: string[] } | null> {
  const { spec, errors } = validateDesignSpec(input);
  const now = new Date().toISOString();
  const stored: ProjectDesignSpec = {
    ...spec,
    capturedAt: spec.capturedAt ?? now,
    updatedAt: now,
  };

  // Read current settings so we don't clobber unrelated keys.
  const { data: current, error: readError } = await supabaseAdmin
    .from(TABLE)
    .select("settings")
    .eq("id", projectId)
    .eq("user_id", userId)
    .eq("is_system", false)
    .maybeSingle();

  if (readError || !current) return null;

  const settings: Record<string, unknown> =
    (current as SettingsRow).settings && typeof (current as SettingsRow).settings === "object"
      ? { ...((current as SettingsRow).settings as Record<string, unknown>) }
      : {};
  settings[SETTINGS_KEY] = stored;

  const { error: writeError, data: updated } = await supabaseAdmin
    .from(TABLE)
    .update({ settings, updated_at: now })
    .eq("id", projectId)
    .eq("user_id", userId)
    .eq("is_system", false)
    .select("settings")
    .maybeSingle();

  if (writeError || !updated) return null;
  const saved = readSpecFromSettings((updated as SettingsRow).settings);
  return { spec: saved ?? stored, errors };
}
