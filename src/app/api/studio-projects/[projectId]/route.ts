import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import {
  getProject,
  deleteProject,
  renameProject,
  setLocalProjectWriteGrant,
  setLocalProjectExecGrant,
  setLocalProjectAiConsent,
} from "@/lib/projects/project-repository";
import { validateProjectName } from "@/lib/projects/project-name";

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
  const body = await request.json().catch(() => null) as { name?: unknown; localWriteGranted?: unknown; localExecGranted?: unknown; localAiConsented?: unknown } | null;

  // Local-project AI consent: explicit per-project permission to send
  // file contents to AI providers. Independent of write grant and
  // rename — a body may carry any combination.
  if (typeof body?.localAiConsented === "boolean") {
    const consentedProject = await setLocalProjectAiConsent(
      projectId,
      userId,
      body.localAiConsented,
    );
    if (!consentedProject) {
      return NextResponse.json(
        { error: "Local project not found" },
        { status: 404 },
      );
    }
    if (body.name === undefined && body.localWriteGranted === undefined && body.localExecGranted === undefined) {
      return NextResponse.json({ project: consentedProject });
    }
    // Fall through when combined with other fields.
  }

  // Local-project exec grant: explicit permission for command execution
  // and preview lifecycle, separate from file writes.
  if (typeof body?.localExecGranted === "boolean") {
    const execProject = await setLocalProjectExecGrant(
      projectId,
      userId,
      body.localExecGranted,
    );
    if (!execProject) {
      return NextResponse.json(
        { error: "Local project not found" },
        { status: 404 },
      );
    }
    if (body.name === undefined && body.localWriteGranted === undefined) {
      return NextResponse.json({ project: execProject });
    }
    // Fall through when combined with other fields.
  }

  // Local-project write grant: an explicit, per-project permission
  // toggle for device-bound folders. Independent of rename — a body
  // may carry either or both.
  if (typeof body?.localWriteGranted === "boolean") {
    const grantedProject = await setLocalProjectWriteGrant(
      projectId,
      userId,
      body.localWriteGranted,
    );
    if (!grantedProject) {
      return NextResponse.json(
        { error: "Local project not found" },
        { status: 404 },
      );
    }
    if (body.name === undefined) {
      return NextResponse.json({ project: grantedProject });
    }
    // Fall through to rename when both fields are present.
  }

  const name = typeof body?.name === "string" ? body.name : "";
  const nameError = validateProjectName(name);
  if (nameError) return NextResponse.json({ error: nameError }, { status: 400 });
  const project = await renameProject(projectId, userId, name);
  if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });
  return NextResponse.json({ project });
}
