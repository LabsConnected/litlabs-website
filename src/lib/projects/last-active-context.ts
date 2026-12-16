import { getSupabaseAdmin } from "@/lib/supabase";
import type { LastActiveContext, ResolvableProject } from "./project-resolution";

/**
 * Persisted last-active context (Larry, 2026-12-16): one row per
 * user in user_active_project, extended with conversation/tool/
 * device so phone, PC, and Studio restore the same context.
 * Written only on explicit switch/send/create — never passive
 * load. Restore is context only; nothing executes. Server row
 * wins over any local cache.
 */

export async function listOwnedProjects(userId: string): Promise<ResolvableProject[]> {
  const admin = getSupabaseAdmin();
  if (!admin) return [];
  const { data, error } = await admin
    .from("studio_projects")
    .select("id, name, slug, is_system, updated_at")
    .eq("user_id", userId)
    .order("updated_at", { ascending: false })
    .limit(200);
  if (error || !data) return [];
  return data.map((row) => ({
    id: row.id as string,
    name: (row.name as string) ?? "Untitled",
    slug: (row.slug as string | null) ?? null,
    isSystem: Boolean(row.is_system),
    updatedAt: (row.updated_at as string | null) ?? null,
  }));
}

export async function readLastActive(userId: string): Promise<LastActiveContext | null> {
  const admin = getSupabaseAdmin();
  if (!admin) return null;
  const { data, error } = await admin
    .from("user_active_project")
    .select("project_id, conversation_id, workspace_tool, device_id, updated_at")
    .eq("user_id", userId)
    .maybeSingle();
  if (error || !data) return null;
  return {
    projectId: (data.project_id as string | null) ?? null,
    conversationId: (data.conversation_id as string | null) ?? null,
    workspaceTool: (data.workspace_tool as string | null) ?? null,
    deviceId: (data.device_id as string | null) ?? null,
    updatedAt: (data.updated_at as string | null) ?? null,
  };
}

export async function writeLastActive(
  userId: string,
  context: Omit<LastActiveContext, "updatedAt">,
): Promise<boolean> {
  const admin = getSupabaseAdmin();
  if (!admin) return false;
  const { error } = await admin.from("user_active_project").upsert({
    user_id: userId,
    project_id: context.projectId,
    conversation_id: context.conversationId,
    workspace_tool: context.workspaceTool,
    device_id: context.deviceId,
    updated_at: new Date().toISOString(),
  });
  return !error;
}
