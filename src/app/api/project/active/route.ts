import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { getSupabaseAdmin } from "@/lib/supabase";
import { resolveCurrentProject } from "@/lib/projects/resolve-current-project";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/project/active?projectId=<id>
 *
 * Resolves ONLY a project the caller explicitly names. A stored
 * user_active_project row is a record of a past explicit selection
 * (kept for voice/tool surfaces); it is never resurrected here, so
 * a latent caller of this endpoint cannot auto-open history and
 * break clean start. No projectId means clean start: projectId null.
 */
export async function GET(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const explicitProjectId = req.nextUrl.searchParams.get("projectId");
  if (!explicitProjectId) {
    return NextResponse.json({ projectId: null });
  }

  const project = await resolveCurrentProject({
    explicitProjectId,
    userId,
  });
  if (!project) {
    return NextResponse.json({ projectId: null });
  }

  return NextResponse.json({
    projectId: project.projectId,
    projectName: project.projectName,
    repositoryFullName: project.repositoryFullName,
    repositoryOwner: project.repositoryOwner,
    repositoryName: project.repositoryName,
    branch: project.activeBranch ?? project.defaultBranch,
    source: project.source,
  });
}

/**
 * POST /api/project/active
 *
 * Records an explicit project selection. This never makes GET
 * auto-open the project later; clean start stays clean until a
 * surface explicitly names a project again.
 */
export async function POST(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: { projectId?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (!body.projectId || typeof body.projectId !== "string") {
    return NextResponse.json({ error: "projectId is required" }, { status: 400 });
  }

  const admin = getSupabaseAdmin();
  if (!admin) {
    return NextResponse.json({ error: "Database unavailable" }, { status: 503 });
  }

  // Verify the project belongs to the user
  const project = await resolveCurrentProject({
    explicitProjectId: body.projectId,
    userId,
  });

  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  const { error } = await admin
    .from("user_active_project")
    .upsert({
      user_id: userId,
      project_id: body.projectId,
      updated_at: new Date().toISOString(),
    });

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({
    success: true,
    projectId: body.projectId,
    projectName: project.projectName,
  });
}
