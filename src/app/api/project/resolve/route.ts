import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import {
  resolveProject,
  validateRestoreContext,
} from "@/lib/projects/project-resolution";
import {
  listOwnedProjects,
  readLastActive,
  writeLastActive,
} from "@/lib/projects/last-active-context";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/project/resolve — restore-as-context for the starting
 * state. Returns the validated last-active project/conversation
 * or null. Read-only: nothing executes, clean start is intact
 * until the user taps back in or describes something new.
 */
export async function GET() {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const [projects, lastActive] = await Promise.all([
    listOwnedProjects(userId),
    readLastActive(userId),
  ]);
  return NextResponse.json({ restore: validateRestoreContext(lastActive, projects) });
}

/**
 * POST /api/project/resolve — resolve one message to
 * none/existing/new/ambiguous. Deterministic; never guesses a
 * write target. When an existing project resolves from an
 * explicit switch/send, last-active is persisted for cross-device
 * restore (body.persist === true).
 */
export async function POST(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  let body: {
    message?: string;
    explicitProjectId?: string | null;
    conversationProjectId?: string | null;
    onScreenProjectId?: string | null;
    conversationId?: string | null;
    workspaceTool?: string | null;
    deviceId?: string | null;
    persist?: boolean;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (!body.message || typeof body.message !== "string") {
    return NextResponse.json({ error: "message is required" }, { status: 400 });
  }
  const [projects, lastActive] = await Promise.all([
    listOwnedProjects(userId),
    readLastActive(userId),
  ]);
  const resolution = resolveProject({
    message: body.message,
    projects,
    explicitProjectId: body.explicitProjectId ?? null,
    conversationProjectId: body.conversationProjectId ?? null,
    onScreenProjectId: body.onScreenProjectId ?? null,
    lastActive,
  });
  if (body.persist && resolution.outcome === "existing" && resolution.projectId) {
    await writeLastActive(userId, {
      projectId: resolution.projectId,
      conversationId: body.conversationId ?? null,
      workspaceTool: body.workspaceTool ?? null,
      deviceId: body.deviceId ?? null,
    });
  }
  return NextResponse.json({ resolution });
}
