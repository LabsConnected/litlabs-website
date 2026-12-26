import {
  persistMemory as canonicalPersistMemory,
  recallMemories as canonicalRecallMemories,
} from "@/lib/studio/memory-service";
import { getOrCreateGlobalLittProject } from "@/lib/studio/global-litt-project";

/**
 * Memory read/write for the LiTT Director agent chat (api/agents/chat/route.ts).
 *
 * Brain V1 Slice 1 write-path consolidation: this used to be a locally
 * defined, independent reimplementation inside route.ts — a THIRD
 * reimplementation of the same concept alongside memory-service.ts's
 * canonical versions and the now-consolidated /api/memory/route.ts. That
 * version never scanned anything for secrets at all: every "User said: ..."
 * / "I replied: ..." turn in this chat (used on every message) was written
 * to the `memories` table completely unscanned — discovered during an
 * audit of every memory-touching endpoint, not from a reactive finding.
 *
 * The Director agent has no project context (its runtimeSnapshot.projectId
 * is always null) — same situation /api/memory/route.ts was in, resolved
 * the same way: the caller's Global LiTT system project. Moved out of
 * route.ts (rather than exported from it) because Next.js route modules
 * should only export the HTTP-verb handlers and a small set of recognized
 * config values.
 */
// This agent has no real per-conversation threading (a single flat memory
// bucket per user), so neither call passes a conversationId — both
// persistMemory and recallMemories now agree on what "no conversationId"
// means (real SQL null, fixed at the source in memory-service.ts; see the
// Brain V1 ledger). An explicit sentinel workaround lived here briefly
// before that source fix landed and is no longer needed.
export async function recallMemories(userId: string, query: string, limit: number = 5) {
  const { project } = await getOrCreateGlobalLittProject(userId);
  if (!project) return [];
  return canonicalRecallMemories(query, userId, project.id, { limit });
}

export async function persistMemory(
  userId: string,
  content: string,
  options: { agentId?: string; scope?: string; source?: string; reason?: string } = {},
): Promise<string | null> {
  const { project, error } = await getOrCreateGlobalLittProject(userId);
  if (error || !project) return null;

  const scope = options.scope || "conversation";
  const source = options.source || "agent-chat";
  const result = await canonicalPersistMemory(content, userId, project.id, {
    memoryType: scope === "conversation" ? "conversation_summary" : "agent_note",
    // This path never had a length filter either — don't introduce a
    // silent-drop regression for existing callers.
    skipLengthFilter: true,
    extraColumns: {
      agent_id: options.agentId || null,
      scope,
      source,
      reason: options.reason || null,
    },
  });
  return result.id;
}
