import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { auth } from "@/lib/auth";
import { withRateLimit } from "@/lib/rate-limiter";
import { getSupabaseAdmin } from "@/lib/supabase";
import { streamText, isEmptyProviderResponse, type ModelCategory, type LLMProvider } from "@/lib/llm";
import {
  getConversation,
  listMessages,
  insertMessage,
  updateMessageStatus,
  updateConversationFields,
  touchStreamingMessage,
} from "@/lib/studio/conversation-service";
import { resolveAgent, isValidAgentSlug } from "@/lib/studio/agent-registry";
import { buildStudioContext, resolveProject } from "@/lib/studio/project-resolver";
import {
  buildFastLaneContextBlock,
  buildIdentityContextBlock,
  resolveIdentityContext,
} from "@/lib/studio/identity-context";
import { resolveCurrentProject } from "@/lib/projects/resolve-current-project";
import { HOST_EXECUTION_UNAVAILABLE_MESSAGE } from "@/lib/projects/runtime-state";
import { recallMemories, persistMemory, formatMemoryContext, harvestUserPreferences } from "@/lib/studio/memory-service";
import { studioLog } from "@/lib/studio/logger";
import { getBrainContextText, fitBrainBlock, trimBrainFromPrompt } from "@/lib/brain-context";
import type { AgentSlug, MessageSource, MessageStatus } from "@/lib/studio/types";
import { parseAgentSelection } from "@/lib/agent-selection";
import { resolveRuntimeAgent, type RuntimeAgent } from "@/lib/agent-runtime";
import { reserveCredits, settleRun, estimateCredits } from "@/lib/agent-billing";
import { getCreditBalances } from "@/lib/wallet-ledger";
import { runWithMeteringContext } from "@/lib/metering";
import {
  buildPrompt,
  buildRunContextFromStudio,
  parseRuntimeContextHint,
  HISTORY_LIMIT,
} from "@/lib/litt-runtime";
import { slugToMode } from "@/lib/litt-intelligence/agent-identity";
import { runAgentLoop, messageNeedsAutoInspection } from "@/lib/litt-intelligence/agent-loop";
import { runAgentLoopV2, type AgentLoopConfig } from "@/lib/litt-intelligence/agent-loop-v2";
import { findToolCallMarkup, stripToolCallMarkupText } from "@/lib/litt-intelligence/tool-call-markup";
import { detectProseToolIntent } from "@/lib/litt-intelligence/prose-tool-intent";
import {
  detectClearEditIntent,
  detectContinuationEditIntent,
  detectToollessRefusal,
  hasLooseEditSignal,
  isToolCapabilityQuestion,
} from "@/lib/litt-intelligence/edit-intent";
import { withV1NoToolsDirective } from "@/lib/litt-intelligence/text-lane-guard";
import { sanitizeTextLaneHistory } from "@/lib/litt-intelligence/toolless-lane-guard";
import { runLaunchFlow, type LaunchFlowResult } from "@/lib/litt-intelligence/launch-flow";
import {
  isDeterministicCodegenModel,
  runDeterministicBuildLane,
} from "@/lib/litt-intelligence/deterministic-codegen";
import { shouldEnableQualityLoop } from "@/lib/litt-intelligence/quality-loop-flow";
import { ProgressEmitter, type ProgressEvent } from "@/lib/litt-intelligence/progress-events";
import { createWorkspaceTransport } from "@/lib/litt-intelligence/workspace-transport";
import { createPausedRun, getApprovedBuildScopeGrant, getLatestPausedRunForConversation, getPendingPausedRunForConversation, pausedRunBelongsToMessage } from "@/lib/litt-intelligence/paused-run-store";
import { getActiveExecution, registerExecution, unregisterExecution } from "@/lib/studio/execution-registry";
import { getOwnerAwareEntitlements } from "@/lib/entitlements";
import type { SimulatedPlan } from "@/lib/owner";
import { resolveAffirmationToolTarget, resolveTurn } from "@/lib/litt-intelligence/turn-resolver";
import { isDeployOnlyInstruction } from "@/lib/litt-intelligence/deploy-intent";
import { primaryFailureReason } from "@/lib/litt-intelligence/run-settlement";
import {
  buildCanonicalRuntimeContext,
  buildRuntimeContextBlock,
  type ClientRuntimeHint,
} from "@/lib/litt-intelligence/canonical-runtime-context";
import { classifyIntent } from "@/lib/litt-kernel";
import { classifyStudioNewProjectRequest } from "@/lib/studio/new-project-guard";
import { provisionWorkspaceForProject } from "@/lib/studio/workspace-recovery";
import { detectAndExecuteTool, detectExplicitWebSearchIntent, detectWebFetchIntent, detectWebSearchIntent, executeAnnouncedWebSearch, isStoreHoursFollowUpCandidate, planningEstimateAnswer, resolveStoreHoursTurn } from "@/lib/litt-intelligence/tool-executor";
import { detectIncompleteSearchAsk, incompleteSearchClarification } from "@/lib/litt-intelligence/search-intent";
import {
  appendMediaShowToFinalText,
  mediaShowMarkdown,
  mediaShowPromptHint,
  resolveMediaShowRequest,
  type MediaShowHit,
} from "@/lib/litt-intelligence/media-show";
import { sourcesFromToolResult } from "@/lib/litt-intelligence/search-sources";
import { deploymentEvidenceFrom, evaluateCompletion } from "@/lib/studio/completion-evidence";
import {
  createActionRun,
  listActionEvents,
  listActionRuns,
  requestActionRunCancellation,
  transitionActionRun,
  transitionActionRunEventActivity,
  type ActionExecutionContext,
  type ActionRun,
} from "@/lib/action-runtime";
import { failureReasonByMessageId } from "@/lib/studio/message-failure-reason";
import {
  checkVerdictRunByMessageId,
  checkVerdictsFromEvents,
} from "@/lib/studio/message-check-verdicts";
import { isCapabilityQuestion, isSimpleChatEligible, isSimpleChatMessage, isTargetlessRemark, littCapabilityAnswer, namedFreeLaneFailure, simpleChatPrompt } from "@/lib/studio/simple-chat";
import { isIncompleteQuestionFragment } from "@/features/voice/lib/turn-detection";
import {
  turnDeadlineMs,
  hardTimeoutError,
  isTimeoutAbort,
  describeExecutionAbort,
  cancelledRunActivity,
  turnSilenceTimeoutMs,
  silenceTimeoutError,
  startSilenceWatchdog,
  FAST_LANE_TIMEOUT_MS,
  timeoutSettlementContent,
} from "@/lib/studio/turn-deadline";
import { deriveProjectNameFromBrief, shouldAutoNameProjectFromBrief } from "@/lib/studio/project-name-from-brief";
import { syncUnfinishedDraftMarker } from "@/lib/studio/unfinished-draft";
import { getProject, renameProject } from "@/lib/projects/project-repository";
// Item 5a — deep import on purpose: the barrel is mocked in route tests,
// and the persistence hook must stay the real one.
import { makePersistProgressEvent } from "@/lib/action-runtime/progress-event-persistence";
import { attachActionRunToConversationTask, settleConversationTask } from "@/lib/studio/task-service";

export const runtime = "nodejs";

interface RouteParams {
  params: Promise<{ conversationId: string }>;
}

// A streamed assistant message is only live while the canonical execution
// registry or the persisted approval record says so. If a process dies after
// inserting the message, leaving it as "streaming" would render a permanent
// "LiTT is thinking" bubble on the next load.
const STALE_STREAMING_MESSAGE_MS = 2 * 60 * 1000;

// How often the running execution heartbeats the assistant message's
// updated_at. Well under the staleness window so a live run is never
// misjudged, even across instances or after registry pruning.
const STREAM_LIVENESS_MS = 30_000;

// Per-message image attachment cap — mirrors the client's own
// MAX_ATTACHMENTS limit (src/app/(app)/studio/lib/attachment-types).
const MAX_MESSAGE_IMAGES = 10;

// Anaphoric follow-ups ("build it", "do that again but lime") name no target.
// With a project in context, steer the model to ask a short, targeted
// clarification about what to do on the project instead of a generic chat reply.
const ANAPHORIC_CLARIFICATION_NUDGE =
  "The user's latest message is an anaphoric follow-up — it references prior " +
  "context (words like 'it', 'that', or 'again') and names no explicit target. " +
  "Do not give a generic chat reply. Ask one short, targeted clarification " +
  "question about what specifically they want built or changed on their project.";

/**
 * POST /api/studio/conversations/[conversationId]/messages
 *
 * Idempotent message send. The server:
 * 1. Authenticates the user
 * 2. Loads the conversation (ownership-scoped)
 * 3. Validates expected revision
 * 4. Resolves project server-side
 * 5. Inserts the user message once (idempotent via clientRequestId)
 * 6. Loads prior completed messages from DB
 * 7. Builds model history in chronological order
 * 8. Calls the LLM provider
 * 9. Persists the assistant message
 * 10. Increments conversation revision
 * 11. Returns canonical IDs and revision
 */

/**
 * Context for the V1→V2 re-route decision.
 */
export interface V1RerouteContext {
  /** A workspace transport exists — a project with a verified workspace is in context. */
  hasWorkspaceTransport: boolean;
  /**
   * The /ws-files reachability probe result (a3a8d837 honest-reachability).
   * A dead file transport means a V2 retry would fail the same way — keep
   * the honest V1 failure instead of re-routing.
   */
  fileOpsReachable: boolean;
  /** The run was cancelled by the user — never re-route a cancelled turn. */
  aborted: boolean;
}

/**
 * V1→V2 re-route decision (defense in depth).
 *
 * When the V1 text-only lane produces tool-call markup naming a WORKSPACE
 * tool while a verified, reachable workspace is in context, the router
 * misclassified an execution request as think (e.g. a bare-filename file
 * edit like "add a comment to the top of index.html and save"). Retry the
 * turn as a V2 structured-tool execution instead of hard-failing with
 * TOOL_CALL_PARSE_FAILED.
 *
 * Anything else — markup with no recognizable tool id, a non-workspace
 * tool, no workspace in context, a dead file transport, or a cancelled
 * run — returns null so the caller keeps the honest V1 failure.
 *
 * `isWorkspaceToolFn` is injected (the route resolves it via dynamic
 * import) to keep this predicate pure and unit-testable.
 *
 * @returns the workspace tool id to re-route for, or null.
 */
export function resolveV1ToV2Reroute(
  markupToolId: string | null | undefined,
  isWorkspaceToolFn: (toolId: string) => boolean,
  ctx: V1RerouteContext,
): string | null {
  if (!markupToolId) return null;
  if (!isWorkspaceToolFn(markupToolId)) return null;
  if (!ctx.hasWorkspaceTransport) return null;
  if (!ctx.fileOpsReachable) return null;
  if (ctx.aborted) return null;
  return markupToolId;
}

/**
 * Context for the V1 refusal-rescue re-route decision (FR-075).
 */
export interface V1RefusalRerouteContext extends V1RerouteContext {
  /**
   * The user's message carried an edit signal — the refusal answered
   * an edit request, not a question. A refusal to a genuine question
   * (or to a capability question, excluded by the caller) is never
   * rescued: the text lane's honest answer stands.
   */
  userAskedForEdit: boolean;
}

/**
 * V1 refusal-rescue re-route decision (FR-075, defense in depth).
 *
 * The pre-lane edit-intent signal (detectClearEditIntent) keeps clear
 * edit requests out of the V1 text-only lane, but a conservative
 * classifier can still miss. When it does, the lane's model — honestly
 * told no tools are attached — answers the edit request with a
 * no-tools REFUSAL ("I don't have file tools active on this turn")
 * that neither the markup guard nor the prose-announcement guard can
 * see. When the refusal answers a message carrying an edit signal
 * while a verified, reachable workspace is in context, retry the turn
 * as a V2 structured-tool execution instead of delivering the refusal.
 *
 * Anything else — no refusal, no edit signal in the user message, no
 * workspace in context, a dead file transport, or a cancelled run —
 * returns null so the caller keeps the existing V1 outcome.
 *
 * @returns the refusal pattern name to re-route for, or null.
 */
export function resolveV1RefusalReroute(
  refusalPattern: string | null | undefined,
  ctx: V1RefusalRerouteContext,
): string | null {
  if (!refusalPattern) return null;
  if (!ctx.userAskedForEdit) return null;
  if (!ctx.hasWorkspaceTransport) return null;
  if (!ctx.fileOpsReachable) return null;
  if (ctx.aborted) return null;
  return refusalPattern;
}

/**
 * Record the remembered active context (user_active_project) for an
 * accepted send. The landing restore reads this record, so it must
 * track the LAST conversation the user actually worked in — any
 * accepted send counts (a question, a fast-path answer, a build), not
 * only execution turns. Before the landing-restore fix (2026-12-19)
 * the only write sat behind the execution-turn gate, so a day of
 * questions in a second project never moved the record and a plain
 * landing restored the stale pair from the last build. Preserves the
 * previous record's workspaceTool/deviceId so a send never clobbers
 * the user's surface context. Best-effort: bookkeeping must never
 * block or fail a send.
 */
async function recordLastActiveContext(
  userId: string,
  projectId: string,
  conversationId: string,
): Promise<void> {
  try {
    const { readLastActive, writeLastActive } = await import(
      "@/lib/projects/last-active-context"
    );
    const existing = await readLastActive(userId);
    if (
      existing?.projectId === projectId &&
      existing?.conversationId === conversationId
    ) {
      return;
    }
    await writeLastActive(userId, {
      projectId,
      conversationId,
      workspaceTool: existing?.workspaceTool ?? null,
      deviceId: existing?.deviceId ?? null,
    });
  } catch {
    // Attach bookkeeping — it must never block the send.
  }
}

