import { create } from "zustand";
import type { ArtifactAction } from "@/lib/canvas/types";
import {
  AGENT_DEFINITIONS,
  type AgentDefinition,
} from "@/lib/agent-registry";
import type { PlanId } from "@/config/plans";
import type { AgentMode, MessageSource } from "@/lib/studio/types";
import type {
  ToolCallEvidence,
  DeploymentEvidence,
  WorkspaceChangeEvidence,
} from "@/lib/studio/completion-evidence";

export type AgentId =
  | "litt"
  | "spark"
  | "researcher"
  | "writer"
  | "marketer"
  | "coder"
  | "analyst"
  | "nova"
  | "forge"
  | "echo";

export interface ChatMessage {
  id?: string;
  role: "user" | "assistant";
  content: string;
  status?: "pending" | "streaming" | "completed" | "failed" | "cancelled" | "awaiting_approval";
  agentSlug?: string | null;
  /** Agent mode that produced this message. Preserved across mode switches. */
  agentMode?: AgentMode | null;
  createdAt?: number;
  images?: string[];
  /** Canvas actions proposed by LiTT alongside this response. */
  actions?: ArtifactAction[];
  /** Provider reasoning/thinking trace (client-side only, not persisted). */
  reasoning?: string;
  /**
   * Execution evidence for this response — the ONLY basis for claiming work
   * was completed. Absent means no execution was attempted, which is not the
   * same as completed work. `status: "completed"` describes the message
   * stream, never the work.
   */
  execution?: MessageExecution;
  /**
   * Server-named turn kind from the send's terminal payload ("conversation",
   * "tool_answer", "build", …). Client-side only, not persisted. A failed
   * conversational turn renders no failure bubble and no work log — the
   * composer's error is the single surface (2026-12-20 voice-provider lane).
   */
  turnKind?: string;
  /**
   * Raw per-run tool activity records (tool calls, build checks, checkpoints).
   * Rendered ONLY behind the run's collapsed "Details" expander — these are
   * factual records and must never be presented as the run's result.
   */
  toolActivity?: Array<{ toolId: string; success?: boolean; summary: string }>;
  /**
   * Web sources behind this answer (sources channel) — rendered as the
   * compact Sources list under the answer in the transcript. Absent
   * when the turn never searched.
   */
  sources?: MessageSource[];
}

/** Execution evidence attached to an assistant message. */
export interface MessageExecution {
  /** Kernel routing mode that set the evidence bar (build, ship, think…). */
  mode: string;
  toolCalls: ToolCallEvidence[];
  deployment?: DeploymentEvidence | null;
  /**
   * What the workspace itself says, diffed against the checkpoint taken
   * before the run's first mutation. Tool flags describe what the model was
   * told happened; only this describes what is persisted — a failed run that
   * wrote bytes must not be labelled "no work completed".
   */
  workspaceChange?: WorkspaceChangeEvidence | null;
  /**
   * ACC-05 item 1: the failed run's primary failure reason (sanitized,
   * one line), recorded by the agent loop and carried through the
   * messages route so the work log can report WHY the run died —
   * not only that it did. Absent/null on non-failed runs and on runs
   * that recorded no failure detail.
   */
  failureReason?: string | null;
  /**
   * FR-079: the run's ACTUAL settled LiTTBits charge, attached by the
   * messages route only when billing settlement confirmed a figure —
   * the closing summary renders it as the run's cost. Absent/null when
   * there was no billing run or settlement is unconfirmed (the surface
   * then shows no cost line, never a guessed number). A fully
   * released (failed/cancelled) run carries 0.
   */
  billing?: { creditsCharged: number } | null;
}

export interface AgentMeta {
  id: AgentId;
  displayName: string;
  systemPrompt: string;
  color: string;
  tag: string;
  role: string;
  placeholder: string;
  /** Minimum plan required to use this agent. */
  minimumPlan: PlanId;
  /** Short description for the selector tooltip / locked card. */
  description: string;
  /** Starter actions shown in the empty state. */
  starterActions: { label: string; prompt: string }[];
}

/** Derive the studio agent metadata from the canonical registry. */
function definitionToMeta(def: AgentDefinition): AgentMeta {
  return {
    id: def.id as AgentId,
    displayName: def.name,
    systemPrompt: def.systemPrompt,
    color: def.color,
    tag: def.tag,
    role: def.role,
    placeholder: `Ask ${def.name} anything…`,
    minimumPlan: def.minimumPlan,
    description: def.description,
    starterActions: def.starterActions,
  };
}

