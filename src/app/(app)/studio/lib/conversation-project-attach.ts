/**
 * Post-build project attach (rerun #4 defect #1, 2026-12-18).
 *
 * A build run executes in the project its conversation is bound to,
 * but nothing ever told the Studio shell: the URL kept no ?project=,
 * capabilities resolved only an explicitly named project, and the
 * panels rendered "No project selected" / "No active project" over a
 * build that had just succeeded. The project existed — Larry found
 * it later on the Projects page.
 *
 * This helper decides when the shell may pin the selected
 * conversation's project into the URL: only when the conversation
 * carries evidence that a build actually landed in it (a workspace
 * change, or a successful mutating tool call). Plain chat never
 * attaches — the clean conversational entry state stays clean, and
 * attaching the run's OWN project is not a project switch (the
 * project-resolution contract's no-auto-switch rule governs switching
 * between projects, not surfacing the one the run just built).
 */

import type { Conversation } from "@/lib/studio/types";
import type { ChatMessage } from "../stores/useConversationStore";

export interface ConversationAttachState {
  conversations: readonly Conversation[];
  selectedConversationId: string | null;
  messagesByConversationId: Record<string, readonly ChatMessage[]>;
}

/** True when any message in the conversation proves a build landed. */
export function conversationHasBuildEvidence(
  messages: readonly ChatMessage[],
): boolean {
  return messages.some((message) => {
    const execution = message.execution;
    if (!execution) return false;
    if (execution.workspaceChange?.status === "changed") return true;
    return execution.toolCalls.some(
      (call) => call.success === true && call.mutating,
    );
  });
}

/**
 * The project id the Studio shell should pin for the selected
 * conversation, or null when nothing should change:
 * - no conversation selected, or the conversation is unknown;
 * - the conversation has no project binding;
 * - the conversation's project is already the active (URL) or
 *   resolved (capabilities) project;
 * - the conversation shows no build evidence yet.
 */
export function conversationBuildProjectId(
  state: ConversationAttachState,
  current: {
    urlProjectId: string | null;
    resolvedProjectId: string | null;
  },
): string | null {
  const selectedId = state.selectedConversationId;
  if (!selectedId) return null;
  const conversation = state.conversations.find((c) => c.id === selectedId);
  if (!conversation?.projectId) return null;
  if (
    conversation.projectId === current.urlProjectId ||
    conversation.projectId === current.resolvedProjectId
  ) {
    return null;
  }
  const messages = state.messagesByConversationId[selectedId] ?? [];
  if (!conversationHasBuildEvidence(messages)) return null;
  return conversation.projectId;
}
