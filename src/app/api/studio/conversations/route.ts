import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { withRateLimit } from "@/lib/rate-limiter";
import { createConversation, findReusableEmptyConversation, listConversations } from "@/lib/studio/conversation-service";
import { isValidAgentSlug } from "@/lib/studio/agent-registry";
import { studioLog } from "@/lib/studio/logger";
import type { AgentSlug } from "@/lib/studio/types";
import { createBlankProject, getProject, listProjects } from "@/lib/projects/project-repository";
import { deriveProjectNameFromBrief } from "@/lib/studio/project-name-from-brief";

export const runtime = "nodejs";

async function getHandler(req: NextRequest) {
  const { userId } = await auth(req);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const projectId = new URL(req.url).searchParams.get("projectId") || undefined;
  const conversations = await listConversations(userId, projectId || undefined);

  return NextResponse.json({ conversations });
}

async function postHandler(req: NextRequest) {
  const { userId } = await auth(req);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  // Chat must not be gated by project setup. Conversations currently retain a
  // project foreign key for memory/file scoping, so resolve that detail here:
  // use the requested owned project, otherwise reuse the user's latest project,
  // and finally create a lightweight private chat workspace. The client never
  // has to create or choose a project just to speak to LiTT or Spark.
  const requestedProjectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
  let projectId = requestedProjectId;
  if (projectId && !(await getProject(projectId, userId))) {
    // An explicit unavailable target is not permission to bind another project.
    return NextResponse.json({ error: "Project unavailable" }, { status: 404 });
  }
  if (!projectId) { // clean start: first send mints fresh, never binds history
    // Name the minted project from the first brief when the client
    // carries one (Duet defect #1) — "New Project" only when the brief
    // names no business. The messages route applies the same naming on
    // the first execution turn for clients that create first and send
    // separately.
    const briefText =
      typeof body.firstMessage === "string"
        ? body.firstMessage
        : typeof body.brief === "string"
          ? body.brief
          : "";
    const chatProject = await createBlankProject({
      userId,
      name: deriveProjectNameFromBrief(briefText) ?? "New Project",
      templateId: "blank-static",
      accessMode: "private",
    });
    projectId = chatProject.id;
  }

  const title = typeof body.title === "string" ? body.title.trim().slice(0, 120) || null : null;
  const rawAgentSlug = body.activeAgentSlug;
  const activeAgentSlug: AgentSlug = isValidAgentSlug(rawAgentSlug as string) ? rawAgentSlug as AgentSlug : "litt";

  // Empty-conversation hygiene: an implicit creation (no explicit
  // title) focuses an existing empty, untitled conversation in this
  // project instead of minting another record. Explicitly titled
  // creations always create — and so does an explicit New Chat click
  // (forceNew): reuse there can hand back the conversation already on
  // screen, which reads as a dead button (live proof 2026-11-15).
  const forceNew = body.forceNew === true;
  if (title === null && !forceNew) {
    const reusable = await findReusableEmptyConversation(userId, projectId, { activeAgentSlug });
    if (reusable) {
      studioLog("conversation:reused", {
        conversationId: reusable.id,
        projectId,
        userId,
      });
      return NextResponse.json({ conversation: reusable, projectId, reused: true }, { status: 200 });
    }
  }

  // Server generates ID, sets owner, sets revision to 1
  // Caller-provided id, ownerId, revision are ignored
  const conversation = await createConversation(userId, projectId, title, activeAgentSlug);
  if (!conversation) {
    return NextResponse.json({ error: "Project not found or not owned by user" }, { status: 403 });
  }

  studioLog("conversation:created", {
    conversationId: conversation.id,
    projectId,
    userId: userId,
    agentSlug: activeAgentSlug,
    revisionAfter: conversation.revision,
  });

  return NextResponse.json({ conversation, projectId }, { status: 201 });
}

export const GET = withRateLimit(getHandler, 200, 60);
export const POST = withRateLimit(postHandler, 60, 60);