export const AGENT_META: Record<AgentId, AgentMeta> = Object.fromEntries(
  AGENT_DEFINITIONS.filter((d) => d.studioVisible).map((d) => [
    d.id,
    definitionToMeta(d),
  ]),
) as Record<AgentId, AgentMeta>;

export const STUDIO_AGENTS: AgentMeta[] = AGENT_DEFINITIONS.filter(
  (d) => d.studioVisible,
).map(definitionToMeta);

export type ExecutionMode = "plan" | "act" | "auto";

/**
 * Execution mode is approval policy, so it is scoped user+project:
 * an "auto" granted in one project (or by another user on a shared
 * browser) must never carry into a clean start or another project.
 * The legacy unscoped `litt:executionMode` key is deliberately not
 * migrated — inheriting it would inherit the leak.
 */
export function studioExecutionModeStorageKey(
  userId?: string | null,
  projectId?: string | null,
): string | null {
  return userId && projectId
    ? `litt:executionMode:v2:${userId}:${projectId}`
    : null;
}

let agentScopeKey: string | null = null;

function scopedExecutionMode(scopeKey: string | null): ExecutionMode {
  if (!scopeKey || typeof window === "undefined") return "act";
  try {
    const stored = localStorage.getItem(scopeKey);
    return stored === "plan" || stored === "act" || stored === "auto"
      ? stored
      : "act";
  } catch {
    return "act";
  }
}

interface StudioAgentStore {
  /** Current user+project scope key, or null on clean start. */
  scopeKey: string | null;
  activeAgentId: AgentId;
  /** Active agent mode — the operational profile within LiTT. */
  activeAgentMode: AgentMode;
  /** Private agent instance ID (user_agents.id) when a marketplace agent is selected. */
  activeAgentInstanceId: string | null;
  /** Execution mode: "plan" read-only, "act" mutations require approval, "auto" auto-approves safe ops. */
  executionMode: ExecutionMode;
  /**
   * Bind agent + execution state to a user+project scope. A scope
   * change resets agent selection and restores only that scope's
   * execution mode (default "act"); clean start resets all of it.
   */
  setScope: (userId?: string | null, projectId?: string | null) => void;
  setActiveAgent: (id: AgentId) => void;
  /** Set the active agent mode — only affects future messages. */
  setActiveAgentMode: (mode: AgentMode) => void;
  /** Select a marketplace agent instance by its private user_agents.id. */
  setActiveAgentInstance: (instanceId: string | null, fallbackSlug?: AgentId) => void;
  /** Set the execution mode (plan/act/auto) for the current scope. */
  setExecutionMode: (mode: ExecutionMode) => void;
}

export const useStudioAgentStore = create<StudioAgentStore>((set) => ({
  scopeKey: null,
  activeAgentId: "litt",
  activeAgentMode: "standard",
  activeAgentInstanceId: null,
  // No unscoped restore: until a scope is set this is clean start.
  executionMode: "act",

  setScope: (userId, projectId) => {
    const nextScopeKey = studioExecutionModeStorageKey(userId, projectId);
    if (nextScopeKey === agentScopeKey) return;
    agentScopeKey = nextScopeKey;
    set({
      scopeKey: agentScopeKey,
      activeAgentId: "litt",
      activeAgentMode: "standard",
      activeAgentInstanceId: null,
      executionMode: scopedExecutionMode(agentScopeKey),
    });
  },

  setActiveAgent: (activeAgentId) => set({
    activeAgentId,
    activeAgentInstanceId: null,
    // Sync mode with slug — "spark" → spark mode, everything else → standard
    activeAgentMode: activeAgentId === "spark" ? "spark" : "standard",
  }),

  setActiveAgentMode: (mode) => set({
    activeAgentMode: mode,
    // Sync slug with mode — spark mode → "spark", everything else → "litt"
    activeAgentId: mode === "spark" ? "spark" as AgentId : "litt" as AgentId,
  }),

  setActiveAgentInstance: (instanceId, fallbackSlug) =>
    set({
      activeAgentInstanceId: instanceId,
      // Keep the slug in sync for UI display, but the server will use the instance ID
      activeAgentId: fallbackSlug ?? "litt",
      // Marketplace agents always run in standard mode
      activeAgentMode: "standard",
    }),

  setExecutionMode: (executionMode) => {
    if (agentScopeKey && typeof window !== "undefined") {
      try { localStorage.setItem(agentScopeKey, executionMode); } catch {}
    }
    set({ executionMode });
  },
}));