async function postHandler(req: NextRequest, routeCtx: RouteParams) {
  const { userId, clerkId } = await auth(req);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // P1: Wire paid-provider authorization from server-side entitlement.
  // allowLittPaidProviders is NEVER accepted from client request input —
  // it is derived from the authenticated user's plan/owner status.
  // This enables OpenAI (LiTT's own key) for entitled users.
  let allowLittPaidProviders = false;
  // The owner's active test-mode simulation (null when not simulating).
  // Threaded into the billing reservation below so a simulated tier is
  // charged like a real customer. No-op for everyone else: non-owners
  // and owners without an active simulation resolve to null here —
  // the simulation exists only behind the owner-only litt_test_mode
  // cookie.
  let activeSimulation: SimulatedPlan | null = null;
  if (clerkId) {
    try {
      const entitlements = await getOwnerAwareEntitlements(clerkId);
      activeSimulation = entitlements.simulation;
      // OWNER is free-only (Larry 2026-12-15 BYOK ruling): being the
      // owner never authorizes LiTT-paid providers (OpenAI on LiTT's
      // key). Paid access follows premiumModels for real customers;
      // under an active simulation it follows the SIMULATED tier, so
      // Testing-As a premium tier still proves that tier honestly.
      const simulationActive =
        entitlements.simulation !== null && entitlements.simulation !== "owner";
      allowLittPaidProviders = simulationActive
        ? entitlements.premiumModels
        : !entitlements.isOwner && entitlements.premiumModels;
    } catch {
      // On entitlement lookup failure, default-deny (safe)
      allowLittPaidProviders = false;
    }
  }

  // Server-verified identity for this session (Larry, 2026-12-18):
  // resolved ONCE here from the Clerk session and shared by every lane
  // below — the simple-chat fast lane and the full prompt both carry
  // who is speaking (name, preferred name, owner role) on every turn.
  // Fail closed: an unverifiable identity resolves to null and no
  // identity context is injected; owner context exists only when the
  // authenticated Clerk ID is the owner's (identity-context.ts).
  const identity = await resolveIdentityContext(clerkId);
  const identityContext = buildIdentityContextBlock(identity);

  const body = await req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const runtimeContext = parseRuntimeContextHint(body.runtimeContext);
  // A non-string message normalizes to "" — an attachment-only send
  // (photo with no text) is a legal client send, validated below
  // against the parsed images instead of being rejected outright.
  const message = typeof body.message === "string" ? body.message : "";
  const clientRequestId = body.clientRequestId;
  const expectedRevision = body.expectedRevision;
  const requestedAgentSlug = body.requestedAgentSlug;
  const agentInstanceId = body.agentInstanceId;
  // The project the user is viewing when they send this message. Used to
  // reconcile against the conversation's bound project (see step 5.2) —
  // a chat viewed inside a different project must never silently mutate
  // the conversation's project. Older clients omit this; they keep the
  // previous behavior.
  const explicitViewedProjectId =
    typeof body.projectId === "string" && body.projectId.trim()
      ? body.projectId.trim()
      : undefined;
  // Explicit user confirmation for a project-context decision (step 5).
  // Sent ONLY by the client's stop-and-ask prompt after a 409
  // PROJECT_MISMATCH / PROJECT_CONTEXT_CONFIRM refusal: "switch" runs in
  // the conversation's own project; "rebind" moves the conversation to
  // the viewed/resolved project and persists the new binding. Absent on
  // every ordinary send — a binding is never changed without it.
  const projectContextDecision =
    body.projectContextDecision === "switch" || body.projectContextDecision === "rebind"
      ? (body.projectContextDecision as "switch" | "rebind")
      : undefined;
  const confirmedProjectId = typeof body.confirmedProjectId === "string" &&
    body.confirmedProjectId.trim().length <= 128 ? body.confirmedProjectId.trim() || undefined : undefined;
  // An implicit rebind uses the exact project named in the confirmation,
  // never a fresh lookup of whichever project became most recent.
  const clientProjectId = projectContextDecision === "rebind"
    ? confirmedProjectId : explicitViewedProjectId;
  const executionMode = typeof body.executionMode === "string" && ["plan", "act", "auto"].includes(body.executionMode)
    ? (body.executionMode as "plan" | "act" | "auto")
    : undefined;
  // Web browsing switch (Larry, 2026-12-11): the composer's visible
  // on/off rides every send. Only an explicit false turns browsing
  // off — older clients that omit the field keep always-browse.
  const webBrowsingEnabled = body.webBrowsing !== false;
  // Device timezone from the client (validated in the tool layer
  // before any use). Lets a bare "what time is it?" answer in the
  // user's own zone instead of asking for a city.
  const clientTimeZone =
    typeof body.clientTimeZone === "string" && body.clientTimeZone.trim().length <= 64
      ? body.clientTimeZone.trim()
      : undefined;
  const rawPreviewSelection = body.previewSelection;
  const previewSelection = rawPreviewSelection && typeof rawPreviewSelection === "object"
    ? rawPreviewSelection as { label?: unknown; selector?: unknown; tagName?: unknown }
    : null;
  const selectedPreviewLabel = typeof previewSelection?.label === "string" ? previewSelection.label.slice(0, 80) : null;
  const selectedPreviewSelector = typeof previewSelection?.selector === "string" ? previewSelection.selector.slice(0, 240) : null;
  const selectedPreviewTag = typeof previewSelection?.tagName === "string" ? previewSelection.tagName.slice(0, 32) : null;

  // Image attachments on this send (uploaded URLs from the client's
  // attachment flow). The composer legally sends a photo with NO text,
  // so images are part of the message contract: they satisfy the
  // message requirement below and ride into the agent loop (see
  // buildV2Config's userImages). Keep only usable URL strings, capped
  // at the client's own attachment limit.
  const images: string[] = Array.isArray(body.images)
    ? body.images
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter((value) => value.length > 0)
        .slice(0, MAX_MESSAGE_IMAGES)
    : [];

  if (!message.trim() && images.length === 0) {
    return NextResponse.json({ error: "message is required" }, { status: 400 });
  }
  if (typeof clientRequestId !== "string" || !clientRequestId.trim()) {
    return NextResponse.json({ error: "clientRequestId is required" }, { status: 400 });
  }
  if (typeof expectedRevision !== "number" || expectedRevision < 1) {
    return NextResponse.json({ error: "expectedRevision is required" }, { status: 400 });
  }

  // 1. Load conversation (ownership-scoped)
  const { conversationId: convId } = await (routeCtx?.params ?? Promise.resolve({ conversationId: "" }));
  const conversation = await getConversation(convId, userId);
  if (!conversation) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  if (projectContextDecision && (!confirmedProjectId ||
    (projectContextDecision === "rebind" && explicitViewedProjectId &&
      confirmedProjectId !== explicitViewedProjectId) ||
    (projectContextDecision === "switch" && confirmedProjectId !== conversation.projectId))) {
    return NextResponse.json({
      error: "Project confirmation no longer matches",
      code: "PROJECT_CONFIRMATION_MISMATCH",
      detail: "No work was started. Confirm the exact project again before continuing.",
    }, { status: 409 });
  }

  // 2. Atomic revision check-and-increment via RPC (prevents concurrent writes)
  const admin = getSupabaseAdmin();
  if (!admin) {
    return NextResponse.json({ error: "Database unavailable" }, { status: 503 });
  }

  const { data: newRevision, error: rpcError } = await admin
    .rpc("try_increment_conversation_revision", {
      p_conversation_id: conversation.id,
      p_owner_id: userId,
      p_expected_revision: expectedRevision,
    });

  if (rpcError || newRevision === null) {
    return NextResponse.json(
      { error: "Stale revision", detail: `Expected revision ${expectedRevision}, got ${conversation.revision}` },
      { status: 409 },
    );
  }

  // 3. Resolve agent — either builtin slug or marketplace instance
  let agentSlug: AgentSlug = conversation.activeAgentSlug;
  let runtimeAgent: RuntimeAgent | null = null;

  if (agentInstanceId && clerkId) {
    // Marketplace agent instance — resolve via the runtime resolver
    const selection = parseAgentSelection(agentInstanceId);
    if (selection) {
      const result = await resolveRuntimeAgent({ clerkId, selection });
      if (!result.ok || !result.agent) {
        return NextResponse.json(
          { error: result.error || "Agent access denied" },
          { status: result.status || 403 },
        );
      }
      runtimeAgent = result.agent;
      // Use the agent template slug for memory/capability routing
      agentSlug = (result.agent.templateSlug && isValidAgentSlug(result.agent.templateSlug)
        ? result.agent.templateSlug
        : "litt") as AgentSlug;
    }
  } else {
    // Builtin agent
    if (requestedAgentSlug && isValidAgentSlug(String(requestedAgentSlug))) {
      agentSlug = requestedAgentSlug as AgentSlug;
    }
    const agent = resolveAgent(agentSlug);
    if (!agent) {
      return NextResponse.json({ error: "Unsupported agent" }, { status: 400 });
    }
  }

  // 4. Insert user message (idempotent)
  const { message: userMessage, duplicate, error: insertError } = await insertMessage({
    conversationId: conversation.id,
    ownerId: userId,
    projectId: conversation.projectId,
    role: "user",
    content: message,
    status: "completed",
    clientRequestId,
  });

  if (!userMessage) {
    // Rollback the revision increment so the conversation isn't bricked
    // (every retry would otherwise get a 409 "Stale revision").
    await updateConversationFields(
      admin,
      conversation.id,
      userId,
      { revision: expectedRevision },
      { matchRevision: newRevision },
    );
    return NextResponse.json(
      { error: "Failed to insert message", detail: insertError || undefined },
      { status: 500 },
    );
  }

  // If duplicate request, return the existing message + any assistant response
  if (duplicate) {
    studioLog("message:duplicate", {
      conversationId: conversation.id,
      userId,
      clientRequestId,
    });

    // Look up the assistant message that was generated for this user message
    const allMsgs = await listMessages(conversation.id, userId);
    const assistantMsg = allMsgs.find(
      (m) => m.parentMessageId === userMessage.id && m.role === "assistant",
    );

    if (assistantMsg || !projectContextDecision) {
      return NextResponse.json({
        userMessage,
        assistantMessage: assistantMsg ?? undefined,
        duplicate: true,
        revision: conversation.revision,
      });
    }

    // Confirmed project-context resubmit: the original send was stopped
    // at the step-5 project guard (409) BEFORE any assistant run existed,
    // and the user has now explicitly confirmed how to proceed. Fall
    // through and execute against the already-persisted user message
    // instead of returning a duplicate that never runs.
    studioLog("message:duplicate_confirmed_resubmit", {
      conversationId: conversation.id,
      userId,
      clientRequestId,
    });
  }

  // Remembered-context write (landing-restore fix, 2026-12-19): the
  // send is accepted and persisted, so this conversation is now the
  // user's most recent work. Record it BEFORE the fast path and the
  // execution gates below — a project question, a chat reply, and
  // even a build ask the gate later refuses are all work in THIS
  // conversation, and a plain landing must restore the pair the user
  // was actually in, not the pair from their last successful build.
  // Unbound conversations (no project) leave the record untouched:
  // restore is project context, and a project-less chat must not
  // clobber it. A confirmed resubmit falls through with duplicate
  // set; its original send already recorded the pair.
  if (!duplicate && conversation.projectId) {
    await recordLastActiveContext(userId, conversation.projectId, conversation.id);
  }

  // FAST DETERMINISTIC PATH (Larry 2026-12-13 smart-test failures):
  // incomplete asks clarify instantly, local/search asks run real web
  // search, project questions answer from files — all BEFORE heavy
  // context building that made these think for minutes.
  if (images.length === 0 && !duplicate) {
    const isProjectQuestion = Boolean(conversation.projectId) &&
      /\b(what|which|where|how many|list|show me)\b/i.test(message) &&
      /\b(project|site|page|file|files|title|hero|section|price|prices|service|services)\b/i.test(message) &&
      !/\b(change|edit|fix|make|build|add|remove|update|tweak)\b/i.test(message) &&
      !planningEstimateAnswer(message);
    const incompleteGeneral = /\b(change|make|turn|set|update|edit)\b[^.?!]*\b(to|into|for|with)\s*$/i.test(message.trim()) ||
      /^can you (change|make|update|edit)( the| my)? (homepage|site|page)?\s*$/i.test(message.trim());
    const editMatch = message.match(/(?:change|replace|rename|swap)\s+(?:both\s+)?['"]([^'"]{2,80})['"](?:\s+buttons?|\s+links?|\s+text)?\s+(?:to|with)\s+['"]([^'"]{2,80})['"]/i);
    let fastText: string | null = null;
    let fastFailed = false;
    // Fast-path cancellation (voice round-3 review, PR #1363): every
    // fast-path branch that does async work registers an execution
    // exactly like the main stream, so an explicit Stop reaches it
    // through the cancel endpoint instead of aborting only the
    // client's fetch while the work runs on and persists as
    // "completed". The deterministic branches (capability answer,
    // incomplete-ask clarifications) settle synchronously and have
    // nothing to cancel. The edit-match branch writes a file, so its
    // semantics differ from the read-only branches: a Stop before the
    // write is called prevents the edit and settles cancelled, while
    // a Stop after the write has landed settles completed truthfully
    // (fastEditApplied below) — never cancelled over an applied edit,
    // never completed over a prevented one. Only one branch runs per
    // send, so one registration slot serves them all.
    let fastCancelled = false;
    let fastEditApplied = false;
    let fastAbort: AbortController | null = null;
    let fastExecutionKey: string | null = null;
    const beginFastExecution = () => {
      fastAbort = new AbortController();
      // No assistant row exists yet (the reply is inserted at
      // settlement below), so the registration key is synthetic and
      // request-scoped; unregister matches on it exactly, and the
      // shutdown writeback against it simply matches no row — the
      // branch settles its own cancelled row on abort. A Stop that
      // raced the branch's start was recorded as a pending stamp and
      // is consumed here, aborting the controller before any work.
      fastExecutionKey = registerExecution({
        conversationId: conversation.id,
        userId,
        clientRequestId,
        assistantMessageId: `fast-lane:${clientRequestId}`,
        controller: fastAbort,
      }).key;
      return fastAbort;
    };
    const fastAborted = () => fastAbort?.signal.aborted === true;
    const throwIfFastAborted = () => {
      if (fastAborted()) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }
    };
    // For layers that accept no signal (the tool executor, the
    // workspace transport): race the in-flight call against the
    // execution signal and discard its late result on Stop — the
    // same discard these branches' existing timeout races already
    // perform. The underlying call may run to its own timeout; its
    // result can no longer settle the turn.
    const raceFastAbort = <T,>(work: Promise<T>): Promise<T> => {
      const signal = fastAbort?.signal;
      if (!signal) return work;
      if (signal.aborted) {
        return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
      }
      return Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new DOMException("The operation was aborted.", "AbortError")),
            { once: true },
          );
        }),
      ]);
    };
    // Bounded variant for layers with no timeout of their own
    // (workspace transport reads): a hung read settles the turn
    // itself at the bound instead of sitting in Thinking until
    // Larry presses Stop (2026-12-23). The late result is
    // discarded, exactly as on Stop.
    const raceFastBounded = <T,>(work: Promise<T>, boundMs: number): Promise<T> =>
      raceFastAbort(
        Promise.race([
          work,
          new Promise<never>((_resolve, reject) => {
            const timer = setTimeout(
              () => reject(silenceTimeoutError(boundMs)),
              boundMs,
            );
            (timer as { unref?: () => void }).unref?.();
          }),
        ]),
      );
    const isFastBoundTimeout = (err: unknown): boolean =>
      err instanceof Error && /silence_timeout/.test(err.message);
    const releaseFastExecution = () => {
      if (fastExecutionKey) {
        unregisterExecution(conversation.id, fastExecutionKey);
        fastExecutionKey = null;
      }
    };
    let fastSources: ReturnType<typeof sourcesFromToolResult> = [];
    // Simple chat fast lane (Larry 2026-12-15): a greeting / bare status
    // check answers through the FREE fast chain on a compact prompt —
    // no heavy context, no history, no tools, no paid lane even for the
    // OWNER. An explicit local/BYOK/provider/model pin is the user's
    // choice and keeps the normal path.
    const simpleChatEligible = isSimpleChatEligible(message, body);
    const planningAnswer = planningEstimateAnswer(message);
    if (planningAnswer) {
      fastText = planningAnswer;
    } else if (isCapabilityQuestion(message)) {
      // Identity answer (Larry, 2026-12-18): deterministic and LiTT-
      // specific — Studio, Board, Brain, AI building. The model's own
      // attempt at this read like a generic chatbot's capability list.
      fastText = littCapabilityAnswer();
    } else if (simpleChatEligible) {
      let collected = "";
      const laneAbort = beginFastExecution();
      // Silence bound (Larry, 2026-12-23): the provider timeout is
      // per attempt (12s × retries × failover chain), so a hanging
      // lane could sit in Thinking for over a minute with nothing
      // shown. The lane settles ITSELF at the bound — failed, with
      // the honest could-not-get-an-answer line — instead of
      // waiting for Larry to press Stop.
      const laneDeadline = setTimeout(
        () => laneAbort.abort(silenceTimeoutError(FAST_LANE_TIMEOUT_MS)),
        FAST_LANE_TIMEOUT_MS,
      );
      (laneDeadline as { unref?: () => void }).unref?.();
      try {
        // Casual turns carry the same verified facts as build turns
        // (Larry, 2026-12-18): who is speaking (resolved above) and
        // the project this conversation is attached to. The project is
        // the conversation's own bound project, resolved server-side
        // through the user-scoped resolver — never a guess, and
        // nothing is injected when no project is bound. This reads
        // only; it changes no binding and runs nothing.
        let fastProjectName: string | null = null;
        if (conversation.projectId) {
          const boundProject = await resolveProject(userId, conversation.projectId).catch(() => null);
          fastProjectName = boundProject?.projectName ?? null;
        }
        const fastContextBlock = buildFastLaneContextBlock(identity, fastProjectName);
        // A Stop that raced the lane's start was recorded as a pending
        // stamp and consumed at registration, aborting this controller
        // before the provider call — honor it without calling the
        // provider at all.
        throwIfFastAborted();
        const r = await streamText(
          simpleChatPrompt(message, fastContextBlock),
          (chunk) => { collected += chunk; },
          {
            task: "chat",
            category: "free",
            preferFree: true,
            maxTokens: 256,
            timeoutMs: 12_000,
            // The execution signal, same as the main stream: Stop
            // aborts the in-flight provider request and the chain
            // rejects without failing over (an explicit stop is not a
            // provider failure).
            signal: laneAbort.signal,
            // One backoff retry per free lane on 429/transient failure
            // before failing over Groq → Gemini → OpenRouter free.
            providerRetries: 1,
            providerRetryDelayMs: 750,
            allowLittPaidProviders: false,
            metering: {
              clerkId: clerkId ?? undefined,
              projectId: conversation.projectId ?? undefined,
              feature: "studio-simple-chat",
            },
            evalMetadata: {
              agentSlug,
              agentMode: "simple-chat",
              conversationId: conversation.id,
              userId,
              projectId: conversation.projectId ?? undefined,
            },
          },
        );
        fastText = collected.trim() || null;
        if (!fastText) throw new Error("Free chat lane returned an empty reply.");
        throwIfFastAborted();
        studioLog("message:simple_chat", {
          conversationId: conversation.id,
          userId,
          provider: r.provider,
          latencyMs: r.latencyMs,
        });
      } catch (err) {
        if (laneAbort.signal.aborted && isTimeoutAbort(laneAbort.signal)) {
          // Self-settled timeout — failed, never "Cancelled." (that
          // word is reserved for Larry's own Stop).
          fastFailed = true;
          fastText = timeoutSettlementContent(collected);
          studioLog("message:simple_chat_timed_out", {
            conversationId: conversation.id,
            userId,
            clientRequestId,
            ...describeExecutionAbort(laneAbort.signal),
          });
        } else if (laneAbort.signal.aborted) {
          fastCancelled = true;
          fastText = collected.trim() || "Cancelled.";
          studioLog("message:simple_chat_cancelled", {
            conversationId: conversation.id,
            userId,
            clientRequestId,
          });
        } else {
        fastFailed = true;
        fastText = namedFreeLaneFailure(err);
        studioLog("message:simple_chat_failed", {
          conversationId: conversation.id,
          userId,
          // Every lane named with its status — never just the last error.
          errorClass: err instanceof Error ? err.message.slice(0, 600) : "unknown",
          laneFailures: (err as { failures?: unknown })?.failures ?? null,
        });
        }
      } finally {
        clearTimeout(laneDeadline);
      }
    } else if (detectIncompleteSearchAsk(message)) {
      fastText = incompleteSearchClarification(message);
    } else if (incompleteGeneral) {
      fastText = "Sure — change it to what? Tell me the new text, color, or section and I will edit it directly.";
    } else if (editMatch && conversation.projectId) {
      // Same registration as the read-only branches — a pending Stop
      // stamp is consumed here, before any transport work — but the
      // write is the point of no return. Connect/read race the
      // execution signal like the project-question branch, and an
      // abort-check sits immediately before writeFile: a Stop that
      // landed before the write is called prevents the edit entirely.
      // The write itself is NOT raced: once called it runs to its own
      // outcome, and if it resolves the edit has landed, so a Stop
      // arriving during or after it settles completed truthfully via
      // fastEditApplied at settlement below.
      const editAbort = beginFastExecution();
      try {
        throwIfFastAborted();
        const transport = await raceFastAbort(Promise.race([createWorkspaceTransport(conversation.projectId, userId), new Promise<null>((r) => setTimeout(() => r(null), 10000))]));
        if (transport) {
          const index = await raceFastBounded(transport.readFile("index.html"), 15_000);
          throwIfFastAborted();
          const cleaned = index.content.replace(/<img[^>]+placeholder\.svg[^>]*>/gi, "");
          const count = cleaned.split(editMatch[1]).length - 1;
          if (count > 0) {
            throwIfFastAborted();
            await transport.writeFile("index.html", cleaned.split(editMatch[1]).join(editMatch[2]));
            fastEditApplied = true;
            fastText = `Done — changed ${count} place(s) from "${editMatch[1]}" to "${editMatch[2]}" in index.html. Preview refreshed; not published.`;
          } else fastText = `I checked index.html and did not find "${editMatch[1]}", so I changed nothing. Tell me the exact current text and I will swap it.`;
        }
      } catch (err) {
        if (isFastBoundTimeout(err) && !fastEditApplied) {
          fastFailed = true;
          fastText = timeoutSettlementContent("");
          studioLog("message:edit_match_timed_out", {
            conversationId: conversation.id,
            userId,
            clientRequestId,
          });
        } else if (editAbort.signal.aborted && !fastEditApplied) {
          fastCancelled = true;
          fastText = "Cancelled.";
          studioLog("message:edit_match_cancelled", {
            conversationId: conversation.id,
            userId,
            clientRequestId,
          });
        } else if (!fastEditApplied) {
          // Existing behavior: a transport failure with no Stop
          // pressed falls through to the main execution.
          fastText = null;
        }
      }
    } else if (webBrowsingEnabled && (detectExplicitWebSearchIntent(message) || detectWebSearchIntent(message) || isStoreHoursFollowUpCandidate(message))) {
      // Same cancellation wiring as the greeting lane. The tool layer
      // accepts no signal, so Stop discards the in-flight search at
      // this race — the discard the 25s timeout already performs.
      const searchAbort = beginFastExecution();
      try {
        throwIfFastAborted();
        // Follow-ups ("Is it open tomorrow?") need the active
        // conversation's history to resolve the referent — empty
        // history lost it (PR #1378 review).
        // Race the history read against Stop and a bound: a stalled
        // read must not leave the turn waiting or start a search
        // after Stop (PR #1378 review). On bound expiry proceed with
        // no history rather than hanging.
        const historyRows = await raceFastAbort(Promise.race([
          listMessages(conversation.id, userId),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 10000)),
        ]));
        throwIfFastAborted();
        const fastHistory = (historyRows ?? [])
          .filter((m) => m.id !== userMessage.id && m.status === "completed" && (m.role === "user" || m.role === "assistant"))
          .slice(-12)
          .map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));
        // Bare place / correction candidates only belong to store
        // hours when a clarification is actually pending; otherwise
        // they may answer a weather/time ask and must fall through.
        const candidateOnly = isStoreHoursFollowUpCandidate(message) && !detectExplicitWebSearchIntent(message) && !detectWebSearchIntent(message);
        if (candidateOnly && !resolveStoreHoursTurn(message, fastHistory)) {
          fastText = null;
        } else {
        const searched = await raceFastAbort(Promise.race([
          detectAndExecuteTool(userId, message, { headers: req.headers, history: fastHistory, webBrowsingEnabled, clientTimeZone }),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 25000)),
        ]));
        throwIfFastAborted();
        fastText = searched?.executed ? searched.text : "I searched but it timed out. Try again with the town or ZIP and I will pull real sources.";
        if (searched) fastSources = sourcesFromToolResult(searched);
        }
      } catch (err) {
        if (searchAbort.signal.aborted) {
          fastCancelled = true;
          fastText = "Cancelled.";
          studioLog("message:web_search_cancelled", {
            conversationId: conversation.id,
            userId,
            clientRequestId,
          });
        } else {
          // Preserve this branch's existing failure behavior exactly:
          // a tool error propagates. Release the registration first
          // so no stale execution outlives the request.
          releaseFastExecution();
          throw err;
        }
      }
    } else if (isProjectQuestion && conversation.projectId) {
      // Same cancellation wiring as the greeting lane. The transport
      // accepts no signal, so each read races the execution signal
      // and a late result is discarded; the branch is read-only, so
      // discarding is the whole semantics.
      const projectAbort = beginFastExecution();
      try {
        throwIfFastAborted();
        const transport = await raceFastAbort(Promise.race([
          createWorkspaceTransport(conversation.projectId, userId),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 10000)),
        ]));
        if (transport) {
          const listing = await raceFastBounded(transport.listFiles("."), 15_000);
          const names = listing.entries.map((e) => e.name);
          let detail = "";
          if (names.includes("index.html")) {
            const index = await raceFastBounded(transport.readFile("index.html"), 15_000);
            const title = index.content.match(/<title>([^<]+)<\/title>/i)?.[1]?.trim() ?? "";
            const text = index.content.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
            const prices = [...text.matchAll(/([A-Z][A-Za-z&' ]{3,40}?)\s+(?:from\s+)?\$(\d+)/g)].slice(0, 8).map((m) => `${m[1].trim()} $${m[2]}`);
            detail = `${title ? ` Page title: "${title}".` : ""}${prices.length ? ` Services/prices on the page: ${[...new Set(prices)].join("; ")}.` : ""}`;
          }
          // Identity first (answer fix, 2026-12-19): this branch is
          // the deterministic answer for project questions, and for
          // "What is this project?" it used to reply with ONLY the
          // file inventory — the resolved project's name/description
          // (which buildProjectContextBlock already carries for the
          // model path) never reached it. Lead with the identity the
          // resolver has on record and demote the file list to
          // supporting detail. A project shape with no resolved name
          // keeps the exact previous wording — never invent a
          // description the resolver does not have.
          const identityProject = await raceFastAbort(
            Promise.race([
              resolveProject(userId, conversation.projectId).catch(() => null),
              new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000)),
            ]),
          );
          const identityName = identityProject?.projectName?.trim() ?? "";
          const identityDescription = (identityProject?.projectDescription ?? "").trim().replace(/\.$/, "");
          const filesSentence = `From your project files: ${names.length} item(s) (${names.slice(0, 12).join(", ")}).`;
          throwIfFastAborted();
          fastText = identityName
            ? `This project is "${identityName}"${identityDescription ? ` — ${identityDescription}` : ""}. ${filesSentence}${detail}`
            : `${filesSentence}${detail}`;
        }
      } catch (err) {
        if (isFastBoundTimeout(err)) {
          fastFailed = true;
          fastText = timeoutSettlementContent("");
          studioLog("message:project_question_timed_out", {
            conversationId: conversation.id,
            userId,
            clientRequestId,
          });
        } else if (projectAbort.signal.aborted) {
          fastCancelled = true;
          fastText = "Cancelled.";
          studioLog("message:project_question_cancelled", {
            conversationId: conversation.id,
            userId,
            clientRequestId,
          });
        } else {
          // Existing behavior: a read failure falls through to the
          // main execution, which can answer from full context.
          fastText = null;
        }
      }
    }
    // A Stop that landed while a branch produced no reply (transport
    // timeout, read failure) must still settle cancelled here — the
    // pending stamp was consumed by the branch's registration, so
    // falling through would start the main execution after an
    // explicit Stop with nothing left to cancel it.
    if (!fastText && fastAborted() && !isTimeoutAbort((fastAbort as AbortController | null)?.signal)) {
      fastCancelled = true;
      fastText = "Cancelled.";
    }
    if (fastText) {
      // Final aborted check before persisting: a Stop that landed
      // after the provider answered still settles cancelled — unless
      // the edit-match write already landed, in which case completed
      // is the truthful settlement and the "Done" reply stands.
      if (fastAborted() && !fastEditApplied && !isTimeoutAbort((fastAbort as AbortController | null)?.signal)) fastCancelled = true;
      const insertedStatus = fastCancelled ? "cancelled" : fastFailed ? "failed" : "completed";
      let fastAssistant: Awaited<ReturnType<typeof insertMessage>>["message"] = null;
      try {
        ({ message: fastAssistant } = await insertMessage({
          conversationId: conversation.id, ownerId: userId, projectId: conversation.projectId,
          role: "assistant", agentSlug, agentInstanceId: runtimeAgent?.agentInstanceId || null,
          content: fastText, status: insertedStatus, parentMessageId: userMessage.id,
          ...(fastSources.length > 0 ? { sources: fastSources } : {}),
        }));
      } catch {
        // A thrown insert is the same settlement fact as a null row:
        // no persisted reply. The recheck below still decides, and
        // the registration is still released — never leaked.
        fastAssistant = null;
      }
      // Post-insert recheck (PR #1363 P2): the registration stays
      // live across the insert await, so a Stop pressed during it is
      // accepted against this execution — the pre-insert
      // fastCancelled above is stale by the time the insert resolves.
      // Recheck the aborted state BEFORE releasing the registration
      // and before any fallthrough decision: an aborted execution
      // settles cancelled here regardless of the pre-insert value
      // and regardless of whether the insert returned a row, and
      // never falls through into the main execution. The landed-edit
      // exemption survives the recheck exactly as it survives the
      // pre-insert check. From here to the response there is no
      // await on the completed path, so no Stop can land between
      // this recheck and the return; on the cancelled path the only
      // await is the status correction, after the decision is made.
      if (fastAborted() && !fastEditApplied && !isTimeoutAbort((fastAbort as AbortController | null)?.signal)) fastCancelled = true;
      const fastStatus = fastCancelled ? "cancelled" : fastFailed ? "failed" : "completed";
      if (fastAssistant && fastStatus !== insertedStatus) {
        // The row landed with the pre-insert status; correct history
        // to the settlement the response is about to carry. A failed
        // correction never resurrects the fallthrough — the response
        // still settles cancelled.
        const corrected = await updateMessageStatus(fastAssistant.id, userId, fastStatus)
          .catch(() => false);
        if (!corrected) {
          studioLog("message:fast_settlement_status_correction_failed", {
            conversationId: conversation.id,
            userId,
            clientRequestId,
            status: fastStatus,
            errorClass: `inserted_status:${insertedStatus}`,
          });
        }
      }
      releaseFastExecution();
      if (fastAssistant) {
        const enc = new TextEncoder();
        const evt = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);
        const fastStream = new ReadableStream({ start(controller) {
          if (!fastCancelled) controller.enqueue(evt({ type: "text", text: fastText }));
          controller.enqueue(evt({ type: "done", userMessage, assistantMessage: { ...fastAssistant, content: fastText, status: fastStatus, ...(fastSources.length ? { sources: fastSources } : {}) }, revision: newRevision, turnKind: "tool_answer" }));
          controller.enqueue(enc.encode("data: [DONE]\n\n"));
          controller.close();
        }});
        return new Response(fastStream, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" } });
      }
      if (fastCancelled) {
        // The cancelled row could not be inserted — still never fall
        // through into the main execution after an explicit Stop.
        const enc = new TextEncoder();
        const evt = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);
        const cancelledStream = new ReadableStream({ start(controller) {
          controller.enqueue(evt({ type: "cancelled", reason: "Cancelled by user" }));
          controller.enqueue(enc.encode("data: [DONE]\n\n"));
          controller.close();
        }});
        return new Response(cancelledStream, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" } });
      }
      if (fastAborted() && fastEditApplied) {
        // The edit landed and the reply row could not be inserted,
        // and the user pressed Stop during that insert: completed is
        // still the truthful settlement, and falling through would
        // start a second execution after an explicit Stop over work
        // already done. Answer with the same done shape, carrying a
        // synthetic message identity (the registration key) since no
        // row exists — history simply has no assistant row for this
        // turn, exactly as in the cancelled-null case above.
        const enc = new TextEncoder();
        const evt = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);
        const now = new Date().toISOString();
        const landedStream = new ReadableStream({ start(controller) {
          controller.enqueue(evt({ type: "text", text: fastText }));
          controller.enqueue(evt({
            type: "done",
            userMessage,
            assistantMessage: {
              id: `fast-lane:${clientRequestId}`,
              conversationId: conversation.id,
              ownerId: userId,
              projectId: conversation.projectId,
              role: "assistant",
              agentSlug,
              agentMode: null,
              agentInstanceId: runtimeAgent?.agentInstanceId || null,
              content: fastText,
              status: "completed",
              parentMessageId: userMessage.id,
              regenerationOfMessageId: null,
              clientRequestId: null,
              createdAt: now,
              updatedAt: now,
            },
            revision: newRevision,
            turnKind: "tool_answer",
          }));
          controller.enqueue(enc.encode("data: [DONE]\n\n"));
          controller.close();
        }});
        return new Response(landedStream, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" } });
      }
    }
    releaseFastExecution();
  }

  // 5. Resolve the project this RUN operates in — one identity for the
  // whole request. `effectiveProjectId` feeds EVERYTHING below: the
  // canonical runtime context, workspace transport creation, the agent
  // loops, memory scoping, and run persistence.
  //
  // (Defect fixed here: the context was built from the resolved project
  // while transport/execution kept reading the conversation's raw stored
  // projectId. When the two diverged — a Global LiTT conversation with no
  // stored binding, resolved via the fallbacks below — the model was told
  // a verified workspace existed while every workspace tool failed with
  // "This tool requires an active project workspace".)
  //
  // STOP-AND-ASK (Larry's ruling, 2026-11-12): a conversation's project
  // binding is NEVER changed silently. Resolution may DISCOVER that the
  // run would operate in a different project than the stored binding —
  // the viewed project differs from the chat's, a stale binding no
  // longer resolves, an unbound chat would take its first bind — but it
  // must not persist that change or execute against it. The send stops
  // with a structured 409 naming BOTH projects, and only an explicit
  // user confirmation (`projectContextDecision`, parsed above) lets the
  // resubmitted send proceed:
  //   "switch" — run in the conversation's own project (no rebind).
  //   "rebind" — move the chat to the viewed/resolved project, persist
  //              the new binding, and run there.
  //
  // Resolution priority (unchanged):
  //   1. The conversation's own bound project (ownership-verified by
  //      buildStudioContext → resolveProject, which is user-scoped).
  //   2. The project the user is viewing (client-supplied, verified the
  //      same way). If it does NOT resolve for this user, refuse with
  //      the specific reason — never silently substitute a different
  //      project the user isn't looking at.
  //   3. The user's current project (resolveCurrentProject).
  const boundProjectId = conversation.projectId;
  // A photo alone, or a question about it, never supplies authority to
  // choose a recent project or start workspace tools.
  const visionConversation = images.length > 0 &&
    (!message.trim() || !classifyIntent(message, { hasProject: Boolean(boundProjectId || clientProjectId) }).requiresExecution);
  let ctx = boundProjectId
    ? await buildStudioContext(userId, conversation.id, boundProjectId, agentSlug)
    : null;
  let effectiveProjectId: string | null = ctx ? boundProjectId : null;
  if (projectContextDecision === "switch" && !ctx) {
    return NextResponse.json({
      error: "Project not available",
      code: "PROJECT_NOT_AVAILABLE",
      detail: "The conversation's confirmed project is no longer available. No work was started.",
    }, { status: 409 });
  }

  // The viewed project resolves independently so a stop-and-ask refusal
  // can name BOTH projects, and a confirmed "rebind" has a verified
  // target. (Skipped when it equals the binding — priority 1 already
  // resolved that project.)
  let viewedCtx: Awaited<ReturnType<typeof buildStudioContext>> = null;
  if (clientProjectId && clientProjectId !== boundProjectId) {
    viewedCtx = await buildStudioContext(userId, conversation.id, clientProjectId, agentSlug);
  }

  const projectRef = (id: string | null, name: string | null) =>
    id ? { id, name } : null;

  if (ctx) {
    // Priority 1: the chat's own project resolved. It stays the run's
    // home unless the user — told about the mismatch — explicitly chose
    // to move the chat to the project they're viewing.
    if (clientProjectId && clientProjectId !== boundProjectId) {
      if (projectContextDecision === "rebind" && viewedCtx) {
        // Confirmed: move the chat to the viewed project and run there.
        // The new binding is persisted below — with consent, this once.
        ctx = viewedCtx;
        effectiveProjectId = clientProjectId;
      } else if (projectContextDecision !== "switch") {
        // Executing in project A while the user watches project B is
        // how writes land in the wrong workspace (#551). Stop and ask,
        // naming both projects; change nothing.
        const viewedName = viewedCtx?.projectName ?? null;
        return NextResponse.json(
          {
            error: "Project mismatch",
            code: "PROJECT_MISMATCH",
            detail:
              `You're viewing "${viewedName ?? "another project"}", but this chat belongs to "${ctx.projectName}". ` +
              `Switch to "${ctx.projectName}" to run it there, or move this chat to "${viewedName ?? "the project you're viewing"}" — nothing ran anywhere yet.`,
            conversationProject: projectRef(boundProjectId, ctx.projectName),
            viewedProject: projectRef(clientProjectId, viewedName),
          },
          { status: 409 },
        );
      }
      // decision === "switch": confirmed — run in the chat's own
      // project; the client moves its view. No rebind, nothing persisted.
    }
  } else if (clientProjectId) {
    // The binding is stale (no longer resolves) or the chat is unbound,
    // and the user is viewing a project.
    if (!viewedCtx) {
      // An explicit unavailable target is not permission to fall back to
      // a different recent workspace, including during a stale rebind.
      return NextResponse.json(
        {
          error: "Project not available",
          code: "PROJECT_NOT_AVAILABLE",
          detail: "The project you're viewing couldn't be verified for your account, so nothing ran.",
        },
        { status: 409 },
      );
    } else if (projectContextDecision === "rebind") {
      // Confirmed: bind (or re-bind) the chat to the viewed project.
      ctx = viewedCtx;
      effectiveProjectId = clientProjectId;
    } else {
      // Running in the viewed project would CHANGE this chat's binding
      // (first bind of an unbound chat, or repair of a stale one).
      // Stop and ask — never bind silently.
      return NextResponse.json(
        {
          error: "Project confirmation needed",
          code: "PROJECT_CONTEXT_CONFIRM",
          detail: boundProjectId
            ? `This chat's saved project couldn't be verified, so nothing ran. Tie this chat to "${viewedCtx.projectName}" — the project you're viewing — and continue?`
            : `This chat isn't tied to a project yet, so nothing ran. Tie it to "${viewedCtx.projectName}" — the project you're viewing — and continue?`,
          conversationProject: projectRef(boundProjectId, null),
          viewedProject: projectRef(clientProjectId, viewedCtx.projectName),
          targetProject: projectRef(clientProjectId, viewedCtx.projectName),
        },
        { status: 409 },
      );
    }
  }

  if (!ctx) {
    // No viewed-project resolution: the user's current project is the
    // only remaining candidate. Binding the chat to it is a binding
    // change whenever it differs from the stored binding — the same
    // stop-and-ask rule applies.
    const activeProject = await resolveCurrentProject({ userId });
    if (activeProject && activeProject.projectId !== boundProjectId) {
      const activeCtx = await buildStudioContext(userId, conversation.id, activeProject.projectId, agentSlug);
      if (activeCtx) {
        return NextResponse.json(
          {
            error: "Project confirmation needed",
            code: "PROJECT_CONTEXT_CONFIRM",
            detail:
              `This chat isn't tied to "${activeCtx.projectName}" yet, so nothing ran. ` +
              `Tie it to "${activeCtx.projectName}" — your most recent project — and continue?`,
            conversationProject: projectRef(boundProjectId, null),
            viewedProject: projectRef(clientProjectId ?? null, viewedCtx?.projectName ?? null),
            targetProject: projectRef(activeProject.projectId, activeCtx.projectName),
          },
          { status: 409 },
        );
      }
    }
  }

  let createdProjectNote: string | null = null;
  if (!ctx) {
    // Chat is the front door (Larry, 2026-12-10/11): an unbound chat
    // with NO viewed/current project must not dead-end an edit/build
    // request at 404 or dodge it in a text-only lane. The request
    // itself authorizes creating its target; state that target in the
    // run context. A stale bound project is different — never silently
    // replace it, so this only fires when there is no binding at all.
    const frontDoorExecution =
      !boundProjectId &&
      !clientProjectId &&
      !visionConversation &&
      (classifyIntent(message, { hasProject: false }).requiresExecution ||
        detectClearEditIntent(message) !== null);
    if (!frontDoorExecution) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const { createBlankProject } = await import("@/lib/projects/project-repository");
    const created = await Promise.resolve()
      .then(() =>
        createBlankProject({
          userId,
          name: "LiTT Chat",
          templateId: "blank-static",
          accessMode: "private",
          idempotencyKey: `chat-create:${clientRequestId}`,
        }),
      )
      .catch(() => null);
    const createdCtx = created
      ? await buildStudioContext(userId, conversation.id, created.id, agentSlug)
      : null;
    if (!created || !createdCtx) {
      return NextResponse.json(
        {
          error: "Project could not be opened",
          code: "PROJECT_NOT_AVAILABLE",
          detail: "LiTT could not create and verify a project for this chat, so nothing ran and no credits were charged.",
        },
        { status: 409 },
      );
    }
    ctx = createdCtx;
    effectiveProjectId = created.id;
    createdProjectNote =
      `TARGET PROJECT: this run operates in "${createdCtx.projectName}" — a project created for this chat because the edit/build request arrived with no project selected; this chat has been tied to it. ` +
      `State this target by name in your first reply, before any tool call. Do NOT work in any other project.`;
    studioLog("message:front_door_project_created", {
      conversationId: conversation.id,
      userId,
      projectId: created.id,
    });
  }

  // 5.1 NEW-PROJECT GUARD (incident 2026-12-05, ~18:19 and ~18:23 ET):
  // a tester asked LiTT, inside the "Benchmark Roofing Test Dec 5"
  // chat, to create a NEW project for a disposable build. Nothing in
  // this route classified the request and the Studio loop has no
  // create_project tool, so the model — handed the bound project's
  // workspace — proposed build actions against Benchmark, and only the
  // human denying both approval cards prevented writes in the wrong
  // project. Larry's standing rule: a request to create a project
  // creates and targets the NEW project; chat never builds in whatever
  // project happens to be open instead.
  //
  // The decision is deterministic (new-project-guard.ts, reusing the
  // intent router's own gates):
  //   "create" (the request names the project) — create it here, move
  //     the chat to it via the same persist path a confirmed rebind
  //     uses below, and run there. The user's own create request is
  //     the authorization; the move is not silent — the run's context
  //     and first reply name the new project (createdProjectNote) and
  //     every approval card carries its name (approval-target.ts).
  //   "ask" (no usable name) — stop with a 409 naming the project this
  //     chat IS tied to, so the user can see exactly where the work
  //     would have landed. Nothing runs anywhere.
  // A send carrying an explicit projectContextDecision is the user's
  // own project decision for this turn — the guard never overrides it.
  if (!projectContextDecision && !visionConversation) {
    const newProjectDecision = classifyStudioNewProjectRequest(message);
    if (newProjectDecision.kind === "ask") {
      return NextResponse.json(
        {
          error: "New project needs a name",
          code: "PROJECT_CREATE_NEEDS_NAME",
          detail:
            `You asked for a new project, but this chat is tied to "${ctx.projectName}", so nothing ran — ` +
            `building now would land in "${ctx.projectName}". ` +
            `Name the new project (for example: create a new project called "My New Site") and the work will happen there instead.`,
          conversationProject: projectRef(boundProjectId, ctx.projectName),
        },
        { status: 409 },
      );
    }
    if (newProjectDecision.kind === "create") {
      const { createBlankProject } = await import("@/lib/projects/project-repository");
      const created = await createBlankProject({
        userId,
        name: newProjectDecision.name,
        templateId: "blank-static",
        accessMode: "private",
        // One project per send: a client retry of this same send
        // returns the project it already created instead of minting a
        // duplicate (createBlankProject's idempotency contract).
        idempotencyKey: `chat-create:${clientRequestId}`,
      }).catch(() => null);
      const createdCtx = created
        ? await buildStudioContext(userId, conversation.id, created.id, agentSlug)
        : null;
      if (!created || !createdCtx) {
        // Fail closed: never fall back to building in the bound
        // project after a create request.
        return NextResponse.json(
          {
            error: "New project could not be opened",
            code: "PROJECT_NOT_AVAILABLE",
            detail: "The new project could not be created or verified for your account, so nothing ran anywhere.",
            conversationProject: projectRef(boundProjectId, ctx.projectName),
          },
          { status: 409 },
        );
      }
      ctx = createdCtx;
      effectiveProjectId = created.id;
      createdProjectNote =
        `TARGET PROJECT: this run operates in "${createdCtx.projectName}" — a NEW project created at the user's request on this turn; this chat has been moved to it. ` +
        `State this target by name in your first reply, before any tool call. Do NOT work in any other project.`;
      studioLog("message:new_project_created_for_turn", {
        conversationId: conversation.id,
        userId,
        projectId: created.id,
      });
    }
  }

  // Persist a binding change ONLY when the user authorized it — the
  // "rebind" branches above (an explicit confirmation) and the
  // new-project guard (the user's own create request, step 5.1) are
  // the sole paths that set an effectiveProjectId different from the
  // stored binding. The silent persist that used to live here is gone:
  // without an authorization, any would-be change already stopped at
  // a 409 above.
  if (effectiveProjectId && effectiveProjectId !== boundProjectId) {
    const rebound =
      (await updateConversationFields(admin, conversation.id, userId, {
        project_id: effectiveProjectId,
      })) ||
      // One immediate retry: a transient write failure must not
      // strand an authorized switch the user already confirmed.
      (await updateConversationFields(admin, conversation.id, userId, {
        project_id: effectiveProjectId,
      }));
    if (!rebound) {
      // Fail closed: running on the new project while the stored
      // binding still names the old one splits the conversation
      // across projects (messages rejected by the parent-owner
      // trigger, or worse, persisted against the wrong binding).
      // Nothing has run yet — stop plainly so the send can retry.
      studioLog("message:project_rebind_failed", {
        conversationId: conversation.id,
        userId,
        projectId: effectiveProjectId,
      });
      return NextResponse.json(
        {
          error: "Project switch could not be saved",
          code: "PROJECT_REBIND_FAILED",
          detail:
            "This chat could not be moved to the target project, so nothing ran. " +
            "Send the message again to retry the switch.",
          conversationProject: projectRef(boundProjectId, null),
        },
        { status: 409 },
      );
    }
  }

  // The ONE project identity for this run's execution (step 5). Every
  // consumer below — transport, agent loops, provisioning, memory,
  // persistence — uses this, never the conversation's raw stored binding.
  // Conversation and message rows require a verified backing project.
  // This identity scopes persistence; it does not imply workspace execution.
  if (!effectiveProjectId) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }
  const runProjectId: string = effectiveProjectId;

  // 5.5. Build canonical runtime context — the ONE authoritative source
  // of runtime state for LiTT. Merges server-side workspace verification
  // with client-side terminal PTY status. The LLM must never guess.
  const clientHint: ClientRuntimeHint = {
    terminalStatus: runtimeContext.terminalStatus,
    terminalSessionId: runtimeContext.terminalSessionId,
    terminalCwd: runtimeContext.terminalCwd,
    workspaceStatus: runtimeContext.workspaceStatus,
    voiceTransportConnected: runtimeContext.voiceTransportConnected,
    cameraActive: runtimeContext.cameraActive,
  };
  let canonicalCtx = await buildCanonicalRuntimeContext(
    userId,
    effectiveProjectId,
    clientHint,
    { executionMode },
  );
  let runtimeContextBlock = buildRuntimeContextBlock(canonicalCtx);

  // 6. Load prior completed messages from DB (excluding the just-inserted user message)
  const allMessages = await listMessages(conversation.id, userId);
  const priorMessages = allMessages.filter((m) => m.id !== userMessage.id);

  // 7. Build model history in chronological order.
  // V1 text-lane hygiene: this lane calls the model with NO tools
  // attached, so a pseudo tool call persisted by an earlier turn would
  // re-prime the model to emit envelope markup again mid-conversation.
  // Strip envelope markup from assistant turns before history reaches the
  // prompt (user turns and backtick-quoted examples are preserved). The
  // V2 native lane performs its own strip in buildAssistantToolCallMessage.
  const history = sanitizeTextLaneHistory(
    priorMessages
      .filter((m) => m.status === "completed" && (m.role === "user" || m.role === "assistant"))
      .slice(-HISTORY_LIMIT)
      .map((m) => ({
        role: m.role as "user" | "assistant",
        content: m.content,
      })),
  );

  // 7.5. Resolve ambiguous references in the user message using conversation history.
  // Expands "it", "that", "same thing", "why", etc. into self-contained messages.
  const turnResolution = resolveTurn(message, history);
  const resolvedMessage = selectedPreviewLabel
    ? `${turnResolution.resolved}\n\n[Preview selection context]\nThe user selected the ${selectedPreviewLabel} element in the live preview${selectedPreviewTag ? ` (<${selectedPreviewTag}>)` : ""}. Use this element as the subject of the requested change. Preview selector: ${selectedPreviewSelector ?? "not available"}.`
    : turnResolution.resolved;

  // 7.5.5. Harvest user preferences (non-blocking, best-effort).
  // Extracts name, city, timezone from natural conversation. Dedupe is handled
  // by persistMemory's dedupe_key — no duplicate writes for the same info.
  // Wrapped in try/catch to prevent unhandled rejections from leaking.
  if (runProjectId) {
    harvestUserPreferences(resolvedMessage, userId, runProjectId, {
      agentSlug,
      conversationId: conversation.id,
    }).catch(() => {
      // Best-effort — preference harvesting failure must not break the chat
    });
  }

  // 7.6. Real-time tool execution (weather, web search, etc.)
  // Runs BEFORE the agent loop. If a tool fires, the live result is returned
  // directly and the LLM is never called — LiTT must never guess real-time data.
  //
  // The fast path receives the RAW message, not resolvedMessage: tool
  // inputs are constructed from the current turn, and the executor
  // resolves references by extracting only the datum it needs from
  // history (a weather location, a search referent). The resolver's
  // annotations are conversation understanding for the agent loop —
  // feeding them to the deterministic query builder let a prior turn's
  // text become the head of a search query (the weather question that
  // bled into a park phone-number search, 2026-11-29).
  // Defect A recovery: a bare affirmation ("Yes, go ahead") after a
  // stalled lookup narration has no paused run to resume — the stalled
  // turn already closed as completed. When the previous assistant turn
  // ANNOUNCED a web search and stalled, the affirmation approves THAT
  // announced search: execute it for real against the ORIGINAL
  // question, through the same announced-search path the completion
  // guard below uses. This is not unprompted fast-path firing — the
  // search was promised in the prior turn and the user just said yes.
  // Only a successful search settles the turn here; on any failure the
  // turn falls through to the normal fast path / agent lanes with the
  // raw current message. Logging, memory, and billing below keep the
  // raw current message either way.
  const affirmationTarget = images.length === 0 ? resolveAffirmationToolTarget(message, history) : null;
  let toolResult: Awaited<ReturnType<typeof detectAndExecuteTool>> | null = null;
  if (affirmationTarget && webBrowsingEnabled) {
    try {
      const announced = await executeAnnouncedWebSearch(userId, affirmationTarget, {
        headers: req.headers,
        history,
      });
      if (
        announced.executed &&
        (announced.raw as { success?: boolean } | undefined)?.success === true
      ) {
        toolResult = announced;
      }
    } catch {
      // The announced search could not run at all — fall through.
    }
  }
  if (images.length === 0) {
    toolResult ??= await detectAndExecuteTool(userId, message, {
      headers: req.headers,
      history,
      webBrowsingEnabled,
      clientTimeZone,
    });
  }

  // Browsing off + a lookup ask (Larry, 2026-12-11): answer plainly
  // and deterministically — the local model cannot be trusted to
  // disclose on its own (live proof: it replied with a greeting and
  // never mentioned browsing). No search runs; the user is told how
  // to turn browsing back on.
  if (
    !webBrowsingEnabled &&
    toolResult?.toolId !== "clarify" &&
    images.length === 0 &&
    (detectExplicitWebSearchIntent(message) ||
      detectWebSearchIntent(message) ||
      detectWebFetchIntent(message))
  ) {
    toolResult = {
      executed: true,
      toolId: "none",
      text: "Web browsing is off, so I did not search the web for that. Turn Web browsing on in the composer and ask again, and I will look it up with sources and a picture.",
      metadata: { tool: "none", provider: "", realtime: false, location: null },
    };
  }

  if (toolResult?.executed) {
    // Sources channel (Round 2 diagnosis, defect 2): a web_search tool
    // answer carries its sources from the raw results — persisted on
    // the message and returned on the done payload below. Empty for
    // every other tool (weather, fetch), and the insert then keeps its
    // exact pre-sources shape.
    const toolSources = sourcesFromToolResult(toolResult);
    // Insert assistant message with the tool result
    const { message: toolAssistantMessage } = await insertMessage({
      conversationId: conversation.id,
      ownerId: userId,
      projectId: runProjectId,
      role: "assistant",
      agentSlug,
      agentInstanceId: runtimeAgent?.agentInstanceId || null,
      content: toolResult.text,
      status: "completed",
      parentMessageId: userMessage.id,
      ...(toolSources.length > 0 ? { sources: toolSources } : {}),
    });

    if (!toolAssistantMessage) {
      return NextResponse.json({ error: "Failed to create assistant message" }, { status: 500 });
    }

    // Persist memory for tool results too (best-effort, no unhandled rejection)
    if (runProjectId) persistMemory(
      `User: ${message}\nLiTT: ${toolResult.text}`,
      userId,
      runProjectId,
      {
        agentSlug,
        agentInstanceId: runtimeAgent?.agentInstanceId || undefined,
        memoryNamespace: runtimeAgent?.memoryNamespace,
        conversationId: conversation.id,
        memoryType: "conversation_summary",
      },
    ).catch(() => {
      // Best-effort — memory persistence failure must not break the chat
    });

    studioLog("message:sent", {
      conversationId: conversation.id,
      projectId: runProjectId,
      userId,
      agentSlug,
      agentInstanceId: runtimeAgent?.agentInstanceId || null,
      provider: toolResult.metadata.provider,
      latencyMs: 0,
      revisionBefore: conversation.revision,
      revisionAfter: newRevision,
      tool: toolResult.toolId,
    });

    // Stream the tool result through the same SSE protocol the frontend consumes
    const toolEncoder = new TextEncoder();
    const toolEvent = (payload: Record<string, unknown>) =>
      toolEncoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
    const toolStream = new ReadableStream({
      start(controller) {
        controller.enqueue(toolEvent({ type: "text", text: toolResult.text }));
        controller.enqueue(toolEvent({
          type: "tool_execution",
          toolId: toolResult.toolId,
          success: true,
          metadata: toolResult.metadata,
        }));
        controller.enqueue(toolEvent({
          type: "done",
          userMessage,
          assistantMessage: {
            ...toolAssistantMessage,
            content: toolResult.text,
            status: "completed",
            ...(toolSources.length > 0 ? { sources: toolSources } : {}),
          },
          revision: newRevision,
          toolMetadata: toolResult.metadata,
          // Terminal presentation contract (conversational lifecycle
          // repair, 2026-11-29): a classifier fast-path tool answer is a
          // conversation turn, not a build — the client lands it plain,
          // with no completion card, regardless of credits spent.
          turnKind: "tool_answer",
        }));
        controller.enqueue(toolEncoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });

    return new Response(toolStream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  }

  // Follow-up turns inherit the edit: a short continuation ("yes",
  // "near me now", "do it") after an edit ask or a no-tools dodge is
  // still an execution request — routing it to the text lane dodged
  // twice (Larry, 2026-12-11 evening).
  const editIntentHit = !visionConversation && runProjectId
    ? detectClearEditIntent(resolvedMessage) ??
      detectContinuationEditIntent(message, history)
    : null;

  // 7.9. Auto-provision the workspace when this turn needs execution.
  // The conversation auto-create path ("LiTT Chat" project) never
  // provisions a workspace, so a brand-new user's first "build me a
  // website" hit TOOL_EXECUTION_UNAVAILABLE 409 — the send could never
  // succeed. classifyIntent is a cheap sync classifier; provisioning only
  // runs for turns that actually need a workspace. If provisioning fails
  // we fall through to the honest 409 gate below.
  if (
    runProjectId &&
    !visionConversation &&
    !canonicalCtx.workspaceExecutionAvailable &&
    // A by-design execution gate (repo-backed project on the hosted
    // service) can never be provisioned away — attempting it would
    // only re-run the doomed prepare and re-stamp the project failed.
    // Skip straight to the honest gate below (2026-12-19).
    !canonicalCtx.executionGate &&
    (classifyIntent(resolvedMessage, { hasProject: true }).requiresExecution ||
      editIntentHit !== null)
  ) {
    try {
      await provisionWorkspaceForProject(runProjectId, userId);
      canonicalCtx = await buildCanonicalRuntimeContext(
        userId,
        effectiveProjectId,
        clientHint,
        { executionMode },
      );
      runtimeContextBlock = buildRuntimeContextBlock(canonicalCtx);
      studioLog("message:workspace_auto_provisioned", {
        conversationId: conversation.id,
        projectId: runProjectId,
        status: canonicalCtx.workspaceExecutionAvailable ? "ready" : "unavailable",
      });
    } catch (provisionErr) {
      studioLog("message:workspace_auto_provision_failed", {
        conversationId: conversation.id,
        projectId: runProjectId,
        errorClass: provisionErr instanceof Error ? provisionErr.message : "unknown",
      });
    }
  }

  // 8. Recall project-scoped memories
  const memories = await recallMemories(message, userId, runProjectId, {
    agentSlug,
    agentInstanceId: runtimeAgent?.agentInstanceId || undefined,
    memoryNamespace: runtimeAgent?.memoryNamespace,
    conversationId: conversation.id,
    limit: 5,
  });
  const memoryContext = formatMemoryContext(memories);

  // 9. Build the prompt via the shared LiTT runtime prompt-builder.
  // The runtime owns Kernel routing, capability translation, project
  // context, memory context, and transcript assembly — the route only
  // owns the revision RPC and message persistence.
  const runCtx = buildRunContextFromStudio({
    userId,
    clerkId,
    studioCtx: ctx,
    history,
    memoryContext,
    identityContext,
    runtimeContextHint: runtimeContext,
    agentInstanceId: runtimeAgent?.agentInstanceId ?? undefined,
    workspaceExecutionAvailable: canonicalCtx.workspaceExecutionAvailable,
  });

  const built = buildPrompt(runCtx, {
    message: resolvedMessage,
    agentSlug,
    agentInstanceId: runtimeAgent?.agentInstanceId ?? undefined,
  }, runtimeAgent);

  // LiTT Brain wiring: prepend the shared Brain text to this turn's
  // system context (both lanes below, and the paused-run record, build
  // from these same strings). Fail-safe: getBrainContextText returns
  // null whenever the Brain is unavailable (key unset, fetch failure,
  // timeout, non-200), and the turn then proceeds exactly as before —
  // no user-visible error, no paid fallback.
  const brainText = await getBrainContextText().catch(() => null);
  // Brain V1 RC: cross-session planner + evidence block, gated OFF by
  // default (LITT_BRAIN_V1_STUDIO_BLOCK=1) and fail-soft — dynamic import
  // only when enabled, so the default turn is byte-identical to before.
  let studioBrainBlock: string | null = null;
  if (process.env.LITT_BRAIN_V1_STUDIO_BLOCK === "1" && runProjectId) {
    try {
      const { getStudioBrainBlock } = await import("@/lib/brain/studio-brain-block");
      studioBrainBlock = await getStudioBrainBlock(userId, runProjectId);
    } catch {
      studioBrainBlock = null;
    }
  }
  // Count the COMPLETE outgoing request on both lanes (PR #1378
  // review): full prompt (system+history+message) or V2 system+history,
  // runtime block, created-project note, browsing-off notice, and a
  // reserve for V2 tool definitions (exact-counted again at the
  // provider layer). Reply allowance is inside the 7,400 budget.
  // Media hint and V1 inspection results land later; the assembled
  // prompt is re-fitted after enrichment via trimBrainFromPrompt.
  const brainRaw =
    (brainText ? brainText + "\n\n" : "") +
    (studioBrainBlock ? studioBrainBlock + "\n\n" : "");
  // V1 fits here with its guard's estimator (chars/4 x1.2). V2 fits
  // inside the loop against its actual offered tools (chars/4 flat).
  const brainBlock = fitBrainBlock(
    brainRaw,
    built.fullPrompt.length + runtimeContextBlock.length +
      (createdProjectNote ? createdProjectNote.length + 1 : 0) + 64,
  );
  // V2 Brain is NOT fitted here (round 4): the route cannot know the
  // filtered tool catalog, and reserving the full ~38k-char catalog
  // kept the whole block on every turn so Groq skipped turns that
  // would have fit trimmed. The loop trims brainBlock against the
  // tools it actually offers (fitBrainToOfferedTools).
  const brainBlockV2 = brainRaw;

  // Media-show resolution (FR-056 follow-on, 2026-12-05): a plain
  // "show me <file>" request for an image that already exists in this
  // project's Media library is resolved HERE, deterministically,
  // before either lane runs. Neither lane could do it alone — the
  // registry has no media-retrieval tool, and the request shape
  // routes to the V1 text-only lane, which attaches no tools by
  // design (the live failure: LiTT truthfully replied it had "no
  // direct file viewer tool available on this turn"). Showing a
  // picture in chat must not require a build session or terminal, so
  // the route resolves the asset through the Asset Lake repository
  // (server-side ownership enforced there), tells the model the image
  // is being attached, and appends the render markdown to the settled
  // final text at each lane's finalize site below — the same
  // platform-append pattern as appendChatImagesToFinalText, so the
  // image lands in the persisted message record and survives refresh.
  // A miss (no such asset in the caller's scope, ambiguous name, no
  // display intent) leaves the turn completely unchanged.
  let mediaShowHit: MediaShowHit | null = null;
  if (!visionConversation) {
    try {
      mediaShowHit = await resolveMediaShowRequest({
        clerkId: clerkId ?? "",
        projectId: runProjectId || null,
        message: resolvedMessage,
      });
    } catch {
      mediaShowHit = null;
    }
  }

  const prompt = brainBlock + built.fullPrompt + "\n\n" + runtimeContextBlock +
    (createdProjectNote ? "\n" + createdProjectNote : "") +
    (mediaShowHit ? "\n\n" + mediaShowPromptHint(mediaShowHit) : "");
  const agentDisplayName = built.agentDisplayName;

  // 10.5. Agent Loop — V2 when workspace execution is available, V1 fallback otherwise.
  //
  // V2 is the full multi-step tool-calling loop with native structured tool calls,
  // loop detection, checkpoints, and build-fix. It produces the final assistant
  // response directly — no second LLM call is needed.
  //
  // V1 is the pre-LLM auto-inspection phase. It only enriches the prompt with
  // read-only tool results, then a normal LLM completion runs. This is the
  // fallback when no executable workspace is available.
  //
  // TEMPORARY FALLBACK: V1 is used when workspaceExecutionAvailable is false.
  // This fallback is marked for eventual removal once all chat paths require
  // a verified workspace.

  // An explicit deterministicCodegen pin (litt-coder:8k) in AUTO mode must
  // always reach the lane — the kernel's requiresExecution classifier can
  // false-negative on plain-worded edit requests, and the V1 text path can
  // only *describe* the change, never apply it. The pin means "answer by
  // generating files"; silently chatting instead is a false success.
  const detcodegenPinned =
    isDeterministicCodegenModel(typeof body.model === "string" ? body.model : undefined)
    && canonicalCtx.executionMode === "auto";
  // FR-075: the kernel classifier can still false-negative on
  // plain-worded style edits whose verb sits outside its verb×target
  // matrix ("make the header blue", "make it blue", "set the
  // background to dark") — those turns fell into the V1 text-only
  // lane, whose model honestly replied "I don't have file tools
  // active on this turn" and the refusal settled as a completed
  // answer. A conservative edit-intent signal forces the execution
  // lane exactly like the codegen pin: V2 when a verified workspace
  // exists, the coded TOOL_EXECUTION_UNAVAILABLE refusal below when
  // it does not — never a tool-less chat turn. Project context is
  // required: an edit needs a project to land in. Ambiguous messages
  // (questions, discussion, past-tense narrative) never fire the
  // signal — see edit-intent.ts.
  if (editIntentHit && !built.kernelResult.decision.routing.requiresExecution) {
    studioLog("message:edit_intent_reroute", {
      conversationId: conversation.id,
      projectId: runProjectId,
      userId,
      intent: editIntentHit.pattern,
    });
  }
  // Conversational turns NEVER execute (Larry, 2026-12-18): a greeting,
  // a bare status/attention check, or a capability question is
  // conversation even when a codegen model is pinned — the pin means
  // "answer by generating files" for work requests, and a greeting is
  // not one. His typed "hi Larry this is lit" rode the execution path,
  // thought for ~7s, and failed like a job. The fast path answers
  // these turns first; this guard covers sends that skip it
  // (duplicates, attachment turns) and pinned-model sends.
  // Targetless remarks join the conversational family (walk2 D6,
  // 2026-12-19): "what's needed to get you fixed up properly" — a
  // remark about the assistant with no concrete target — rode the
  // V1 inspection sweep into a four-step execution and a failed
  // work log. Folded in here, the veto also covers the
  // deterministic-codegen pin below: a pin means "answer by
  // generating files" for work requests, and a targetless remark
  // is not one.
  const conversationalTurn =
    isSimpleChatMessage(message) ||
    isCapabilityQuestion(message) ||
    isTargetlessRemark(message) ||
    isSimpleChatMessage(resolvedMessage) ||
    isCapabilityQuestion(resolvedMessage) ||
    isTargetlessRemark(resolvedMessage) ||
    // Truncated spoken questions (Larry, 2026-12-19): a voice
    // fragment that still reached the route ("who made the") is a
    // conversational turn, never a job — the client session holds
    // fragments back, and this is the belt-and-braces for any that
    // slip through. Question-shaped fragments only; imperative work
    // requests can never match (see turn-detection.ts).
    isIncompleteQuestionFragment(message) ||
    isIncompleteQuestionFragment(resolvedMessage);
  const executionRequired = !visionConversation && !conversationalTurn &&
    (!!built.kernelResult.decision.routing.requiresExecution || detcodegenPinned || editIntentHit !== null);
  // Read-only workspace inspection, per the kernel's classification
  // (#905 pattern group, recorded as routing.taskKind). Such a turn
  // executes through the tool lane but must never be completed like a
  // build: the quality session scopes to the stages a read can
  // evidence, the launch flow returns the read's answer instead of
  // demanding a mutation, and the completion check below does not
  // require mutation evidence. The deterministic-codegen pin is an
  // explicit "answer by generating files" act, so it is never
  // inspection even if the prose matched the read patterns.
  const inspectionTurn =
    built.kernelResult.decision.routing.taskKind === "inspection" && !detcodegenPinned;
  // Exec-only turn (kernel taskKind "exec"): the user asked for a
  // shell command to run, not for files to be written. The launch flow
  // completes it on the command's output — no build guard, no
  // zero-mutation reprompt, no mutation evidence demanded below. The
  // deterministic-codegen pin is an explicit "answer by generating
  // files" act, so it is never exec-only either.
  const execTurn =
    built.kernelResult.decision.routing.taskKind === "exec" && !detcodegenPinned;
  // Media-generation turn (kernel taskKind "media"): the user asked
  // for a deliverable media file, not site work. The quality session
  // scopes to the evidence a generation produces (see quality-loop
  // "media"). Without this signal the session fell back to the prose
  // classifier, which has no media case and defaulted the turn to the
  // "standard" build scope — demanding build/test evidence for a
  // one-image ask and failing a successful generation
  // (LION-RUN-DIAGNOSIS-2026-11-16 Q1). The deterministic-codegen pin
  // is an explicit "answer by generating files" act, so it is never
  // media either.
  const mediaTurn =
    built.kernelResult.decision.routing.taskKind === "media" && !detcodegenPinned;
  // Deploy-only turn (ACC-05 item 3): the deterministic deploy-intent
  // classifier — the same system signal that withholds the mutation
  // tools in the agent loop — says this turn only publishes the
  // workspace as it stands. The quality session scopes to the stages
  // a transport publish can evidence ("deploy"); without the signal
  // the session defaulted to the "standard" build scope and a
  // completed deploy logged a quality-gate failure demanding
  // build/test evidence (Acceptance Run 1 on 8935b2a9). A codegen pin
  // is an explicit file-generating act, so it is never deploy-only.
  const deployTurn = !detcodegenPinned && isDeployOnlyInstruction(resolvedMessage);

  const useV2 = canonicalCtx.workspaceExecutionAvailable
    && !!runProjectId
    && executionRequired;

  let v2Result: Awaited<ReturnType<typeof runAgentLoopV2>> | null = null;
  let launchFlowResult: LaunchFlowResult | null = null;
  let v1Result: Awaited<ReturnType<typeof runAgentLoop>> | null = null;
  let finalPrompt = prompt;

  // Prepare the workspace transport BEFORE the stream starts, for both
  // the V2 loop and the V1 pre-LLM auto-inspection. Workspace-scoped tools
  // require this transport — without it they fail closed rather than
  // touching the web service's own filesystem.
  // The actual V2 loop runs INSIDE the stream so events stream in real-time.
  let v2Transport: Awaited<ReturnType<typeof createWorkspaceTransport>> | null = null;
  let v2Config: Partial<AgentLoopConfig> | null = null;

  const connectWorkspaceForExecution = async () => {
    if (!runProjectId || !canonicalCtx.workspaceExecutionAvailable) return null;
    try {
      const connected = await createWorkspaceTransport(runProjectId, userId);
      if (connected.fileOpsReachable === false) {
        // Honest reachability: the DB row said the workspace is ready, but
        // the /ws-files probe failed — file operations will time out. Tell
        // the model the truth instead of "Write permission: allowed".
        canonicalCtx.writePermission = false;
        canonicalCtx.workspaceFileOpsFailing = true;
        runtimeContextBlock = buildRuntimeContextBlock(canonicalCtx);
        studioLog("message:workspace_file_ops_unreachable", {
          conversationId: conversation.id,
          projectId: runProjectId,
        });
      }
      return connected;
    } catch (transportErr) {
      // Transport creation failed — fall back to V1 with visible logging
      // so operators can detect workspace issues (not silently swallowed).
      studioLog("message:v2_transport_failed", {
        conversationId: conversation.id,
        projectId: runProjectId,
        userId,
        errorClass: transportErr instanceof Error ? transportErr.message : "unknown",
      });
      return null;
    }
  };
  if (useV2) v2Transport = await connectWorkspaceForExecution();

  // Genuine execution never falls through to a tool-less chat model.
  if (executionRequired && !(useV2 && v2Transport)) {
    studioLog("message:tool_execution_unavailable", {
      conversationId: conversation.id,
      projectId: runProjectId,
    });
    return NextResponse.json(
      {
        error: "Tool execution unavailable for this task",
        code: "TOOL_EXECUTION_UNAVAILABLE",
        // Repo-gated projects get the plain, specific reason (the same
        // copy the header and Files surfaces use) instead of the
        // generic no-path line — one up-front message, no run, no
        // looped raw "Host execution is disabled" step errors.
        detail: canonicalCtx.executionGate === "host-execution-unavailable"
          ? HOST_EXECUTION_UNAVAILABLE_MESSAGE
          : "No verified workspace execution path is available. The request was not sent to a text-only model.",
        projectId: runProjectId ?? null,
        workspaceId: canonicalCtx.workspaceId ?? null,
      },
      { status: 409 },
    );
  }

  /**
   * Build the V2 agent-loop config. Factored out so the V1→V2 re-route
   * (V1 markup hit naming workspace tools with a verified workspace in
   * context) can construct the same config the normal V2 path uses.
   */
  // FR-091: explicit Retry of a failed turn carries the build-scope
  // grant the user already approved for that build, so the card's
  // "you will not be asked again" promise holds across the retry.
  // Verified server-side: the named message must be the latest settled
  // assistant message in this conversation and failed, and an approved
  // build-scope grant must exist for same user + conversation +
  // project. Ordinary sends never inherit scope.
  let retryBuildScopeApproved = false;
  if (typeof body.retryOfMessageId === "string" && body.retryOfMessageId && runProjectId) {
    const settledAssistant = [...allMessages].reverse().find(
      (m) => m.role === "assistant" && m.status !== "pending" && m.status !== "streaming",
    );
    if (settledAssistant?.id === body.retryOfMessageId && settledAssistant.status === "failed") {
      const grant = await getApprovedBuildScopeGrant(conversation.id, userId, runProjectId)
        .catch(() => null);
      retryBuildScopeApproved = grant !== null;
      if (retryBuildScopeApproved) {
        studioLog("message:retry_build_scope_carried", {
          conversationId: conversation.id,
          projectId: runProjectId,
        });
      }
    }
  }

  const buildV2Config = (): Partial<AgentLoopConfig> => ({
    brainBlock: brainBlockV2 || undefined,
    webBrowsingEnabled,
    buildScopeApproved: retryBuildScopeApproved || undefined,
    systemPrompt: brainBlockV2 + built.systemPrompt + "\n\n" + runtimeContextBlock +
      (createdProjectNote ? "\n" + createdProjectNote : "") +
      (webBrowsingEnabled
        ? ""
        : "\n\nWeb browsing is OFF for this turn (the user turned the Web browsing switch off in chat). Do not search the web or claim live information; answer from your own knowledge and say plainly that browsing is off."),
    // The run's target project name — approval reasons carry it so the
    // user sees which project a gated action will touch (the project
    // resolved in step 5, including a guard-created project from 5.1).
    projectName: ctx.projectName ?? undefined,
    executionMode: canonicalCtx.executionMode,
    enableBuildFix: true,
    isStaticWorkspace: canonicalCtx.framework === "static",
    model: typeof body.model === "string" ? body.model : undefined,
    // Authenticated user — injected server-side into user-scoped tools
    // (browser.*) at execution time; the model never supplies userId.
    userId,
    // Conversation scope — injected into browser.start_session so the
    // agent reuses its live browser session across chat turns.
    conversationId: conversation.id,
    // This turn's image attachments (a photo-only send included): the
    // agent loop attaches them to the current user message and requests
    // a vision route, so the model can actually see what the user sent.
    // Undefined for text-only sends — the config shape is unchanged.
    userImages: images.length > 0 ? images : undefined,
    // Quality loop: gate serious ACT/AUTO-mode builds through the
    // UNDERSTAND→VERIFY evidence stages + visual-quality judge.
    qualityLoop: runProjectId && shouldEnableQualityLoop(canonicalCtx.executionMode, runProjectId)
      ? {
          enabled: true,
          runId: randomUUID(),
          projectId: runProjectId,
          userId,
          userRequest: resolvedMessage.slice(0, 2000),
          // Kernel-classified read-only turn: scope the gate to the
          // evidence a read produces (see quality-loop "inspection").
          // An exec-only turn is scoped the same way: its evidence is
          // the tool lane's answer (the command ran), never a build.
          // A media-generation turn gets the "media" scope: its
          // evidence is the generated media result, never a build.
          taskScope: mediaTurn
            ? ("media" as const)
            : deployTurn
              ? ("deploy" as const)
              : inspectionTurn || execTurn
                ? ("inspection" as const)
                : undefined,
        }
      : undefined,
    evalMetadata: {
      agentSlug,
      agentMode: "v2-execution",
      conversationId: conversation.id,
      userId,
      projectId: runProjectId ?? undefined,
    },
  });

  if (useV2 && v2Transport) {
    v2Config = buildV2Config();
  } else if (!visionConversation) {
    // The V1 pre-LLM auto-inspection runs workspace-scoped tools, and
    // those tools require a transport. Connect one ONLY when this turn
    // will actually inspect AND a verified workspace is in context —
    // connectWorkspaceForExecution returns null otherwise (e.g. the
    // repo-backed home project on www, whose workspace cannot
    // provision on the hosted service). Plain chat never pre-connects.
    // Without a transport the inspection is skipped entirely (the
    // agent-loop guard): a chat turn must never record workspace
    // steps it had no way to run — the "0 of 4 steps complete —
    // failed" work log Larry hit on a capability question
    // (2026-12-18). A later explicit workspace-tool reroute may still
    // connect the already verified project.
    // The veto gates the sweep-in too (walk2 D6): a targetless
    // remark never connects a transport, so runAgentLoop has no
    // tools to run and the turn records no work-log steps.
    const inspectionTransport = !isTargetlessRemark(resolvedMessage) && messageNeedsAutoInspection(resolvedMessage)
      ? await connectWorkspaceForExecution()
      : null;
    v1Result = await runAgentLoop(resolvedMessage, runProjectId ?? "", prompt, inspectionTransport ?? undefined);
    finalPrompt = v1Result.enrichedPrompt;
    // Anaphoric follow-up with a project in context: don't let this fall
    // through to a generic chat reply — nudge toward a targeted clarification.
    if (runProjectId && built.kernelResult.decision.routing.anaphoricFollowUp) {
      finalPrompt = `${ANAPHORIC_CLARIFICATION_NUDGE}\n\n${finalPrompt}`;
    }
    // Inspection results + nudge + media hint are in now: re-fit the
    // complete assembled prompt so the free lane still fits.
    finalPrompt = trimBrainFromPrompt(finalPrompt, brainBlock);
  }

  // 11. Insert pending assistant message
  const { message: assistantMessage } = await insertMessage({
    conversationId: conversation.id,
    ownerId: userId,
    projectId: runProjectId,
    role: "assistant",
    agentSlug,
    agentInstanceId: runtimeAgent?.agentInstanceId || null,
    content: "",
    status: "streaming",
    parentMessageId: userMessage.id,
  });

  if (!assistantMessage) {
    return NextResponse.json({ error: "Failed to create assistant message" }, { status: 500 });
  }

  // 11.5. Reserve credits BEFORE the model call.
  //
  // ACC-01 F6: this used to engage only for marketplace agent instances
  // (`runtimeAgent?.agentInstanceId`), but built-in Studio agents resolve
  // with agentInstanceId=null — so the default Studio experience (the runs
  // a paying customer actually makes) never reserved and never settled,
  // and verified completed work was delivered with zero debit (balance
  // 4,000 → 4,000 across a full acceptance journey). Built-ins now bill
  // under a stable synthetic instance id, `builtin:<slug>`, through the
  // exact same reserve → settle machinery; owner exemption and simulated
  // tiers are still decided inside reserveCredits.
  const billingInstanceId = runtimeAgent?.agentInstanceId ?? `builtin:${agentSlug}`;
  let agentRunId: string | null = null;
  let reservedCredits = 0;
  let reservationId: string | null = null;
  let actionRun: ActionRun | null = null;
  let actionContext: ActionExecutionContext | null = null;
  // FR-079: finishAgentBilling returns the CONFIRMED settled charge so the
  // run-completion payload can show the customer what the run actually cost.
  // Null when there is no billing run or the settlement is unconfirmed — an
  // unconfirmed figure is never displayed. Display only: the settlement
  // itself is FR-071's machinery and is not altered here.
  const finishAgentBilling = async (billingResult: Parameters<typeof settleRun>[1]): Promise<number | null> => {
    if (!agentRunId) return null;
    try {
      const outcome = await settleRun(agentRunId, billingResult, reservedCredits, reservationId);
      if (!outcome.ok) {
        studioLog("message:billing_unconfirmed", {
          billingRunId: agentRunId,
          billingStatus: outcome.billingStatus,
        });
        return null;
      }
      return typeof outcome.creditsCharged === "number" ? outcome.creditsCharged : null;
    } catch (error) {
      studioLog("message:billing_settle_exception", {
        billingRunId: agentRunId,
        errorClass: error instanceof Error ? error.name : "unknown",
      });
      return null;
    }
  };
  if (clerkId) {
    // Built-in path only: make sure the one-time Starter grant exists
    // before reserving, so a new account whose Clerk webhook was missed
    // is not 402'd on its first run. getCreditBalances grants it
    // idempotently; any failure falls through and reserve_bits answers
    // honestly from the real balance.
    if (!runtimeAgent?.agentInstanceId) {
      await getCreditBalances(clerkId).catch(() => undefined);
    }
    // Estimate the maximum cost: per-run fee + estimated tokens
    const estimatedTokens = Math.ceil(finalPrompt.length / 4) + 2048; // prompt + max output
    const estimatedCost = estimateCredits(estimatedTokens, 0, 1, 1);
    const reserveResult = await reserveCredits(
      {
        clerkId,
        agentInstanceId: billingInstanceId,
        agentId: runtimeAgent?.agentId ?? null,
        agentVersionId: runtimeAgent?.agentVersionId ?? null,
        conversationId: conversation.id,
        messageId: assistantMessage.id,
        idempotencyKey: clientRequestId,
        model: runtimeAgent?.model,
        // agent_runs.agent_mode is check-constrained to the AgentMode
        // values — derive it from the resolved agent slug, never from
        // the model name (ACC-01 F7).
        agentMode: slugToMode(agentSlug),
        // Simulation-aware billing: agent-billing's isBillingExempt
        // check receives the resolved simulation, so under a simulated
        // tier (including Zero-LiTTBits) the reservation actually
        // engages instead of being skipped as owner-exempt. Null when
        // no simulation is active — behavior unchanged.
        simulation: activeSimulation,
      },
      estimatedCost,
    );

    if (!reserveResult.ok) {
      // Reserve failed — abort BEFORE the model call. Persist the
      // reason so a reload shows what actually happened, not an empty
      // failed bubble.
      await updateMessageStatus(
        assistantMessage.id,
        userId,
        "failed",
        reserveResult.error || "Insufficient LiTTBits balance — purchase credits to run this agent.",
      );
      const reserveStatus = reserveResult.status || 402;
      return NextResponse.json(
        {
          error: reserveResult.error || "Insufficient LiTTBits balance",
          // The purchase-credits wording is only honest for a genuine
          // 402 (insufficient balance). Any other reserve failure (500
          // run-row insert, 503 reservation RPC) must not present as a
          // billing refusal (ACC-04).
          detail:
            reserveStatus === 402
              ? "This agent requires LiTTBits to run. Purchase credits in your wallet."
              : "LiTT couldn't start this run — no credits were charged.",
          userMessage,
          assistantMessage: { ...assistantMessage, status: "failed" as const },
          revision: conversation.revision,
        },
        { status: reserveStatus },
      );
    }

    agentRunId = reserveResult.runId;
    reservedCredits = reserveResult.reservedCredits;
    reservationId = reserveResult.reservationId;
  }

  // One execution-required user task is one durable ActionRun. The route —
  // the authenticated orchestration boundary — creates/resolves it once and
  // passes the full context down; lower-level tools must never rediscover
  // or invent task identity from model inputs.
  //
  // Factored out so the V1→V2 re-route can set up the same durable run
  // before retrying the turn as a V2 execution. Returns false when run
  // creation fails — the failure bookkeeping (message status, agent-run
  // settlement, logging) is done here so both call sites share it.
  const ensureActionRun = async (cfg: Partial<AgentLoopConfig>): Promise<boolean> => {
    if (actionRun && actionContext) {
      cfg.actionContext = actionContext;
      return true;
    }
    if (!v2Transport) return false;
    try {
      actionRun = await createActionRun({
        userId,
        conversationId: conversation.id,
        projectId: v2Transport.projectId,
        kind: "composite",
        currentActivity: "Preparing LiTT task",
        idempotencyKey: `studio-message:${conversation.id}:${clientRequestId}`,
      });
      const createdActionRunId = actionRun.id;
      actionContext = {
        actionRunId: createdActionRunId,
        userId,
        conversationId: conversation.id,
        projectId: v2Transport.projectId,
      };
      await attachActionRunToConversationTask(userId, conversation.id, createdActionRunId).catch((taskErr) => {
        // Task persistence is an association layer; a migration/runtime issue
        // must not prevent the canonical ActionRun from executing.
        studioLog("message:task_attach_failed", {
          conversationId: conversation.id,
          userId,
          actionRunId: createdActionRunId,
          errorClass: taskErr instanceof Error ? taskErr.message : "unknown",
        });
      });
      cfg.actionContext = actionContext;
      return true;
    } catch (runErr) {
      const safeMessage = "LiTT couldn't start durable task tracking for this request.";
      studioLog("message:action_run_create_failed", {
        conversationId: conversation.id,
        projectId: runProjectId,
        userId,
        clientRequestId,
        errorClass: runErr instanceof Error ? runErr.message : "unknown",
      });
      await updateMessageStatus(assistantMessage.id, userId, "failed", safeMessage);
      if (agentRunId) {
        await finishAgentBilling({
          inputTokens: 0,
          outputTokens: 0,
          actualCredits: 0,
          status: "failed",
          error: "ACTION_RUNTIME_UNAVAILABLE",
        });
      }
      return false;
    }
  };

  if (useV2 && v2Transport && v2Config) {
    const actionRunReady = await ensureActionRun(v2Config);
    if (!actionRunReady) {
      return NextResponse.json(
        { error: "LiTT couldn't start durable task tracking for this request.", code: "ACTION_RUNTIME_UNAVAILABLE" },
        { status: 503 },
      );
    }
  }

  const category = (body.category as ModelCategory | undefined) ?? "auto";
  const provider = typeof body.provider === "string" ? (body.provider as LLMProvider) : undefined;
  const modelOverride = typeof body.model === "string" && provider
    ? { [provider]: body.model } as Record<string, string>
    : undefined;

  const encoder = new TextEncoder();
  const event = (payload: Record<string, unknown>) =>
    encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);

  // Correlation ID for structured diagnostics — shared across start/cancel
  const rid = `${conversation.id.slice(0, 8)}-${Date.now().toString(36)}`;

  // ── Transport lifetime ≠ execution lifetime ──
  //
  // TRANSPORT state covers the browser request (req.signal) and the SSE
  // ReadableStream consumer. Losing it only means nobody is reading events
  // anymore — it must NEVER abort the LiTT run. Mobile browsers routinely
  // suspend connections mid-build; a dropped socket must not kill the
  // server-side execution, its tool calls, or its persistence.
  //
  // EXECUTION state is governed by a dedicated AbortController registered
  // in the execution registry. Only explicit, authenticated cancellation
  // (POST .../cancel), an intentional execution deadline, or controlled
  // server shutdown may abort it.
  const executionAbort = new AbortController();
  // Turn deadline (Larry 2026-12-13, split 2026-12-17): plain chat
  // keeps the hard 90s cap — no 5-minute thinking. Execution turns
  // (build/edit runs through the agent loop) get a real budget: a
  // single plain reply already measures ~37s on the free lane, so a
  // multi-round build could never fit in 90s and every generate died
  // at the wall (Duet defect #2). The abort reason names the budget so
  // settlement can tell a deadline from a user Stop (defect #3).
  const executionTurn = Boolean(actionContext) || executionRequired;
  const deadlineMs = turnDeadlineMs(executionTurn);
  const executionDeadline = setTimeout(
    () => executionAbort.abort(hardTimeoutError(deadlineMs)),
    deadlineMs,
  );
  executionAbort.signal.addEventListener("abort", () => clearTimeout(executionDeadline), { once: true });
  let transportOpen = true;
  const markTransportDetached = (via: string) => {
    if (!transportOpen) return;
    transportOpen = false;
    console.error(`[messages-route:${rid}] transport detached via ${via}; execution continues server-side`);
    studioLog("message:transport_detached", {
      requestId: rid,
      conversationId: conversation.id,
      projectId: runProjectId,
      userId,
      clientRequestId,
    });
  };
  const onReqAbort = () => markTransportDetached("req_signal");
  if (req.signal) {
    if (req.signal.aborted) {
      markTransportDetached("req_signal");
    } else {
      req.signal.addEventListener("abort", onReqAbort, { once: true });
    }
  }
  // Name a still-unnamed project from the first build brief (Duet
  // defect #1): chat-created projects are minted as "New Project" and
  // nothing ever renamed them, even when the brief named the business.
  // Only an execution turn renames, only while the project still
  // carries the minted placeholder name, and only when the brief
  // confidently names a business — otherwise the placeholder stays.
  // NEVER on an edit turn (Larry, 2026-12-19): a headline edit in the
  // still-unnamed dog grooming project renamed the PROJECT to
  // "Gentle Grooming for Spring Lake Dogs" instead of changing the
  // headline — the brief-derivation read the edit text as a naming
  // brief. An edit turn never renames a project; renaming happens
  // only when the user explicitly asks, through the rename tools.
  if (executionTurn && runProjectId) {
    try {
      const project = await getProject(runProjectId, userId);
      if (
        project &&
        shouldAutoNameProjectFromBrief({ projectName: project.name, isEditTurn: editIntentHit !== null })
      ) {
        const derivedName = deriveProjectNameFromBrief(message || resolvedMessage);
        if (derivedName) {
          await renameProject(runProjectId, userId, derivedName);
          studioLog("message:project_named_from_brief", {
            conversationId: conversation.id,
            projectId: runProjectId,
            userId,
          });
        }
      }
    } catch {
      // Naming is cosmetic — it must never block the send.
    }
  }

  // Attach (rerun #4 defects #1 + #4, 2026-12-18): an execution turn
  // makes this conversation and its run project the remembered active
  // context. The project-resolution contract names "send" as a
  // last-active write moment, but nothing in the send path wrote it —
  // only the explicit project-switch POST did — so after a successful
  // build the remembered context still pointed at a stale project and
  // Studio had nothing to attach or restore. The run's own project is
  // not a project switch: the conversation was already bound to it.
  //
  // Landing-restore fix (2026-12-19): the accepted-send write above
  // (before the fast path) now records the pair for EVERY send in a
  // bound conversation, so this second write only has to cover what
  // that one cannot see — a run project that differs from the
  // conversation's project at insert time (a confirmed rebind) or a
  // project minted/bound during the turn (the conversation loaded
  // unbound). Any resolved run project records; the helper no-ops
  // when the pair is already current.
  if (runProjectId) {
    await recordLastActiveContext(userId, runProjectId, conversation.id);
  }

  const stream = new ReadableStream({
    async start(controller) {
      console.error(`[messages-route:${rid}] stream opened`);

      // Register the execution so an explicit, authenticated Stop can reach
      // it via the cancel endpoint. Transport loss alone never touches this.
      const { key: executionKey } = registerExecution({
        conversationId: conversation.id,
        userId,
        clientRequestId,
        assistantMessageId: assistantMessage.id,
        actionRunId: actionRun?.id,
        controller: executionAbort,
      });

      // If Stop raced ahead of stream registration, the pending stamp has
      // already aborted the local controller. Reflect that explicit user
      // cancellation on the durable parent run as soon as its binding is
      // available.
      if (executionAbort.signal.aborted && actionContext) {
        try {
          await requestActionRunCancellation(actionContext.actionRunId, actionContext.userId);
        } catch (cancelErr) {
          studioLog("message:action_run_cancel_request_failed", {
            conversationId: conversation.id,
            userId,
            actionRunId: actionContext.actionRunId,
            errorClass: cancelErr instanceof Error ? cancelErr.message : "unknown",
          });
        }
      }

      // Safe enqueue — no-ops once the transport is detached so a dead
      // connection doesn't spam enqueue exceptions or abort execution.
      const safeEnqueue = (chunk: Uint8Array): boolean => {
        if (!transportOpen) return false;
        try {
          controller.enqueue(chunk);
          return true;
        } catch {
          markTransportDetached("enqueue_failed");
          return false;
        }
      };
      // Silence bound (Larry, 2026-12-23): a turn that shows the
      // user NOTHING for the whole bound settles itself instead of
      // sitting in Thinking until Larry presses Stop. Every visible
      // progress event resets it (heartbeat keepalives bypass
      // safeEvent and do not count), so a genuinely working build
      // is never killed by it; the total turn deadline above stays
      // the outer bound.
      const silenceWatchdog = startSilenceWatchdog({
        silenceMs: turnSilenceTimeoutMs(executionTurn),
        onSilence: () => {
          if (!executionAbort.signal.aborted) {
            executionAbort.abort(
              silenceTimeoutError(turnSilenceTimeoutMs(executionTurn)),
            );
          }
        },
      });
      const safeEvent = (payload: Record<string, unknown>): boolean => {
        silenceWatchdog.progress();
        return safeEnqueue(event(payload));
      };

      // Heartbeat — emits SSE comments every 15s to prevent proxy idle timeouts
      // (Cloudflare/Railway close connections after ~100s of inactivity)
      const heartbeatTimer = setInterval(() => {
        if (!transportOpen) {
          clearInterval(heartbeatTimer);
          return;
        }
        safeEnqueue(encoder.encode(": keepalive\n\n"));
      }, 15_000);

      // Durable liveness for the run itself: the 'streaming' message's
      // updated_at is bumped while this process is alive and working, so a
      // stale timestamp is proof the executor is gone — on THIS or any
      // other instance. The update is status-guarded and can never
      // resurrect a terminal/awaiting_approval write that already landed.
      const livenessTimer = setInterval(() => {
        touchStreamingMessage(assistantMessage.id, userId).catch(() => {});
      }, STREAM_LIVENESS_MS);
      (livenessTimer as { unref?: () => void }).unref?.();

      let assistantText = "";
      // Brain V1 final-text claim verification (both lanes below): check
      // status claims against the project's stored release-state evidence
      // before the answer is persisted and sent in `done`. Fail-soft and
      // idempotent — no evidence or any error leaves the text unchanged.
      let claimEvidencePromise: Promise<import("@/lib/litt-intelligence/claim-verification").EvidenceRecord[]> | null = null;
      const applyFinalClaims = async (text: string): Promise<{ text: string; appended: string | null }> => {
        if (!text.trim() || !runProjectId) return { text, appended: null };
        try {
          const { applyFinalClaimCheck, loadFinalClaimEvidence } = await import("@/lib/brain/final-claim-check");
          if (!claimEvidencePromise) {
            claimEvidencePromise = loadFinalClaimEvidence(userId, runProjectId, ctx?.projectName ?? "project");
          }
          const evidence = await claimEvidencePromise;
          return applyFinalClaimCheck(text, evidence);
        } catch {
          return { text, appended: null };
        }
      };
      // Actual provider that produced the last model response — surfaced
      // through model_routing events from the provider-neutral router.
      let routedProvider = "auto";
      let routedModel: string | undefined;
      try {
      /**
       * V2 execution body: the full agent loop with workspace tools, run
       * inside the stream with real-time events. Extracted so the V1→V2
       * re-route (a V1 markup hit naming workspace tools with a verified
       * workspace in context) can retry the turn as a V2 execution instead
       * of failing with TOOL_CALL_PARSE_FAILED.
       *
       * When `rerouted` is true the router classified the turn as
       * non-execution (that is why it took the V1 lane); the markup hit
       * proves it was an execution request, so requiresExecution — and
       * the honest-completion zero-mutation guard — are forced on.
       */
      const runV2Execution = async (
        cfg: Partial<AgentLoopConfig>,
        transport: NonNullable<typeof v2Transport>,
        rerouted: boolean,
      ): Promise<void> => {
        const effectiveRequiresExecution = rerouted
          ? true
          : executionRequired;
        // ── V2 path: run agent loop INSIDE the stream with real-time events ──
        // The ProgressEmitter streams events to the SSE controller as they
        // happen, so the user can watch LiTT work in real-time.
        if (actionContext && !executionAbort.signal.aborted) {
          await transitionActionRunEventActivity({
            runId: actionContext.actionRunId,
            userId: actionContext.userId,
            status: "working",
            eventType: "run.started",
            payload: { kind: "composite" },
            message: "LiTT is working on the task",
            patch: { currentActivity: "LiTT is working on the task" },
          });
        }

        // D4 text channel: how many reply-text segments were already
        // streamed to the client via progress "text" events during this
        // run. When >0 the terminal full-text send below is skipped —
        // the client appends text events, so re-sending the whole
        // finalText would duplicate it in the streaming bubble (the
        // done payload remains authoritative for the persisted content).
        let streamedTextSegments = 0;
        const streamProgress = new ProgressEmitter((evt: ProgressEvent) => {
          // Stream each event to the client immediately
          if (evt.type === "text") {
            streamedTextSegments++;
            safeEvent({ type: "text", text: evt.text });
          } else if (evt.type === "tool_start") {
            safeEvent({ type: "tool_execution", toolId: evt.toolId, summary: evt.summary });
          } else if (evt.type === "tool_result") {
            safeEvent({
              type: "tool_execution",
              toolId: evt.toolId,
              success: evt.success,
              summary: evt.summary,
              durationMs: evt.durationMs,
            });
          } else if (evt.type === "approval_required") {
            safeEvent({
              type: "approval_required",
              toolId: evt.toolId,
              reason: evt.reason,
            });
          } else if (evt.type === "checkpoint") {
            safeEvent({ type: "checkpoint", label: evt.label, gitSha: evt.gitSha, kind: evt.kind });
          } else if (evt.type === "build_start") {
            safeEvent({ type: "build_start", check: evt.check });
          } else if (evt.type === "build_result") {
            safeEvent({ type: "build_result", check: evt.check, passed: evt.passed, errorCount: evt.errorCount, diagnostics: evt.diagnostics });
          } else if (evt.type === "workspace_change") {
            safeEvent({
              type: "workspace_change",
              status: evt.status,
              files: evt.files,
              diff: evt.diff,
              additions: evt.additions,
              deletions: evt.deletions,
              checkpointSha: evt.checkpointSha,
              unknownReason: evt.unknownReason,
            });
          } else if (evt.type === "phase") {
            safeEvent({ type: "phase", phase: evt.phase, step: evt.step });
          } else if (evt.type === "finished") {
            safeEvent({ type: "finished", totalSteps: evt.totalSteps, totalDurationMs: evt.totalDurationMs, success: evt.success });
          } else if (evt.type === "cancelled") {
            safeEvent({ type: "cancelled", reason: evt.reason });
          } else if (evt.type === "model_routing") {
            routedProvider = evt.provider;
            routedModel = evt.model;
            safeEvent({
              type: "model_routing",
              model: evt.model,
              provider: evt.provider,
              fallbackFrom: evt.fallbackFrom,
              category: evt.category,
              latencyMs: evt.latencyMs,
            });
          } else if (evt.type === "model_response") {
            safeEvent({
              type: "model_response",
              provider: evt.provider,
              model: evt.model,
              finishReason: evt.finishReason,
              contentType: evt.contentType,
              contentLength: evt.contentLength,
              messageKeys: evt.messageKeys,
              toolCalls: evt.toolCalls,
            });
          } else if (evt.type === "model_failed") {
            safeEvent({
              type: "model_failed",
              model: evt.model,
              category: evt.category,
              message: evt.message,
            });
          } else if (evt.type === "route_plan") {
            // Exclusion visibility (2026-12-01): forward the route
            // plan — routes plus every exclusion WITH its reason —
            // intact. This event used to die here, so the only
            // exclusion evidence the client ever saw was the
            // truncated all-routes error text.
            safeEvent({
              type: "route_plan",
              routes: evt.routes,
              excluded: evt.excluded,
            });
          } else if (evt.type === "status") {
            safeEvent({ type: "status", summary: evt.summary });
          } else if (evt.type === "repair_attempt") {
            safeEvent({ type: "repair_attempt", attempt: evt.attempt, maxAttempts: evt.maxAttempts });
          } else if (evt.type === "preview_start") {
            safeEvent({ type: "preview_start" });
          } else if (evt.type === "preview_status") {
            safeEvent({ type: "preview_status", status: evt.status, healthy: evt.healthy });
          } else if (evt.type === "preview_result") {
            safeEvent({ type: "preview_result", success: evt.success, previewUrl: evt.previewUrl, error: evt.error });
          } else if (evt.type === "deploy_start") {
            safeEvent({ type: "deploy_start", environment: evt.environment, provider: evt.provider });
          } else if (evt.type === "deploy_status") {
            safeEvent({ type: "deploy_status", status: evt.status, deploymentId: evt.deploymentId });
          } else if (evt.type === "deploy_result") {
            safeEvent({ type: "deploy_result", success: evt.success, productionUrl: evt.productionUrl, error: evt.error });
          } else if (evt.type === "deploy_verify") {
            safeEvent({ type: "deploy_verify", url: evt.url, success: evt.success, detail: evt.detail });
          } else if (evt.type === "step_timing") {
            safeEvent({ type: "step_timing", step: evt.step, stepDurationMs: evt.stepDurationMs, elapsedMs: evt.elapsedMs });
          }
        });

        // Run the full launch flow: plan → build → preview → deploy.
        // This keeps V2 execution bounded, truthful, and auto-repairing.
        //
        // Item 5a — persist the loop's progress events to the run's durable
        // action_events log (the Activity truth). Persistence runs on the
        // loop's own chain with failures logged and swallowed, so it can
        // NEVER break the run.
        const persistProgressEvent = actionContext
          ? makePersistProgressEvent({
              runId: actionContext.actionRunId,
              userId: actionContext.userId,
            })
          : undefined;
        // Phase 2 deterministic codegen lane (tasks/litt-coder-lane): an
        // explicit pin of a deterministicCodegen model (litt-coder:8k) in
        // AUTO mode runs the strict-JSON pipeline instead of the native
        // tool-calling loop — Studio validates output, performs the writes
        // through the same verified transport, and read-back-verifies.
        // AUTO-only by design: files.write is already a no-approval safe op
        // there, so the lane cannot weaken ACT/PLAN approval gates.
        const useDeterministicLane =
          isDeterministicCodegenModel(cfg.model) && cfg.executionMode === "auto";
        const laneProgress = useDeterministicLane
          ? new ProgressEmitter((evt: ProgressEvent) => {
              streamProgress.emit(evt);
              if (persistProgressEvent) {
                void Promise.resolve(persistProgressEvent(evt)).catch(() => {});
              }
            })
          : streamProgress;
        launchFlowResult = await runWithMeteringContext(
          // Canonical metering (P0): thread identity + feature into the
          // agent run. The v2 loop's per-step emission reads this context
          // (feature "studio-chat"); runId links step events to the
          // agent-billing run so settleRun links the ledger debit to the
          // already-emitted billable attempt events instead of creating a
          // duplicate billable event (P0 invariant).
          {
            clerkId: clerkId ?? undefined,
            projectId: runProjectId ?? undefined,
            runId: agentRunId ?? undefined,
            feature: "studio-chat",
          },
          () => useDeterministicLane
            ? runDeterministicBuildLane({
                userMessage: resolvedMessage,
                projectId: runProjectId ?? "",
                userId,
                transport,
                model: cfg.model ?? "",
                isStaticWorkspace: cfg.isStaticWorkspace,
                signal: executionAbort.signal,
                progress: laneProgress,
              })
            : runLaunchFlow({
          userMessage: resolvedMessage,
          projectId: runProjectId ?? "",
          projectName: cfg.projectName,
          userId,
          transport,
          systemPrompt: cfg.systemPrompt,
          brainBlock: cfg.brainBlock,
          model: cfg.model,
          executionMode: cfg.executionMode,
          enableBuildFix: true,
          isStaticWorkspace: cfg.isStaticWorkspace,
          // Quality loop: the launch flow passes this to the main agent-loop
          // phase (it was silently dropped before AUTO-mode support).
          qualityLoop: cfg.qualityLoop,
          // This turn's image attachments (photo-only sends included):
          // forwarded to the agent loop's current user message.
          images: cfg.userImages,
          enableDeploy: built.kernelResult.decision.routing.mode === "ship",
          requiresExecution: effectiveRequiresExecution,
          // Kernel-classified read-only turn: completion is the read's
          // answer, not a mutation/artifact/preview (launch-flow).
          // Never true on the V1→V2 reroute — a rerouted turn was
          // classified non-execution, so it cannot be inspection.
          readOnly: inspectionTurn,
          // Kernel-classified exec-only turn: completion is the
          // command's output, not a file write (launch-flow). Never
          // true on the reroute for the same reason as readOnly.
          execOnly: execTurn,
          // Kernel-classified media-generation turn: completion is
          // the generated media result, not a site build (launch-flow).
          // Never true on the reroute for the same reason as execOnly.
          mediaOnly: mediaTurn,
          // A production execution request is not complete until the
          // agent-created website entry file is physically present in the
          // verified workspace. This is enforced again after approval
          // resume by the approvals route.
          requireProjectArtifacts: effectiveRequiresExecution,
          evalMetadata: cfg.evalMetadata,
          progress: streamProgress,
          signal: executionAbort.signal,
          actionContext: actionContext ?? undefined,
          conversationId: conversation.id,
          // Item 5a — the loop persists its ProgressEvents to this run's
          // action_events log; the Activity panel reads them back as the
          // single Activity truth.
          persistEvent: persistProgressEvent,
            // P1: Server-derived paid-provider entitlement (never from client).
            allowLittPaidProviders,
          webBrowsingEnabled: cfg.webBrowsingEnabled,
          }),
        );

        v2Result = launchFlowResult.agentLoopResult ?? null;

        // Stream the final text — unless reply text already streamed
        // in segments during the run (D4): the client appends text
        // events, so a second full send would duplicate the answer in
        // the streaming bubble. The done payload below still carries
        // the authoritative final content either way.
        assistantText = launchFlowResult.finalText;
        if (streamedTextSegments === 0) {
          safeEvent({ type: "text", text: assistantText });
        }

        // If V2 paused for approval, persist the paused state and flag it
        let pausedRunId: string | undefined;
        let pausedRunPersistFailed = false;
        if (v2Result?.pendingApproval) {
          try {
            const pausedRun = await createPausedRun({
              userId,
              conversationId: conversation.id,
              projectId: runProjectId ?? "",
              workspaceId: canonicalCtx.workspaceId ?? "",
              toolId: v2Result.pendingApproval.toolId,
              toolCallId: v2Result.pendingApproval.toolCallId,
              inputs: v2Result.pendingApproval.inputs,
              reason: v2Result.pendingApproval.reason,
              pausedMessages: v2Result.pendingApproval.pausedMessages,
              executionMode: canonicalCtx.executionMode,
              systemPrompt: brainBlockV2 + built.systemPrompt + "\n\n" + runtimeContextBlock +
                (webBrowsingEnabled
                  ? ""
                  : "\n\nWeb browsing is OFF for this turn (the user turned the Web browsing switch off in chat). Do not search the web or claim live information; answer from your own knowledge and say plainly that browsing is off."),
              // The paused run stores the run's FIRST pre-mutation
              // checkpoint (the whole-run baseline), not the latest:
              // mutations that landed before this gate are already
              // committed inside later checkpoints, so diffing the resumed
              // run against anything newer would erase them and falsely
              // report "unchanged". Legacy rows kept the latest — their
              // resumes keep the pre-change post-gate-only view.
              checkpointId: v2Result.baselineCheckpoint?.checkpointId ?? v2Result.checkpoint?.checkpointId ?? null,
              // P0 R1: a checkpoint creation failure recorded by the
              // loop rides the record, so the approval resume refuses
              // this run explicitly instead of continuing on an
              // unverified baseline.
              checkpointFailure: v2Result.checkpointFailure ?? null,
              // P0 R5: the run's stable logical identity rides the
              // record, so the resume continues under the same id.
              logicalRunId: v2Result.logicalRunId ?? null,
              // P0 R6: the destructive-action card data rides the
              // record, so the approval card can render the target,
              // dependencies, and blocked status.
              destructiveAction: v2Result.pendingApproval.destructiveAction ?? null,
              actionRunId: actionContext?.actionRunId ?? null,
              qualityLoopState: v2Result.qualityLoopState,
              deferredToolCalls: v2Result.pendingApproval.deferredToolCalls,
              stepsUsed: v2Result.pendingApproval.stepsUsedAtPause,
              hadInterveningMutation: v2Result.pendingApproval.hadInterveningMutationAtPause,
              // Pre-pause call evidence (declared paths + persisted
              // read-backs) — without it the resumed run's verdict would
              // only see post-resume claims.
              priorToolCalls: v2Result.pendingApproval.priorToolCalls,
              // ACC-07 build scope: whether approving this gate grants
              // the build scope, and whether the run already held it.
              buildScope: {
                grants: v2Result.pendingApproval.grantsBuildScope === true,
                authorized: v2Result.pendingApproval.buildScopeApproved === true,
                approvalPauses: v2Result.pendingApproval.approvalPausesAtPause ?? 0,
              },
            });
            pausedRunId = pausedRun.id;
            if (actionContext) {
              try {
                await transitionActionRunEventActivity({
                  runId: actionContext.actionRunId,
                  userId: actionContext.userId,
                  status: "waiting_for_user",
                  eventType: "approval.required",
                  payload: {
                    toolId: v2Result.pendingApproval.toolId,
                    pausedRunId,
                  },
                  message: `Approval required for ${v2Result.pendingApproval.toolId}`,
                  patch: {
                    approvalReference: pausedRunId,
                    currentActivity: `Approval required for ${v2Result.pendingApproval.toolId}`,
                  },
                });
              } catch (approvalRunErr) {
                pausedRunPersistFailed = true;
                studioLog("message:action_run_waiting_transition_failed", {
                  conversationId: conversation.id,
                  userId,
                  actionRunId: actionContext.actionRunId,
                  pausedRunId,
                  errorClass: approvalRunErr instanceof Error ? approvalRunErr.message : "unknown",
                });
              }
            }
          } catch (pausedErr) {
            // If persistence fails, the gate cannot be resumed — there is
            // no pausedRunId for the Approve button to act on. Emitting
            // pending_approval anyway would mount a dead card that can
            // never resolve (2026-09-18 defect: the transcript reconciler
            // then attributed a stale expired run to this message and
            // told the user the approval "expired before a decision was
            // made" within seconds). Fail the turn honestly instead.
            pausedRunPersistFailed = true;
            studioLog("message:paused_run_persist_failed", {
              conversationId: conversation.id,
              projectId: runProjectId,
              userId,
              tool: v2Result.pendingApproval.toolId,
              errorClass: pausedErr instanceof Error ? pausedErr.message : "unknown",
            });
          }

          if (!pausedRunPersistFailed) {
            safeEvent({
              type: "pending_approval",
              toolId: v2Result.pendingApproval.toolId,
              reason: v2Result.pendingApproval.reason,
              inputs: v2Result.pendingApproval.inputs,
              // The brief's explicit constraints ride the live event
              // so the approval card's ledger shows them on first
              // mount, not only after a reload.
              userConstraints: v2Result.pendingApproval.userConstraints,
              pausedRunId,
            });
          }
        }

        // An approval gate that could not be persisted is not actionable —
        // surface it as a failed turn, never as a phantom approval card.
        const actionableApproval = v2Result?.pendingApproval && !pausedRunPersistFailed
          ? v2Result.pendingApproval
          : undefined;
        if (pausedRunPersistFailed) {
          assistantText = "I needed your approval to continue, but the approval request couldn't be saved. Please send your request again and I'll ask for approval once more.";
        }

        // A run that produced no response text cannot be reported as
        // completed — empty provider output is a failure, not success.
        // (A persist-failed approval is not "empty": it failed honestly.)
        const v2Empty = !launchFlowResult?.cancelled
          && !actionableApproval
          && !assistantText.trim();

        // Honest completion: a mutation-required run must never be
        // persisted or reported as "completed" unless the EVIDENCE says
        // so — not the model's own narration, and not a tool's bare
        // success flag either. evaluateCompletion() is the single
        // source of truth also used to label the client work log
        // (StudioTranscript); using it here too means the persisted
        // status and the displayed label can never disagree, and it
        // cross-checks a self-reported successful mutation against the
        // real workspace diff (v2Result.workspaceChange) — a tool can
        // return success:true/mutating:true having written nothing (an
        // exit-0 command whose output never reached disk), and that
        // alone must not establish completion. See
        // completion-evidence.ts for exactly what counts as proof.
        // A read-only inspection turn requires no mutation evidence —
        // demanding it would mark every correct read "not verified"
        // and replace its answer with a failure notice. Its completion
        // evidence is the launch flow's read result (successful tool
        // calls + quality verdict), already reflected in
        // launchFlowResult.success below. An exec-only turn is the
        // same: the command's output is the deliverable, so demanding
        // mutation evidence would fail a command that ran exactly as
        // asked. A media-generation turn is the same again: the
        // generated media result is the deliverable, and its only
        // workspace change is the auto-inserted asset file — demanding
        // site-mutation evidence would fail a generation that
        // delivered exactly what was asked.
        const mutationRequired = effectiveRequiresExecution === true && !inspectionTurn && !execTurn && !mediaTurn;
        const v2ToolCalls = v2Result?.toolCalls ?? [];
        const completionRequirement = {
          mutation: mutationRequired,
          deployment: built.kernelResult.decision.routing.mode === "ship",
        };
        const completionVerdict = (completionRequirement.mutation || completionRequirement.deployment)
          ? evaluateCompletion(completionRequirement, {
              toolCalls: v2ToolCalls.map((c) => ({ toolId: c.toolId, success: c.success, mutating: c.mutating, paths: c.paths, persisted: c.persisted })),
              deployment: deploymentEvidenceFrom(v2ToolCalls),
              workspaceChange: v2Result?.workspaceChange ?? null,
              // Preview evidence comes from the launch flow's own verified
              // status — never a tool's self-report. Only set for build-flow
              // statuses that actually ran a preview phase; "completed"
              // (read-only/exec/media turns have no preview phase) and
              // "cancelled" leave it unset so they are unaffected. A "failed"
              // status alone is not enough: the flow also returns "failed"
              // for pre-preview failures (build checks, missing artifacts)
              // that never launched a preview — previewAttempted distinguishes
              // those so their real error text is not replaced by a preview
              // verdict.
              ...(launchFlowResult &&
              (launchFlowResult.status === "preview_ready" ||
                launchFlowResult.status === "deployed" ||
                (launchFlowResult.status === "failed" &&
                  launchFlowResult.previewAttempted === true))
                ? {
                    preview: {
                      started:
                        launchFlowResult.status !== "failed" ||
                        !!launchFlowResult.previewUrl,
                      ready:
                        launchFlowResult.status === "preview_ready" ||
                        launchFlowResult.status === "deployed" ||
                        !!launchFlowResult.previewUrl,
                      failed: launchFlowResult.status === "failed",
                    },
                  }
                : {}),
            })
          : null;
        const executionNotVerified =
          completionVerdict !== null &&
          !actionableApproval &&
          !v2Result?.pendingApproval &&
          !launchFlowResult?.cancelled &&
          completionVerdict.state !== "complete";
        if (executionNotVerified) {
          // Preserve a specific failure message the launch flow already
          // produced (e.g. TOOL_EXECUTION_UNAVAILABLE names the real cause
          // after two attempts) — it is more honest than a generic one.
          // Only fall back to generated wording when the flow named no
          // specific error. The zero-tool-call case keeps its original,
          // more actionable phrasing; every other evidence-based failure
          // (including the new self-report-vs-diff contradiction) uses
          // evaluateCompletion's own reason, which already names what's
          // actually missing.
          if (!launchFlowResult?.error) {
            assistantText = completionVerdict!.state === "not_started"
              ? "I couldn't complete the requested change: no file operations were performed, so nothing was modified. Please try again."
              : completionVerdict!.reason;
          }
        }

        const v2TimedOut =
          Boolean(launchFlowResult?.cancelled) &&
          isTimeoutAbort(executionAbort.signal);
        if (v2TimedOut) {
          assistantText = timeoutSettlementContent(assistantText);
        }
        const finalMessageStatus: MessageStatus = v2TimedOut
          ? "failed"
          : launchFlowResult?.cancelled
            ? "cancelled"
          : actionableApproval
            ? "awaiting_approval"
            : v2Result?.failedHonestly || executionNotVerified
              ? "failed"
              : launchFlowResult?.success && !v2Empty && !pausedRunPersistFailed
                ? "completed"
                : "failed";

        // Media-show: on a completed turn that resolved a library
        // image, the platform appends the render markdown itself so
        // the image is part of the persisted message (see the
        // resolution above buildPrompt). Failed/cancelled turns stay
        // failure-honest — no success imagery pasted onto them.
        if (mediaShowHit && finalMessageStatus === "completed") {
          assistantText = appendMediaShowToFinalText(assistantText, mediaShowHit);
        }

        // Brain V1 claim verification (V2 lane): correct any status claim
        // that stored evidence contradicts or does not prove, before the
        // text is persisted and sent in `done`.
        const v2ClaimCheck = await applyFinalClaims(assistantText);
        if (v2ClaimCheck.text !== assistantText) {
          assistantText = v2ClaimCheck.text;
          if (v2ClaimCheck.appended) safeEvent({ type: "text", text: v2ClaimCheck.appended });
        }

        // Sources channel (Round 2 diagnosis, defect 2): the loop
        // result's sources persist on the message through this same
        // finalize write (fifth argument). Turns that never searched
        // keep the exact pre-sources 4-arg call shape.
        const v2Sources = v2Result?.sources;
        const statusPersisted = v2Sources && v2Sources.length > 0
          ? await updateMessageStatus(assistantMessage.id, userId, finalMessageStatus, assistantText, v2Sources)
          : await updateMessageStatus(assistantMessage.id, userId, finalMessageStatus, assistantText);
        // PR #1114 Greptile thread 2: the primary failure reason is the
        // durable form of the item-1 live reason — record it on the
        // action run so the messages GET can re-attach it to this
        // message on every reload. Falls back to the assistant text
        // (the previous behavior) when the loop recorded no reason.
        const failureReason = finalMessageStatus === "failed" && v2Result
          ? primaryFailureReason(v2Result)
          : null;
        let actionRunPersistenceFailed = false;
        if (actionContext && finalMessageStatus !== "awaiting_approval") {
          try {
            await transitionActionRun(actionContext.actionRunId, actionContext.userId, finalMessageStatus, {
              currentActivity: finalMessageStatus === "completed"
                ? "Task completed"
                : finalMessageStatus === "cancelled"
                  ? cancelledRunActivity(executionAbort.signal)
                  : "Task failed",
              approvalReference: null,
              failureCode: finalMessageStatus === "failed" ? "TASK_FAILED" : null,
              failureMessage: finalMessageStatus === "failed"
                ? failureReason ?? assistantText.slice(0, 500)
                : null,
            });
          } catch (settleErr) {
            actionRunPersistenceFailed = true;
            studioLog("message:action_run_settle_failed", {
              conversationId: conversation.id,
              userId,
              actionRunId: actionContext.actionRunId,
              status: finalMessageStatus,
              errorClass: settleErr instanceof Error ? settleErr.message : "unknown",
            });
          }
        }
        if (actionContext) {
          const taskStatus = finalMessageStatus === "awaiting_approval"
            ? "waiting_approval"
            : finalMessageStatus === "cancelled"
              ? "cancelled"
              : finalMessageStatus === "completed"
                ? "completed"
                : "failed";
          const verified = finalMessageStatus === "completed"
            && (!v2Result?.qualityLoop || v2Result.qualityLoop.verdict.ok);
          await settleConversationTask(userId, conversation.id, taskStatus, verified, actionContext.actionRunId).catch((taskErr) => {
            studioLog("message:task_settle_failed", {
              conversationId: conversation.id,
              userId,
              actionRunId: actionContext?.actionRunId,
              errorClass: taskErr instanceof Error ? taskErr.message : "unknown",
            });
          });
        }
        if (statusPersisted === false) {
          // The run reached a terminal state but the transcript row did
          // not learn it — the message stays 'streaming' and the GET
          // reconciler is the only line of defense left. Log loudly so
          // this is diagnosable instead of surfacing as a mystery
          // "previous run ended" later.
          studioLog(`message:terminal_status_write_failed mid=${assistantMessage.id}`, {
            conversationId: conversation.id,
            status: finalMessageStatus,
          });
        }
        // Unfinished-draft truth (Duet defect #2): a failed/stopped run
        // that already wrote files must not leave the preview serving
        // its partial output as the finished site. Static workspaces
        // have no git checkpoint to restore, so the settlement records
        // the draft marker in the workspace; a completed run clears
        // it. Best-effort — the marker must never fail a settlement.
        if (v2Transport && v2Result) {
          const runMutated =
            v2Result.toolCalls.some((c) => c.mutating && c.success) ||
            v2Result.workspaceChange?.status === "changed";
          await syncUnfinishedDraftMarker(v2Transport, {
            status: finalMessageStatus,
            mutated: runMutated,
            reason:
              failureReason ??
              v2Result.cancelReason ??
              (finalMessageStatus === "cancelled"
                ? cancelledRunActivity(executionAbort.signal)
                : assistantText.slice(0, 300)),
          });
        }
        // FR-079: the confirmed settled charge for this run, carried into
        // the done payload's execution evidence below (null = no confirmed
        // figure, so the completion surface shows no cost line at all).
        let settledCreditsCharged: number | null = null;
        if (agentRunId) {
          // ACC-01 F6: the settle amount never depended on the agent kind —
          // the old `runtimeAgent ? … : 0` forced every built-in run to
          // settle at 0 even when a reservation existed. Estimate from the
          // same prompt/response sizes the reserve used.
          const actualCredits = estimateCredits(Math.ceil(finalPrompt.length / 4), Math.ceil(assistantText.length / 4), 1, 1);
          settledCreditsCharged = await finishAgentBilling({
            inputTokens: Math.ceil(finalPrompt.length / 4),
            outputTokens: Math.ceil(assistantText.length / 4),
            actualCredits,
            status: finalMessageStatus === "completed"
              ? "completed"
              : finalMessageStatus === "cancelled"
                ? "cancelled"
                : "failed",
          });
        }

        // A cancelled run's partial output must not be persisted as a
        // normal conversation_summary — it would pollute long-term
        // memory with truncated work. Persist memory only for runs that
        // reached a non-cancelled terminal state.
        if (runProjectId && finalMessageStatus !== "cancelled") {
          persistMemory(
            `User: ${message}\n${agentDisplayName}: ${assistantText}`,
            userId,
            runProjectId,
            {
              agentSlug,
              agentInstanceId: runtimeAgent?.agentInstanceId || undefined,
              memoryNamespace: runtimeAgent?.memoryNamespace,
              conversationId: conversation.id,
              memoryType: "conversation_summary",
            },
          ).catch(() => {
            // Best-effort memory persistence — must not leak unhandled rejection
          });
        }

        const launchLatencyMs = launchFlowResult?.totalDurationMs ?? v2Result?.totalDurationMs ?? 0;
        const launchSteps = v2Result?.stepsUsed ?? 0;
        const launchToolCalls = v2Result?.toolCalls.length ?? 0;

        studioLog("message:sent", {
          conversationId: conversation.id,
          projectId: runProjectId,
          userId,
          agentSlug,
          agentInstanceId: runtimeAgent?.agentInstanceId || null,
          provider: routedProvider,
          model: routedModel,
          latencyMs: launchLatencyMs,
          revisionBefore: conversation.revision,
          revisionAfter: newRevision,
          v2: true,
          stepsUsed: launchSteps,
          toolCalls: launchToolCalls,
        });

        safeEvent({
          type: "done",
          userMessage,
          assistantMessage: {
            ...assistantMessage,
            content: assistantText,
            status: finalMessageStatus,
            // `status` describes the MESSAGE STREAM only (completed/failed/cancelled/awaiting_approval).
            // Whether the WORK completed is judged from `execution` below.
            ...(v2Result ? {
              // Sources channel: the run's web sources ride the done
              // payload on the message itself (null when it never
              // searched) so the client lands them with the answer.
              sources: v2Result.sources ?? null,
              execution: {
                mode: built.kernelResult.decision.routing.mode,
                toolCalls: v2Result.toolCalls.map((c) => ({
                  toolId: c.toolId,
                  success: c.success,
                  mutating: c.mutating,
                  paths: c.paths,
                  persisted: c.persisted,
                })),
                deployment: deploymentEvidenceFrom(v2Result.toolCalls),
                workspaceChange: v2Result.workspaceChange ?? null,
                // ACC-05 item 1: a failed run's primary reason rides
                // the evidence so the work log can name the cause —
                // the loop recorded it (contributors / modelFailed /
                // failedHonestly) and only the status used to survive.
                failureReason,
                // FR-079: the run's ACTUAL settled charge rides the
                // evidence so the closing summary can show what the run
                // cost. Only a terminal settle is attached — an
                // awaiting_approval pause has not settled the run's final
                // cost (the resume settles its own segment separately),
                // and an unconfirmed settlement attaches nothing.
                ...(settledCreditsCharged !== null && finalMessageStatus !== "awaiting_approval"
                  ? { billing: { creditsCharged: settledCreditsCharged } }
                  : {}),
              },
            } : {}),
          },
          revision: newRevision,
          provider: routedProvider,
          model: routedModel,
          latencyMs: launchLatencyMs,
          v2: true,
          pendingApproval: actionableApproval ?? undefined,
          launchStatus: launchFlowResult?.status ?? undefined,
          actionRunId: actionContext?.actionRunId,
          actionRunPersistence: actionRunPersistenceFailed ? "failed" : "ok",
          previewUrl: launchFlowResult?.previewUrl ?? undefined,
          productionUrl: launchFlowResult?.productionUrl ?? undefined,
          // Terminal presentation contract (conversational lifecycle
          // repair, 2026-11-29): name the turn's kind from the classifier
          // flags already computed for this run. The client uses it for
          // landing shape only — execution state (landed changes,
          // preview/repair outcomes, terminal status) stays the authority
          // for completion controls.
          turnKind: rerouted
            ? "build"
            : mediaTurn
              ? "media"
              : deployTurn
                ? "deploy"
                : inspectionTurn
                  ? "inspection"
                  : execTurn
                    ? "exec"
                    : "build",
        });
      };

        if (v2Transport && v2Config) {
          await runV2Execution(v2Config, v2Transport, false);
        } else {
          // ── V1 fallback path: stream tool results, then run LLM ──
          if (v1Result?.ranTools) {
            for (const exec of v1Result.toolExecutions) {
              safeEvent({
                type: "tool_execution",
                toolId: exec.toolId,
                success: exec.success,
                summary: exec.summary,
              });
            }
          }

          // streamText receives the execution AbortSignal and propagates
          // it into every provider adapter (fetch signal, SDK request
          // options, stream readers) — an explicit Stop cancels the real
          // underlying HTTP request, not just the local wait. Transport
          // loss never touches this signal.
          let cancelledV1 = executionAbort.signal.aborted;
          let r: Awaited<ReturnType<typeof streamText>> | null = null;
          // The V1 text-only lane attaches NO tools to the model call, but
          // the shared runtime-context block teaches tool-invocation tokens
          // (files.write, path="index.html", …) that the model may echo as
          // text — markup that can never execute here. State the constraint
          // explicitly so the model answers in plain words instead.
          const v1TextPrompt = withV1NoToolsDirective(visionConversation
            ? `${finalPrompt}\n\nAnswer about the attached image(s). If no question was given, briefly describe what is visible. Do not save files or request workspace access.`
            : finalPrompt);
          if (!cancelledV1) {
            try {
              r = await streamText(
                v1TextPrompt,
                (chunk) => {
                  // Suppress late provider callbacks after an abort — a
                  // cancelled run must not keep mutating the response or
                  // writing to the (possibly dead) transport.
                  if (executionAbort.signal.aborted) return;
                  assistantText += chunk;
                  safeEvent({ type: "text", text: chunk });
                },
                {
                  task: visionConversation ? "vision" : "chat",
                  provider: visionConversation || category === "auto" ? undefined : provider,
                  category: visionConversation && category !== "local" && category !== "byok" ? "vision" : category,
                  images: visionConversation ? images : undefined,
                  maxTokens: 2048,
                  modelOverride: visionConversation ? undefined : modelOverride,
                  // One backoff retry per lane on a transient failure
                  // (429 / 5xx / network) before failing over — the
                  // simple-chat fast lane above already passes this;
                  // the main conversation lane never did, so a single
                  // rate-limit blip on each free lane inside one
                  // minute killed the whole turn ("The AI provider
                  // couldn't complete this", Larry 2026-12-18 23:07 ET,
                  // succeeding on manual retry a minute later).
                  providerRetries: 1,
                  providerRetryDelayMs: 750,
                  signal: executionAbort.signal,
                  // P1: Server-side entitlement gates paid providers.
                  // Never from client input — derived from auth above.
                  allowLittPaidProviders,
                  // Canonical metering (P0): the llm.ts failover chain
                  // emits one usage+cost event per provider attempt when
                  // this context is present.
                  metering: {
                    clerkId: clerkId ?? undefined,
                    projectId: runProjectId ?? undefined,
                    feature: "studio-chat",
                  },
                  evalMetadata: {
                    agentSlug,
                    agentMode: "v1-conversation",
                    conversationId: conversation.id,
                    userId,
                    projectId: runProjectId ?? undefined,
                  },
                },
              );
            } catch (streamErr) {
              // A provider abort surfaces here as an AbortError — treat it
              // as the cancellation it is. Any other failure is a real
              // provider error handled by the outer catch.
              if (executionAbort.signal.aborted) {
                cancelledV1 = true;
              } else {
                throw streamErr;
              }
            }
          }

          // Tool-protocol boundary for the text-only path: markup carrying
          // invocation intent (a recognized tool id or call-arg structure)
          // means the model tried to invoke a tool that can never execute
          // on this path. Persisting it as a completed answer was the
          // production defect — fail the run truthfully instead. Markup
          // without intent (quoted examples, orphan tags) is stripped so
          // it never reaches the transcript verbatim.
          const toolRegistryModule = await import("@/lib/litt-intelligence/tool-registry");
          const v1ToolIds = new Set(
            toolRegistryModule.toolRegistry.list().map((t) => t.id),
          );
          const v1MarkupHit = !cancelledV1 && assistantText
            ? findToolCallMarkup(assistantText, v1ToolIds)
            : null;
          if (!cancelledV1 && !v1MarkupHit) {
            assistantText = stripToolCallMarkupText(assistantText);
          }

          // V1→V2 re-route (defense in depth): the model produced tool-call
          // markup naming a WORKSPACE tool while a verified, reachable
          // workspace is in context. The router misclassified an execution
          // request as think (e.g. a bare-filename file edit); retry the
          // turn as a V2 structured-tool execution instead of hard-failing
          // with TOOL_CALL_PARSE_FAILED. Anything else keeps the honest
          // failure below — see resolveV1ToV2Reroute.
          if (!visionConversation && !cancelledV1 && !executionAbort.signal.aborted &&
            v1MarkupHit?.toolId && toolRegistryModule.isWorkspaceTool(v1MarkupHit.toolId)) {
            v2Transport = await connectWorkspaceForExecution();
          }
          const rerouteToolId = resolveV1ToV2Reroute(
            visionConversation ? undefined : v1MarkupHit?.toolId,
            toolRegistryModule.isWorkspaceTool,
            {
              hasWorkspaceTransport: v2Transport !== null,
              fileOpsReachable: v2Transport?.fileOpsReachable !== false,
              aborted: cancelledV1 || executionAbort.signal.aborted,
            },
          );
          if (rerouteToolId !== null && v2Transport !== null) {
            studioLog("message:v1_to_v2_reroute", {
              requestId: rid,
              conversationId: conversation.id,
              projectId: runProjectId,
              userId,
              tool: rerouteToolId,
              errorClass: `v1_to_v2_reroute_${v1MarkupHit?.kind ?? "unknown"}`,
            });
            // The V1 text (unexecutable tool-call markup) already streamed;
            // tell the client the turn is being retried as an executable
            // task before the V2 progress events take over.
            safeEvent({ type: "status", summary: "Retrying as an executable task…" });
            const rerouteCfg = buildV2Config();
            if (await ensureActionRun(rerouteCfg)) {
              await runV2Execution(rerouteCfg, v2Transport, true);
            }
            // Either the V2 execution ran (it owns the final message/run
            // state) or ensureActionRun failed (it already persisted the
            // failure and settled the run) — skip the V1 finalization below.
            return;
          }

          // FR-075 refusal rescue (defense in depth): the pre-lane
          // edit-intent signal keeps clear edit requests out of this
          // lane, but a conservative classifier can still miss — and
          // this lane's model, honestly told no tools are attached,
          // answers an edit request with a no-tools REFUSAL ("I don't
          // have file tools active on this turn") that neither the
          // markup guard above nor the prose-announcement guard below
          // can see. When the refusal answers a message carrying an
          // edit signal and a verified, reachable workspace exists,
          // retry the turn as a V2 execution instead of delivering
          // the refusal. One shot by construction: the V2 path never
          // returns to this finalization. When no workspace can be
          // connected, the refusal is not delivered as a completed
          // answer either — v1RefusalFailed below fails the turn
          // honestly, like the prose stall.
          const v1RefusalHit = !cancelledV1 && assistantText && !v1MarkupHit
            ? detectToollessRefusal(assistantText)
            : null;
          const refusalEditSignal = v1RefusalHit !== null && !visionConversation &&
            !isToolCapabilityQuestion(resolvedMessage) &&
            (hasLooseEditSignal(resolvedMessage) ||
              detectContinuationEditIntent(message, history) !== null);
          if (!visionConversation && v1RefusalHit !== null && refusalEditSignal &&
            !executionAbort.signal.aborted && v2Transport === null) {
            v2Transport = await connectWorkspaceForExecution();
          }
          const refusalReroute = resolveV1RefusalReroute(
            visionConversation ? undefined : v1RefusalHit?.pattern,
            {
              hasWorkspaceTransport: v2Transport !== null,
              fileOpsReachable: v2Transport?.fileOpsReachable !== false,
              aborted: cancelledV1 || executionAbort.signal.aborted,
              userAskedForEdit: refusalEditSignal,
            },
          );
          if (refusalReroute !== null && v2Transport !== null) {
            studioLog("message:v1_refusal_reroute", {
              requestId: rid,
              conversationId: conversation.id,
              projectId: runProjectId,
              userId,
              intent: refusalReroute,
            });
            // The V1 refusal text already streamed; tell the client
            // the turn is being retried as an executable task before
            // the V2 progress events take over.
            safeEvent({ type: "status", summary: "Retrying as an executable task…" });
            const rerouteCfg = buildV2Config();
            if (await ensureActionRun(rerouteCfg)) {
              await runV2Execution(rerouteCfg, v2Transport, true);
            }
            // Either the V2 execution ran (it owns the final message/run
            // state) or ensureActionRun failed (it already persisted the
            // failure and settled the run) — skip the V1 finalization below.
            return;
          }
          const v1RefusalFailed = v1RefusalHit !== null && refusalEditSignal && v1RefusalHit.pattern !== "cant-search-live";

          // Prose tool-intent completion guard (Defect A): the markup
          // detector above cannot see a narration — a reply that
          // ANNOUNCES a lookup ("I'll look that up with a web search")
          // or asks permission for one in prose ("May I proceed?")
          // carries no markup, yet nothing was executed. Such a reply
          // must never settle as a completed answer. When the promised
          // tool is web_search, run the announced lookup for real —
          // the query is rebuilt from the user's question, never from
          // the narration — and let the turn complete with the actual
          // result. On an affirmation turn the question is the
          // recovered original ask (affirmationTarget), not the bare
          // "yes". Anything else (or a failed lookup) fails the turn
          // honestly below via v1Failed.
          let v1ProseHit = !cancelledV1 && assistantText
            ? detectProseToolIntent(assistantText)
            : null;
          // Sources channel (Round 2 diagnosis, defect 2): when the
          // announced lookup below executes for real, its sources
          // persist and ride the done payload like every other lane's.
          let v1Sources: MessageSource[] | undefined;
          if (!webBrowsingEnabled && v1ProseHit?.tool === "web_search") {
            // Browsing off: the announced lookup must NOT execute, and
            // the turn must not fail for announcing it — prepend the
            // plain disclosure and let the answer settle honestly.
            assistantText =
              "Web browsing is off, so I did not search the web for this. " +
              assistantText;
            v1ProseHit = null;
          }
          if (webBrowsingEnabled && !visionConversation && v1ProseHit?.tool === "web_search") {
            try {
              const announced = await executeAnnouncedWebSearch(userId, affirmationTarget ?? message, {
                headers: req.headers,
                history,
              });
              const announcedOk =
                announced.executed &&
                (announced.raw as { success?: boolean } | undefined)?.success === true;
              if (announcedOk) {
                assistantText = announced.text;
                const announcedSources = sourcesFromToolResult(announced);
                if (announcedSources.length > 0) v1Sources = announcedSources;
                safeEvent({ type: "status", summary: "Running the lookup now…" });
                safeEvent({
                  type: "tool_execution",
                  toolId: announced.toolId,
                  success: true,
                  metadata: announced.metadata,
                });
                safeEvent({ type: "text", text: announced.text });
                v1ProseHit = null;
              }
            } catch {
              // Lookup execution failed — the prose hit stands and the
              // turn fails honestly below.
            }
          }

          // Search-refusal rescue (Larry 2026-12-13): browsing is
          // always on, so "I can't search live web sources" never
          // settles. Incomplete ask -> clarify; complete -> search.
          if (
            webBrowsingEnabled && !visionConversation &&
            v1RefusalHit?.pattern === "cant-search-live"
          ) {
            if (detectIncompleteSearchAsk(message)) {
              assistantText = incompleteSearchClarification(message);
              safeEvent({ type: "text", text: assistantText });
            } else {
              try {
                const announced = await executeAnnouncedWebSearch(userId, message, {
                  headers: req.headers,
                  history,
                });
                if (announced.executed && (announced.raw as { success?: boolean } | undefined)?.success === true) {
                  assistantText = announced.text;
                  const s = sourcesFromToolResult(announced);
                  if (s.length > 0) v1Sources = s;
                  safeEvent({ type: "text", text: announced.text });
                }
              } catch { /* keep original; v1Failed path below */ }
            }
          }

          // Defense in depth: streamText now throws on empty provider
          // payloads, but if a run still resolves with no usable text the
          // outcome is failed — never a completed empty response.
          const v1Empty = !cancelledV1 && !assistantText.trim();
          // V1 is read-only pre-LLM inspection + a text-only completion —
          // it has no tools attached and cannot execute a mutation at all
          // (see the "TEMPORARY FALLBACK" docstring above). The guard at
          // the top of this handler (`requiresExecution && !(useV2 &&
          // v2Transport)` → 409) is what's SUPPOSED to keep a genuine
          // build/ship request out of this lane entirely, by rejecting it
          // before V1 ever runs — this check does not replace that guard,
          // it backstops it: if a kernel misclassification (a false
          // negative on `requiresExecution`) or a future refactor ever
          // lets an execution-required turn reach V1 anyway, V1
          // structurally cannot satisfy it, so it must never be reported
          // complete regardless of how confident or detailed the model's
          // text sounds.
          const v1MutationRequired = executionRequired;
          const v1Failed = !cancelledV1 && (v1Empty || v1MarkupHit !== null || v1ProseHit !== null || v1MutationRequired || v1RefusalFailed);
          const v1TimedOut = cancelledV1 && isTimeoutAbort(executionAbort.signal);
          const v1MessageStatus: MessageStatus = v1TimedOut
            ? "failed"
            : cancelledV1
              ? "cancelled"
              : v1Failed
                ? "failed"
                : "completed";
          let v1FinalContent = v1TimedOut
            ? timeoutSettlementContent(assistantText)
            : v1MarkupHit
            ? "The model produced a tool call in a format this run cannot execute, so nothing was executed."
            : v1ProseHit
              ? "The assistant described a lookup instead of running it, so no search was performed and the question was not answered. Please try again."
              : v1MutationRequired || v1RefusalFailed
              ? "This request needs file operations, but no executable workspace was available for this turn, so nothing was created or changed. Please try again."
              : assistantText ||
                  (v1Empty
                    ? "The model returned an empty response — nothing was produced. Send the request again to retry."
                    : undefined);
          // Media-show: a completed text-lane turn that resolved a
          // library image gets the render markdown appended by the
          // platform (see the resolution above buildPrompt) — this is
          // the exact lane the 2026-12-05 live failure travelled. The
          // appended block is also streamed as a final text event so
          // the live transcript renders the image immediately, not
          // only after a reload from the persisted record.
          if (mediaShowHit && v1MessageStatus === "completed" && v1FinalContent) {
            const extended = appendMediaShowToFinalText(v1FinalContent, mediaShowHit);
            if (extended !== v1FinalContent) {
              v1FinalContent = extended;
              // The terminal done event carries assistantText — keep
              // it identical to the persisted record so the client's
              // settled message includes the image without a reload.
              assistantText = extended;
              safeEvent({ type: "text", text: `\n\n${mediaShowMarkdown(mediaShowHit)}` });
            }
          }
          // Brain V1 claim verification (V1 lane): same evidence check as
          // V2, before persistence and the done event; keep assistantText
          // identical to the persisted record.
          if (v1FinalContent) {
            const v1ClaimCheck = await applyFinalClaims(v1FinalContent);
            if (v1ClaimCheck.text !== v1FinalContent) {
              v1FinalContent = v1ClaimCheck.text;
              assistantText = v1FinalContent;
              if (v1ClaimCheck.appended) safeEvent({ type: "text", text: v1ClaimCheck.appended });
            }
          }
          // Sources persist through the finalize write (fifth
          // argument) only when the announced lookup produced them —
          // every other V1 turn keeps the exact pre-sources call.
          if (v1Sources) {
            await updateMessageStatus(assistantMessage.id, userId, v1MessageStatus, v1FinalContent, v1Sources);
          } else {
            await updateMessageStatus(assistantMessage.id, userId, v1MessageStatus, v1FinalContent);
          }
          // FR-079: confirmed settled charge, carried into this path's
          // done payload below (null = no confirmed figure to show).
          let v1SettledCreditsCharged: number | null = null;
          if (agentRunId) {
            // ACC-01 F6: see the V2 settle site — built-in runs settle a
            // real estimated amount, not a forced 0.
            const actualCredits = estimateCredits(Math.ceil(finalPrompt.length / 4), Math.ceil(assistantText.length / 4), 1, 1);
            v1SettledCreditsCharged = await finishAgentBilling({
              inputTokens: Math.ceil(finalPrompt.length / 4),
              outputTokens: Math.ceil(assistantText.length / 4),
              actualCredits,
              status: v1MessageStatus === "completed" ? "completed" : v1MessageStatus === "cancelled" ? "cancelled" : "failed",
            });
          }

          // Skip memory persistence for cancelled, empty, and markup-failed
          // runs — partial or protocol-broken output must not become a
          // normal conversation_summary in long-term memory.
          if (runProjectId && !cancelledV1 && !v1Failed) {
            persistMemory(
              `User: ${message}\n${agentDisplayName}: ${assistantText}`,
              userId,
              runProjectId,
              {
                agentSlug,
                agentInstanceId: runtimeAgent?.agentInstanceId || undefined,
                memoryNamespace: runtimeAgent?.memoryNamespace,
                conversationId: conversation.id,
                memoryType: "conversation_summary",
              },
            ).catch(() => {
              // Best-effort memory persistence — must not leak unhandled rejection
            });
          }

          studioLog("message:sent", {
            conversationId: conversation.id,
            projectId: runProjectId,
            userId,
            agentSlug,
            agentInstanceId: runtimeAgent?.agentInstanceId || null,
            provider: r?.provider,
            latencyMs: r?.latencyMs ?? 0,
            revisionBefore: conversation.revision,
            revisionAfter: newRevision,
            v2: false,
          });

          if (cancelledV1) {
            // The reason taxonomy matches the outer catch: a deadline
            // abort is a timeout, never a user stop (this branch used
            // to hardcode "user_stop" for every abort source, and
            // logged nothing — a V1-lane cancellation was invisible in
            // logs and mislabeled on the wire).
            studioLog("message:cancelled", {
              conversationId: conversation.id,
              userId,
              agentSlug,
              ...describeExecutionAbort(executionAbort.signal),
            });
            safeEvent({
              type: "cancelled",
              reason: isTimeoutAbort(executionAbort.signal) ? "timeout" : "user_stop",
            });
          }
          if (v1MarkupHit) {
            // Same contract as V2's tool_call_parse_failed — the run could
            // not execute the model's intended call, so it is a classified
            // failure, not a done card.
            studioLog("message:tool_call_markup_in_text", {
              requestId: rid,
              conversationId: conversation.id,
              projectId: runProjectId,
              userId,
              provider: r?.provider,
              model: r?.model,
              errorClass: `tool_call_markup_${v1MarkupHit.kind}`,
              tool: v1MarkupHit.toolId,
            });
            safeEvent({
              type: "error",
              code: "TOOL_CALL_PARSE_FAILED",
              message: "The model produced a tool call in a format this run cannot execute. Nothing was executed.",
              revision: newRevision,
              // A non-execution turn's failure is a conversation failure,
              // not a build failure: the client keeps it to the composer's
              // single error surface (2026-12-20 voice-provider lane).
              ...(!executionRequired ? { turnKind: "conversation" as const } : {}),
            });
          } else if (v1ProseHit) {
            // Same contract as the markup failure: the model's intended
            // action never executed, so the turn is a classified
            // failure, not a done card (Defect A).
            studioLog("message:prose_tool_intent_in_text", {
              requestId: rid,
              conversationId: conversation.id,
              projectId: runProjectId,
              userId,
              provider: r?.provider,
              model: r?.model,
              errorClass: `prose_tool_intent_${v1ProseHit.kind}`,
              tool: v1ProseHit.tool,
            });
            safeEvent({
              type: "error",
              code: "PROSE_TOOL_INTENT",
              message: "The assistant described a lookup instead of running it. Nothing was executed.",
              revision: newRevision,
              ...(!executionRequired ? { turnKind: "conversation" as const } : {}),
            });
          } else if (v1Empty) {
            // Truthful terminal state for an empty provider payload: an
            // explicit classified error (with the bumped revision so the
            // client's next send doesn't 409 on a stale expectedRevision).
            studioLog("message:empty_provider_response", {
              conversationId: conversation.id,
              projectId: runProjectId,
              userId,
              agentSlug,
              provider: r?.provider,
              model: r?.model,
              latencyMs: r?.latencyMs ?? 0,
              finishReason: r?.finishReason,
              failover: r?.failover,
            });
            safeEvent({
              type: "error",
              code: "EMPTY_PROVIDER_RESPONSE",
              message: "The AI provider returned an empty response.",
              revision: newRevision,
              ...(!executionRequired ? { turnKind: "conversation" as const } : {}),
            });
          } else {
            safeEvent({
              type: "done",
              userMessage,
              assistantMessage: {
                ...assistantMessage,
                content: v1TimedOut ? (v1FinalContent ?? assistantText) : assistantText,
                status: v1MessageStatus,
                ...(v1Sources ? { sources: v1Sources } : {}),
                // V1 is the read-only fallback: it can inspect but never
                // mutate. Report the evidence bar and the (read-only) calls so
                // a build request answered here shows as NOT started, never
                // as completed work.
                execution: {
                  mode: built.kernelResult.decision.routing.mode,
                  toolCalls: (v1Result?.toolExecutions ?? []).map((exec) => ({
                    toolId: exec.toolId,
                    success: exec.success,
                    mutating: false,
                  })),
                  deployment: null,
                  // FR-079: the turn's ACTUAL settled charge, when the
                  // settlement confirmed one — same display contract as
                  // the V2 path above.
                  ...(v1SettledCreditsCharged !== null
                    ? { billing: { creditsCharged: v1SettledCreditsCharged } }
                    : {}),
                },
              },
              revision: newRevision,
              provider: r?.provider,
              model: r?.model,
              latencyMs: r?.latencyMs ?? 0,
              // Terminal presentation contract (2026-11-29): the V1 lane
              // is the read-only text fallback — a conversation turn by
              // construction; it can never land changes.
              turnKind: "conversation",
            });
          }
        }
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : "LLM provider unavailable";
        // An explicit execution abort wins over a provider error — a
        // cancelled run is persisted/reported as "cancelled" and must NOT
        // also emit a generic "error" event for the same Stop.
        const cancelledBySignal = executionAbort.signal.aborted;
        // A deadline abort is a timeout, not a user cancellation — the
        // record must say so (Duet defect #3).
        const timedOutBySignal = cancelledBySignal && isTimeoutAbort(executionAbort.signal);
        if (!cancelledBySignal) {
          console.error(`[messages-route:${rid}] Stream failed:`, errorMsg, err instanceof Error ? err.stack : "");
        }
        // Persist WHY the run failed on the transcript row — a failed
        // message with empty content collapses to the generic stale-stream
        // fallback on reload and the real error is only in logs.
        const failureNote = assistantText.trim().length > 0
          ? `${assistantText.trimEnd()}\n\nThe run failed: ${errorMsg}`
          : `The run failed before it could produce a result: ${errorMsg}`;
        await updateMessageStatus(
          assistantMessage.id,
          userId,
          timedOutBySignal ? "failed" : cancelledBySignal ? "cancelled" : "failed",
          timedOutBySignal
            ? timeoutSettlementContent(assistantText)
            : cancelledBySignal
              ? assistantText || undefined
              : failureNote,
        );
        if (actionContext) {
          try {
            await transitionActionRun(
              actionContext.actionRunId,
              actionContext.userId,
              timedOutBySignal ? "failed" : cancelledBySignal ? "cancelled" : "failed",
              {
                currentActivity: cancelledBySignal ? cancelledRunActivity(executionAbort.signal) : "Task failed",
                failureCode: cancelledBySignal ? null : "TASK_FAILED",
                failureMessage: cancelledBySignal ? null : errorMsg.slice(0, 500),
              },
            );
          } catch (settleErr) {
            studioLog("message:action_run_error_settle_failed", {
              conversationId: conversation.id,
              userId,
              actionRunId: actionContext.actionRunId,
              errorClass: settleErr instanceof Error ? settleErr.message : "unknown",
            });
          }
        }
        if (agentRunId) {
          await finishAgentBilling({
            inputTokens: 0,
            outputTokens: 0,
            actualCredits: 0,
            status: timedOutBySignal ? "failed" : cancelledBySignal ? "cancelled" : "failed",
            ...(cancelledBySignal && !timedOutBySignal ? {} : { error: errorMsg }),
          });
        }
        studioLog(timedOutBySignal ? "message:timed_out" : cancelledBySignal ? "message:cancelled" : "message:failed", {
          conversationId: conversation.id,
          userId,
          agentSlug,
          errorClass: cancelledBySignal ? undefined : errorMsg,
          // Voice round-3 diagnosis (2026-12-22): a cancelled settlement
          // here has three mutually exclusive sources, distinguishable
          // ONLY by the abort reason — the cancel endpoint (bare abort;
          // reason is an AbortError), the turn deadline
          // (hard_timeout_<ms>), and graceful shutdown (an Error naming
          // the received signal). The reason used to be discarded at
          // this exact point, which made a no-Stop "Cancelled."
          // settlement (Larry's 2026-12-22 voice retest) impossible to
          // attribute from logs. Record kind + reason so the next
          // occurrence is provable from this one line.
          ...(cancelledBySignal ? describeExecutionAbort(executionAbort.signal) : {}),
        });
        if (cancelledBySignal) {
          safeEvent({ type: "cancelled", reason: timedOutBySignal ? "timeout" : "user_stop" });
          safeEvent({
            type: "done",
            userMessage,
            assistantMessage: {
              ...assistantMessage,
              // A self-settled timeout is a failure with the honest
              // line, distinct from Larry's own Stop (cancelled).
              // The client keys voice recovery + Retry off failed.
              content: timedOutBySignal
                ? timeoutSettlementContent(assistantText)
                : assistantText,
              status: (timedOutBySignal ? "failed" : "cancelled") as MessageStatus,
            },
            revision: newRevision,
            ...(timedOutBySignal && !executionRequired
              ? { turnKind: "conversation" as const }
              : {}),
          });
        } else {
          safeEvent({
            type: "error",
            message: errorMsg,
            partialText: assistantText || undefined,
            // The revision RPC already bumped the conversation — the client
            // MUST learn the new revision even on failure, or its next send
            // posts a stale expectedRevision and gets a 409.
            revision: newRevision,
            ...(isEmptyProviderResponse(err) ? { code: "EMPTY_PROVIDER_RESPONSE" } : {}),
            // One failure, one surface (2026-12-20): when the turn never
            // required execution, this is a conversational failure — the
            // client shows it only in the composer, not also as a top
            // banner and a transcript failure card.
            ...(!executionRequired ? { turnKind: "conversation" as const } : {}),
          });
        }
      } finally {
        silenceWatchdog.stop();
        clearInterval(heartbeatTimer);
        clearInterval(livenessTimer);
        unregisterExecution(conversation.id, executionKey);
        if (!transportOpen) {
          studioLog("message:execution_finished_after_disconnect", {
            requestId: rid,
            conversationId: conversation.id,
            projectId: runProjectId,
            userId,
            clientRequestId,
          });
        }
        console.error(`[messages-route:${rid}] finally: emitting [DONE]`);
        safeEnqueue(encoder.encode("data: [DONE]\n\n"));
        try {
          controller.close();
          console.error(`[messages-route:${rid}] controller.close() succeeded`);
        } catch (e) {
          console.error(`[messages-route:${rid}] controller.close() failed:`, e instanceof Error ? e.message : String(e));
        }
        if (req.signal) {
          req.signal.removeEventListener("abort", onReqAbort);
        }
      }
    },
    cancel(reason) {
      // Downstream stopped consuming — mark the transport detached so SSE
      // writes become no-ops. The execution itself keeps running: only the
      // explicit cancel endpoint may abort it.
      console.error(`[messages-route:${rid}] stream cancelled by downstream:`, reason);
      markTransportDetached("downstream_cancel");
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}

/**
 * GET /api/studio/conversations/[conversationId]/messages
 * Returns all messages for a conversation, scoped by owner.
 */
async function getHandler(req: NextRequest, routeCtx: RouteParams) {
  const { userId } = await auth(req);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { conversationId: convId } = await (routeCtx?.params ?? Promise.resolve({ conversationId: "" }));
  const conversation = await getConversation(convId, userId);
  if (!conversation) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const messages = await listMessages(conversation.id, userId);

  // Rehydration: a run paused for ACT-mode approval survives reload only in
  // agent_paused_runs — the message row has no pending_approval column, and
  // the messages.status CHECK constraint does not (yet) accept
  // 'awaiting_approval', so a paused message can persist as 'streaming'.
  // The paused run row is authoritative: attach it to the latest assistant
  // message whenever its status still reflects an open turn.
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  if (
    lastAssistant?.status === "awaiting_approval" ||
    lastAssistant?.status === "streaming"
  ) {
    try {
      const pendingRun = await getPendingPausedRunForConversation(conversation.id, userId);
      if (pendingRun) {
        lastAssistant.pendingApproval = {
          toolId: pendingRun.toolId,
          reason: pendingRun.reason,
          pausedRunId: pendingRun.id,
          inputs: pendingRun.inputs,
          // Reload rehydration: the paused-run record has no
          // constraints column, but the gated compose inputs carry
          // the server-stamped userConstraints — surface them so
          // the ledger keeps the explicit lines after reload.
          userConstraints: Array.isArray(pendingRun.inputs?.userConstraints)
            ? pendingRun.inputs.userConstraints.filter(
                (c): c is string => typeof c === "string",
              )
            : undefined,
        };
      } else if (!getActiveExecution(conversation.id)) {
        // A 'streaming' message is only condemned once it has gone quiet:
        // the running execution heartbeats updated_at every ~30s, so a
        // fresh timestamp means the run is provably alive on SOME instance
        // (or its send is still racing registration). 'awaiting_approval'
        // carries no such liveness signal — the gate state is checked
        // immediately.
        const streamingStale =
          lastAssistant.status === "streaming" &&
          Boolean(lastAssistant.updatedAt) &&
          Number.isFinite(Date.parse(lastAssistant.updatedAt)) &&
          Date.now() - Date.parse(lastAssistant.updatedAt) > STALE_STREAMING_MESSAGE_MS;
        const consultRun =
          lastAssistant.status === "awaiting_approval" || streamingStale;

        // The open turn has no resumable gate — the pause died without a
        // writeback (TTL expiry, or a decision writeback that missed).
        // Reconcile the message to a truthful terminal state instead of
        // leaving "Waiting for your approval" mounted forever.
        //
        // A paused message can also persist as 'streaming' when the
        // 'awaiting_approval' status write failed, and a resumed run never
        // registers in the in-process execution registry — so the durable
        // run record is consulted for EITHER status before the message is
        // condemned. The run row is authoritative for what happened: its
        // runError/runResult carry the real outcome, never a generic
        // fallback.
        //
        // Precision guard: the latest run is only this message's gate when
        // it was created after the message. Without this, a STALE run from
        // the conversation's history (e.g. an approval that expired
        // yesterday) is attributed to a fresh approval whenever the
        // pending lookup misses — row persist failure, replication lag —
        // and the user sees "expired before a decision was made" within
        // seconds of the request (2026-09-18 defect). An unrelated run
        // leaves the message alone instead of writing a bogus note.
        const latestRun = consultRun
          ? await getLatestPausedRunForConversation(conversation.id, userId)
          : null;
        const gateRun =
          latestRun &&
          pausedRunBelongsToMessage(latestRun.createdAt, lastAssistant.createdAt)
            ? latestRun
            : null;
        // A pending gate that missed the pending lookup, or an approved run
        // still processing/just claimed, owns this message's writeback —
        // leave the message alone while the resumed run is in flight.
        let ownedByLiveRun = false;
        if (gateRun?.status === "expired") {
          const note = `${lastAssistant.content || "Approval was required."}\n\nThis approval expired before a decision was made — send the request again to continue.`;
          const persisted = await updateMessageStatus(lastAssistant.id, userId, "cancelled", note);
          if (persisted !== false) {
            lastAssistant.status = "cancelled";
            lastAssistant.content = note;
          }
        } else if (gateRun?.status === "rejected") {
          const note = `${lastAssistant.content || "Approval was required."}\n\nDeclined — the gated action was not performed.`;
          const persisted = await updateMessageStatus(lastAssistant.id, userId, "completed", note);
          if (persisted !== false) {
            lastAssistant.status = "completed";
            lastAssistant.content = note;
          }
        } else if (gateRun?.status === "approved" && gateRun.runStatus === "failed") {
          // The resumed run died without a transcript writeback — the
          // process was killed mid-flight and the stale-run watchdog
          // marked it failed. Reconcile the dead approval card to a
          // truthful terminal state instead of leaving it mounted.
          const note = `${lastAssistant.content || "Approval was required."}\n\nThe approved run failed before it could finish${gateRun.runError ? ` — ${gateRun.runError}` : ""}. Send the request again to retry.`;
          const persisted = await updateMessageStatus(lastAssistant.id, userId, "failed", note);
          if (persisted !== false) {
            lastAssistant.status = "failed";
            lastAssistant.content = note;
          }
        } else if (gateRun?.status === "approved" && gateRun.runStatus === "completed") {
          // The resumed run finished but its transcript writeback missed.
          // Reconcile to the recorded outcome — a nested gate whose row
          // was never persisted is a dead card and must surface as failed.
          const result = gateRun.runResult;
          const note = result?.pendingApproval
            ? `${lastAssistant.content || "Approval was required."}\n\nThe run reached a follow-up approval that could not be persisted — send the request again to retry.`
            : result?.finalText?.trim() ||
              `${lastAssistant.content || "Approval was required."}\n\nThe run finished, but its final response was lost — check the workspace for changes.`;
          const status = result?.pendingApproval
            ? "failed"
            : result?.cancelled
              ? "cancelled"
              : "completed";
          const persisted = await updateMessageStatus(lastAssistant.id, userId, status, note);
          if (persisted !== false) {
            lastAssistant.status = status;
            lastAssistant.content = note;
          }
        } else if (gateRun) {
          ownedByLiveRun = true;
        }
        // approved/processing gates own their writeback — leave the
        // message alone while the resumed run is in flight.

        if (!ownedByLiveRun && !gateRun && streamingStale) {
          // No active execution, no durable run record, and the message
          // stopped reporting — the executor is gone (process restart,
          // crash, or an execution that outlived its in-memory registry
          // entry). Persist a truthful terminal state so reload cannot
          // resurrect the message as an active thinking indicator.
          const fallbackContent = lastAssistant.content?.trim()
            ? lastAssistant.content
            : "The previous run ended before it produced a result — the server lost the execution before it could write an outcome (a restart or crash). Retry the request to run it again.";
          const persisted = await updateMessageStatus(
            lastAssistant.id,
            userId,
            "failed",
            fallbackContent,
          );
          if (persisted !== false) {
            lastAssistant.status = "failed";
            lastAssistant.content = fallbackContent;
          }
        }
      }
    } catch {
      // Non-fatal — transcript still loads; the approval card just won't remount.
    }
  }

  // PR #1114 Greptile thread 2: re-attach failure reasons. The live
  // send's done event carries the reason once; message storage does
  // not, so without this a reload loses it — and approval-resume
  // failures never reach the client as execution data at all. The
  // durable record is the action run's failureMessage, written at
  // settle on BOTH paths (initial send + approval resume) with the
  // run's primary failure reason. Pair runs back onto the failed
  // messages they produced. Best-effort: a transcript must never fail
  // to load because reason read-back did.
  try {
    const needsReason = messages.some(
      (m) => m.role === "assistant" && m.status === "failed" && !m.failureReason,
    );
    // Verdict persistence (builder bounded package item 4): a run
    // that settled "completed" with failed Completeness/Brief
    // gallery checks must reload with those verdicts — message
    // storage carries no toolActivity, so without this read-back
    // the result card returns as an unqualified "Site ready!". The
    // durable record is the action run's build_result events.
    const needsVerdicts = messages.some(
      (m) =>
        m.role === "assistant" &&
        (m.status === "completed" || m.status === "failed") &&
        !(m.toolActivity && m.toolActivity.length > 0),
    );
    if (needsReason || needsVerdicts) {
      const runs = await listActionRuns(userId, { conversationId: conversation.id, limit: 100 });
      if (needsReason) {
        const reasons = failureReasonByMessageId(messages, runs);
        for (const message of messages) {
          const reason = reasons.get(message.id);
          if (reason && !message.failureReason) message.failureReason = reason;
        }
      }
      if (needsVerdicts) {
        const pairs = checkVerdictRunByMessageId(messages, runs);
        const byId = new Map(messages.map((m) => [m.id, m]));
        await Promise.all(
          [...pairs.entries()].map(async ([messageId, runId]) => {
            const message = byId.get(messageId);
            if (!message) return;
            try {
              const events = await listActionEvents(runId, userId, { limit: 500 });
              const verdicts = checkVerdictsFromEvents(events);
              if (verdicts.length > 0) message.toolActivity = verdicts;
            } catch {
              // Per-run best-effort: one unreadable event log must
              // not strip the other messages' verdicts.
            }
          }),
        );
      }
    }
  } catch {
    // Non-fatal — transcript still loads, just without restored
    // reasons/verdicts.
  }

  return NextResponse.json({ messages, revision: conversation.revision });
}

export const POST = withRateLimit(postHandler, 60, 60);
export const GET = withRateLimit(getHandler, 200, 60);
