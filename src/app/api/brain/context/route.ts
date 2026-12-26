import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { recallMemories } from "@/lib/studio/memory-service";
import { getOrCreateGlobalLittProject } from "@/lib/studio/global-litt-project";
import { getProject } from "@/lib/projects/project-repository";
import { KnowledgeService } from "@/lib/litt-intelligence/knowledge-service";

/**
 * GET /api/brain/context — Brain V1 Slice 3.
 *
 * One authenticated read for session start (CLI, agents, anything that
 * isn't already wired into Studio's own chat route): active decisions,
 * active project facts/release state/open items, each with source and
 * timestamp, sized to a context budget.
 *
 * Auth: the CLI already does real Clerk OAuth2+PKCE login and sends
 * `Authorization: Bearer <accessToken>` on existing calls (confirmed:
 * packages/litt-cli/src/lib/account-model-sync.ts against
 * /api/settings/agents) — auth(req) here is the exact same function every
 * other route uses and already accepts that header. No new auth code.
 *
 * `projectId` is optional; omitted resolves to the caller's Global LiTT
 * project, same pattern as /api/memory/route.ts and director-memory.ts.
 * If given, ownership is verified via getProject(projectId, userId) before
 * any data for it is returned — never trusted from the request alone.
 */

const DEFAULT_CHAR_BUDGET = 4000;

export async function GET(req: NextRequest) {
  const { userId } = await auth(req);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const requestedProjectId = searchParams.get("projectId");
  const budget = Math.min(Math.max(Number(searchParams.get("budget")) || DEFAULT_CHAR_BUDGET, 500), 20_000);

  let projectId: string;
  let projectName: string;

  if (requestedProjectId) {
    const project = await getProject(requestedProjectId, userId);
    if (!project) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    projectId = project.id;
    projectName = project.name;
  } else {
    const { project, error } = await getOrCreateGlobalLittProject(userId);
    if (error || !project) {
      return NextResponse.json({ error: error ?? "Could not resolve a project" }, { status: 500 });
    }
    projectId = project.id;
    projectName = project.name;
  }

  const knowledgeService = new KnowledgeService();
  const [decisionMemories, releaseKnowledge, openKnowledge, generalKnowledge] = await Promise.all([
    recallMemories("", userId, projectId, { limit: 10, memoryTypes: ["project_decision"] }),
    knowledgeService.search(userId, projectId, { category: "release_state", limit: 1 }),
    knowledgeService.search(userId, projectId, { category: "open_question", limit: 20 }),
    knowledgeService.search(userId, projectId, { limit: 20 }),
  ]);
  const knowledgeById = new Map<string, (typeof generalKnowledge)[number]>();
  for (const k of [...releaseKnowledge, ...openKnowledge, ...generalKnowledge]) {
    if (!knowledgeById.has(k.id)) knowledgeById.set(k.id, k);
  }
  const knowledge = [...knowledgeById.values()];

  const decisions = decisionMemories
    .filter((m) => m.memory_type === "project_decision")
    .map((m) => ({
      content: m.content,
      decidedAt: m.decided_at ?? m.created_at,
      source: "memory" as const,
    }));

  const releaseState = knowledge.find((k) => k.category === "release_state");
  const openItems = knowledge.filter((k) => k.category === "open_question");
  const otherFacts = knowledge.filter((k) => k.category !== "release_state" && k.category !== "open_question");

  // Brain V1 RC additive fields: cross-session next tasks (planner) and
  // release-state evidence, fail-soft — brain_tasks does not exist until
  // its migration is applied, so any store error reports nulls and the
  // original payload shape is unchanged for existing consumers.
  let nextTasks: unknown = null;
  let parkedTasks: unknown = null;
  let evidence: unknown = null;
  try {
    const [{ getNextTasksWithPlan }, { evidenceFromReleaseState }, { getAdminSupabase }] =
      await Promise.all([
        import("@/lib/brain/task-planner"),
        import("@/lib/brain/studio-brain-block"),
        import("@/lib/supabase-admin"),
      ]);
    const next = await getNextTasksWithPlan(userId, projectId, {
      client: getAdminSupabase() as never,
    });
    nextTasks = next.tasks.map((t) => ({
      title: t.title,
      status: t.status,
      priority: t.priority,
      nextStep: t.nextStep,
      blockedOn: t.blockedOn,
    }));
    parkedTasks = next.parked.map((t) => ({ title: t.title, status: t.status }));
    if (releaseState) {
      evidence = [
        evidenceFromReleaseState({
          subject: projectName,
          content: releaseState.content,
          source: releaseState.sourceReference,
          observedAt: releaseState.updatedAt,
        }),
      ];
    }
  } catch {
    nextTasks = null;
    parkedTasks = null;
    evidence = null;
  }

  const payload = {
    project: { id: projectId, name: projectName },
    nextTasks,
    parkedTasks,
    evidence,
    decisions,
    releaseState: releaseState
      ? { content: releaseState.content, source: releaseState.sourceReference, revision: releaseState.sourceRevision, updatedAt: releaseState.updatedAt }
      : null,
    openItems: openItems.map((k) => ({ content: k.content, source: k.sourceReference, updatedAt: k.updatedAt })),
    projectFacts: otherFacts.map((k) => ({ category: k.category, content: k.content, source: k.sourceReference, updatedAt: k.updatedAt })),
    generatedAt: new Date().toISOString(),
  };

  // Sized to a context budget: trim the least-recent/lowest-priority items
  // first (projectFacts, then openItems) rather than truncating mid-record,
  // until the serialized payload fits — decisions and release state are
  // kept whole since they're what a "what's next" / "what did we decide"
  // answer actually needs.
  while (JSON.stringify(payload).length > budget && payload.projectFacts.length > 0) {
    payload.projectFacts.pop();
  }
  while (JSON.stringify(payload).length > budget && payload.openItems.length > 0) {
    payload.openItems.pop();
  }

  return NextResponse.json(payload);
}
