import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import {
  getProject,
  deleteProject,
  renameProject,
} from "@/lib/projects/project-repository";
import { validateProjectName } from "@/lib/projects/project-name";
import {
  isProtectedHomeProject,
  PROTECTED_HOME_PROJECT_DELETE_ERROR,
} from "@/lib/projects/protected-project";

/**
 * GET /api/studio-projects/[projectId]
 * Fetch a single canonical project. Verifies ownership.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const { userId } = await auth(_request);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { projectId } = await params;
  const project = await getProject(projectId, userId);

  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  return NextResponse.json({ project });
}

/**
 * DELETE /api/studio-projects/[projectId]
 * Delete a canonical project. Only deletes from studio_projects.
 * Does NOT delete from the legacy projects table.
 *
 * Ownership is verified twice:
 * 1. getProject() checks that the project exists AND belongs to the caller
 * 2. deleteProject() scopes the DELETE WHERE clause to both id AND user_id
 *
 * Returns a generic 404 for both "not found" and "not owned" so a foreign
 * user cannot determine whether the project exists.
 *
 * Exception: the protected home project (protected-project.ts) is refused
 * with 403 and a plain-words reason once ownership is verified — its owner
 * is allowed to know exactly why the delete was refused.
 */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const { userId } = await auth(_request);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { projectId } = await params;

  // Pre-check: verify ownership before attempting deletion.
  // This catches unauthorized access even if the Supabase delete query
  // has an unexpected behavior with .select() / .maybeSingle().
  const project = await getProject(projectId, userId);
  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  // The protected home project can never be deleted — by any account,
  // including the OWNER. The caller owns it (ownership was verified
  // above), so it gets the plain-words reason instead of the generic
  // 404. deleteProject() refuses it too, as a backstop.
  if (isProtectedHomeProject(project)) {
    return NextResponse.json(
      { error: PROTECTED_HOME_PROJECT_DELETE_ERROR },
      { status: 403 },
    );
  }

  const success = await deleteProject(projectId, userId);

  if (!success) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  return NextResponse.json({ success: true });
}

/** PATCH /api/studio-projects/[projectId] — rename an owned project. */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const { userId } = await auth(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { projectId } = await params;
  const body = await request.json().catch(() => null) as { name?: unknown } | null;
  const name = typeof body?.name === "string" ? body.name : "";
  const nameError = validateProjectName(name);
  if (nameError) return NextResponse.json({ error: nameError }, { status: 400 });
  const project = await renameProject(projectId, userId, name);
  if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });
  return NextResponse.json({ project });
}
