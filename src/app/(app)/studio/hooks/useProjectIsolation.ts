"use client";

import { useEffect, useRef } from "react";
import { useExecutionStore } from "../stores/useExecutionStore";
import { useStudioAgentStore } from "../stores/useStudioAgentStore";
import { useStudioModelStore } from "../stores/useStudioModelStore";
import { useTerminalStore } from "@/stores/useTerminalStore";

/**
 * Phase 4 — project isolation, extended to user+project scope.
 *
 * On scope switch (project A→B, another user, or back to clean
 * start), ALL project-scoped runtime state must reset so nothing
 * from the previous scope is visible or actionable in the next:
 * - execution store: events, phases, run state, pending approvals,
 *   checkpoints, preview-preparing flag, per-task mirrors
 * - terminal store: sessionId, cwd, connection status, heartbeat, errors
 * - agent store: agent selection reset; execution (approval) mode
 *   restored only from the new user+project scope, default "act"
 * - model store: model restored only from the new scope; provider
 *   health and fallback notice cleared (per-user BYOK truth)
 *
 * Deliberately NOT reset:
 * - user-global preferences (theme, settings — useSettingsStore)
 * - server-persisted worktabs (useStudioTasks re-fetches per project)
 * - conversation state (the conversation store resets itself per project
 *   via resetForProject)
 *
 * The reset fires in an effect (not only in the switch click handler) so
 * every path that changes the project — switcher, new project, project
 * deletion, deep link — is covered. The child TerminalPanel re-attaches
 * for the new project asynchronously (session:ready), strictly after
 * this synchronous reset, so the reset can never wipe the new session.
 */
export function useProjectIsolation(
  projectId: string | null | undefined,
  userId?: string | null,
) {
  const prevScopeRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const scope = `${userId ?? ""}:${projectId ?? ""}`;
    if (prevScopeRef.current === scope) return;
    prevScopeRef.current = scope;
    useExecutionStore.getState().reset();
    useTerminalStore.getState().reset();
    useStudioAgentStore.getState().setScope(userId, projectId);
    useStudioModelStore.getState().setScope(userId, projectId);
  }, [projectId, userId]);
}
