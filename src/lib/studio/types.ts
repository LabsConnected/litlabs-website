export type AgentSlug =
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

/**
 * Agent mode — LiTT is the single operating agent; modes are its
 * operational profiles (standard, builder, research, spark).
 */
export type AgentMode = "standard" | "builder" | "research" | "spark";

export type MessageRole = "user" | "assistant" | "system" | "tool";

/**
 * One web source behind an assistant answer (Round 2 diagnosis,
 * defect 2, 2026-12-03). The sources channel carries ONLY title + url:
 * titles are provider text cleaned through `cleanSearchText` at
 * extraction time, and the Studio UI renders a compact linked list
 * under the answer. Populated by every lane that ran a web search —
 * the agent loop (grounded evidence), the classifier fast path and
 * the announced-search recovery (executor raw results) — and stored
 * on the message row (jsonb `sources` column) so a reload renders
 * the same list the live turn showed.
 */
export interface MessageSource {
  title: string;
  url: string;
  /**
   * Topic-true picture for this source (Larry, 2026-12-11: a lookup
   * answer must show a pic, not only text). Carried on the same
   * jsonb sources channel so it persists and reloads with the
   * message; the transcript renders the first source image as the
   * answer's picture with its credit. https only — extraction
   * validates before it ever reaches the row.
   */
  imageUrl?: string;
  imageAlt?: string;
  /** Plain credit line, e.g. "Wikipedia" or "Photo by X via Openverse". */
  imageCredit?: string;
}

export type MessageStatus = "pending" | "streaming" | "completed" | "failed" | "cancelled" | "awaiting_approval";

export type MemoryType =
  | "user_preference"
  | "project_fact"
  | "project_decision"
  | "architecture"
  | "workflow"
  | "constraint"
  | "conversation_summary"
  | "agent_note";

export interface Conversation {
  id: string;
  ownerId: string;
  projectId: string;
  title: string | null;
  activeAgentSlug: AgentSlug;
  /** Agent mode — the operational profile within LiTT. */
  activeAgentMode: AgentMode;
  /** Private agent instance ID (user_agents.id) for marketplace agents. */
  agentInstanceId: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface ConversationMessage {
  id: string;
  conversationId: string;
  ownerId: string;
  projectId: string;
  role: MessageRole;
  agentSlug: AgentSlug | null;
  /** Agent mode that produced this message. Preserved across mode switches. */
  agentMode: AgentMode | null;
  /** Private agent instance ID that produced this message (if marketplace agent). */
  agentInstanceId: string | null;
  content: string;
  status: MessageStatus;
  parentMessageId: string | null;
  regenerationOfMessageId: string | null;
  clientRequestId: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * Web sources behind this answer (stored jsonb column; null when
   * the turn never searched). See MessageSource.
   */
  sources?: MessageSource[] | null;
  /** V2: Pending approval state when LiTT pauses for ACT-mode approval */
  pendingApproval?: { toolId: string; reason: string; pausedRunId?: string; inputs?: Record<string, unknown>; userConstraints?: string[] } | null;
  /**
   * Tool activity log for progress display. Stored jsonb column when
   * present (sanitized in conversation-service mapMessage); otherwise
   * server-attached at read time by the messages GET, which re-attaches
   * the run's check verdicts (Completeness, Brief gallery, …) from the
   * action run's durable build_result events so a completed run with
   * failed checks reloads with its verdict instead of "Site ready!".
   */
  toolActivity?: Array<{ toolId: string; success?: boolean; summary: string }> | null;
  /**
   * Server-attached at read time (not a stored column): the failed
   * run's primary failure reason, re-attached by the messages GET from
   * the action run's durable failureMessage so the work log can show
   * WHY a run died after a reload (PR #1114 Greptile thread 2).
   * Sanitized, one line, ≤200 chars; the bubble text is unaffected.
   */
  failureReason?: string | null;
}

export interface ResolvedStudioContext {
  userId: string;
  projectId: string;
  conversationId: string;
  projectName: string;
  projectDescription: string | null;
  repositoryProvider: string | null;
  repositoryOwner: string | null;
  repositoryName: string | null;
  repositoryDefaultBranch: string | null;
  activeBranch?: string | null;
  framework?: string | null;
  scanStatus?: string | null;
  scanSummary?: Record<string, unknown> | null;
  activeAgentSlug: AgentSlug;
  activeAgentMode: AgentMode;
  agentInstanceId: string | null;
  capabilities: StudioCapabilities;
}

export interface StudioCapabilities {
  repositoryConnected: boolean;
  repositoryName: string | null;
  terminalConnected: boolean;
  availableTools: string[];
  connectionSummary: string;
}

export interface BuiltInAgent {
  slug: AgentSlug;
  displayName: string;
  systemPrompt: string;
  capabilities: string[];
  memoryTypes: MemoryType[];
}

export interface StudioChatRequest {
  conversationId: string;
  message: string;
  clientRequestId: string;
  expectedRevision: number;
  requestedAgentSlug?: AgentSlug;
  /** Agent mode — the operational profile within LiTT. */
  agentMode?: AgentMode;
  /** Private agent instance ID for marketplace agents. */
  agentInstanceId?: string;
}

export interface ApiError {
  error: string;
  status: number;
  detail?: string;
}
