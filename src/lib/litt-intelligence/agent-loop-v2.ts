/**
 * LiTT Agent Loop V2 — bounded multi-step tool-calling loop.
 *
 * State machine: request → call_llm → validate → permission → execute →
 *   observe → check_limits → (loop or finish)
 *
 * Key design decisions:
 * - Native structured tool calling only. No text-parsed fake tool calls.
 * - Loop detection: cancel after 3 identical tool calls with no
 *   intervening workspace mutation or materially different result.
 * - Checkpoint before every meaningful mutation (per-mutation rollback points).
 * - Hard limits: max steps, max runtime, max output, max retries.
 * - Terminal server's isBlockedCommand() remains authoritative security.
 */

import "server-only";

import { createHash, randomUUID } from "crypto";
import { trimBrainForToolRequest } from "@/lib/brain-context";
import { postRunCheckpointLabel } from "@/lib/studio/checkpoint-pairs";
import { emitUsageEvent, getMeteringContext } from "@/lib/metering";
import { calculateLlmCost } from "@/lib/llm-cost-engine";
import type { CheckpointInfo, WorkspaceTransport } from "./workspace-transport";
import { ProgressEmitter, type ProgressEvent } from "./progress-events";
import { PermissionEngine, type ExecutionMode, type ToolPermissionInfo } from "./permission-engine";
import { buildScopeApprovalReason, buildScopeCoversTool, isBuildScopeTool } from "./build-scope";
import { callLLMWithTools, toOpenRouterTools, buildToolResultMessage, buildAssistantToolCallMessage, summarizeToolResult, AllRoutesFailedError, AgentBudgetExhaustedError, sanitizeRouteAttempts, type ToolDefinition, type ToolCallRequest, type ToolCallResult, type LLMMessage, type RoutePlanSummary, type ModelTransitionRecord, type RouteAttemptFailure } from "./llm-tool-calling";
// Re-exported so launch-flow can seed a continued loop's messages.
export type { LLMMessage };
import type { LLMCallMetadata } from "@/lib/evals/braintrust";
import { runBuildFixLoop, type BuildFixLoopResult } from "./build-fix-loop";
import { buildFilesWriteRecoveryMessage, buildPatchRecoveryMessage, existingPageOverwriteError, generatedWriteChunkError, simulatePatchResult, validateApplyPatchInputs, validateFilesWriteInputs } from "./patch-validation";
import { computeWorkspaceChange, workspaceChangeFromVolumeListing, workspaceChangeFromDirectReads } from "./workspace-change-producer";
import { checkRequestedLiteral, extractExpectedLiteral, requestedLiteralFailureMessage, requestedLiteralRepairPrompt } from "./requested-literal";
import { checkInstructionLeakage, instructionLeakageFailureMessage } from "./instruction-leakage";
import {
  DESTRUCTIVE_GATE_STREAK_LIMIT,
  assessDestructiveAction,
  destructiveApprovalReason,
  destructiveLoopError,
  destructiveTargetFor,
  isDestructiveTool,
  trailingDestructiveStreak,
  unidentifiedDestructiveTargetError,
  type DestructiveActionAssessment,
} from "./destructive-action";
import { extractLocalAssetRefs } from "@/lib/deployments/user-deployment";
import { checkTextContrast, textContrastDiagnostics, textContrastFailureMessage, textContrastRepairPrompt, textContrastUnverifiableNote } from "./text-contrast";
import { checkHeaderNav, checkRenderedLayout, headerNavDiagnostics, headerNavFailureMessage, renderedLayoutDiagnostics, renderedLayoutFailureMessage, renderedLayoutRepairPrompt } from "./rendered-layout";
import { checkSiteQuality, siteQualityDiagnostics, siteQualityFailureMessage } from "./site-quality";
import { checkDesignContract, designContractDiagnostics, designContractFailureMessage } from "./design-contract";
import { checkImageTopics, imageTopicDiagnostics, imageTopicFailureMessage } from "./image-topic-check";
import {
  applyHeadlineCompletion,
  extractExactHeroHeadline,
  extractHeadlineEditRequest,
  headlineEditFailureMessage,
  headlineVerifiedNote,
  inspectHeadline,
  pageHeadlineText,
  syncImageAltWithHeadline,
} from "./headline-edit";
import { checkSiteCompleteness, siteCompletenessNote } from "./site-completeness";
import {
  briefGalleryNote,
  inspectBriefGallery,
  refusedSectionsFromBrief,
  requestedGalleryPhotoCount,
  refusedSectionsInHtml,
  sectionsFromBrief,
  userConstraintsFromBrief,
} from "./brief-sections";
import {
  applyServiceDescriptionRepairs,
  applyServicesCompletion,
  briefServicesNote,
  extractBriefServices,
  inspectBriefServices,
  removeUnlistedServiceCards,
} from "./brief-services";
import {
  captureRunStartSnapshot,
  confineFileWideClaims,
  serviceProvenanceForPage,
  settleRunScopeDiff,
  type RunStartSnapshot,
} from "./run-scope-diff";
import {
  checkFabricatedContent,
  fabricationFailureMessage,
  providedFactsText,
  NO_INVENTED_FACTS_PROMPT,
  type FabricationViolation,
} from "@/lib/publish/fabrication-guard";
import {
  coverageFlagsNote,
  isPlaceholderScannablePath,
  placeholderFlagsNote,
  settleFabricationWithPlaceholders,
  verifiedFilesNote,
  type FactSubstitution,
} from "@/lib/publish/placeholder-settlement";
import { designSpecPromptForRun, loadProjectDesignSpec } from "./design-spec-flow";
import { studioLog } from "@/lib/studio/logger";
import { DEPLOY_ONLY_PROMPT_NOTE, DEPLOY_TOOL_IDS, NO_DEPLOY_PROMPT_NOTE, deployOnlyRefusalError, instructionRequestsDeploy, isBlockedInDeployOnlyRun, isDeployOnlyInstruction, isDeployTool, noDeployRefusalError } from "./deploy-intent";
import { TEXT_ONLY_EDIT_PROMPT_NOTE, isBlockedInTextOnlyEditRun, textOnlyEditRefusalError } from "./edit-scope";
import { primaryFailureReason, settleRunOutcome, type RunFailureContributor } from "./run-settlement";
import { approvalReasonWithTarget } from "./approval-target";
import { cleanSearchText } from "./search-text";
import { MAX_MESSAGE_SOURCES } from "./search-sources";
import { unwrapUntrustedContent } from "./untrusted-content";
import type { MessageSource } from "@/lib/studio/types";
import {
  createdFilesFromDiff,
  type WorkspaceChangeEvidence,
} from "@/lib/studio/completion-evidence";
import { recordModelFailure } from "./provider-registry";
import {
  FILE_WRITE_TOOL_IDS,
  NO_BUILD_CAPABLE_MODEL,
  findModelRecord,
  getModelConfigSource,
  recordHealthOutcome,
  selectBuildModel,
} from "./model-registry";
import { toolRegistry } from "./tool-registry";
import type { ActionExecutionContext } from "@/lib/action-runtime";
import { resolveAvailableCapabilities } from "./capabilities";
import type { LiTTToolDefinition } from "./types";
import {
  buildMissingStageDeclarationPrompt,
  buildQualityLoopPrompt,
  buildRedesignPrompt,
  finalizeQualityLoop,
  harvestStageMarkers,
  MAX_DESIGN_PASSES,
  MAX_MARKER_REPROMPTS,
  missingDeclarableStages,
  noteBuildArtifacts,
  noteBuildFix,
  noteDeployment,
  noteToolResult,
  noteMutationReadBack,
  noteStaticArtifactCheck,
  noteStaticVisualAudit,
  runQualityInspection,
  snapshotQualityLoopSession,
  startQualityLoopSession,
  verifyLiveUrl,
  type InspectionResult,
  type QualityFinale,
  type QualityLoopSession,
  type QualityLoopSnapshot,
  applyQualityVerdictToFinalText,
  stripQualityStageMarkers,
  stripWrittenFileDumps,
  userAskedToSeeFileContents,
  type WrittenFileContent,
} from "./quality-loop-flow";
import type { QualityTaskScope } from "./quality-loop";
// LiTT Tool Orchestrator (fix/litt-tool-orchestrator): goal → capability
// planning, tool health, reference-match workflow, run observability.
import { planCapabilities, buildCapabilityPlanPrompt } from "./capability-planner";
import {
  resolveToolHealth,
  filterOfferableTools,
  buildToolHealthPromptNote,
} from "./tool-health";
import {
  isReferenceMatchRequest,
  extractReferenceUrls,
  REFERENCE_MATCH_WORKFLOW,
} from "./reference-match";
import {
  startRunObservability,
  recordToolsOffered,
  recordToolCall as recordObsToolCall,
  recordApproval as recordObsApproval,
  recordFallback as recordObsFallback,
  recordVerificationEvidence,
  finishRunObservability,
  friendlyActivityLabel,
} from "./run-observability";
import { isTerminalOwnerUser } from "@/lib/terminal-owner";

/**
 * Apply the Tool Orchestrator prompts to a loop config (Parts A, B, H).
 * Idempotent per config object — safe to call on both the initial run
 * and the approval-resume path (which rebuilds cfg from the original
 * config and would otherwise lose the orchestration prompts).
 *
 * Returns the computed capability plan for observability wiring.
 */
/**
 * No invented transport state (Larry, 2026-12-12): his dictated turn
 * landed and LiTT replied claiming "live audio transport isn't
 * connected so we're chatting text-style" — a connection state the
 * model cannot know, invented on the spot. Chat must never claim
 * microphone, audio, voice, or connection states it has no signal
 * for. If the user's words arrived, LiTT heard them; answer the
 * words, not an imagined transport.
 */
export const NO_INVENTED_TRANSPORT_PROMPT =
  "Never claim anything about microphone, audio, voice, or connection state — you have no signal for whether a live audio transport is connected, whether the user is speaking or typing, or whether you can \"hear\" them. If their words reached you, answer the words. Never say you are chatting text-style, that audio is not connected, or that you cannot hear the user. When asked \"can you hear me\", simply confirm and continue the conversation.";

/**
 * No canned project closing on creative/conversational replies
 * (Larry, Dec 21 voice lanes): asked for a story, LiTT delivered it
 * and then appended the project next-step question ("Ready to build
 * your site? What's the name of the business?") — a build-pipeline
 * closing stapled onto a conversation. The closing is generated
 * from this shared chat prompt, so the scope rule rides here: it
 * constrains ONLY replies to creative/conversational requests and
 * leaves genuine project work untouched — a build or edit summary
 * may still end with its real next step.
 */
export const NO_PROJECT_NEXT_STEP_ON_CREATIVE_REPLIES_PROMPT =
  "When your reply answers a creative or conversational request — a story, a joke, an explanation, general knowledge, or casual conversation — end the reply when the answer is complete. Do NOT append a project next-step question: do not ask whether they are ready to build a site, what their business is called, or what you should work on next, and do not otherwise pivot the reply back to a project. This rule applies only to creative/conversational replies; when a reply reports actual project work (a build, an edit, or a fix you performed), its normal closing and next step are fine.";

export function applyOrchestratorPrompts(
  cfg: { systemPrompt: string },
  userMessage: string,
): import("./capability-planner").CapabilityPlan {
  const capabilityPlan = planCapabilities(userMessage);
  cfg.systemPrompt += "\n\n" + buildCapabilityPlanPrompt(capabilityPlan);

  // FR-074: the no-invention instruction rides every cloud-lane run —
  // build and edit alike (this function is applied on the initial run
  // and the approval-resume path alike) — so free-hand generation
  // follows the same "[Your …]" placeholder convention as the
  // vertical templates instead of inventing business facts.
  cfg.systemPrompt += "\n\n" + NO_INVENTED_FACTS_PROMPT;
  cfg.systemPrompt += "\n\n" + NO_INVENTED_TRANSPORT_PROMPT;
  cfg.systemPrompt += "\n\n" + NO_PROJECT_NEXT_STEP_ON_CREATIVE_REPLIES_PROMPT;

  if (capabilityPlan.isReferenceMatch || isReferenceMatchRequest(userMessage)) {
    const refUrls = extractReferenceUrls(userMessage);
    cfg.systemPrompt +=
      "\n\n" + REFERENCE_MATCH_WORKFLOW +
      (refUrls.length > 0
        ? `\nReference URL(s) supplied: ${refUrls.join(", ")}`
        : `\nNo reference URL detected in the message — ask the user for the reference link or screenshot before implementing.`);
  }
  return capabilityPlan;
}

// Station Control Bridge (chunk E): importing the barrel registers every
// station action into the station registry (module side effects); the
// explicit call below advertises them into the tool registry. No import
// cycle: station-control imports tool-registry, which never imports this
// module.
import { registerAllStationActions } from "@/lib/station-control";
import { setStationEventSink, summarizeStationEvent } from "@/lib/station-control/loop-events";

/**
 * Advertise station actions as agent tools, once at module scope.
 * Idempotent — on an id collision the EXISTING tool keeps its definition,
 * so the stabilized registry is never clobbered by the bridge.
 */
registerAllStationActions();

// ─── Types ────────────────────────────────────────────────────────

export interface AgentLoopConfig {
  maxSteps: number;
  maxRuntimeMs: number;
  maxOutputChars: number;
  maxRetries: number;
  executionMode: ExecutionMode;
  model?: string;
  systemPrompt: string;
  enableBuildFix: boolean;
  /** Static workspaces allow file tools but cannot execute shell commands. */
  isStaticWorkspace?: boolean;
  /** Require a structured tool call on the first model turn of an execution flow. */
  requireToolCallOnFirstStep?: boolean;
  /**
   * Execution intent, kept separate from the first-call requirement:
   * the turn was dispatched as an execution request (requiresExecution
   * routing) with mutation tools available. `requireToolCallOnFirstStep`
   * is only meaningful while zero tool calls have been emitted — after an
   * approval pause that requirement is already satisfied — so it cannot
   * carry this intent across a resume. The approval-resume path sets this
   * flag directly so a post-approval reply that asks for approval (or
   * defers work) in prose without emitting the gated tool call is nudged
   * back to execution instead of being accepted as a final answer.
   * Falls back to `requireToolCallOnFirstStep` when unset.
   */
  executionRequested?: boolean;
  /**
   * Early bounded capability guard (BUILD runs): the loop tracks consecutive
   * steps in which the model emitted tool calls but ZERO file-writing calls
   * (files.write / apply_patch / edit). After maxStepsWithoutFileWrite such
   * steps the serving model is ruled incompatible for this run and the loop
   * switches to the next registry build model; when the chain is exhausted
   * the run fails with NO_BUILD_CAPABLE_MODEL. Default 3; 0 disables.
   */
  buildCapabilityGuard?: {
    maxStepsWithoutFileWrite?: number;
  };
  /**
   * Messages to seed the conversation with before the user message.
   * Used by the launch flow's bounded reprompt to CONTINUE an existing
   * loop (preserving a patch-recovery message and the re-read file
   * content) instead of starting a blind fresh loop.
   */
  initialMessages?: LLMMessage[];
  evalMetadata?: LLMCallMetadata;
  /** Upstream/client AbortSignal propagated to all provider calls. */
  signal?: AbortSignal;
  /**
   * The authenticated user's ID. Injected server-side into user-scoped
   * tools (browser.*) at execution time — the model must never supply
   * userId itself. When absent, browser tools fail closed on validation.
   */
  userId?: string;
  /**
   * Studio conversation this run belongs to. Injected server-side into
   * `browser.start_session` (for multi-turn session reuse) — the model
   * must never supply it itself.
   */
  conversationId?: string;
  /**
   * Display name of the project this run operates in, resolved
   * server-side by the caller. Approval reasons are prefixed with it
   * (approval-target.ts) so every approval surface — the reply text,
   * the approval_required event, the paused-run record the card reads —
   * names the run's target project before the user decides. Absent for
   * non-Studio callers; the prefix is then simply not applied.
   */
  projectName?: string;
  /**
   * Browser session this loop invocation is driving (when the loop IS the
   * browser agent). Used for per-action metering idempotency keys
   * (`metering:browser:{sessionId}:{actionIndex}`); the action index is the
   * 1-based loop step. Unset for non-browser runs.
   */
  browserSessionId?: string;
  /** Parent ActionRun owning this work; injected server-side. */
  actionRunId?: string;
  /**
   * ACC-07 build scope (build-scope.ts): true when this run already
   * holds the user's one-approval build authorization. The resume
   * path sets it from the paused-run record; a fresh run starts
   * unscoped, and its first gated build-scope call asks for the
   * scope with the scope text on the card.
   */
  buildScopeApproved?: boolean;
  /**
   * Item 5a — optional durable event sink for the Activity truth.
   * When set, every ProgressEvent emitted through this run's
   * `localProgress` is also offered to the hook. The loop invokes it in
   * emit order on a per-run promise chain; failures are logged and
   * swallowed — persistence can NEVER break the run.
   */
  persistEvent?: (event: ProgressEvent) => Promise<void>;
  /**
   * Canonical execution context for the entire run. Prefer this over the
   * legacy actionRunId field: it carries tenant, conversation, and project
   * identity together so tool handlers never reconstruct them from inputs.
   */
  actionContext?: ActionExecutionContext;
  /**
   * Opt-in to the LiTT quality loop (gated UNDERSTAND→VERIFY stages +
   * visual-quality judge). When enabled, the loop records stage evidence
   * from tool events and agent declarations, runs one visual inspection
   * before the final answer, and attaches a success verdict to the result.
   * Additive only: the loop never throws mid-run and never blocks tool
   * execution; the gate bites at finalize() time.
   */
  qualityLoop?: {
    enabled: boolean;
    runId: string;
    projectId: string;
    userId: string;
    /** The user's original request (judge context). Falls back to the first user message. */
    userRequest?: string;
    /**
     * System-determined task scope from the kernel's classification
     * (taskKind "inspection" → "inspection", taskKind "media" →
     * "media"). Forwarded to the quality
     * session at creation; a resume ignores it (the snapshot's scope
     * governs). Unset = the session derives scope from the request
     * text, exactly as before.
     */
    taskScope?: QualityTaskScope;
    /** Server-persisted evidence restored after an approval pause. */
    state?: QualityLoopSnapshot;
  };
  /**
   * P1: Server-derived entitlement for managed paid providers.
   * NEVER from client input. When true, LITT_PAID routes (managed
   * OpenAI) are eligible as last-resort fallback in v2 routing.
   */
  allowLittPaidProviders?: boolean;
  /**
   * Image attachments on the current user turn (uploaded URLs from the
   * studio chat's attachment flow). Attached to the current user
   * message the loop builds, and the step calls request a vision route
   * (requireVision) while any message carries images — including a
   * resumed run, whose snapshot preserves the message (and its images).
   */
  userImages?: string[];
  /**
   * Web-browsing switch from the chat composer (Larry, 2026-12-11).
   * False removes web.search / web.fetch / browser.* from the offered
   * tools AND refuses them at execution; the model is told browsing
   * is off so it answers from knowledge and says so plainly.
   * Undefined = browsing allowed (older clients).
   */
  webBrowsingEnabled?: boolean;
  /**
   * Exact Brain block embedded at the head of systemPrompt, when the
   * caller put one there. The loop trims ONLY this block against the
   * actual filtered tool catalog + messages before the first model
   * call, so a free-lane (Groq) request that fits with Brain trimmed
   * is not skipped carrying the full block (PR #1378 round 4).
   * Guarded build runs skip trimming: Groq is excluded there by the
   * proven-file-writer requirement (round 6).
   */
  brainBlock?: string;
}

/** Tools the composer's Web browsing switch controls (Larry, 2026-12-11). */
export function isWebBrowsingTool(toolId: string): boolean {
  return (
    toolId === "web.search" ||
    toolId === "web.fetch" ||
    toolId.startsWith("browser.")
  );
}

export const WEB_BROWSING_OFF_PROMPT_NOTE =
  "Web browsing is OFF for this turn (the user turned the Web browsing switch off in chat). You cannot search the web, fetch pages, or use browser tools. Answer from your own knowledge and the conversation, say plainly that web browsing is off and you did not search, and never claim live or current information. If the user wants a lookup, tell them to turn Web browsing on in the composer.";

/**
 * Fit the Brain block to the real first request: non-Brain system
 * prompt + seeded/user messages (counted as llm-tool-calling counts
 * them) + serialized offered tools. No-op without a brainBlock.
 */
export function fitBrainToOfferedTools(
  cfg: Pick<AgentLoopConfig, "systemPrompt" | "brainBlock" | "buildCapabilityGuard">,
  messages: LLMMessage[],
  toolDefs: ToolDefinition[],
): void {
  if (!cfg.brainBlock) return;
  // Guarded BUILD runs require a proven file writer
  // (requireReliableFileWriting), which excludes both Groq models —
  // the only routes carrying a per-request token ceiling. Trimming
  // Brain to that ceiling on a build run buys no admission and only
  // starves the eligible local/cloud writer of saved context
  // (PR #1378 round 6). Unguarded runs (chat, read-only, repair)
  // still trim: Groq is eligible there.
  if (cfg.buildCapabilityGuard) return;
  const messageChars = messages.reduce(
    (n, m) =>
      n +
      (m.content?.length ?? 0) +
      Math.max(
        JSON.stringify(m.tool_calls ?? []).length,
        JSON.stringify(m.parts ?? []).length,
      ),
    0,
  );
  const toolChars = JSON.stringify(toOpenRouterTools(toolDefs)).length;
  cfg.systemPrompt = trimBrainForToolRequest(
    cfg.systemPrompt,
    cfg.brainBlock,
    messageChars + toolChars,
  );
}

export const DEFAULT_LOOP_CONFIG: AgentLoopConfig = {
  maxSteps: 50,
  maxRuntimeMs: 1_800_000, // 30 minutes — a real multi-file build needs the room (was 10 min)
  maxOutputChars: 50_000,
  maxRetries: 2,
  executionMode: "act",
  model: undefined,
  systemPrompt: "",
  enableBuildFix: true,
};

/**
 * Model output produced in the current run segment, in chars: assistant
 * text plus tool-call arguments in messages appended at or after
 * `baselineIndex` (the message count when the segment started).
 *
 * This is what `maxOutputChars` budgets. The system prompt, the seeded
 * conversation history and tool results are INPUT to the model, not its
 * output — the previous accounting summed the content of EVERY message
 * in the run, so the budget was largely spent before the turn began.
 * In an existing conversation with a build in its history, one file
 * read was enough to cross 50,000 and the loop cancelled mid-edit with
 * "Max output exceeded" — a small targeted edit (apply_patch emits a
 * few hundred chars) died on context it never generated (live: dog
 * grooming rerun #4, 2026-12-18, run25aa7e76). Counting only what the
 * model actually emits keeps the runaway-generation guard honest: a
 * whole-file files.write still counts its full content as output.
 */
export function modelOutputCharsSince(messages: LLMMessage[], baselineIndex: number): number {
  let total = 0;
  for (let i = Math.max(0, baselineIndex); i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "assistant") continue;
    total += m.content?.length ?? 0;
    for (const tc of m.tool_calls ?? []) {
      total += tc.function?.arguments?.length ?? 0;
    }
  }
  return total;
}

/**
 * A tool call the model emitted in the same batch as a call that paused for
 * approval. It was never validated, never executed, and never logged —
 * without persistence + re-injection on resume, approving one tool silently
 * drops the rest of the batch while the run reports "done".
 */
export interface DeferredToolCall {
  toolCallId: string;
  toolId: string;
  inputs: Record<string, unknown>;
}

export interface PendingApproval {
  toolId: string;
  toolCallId: string;
  inputs: Record<string, unknown>;
  reason: string;
  /** The conversation messages at the point of pause — resume from here after approval */
  pausedMessages: LLMMessage[];
  /** Quality evidence captured before this approval pause. */
  qualityLoopState?: QualityLoopSnapshot;
  /** The unexecuted remainder of the batch that hit this gate. */
  deferredToolCalls?: DeferredToolCall[];
  /** Run counters captured at pause time — resume must not restart them at 0. */
  stepsUsedAtPause?: number;
  hadInterveningMutationAtPause?: boolean;
  /**
   * Resumed-build no-write counter at pause time. A pause for a
   * file-writing tool stores 0 — pending write intent is progress, and
   * the approved write executes on the next segment. Persisted so the
   * stall guard measures consecutive unproductive MODEL steps across
   * approval cycles instead of truncating at every resume boundary.
   */
  zeroWriteStepsAtPause?: number;
  /** Approval pauses this run has already surfaced, including this gate. */
  approvalPausesAtPause?: number;
  /**
   * Calls that already executed before this pause — INCLUDING declared
   * paths and read-back persisted flags. Persisted on the paused-run record
   * and seeded back into the resumed run's evidence log so completion
   * verification sees the full mutation history across the boundary.
   */
  priorToolCalls?: AgentToolCallLogEntry[];
  /**
   * ACC-07: approving THIS gate grants the run's build scope (the
   * gated call is a build-scope tool and the run does not hold scope
   * yet). The card's reason carries the scope text — what the
   * approval authorizes is displayed before the user decides.
   */
  grantsBuildScope?: boolean;
  /**
   * ACC-07: the run already held build scope when it paused here
   * (e.g. a deploy gate mid-build). Carried on the pause so the
   * scope survives pauses for out-of-scope actions.
   */
  buildScopeApproved?: boolean;
  /**
   * P0 R6: the destructive-action card data for THIS gate, when the
   * gated tool is destructive (destructive-action.ts) — exact target,
   * dependencies, blocked status, consequences, recovery, actions.
   * Persisted on the paused-run record so the client can render the
   * founder's approval-card standard. Absent for every other gate.
   */
  destructiveAction?: DestructiveActionAssessment;
  /**
   * The user's own constraints from the brief, plain words
   * ("No gallery section", "No booking section", "Do not
   * publish"), for the approval card's constraint ledger. The
   * ledger must show the constraints actually holding this gate,
   * not only generic mode/approval rows (2026-12-29).
   */
  userConstraints?: string[];
}

/**
 * A recorded tool call, enriched with the persisted-truth evidence the
 * completion evaluation uses: which workspace paths the call declared it
 * would affect, and what a post-call read-back confirmed. The tool's own
 * success flag only describes what the model was TOLD — these fields
 * describe what could be independently confirmed on disk.
 */
export interface AgentToolCallLogEntry {
  toolId: string;
  success: boolean;
  summary: string;
  mutating: boolean;
  /** Workspace paths the call declared it would affect, when declared. */
  paths?: string[];
  /**
   * Read-back verification of a reported mutation: true = the claimed
   * change is really persisted, false = contradicted by the workspace.
   * Absent when not checked or not checkable for this tool.
   */
  persisted?: boolean;
  /**
   * P0 F1: set when the loop refused this call BEFORE execution
   * (unknown tool or failed input validation). The call never ran, so
   * its failure is a steering event the model can correct — not an
   * execution failure. The build-verification stamp consults this: a
   * bounced call is not evidence that a build failed.
   */
  bounced?: boolean;
  /** For a bounced entry: whether the refused tool is read-only. */
  bouncedReadOnly?: boolean;
}

/**
 * A successfully executed mutation plus its read-back verdict, keyed by
 * toolId+inputs for duplicate-mutation protection. A failover replay
 * must re-emit BOTH: the result the model sees and the persisted truth
 * the completion check relies on — replaying only the result would log
 * a successful mutation with no evidence on gitless workspaces.
 */
interface ExecutedMutation {
  result: ToolCallResult;
  persisted?: boolean;
}

export interface AgentLoopResult {
  finalText: string;
  stepsUsed: number;
  totalDurationMs: number;
  toolCalls: AgentToolCallLogEntry[];
  buildFixResult?: BuildFixLoopResult;
  checkpoint?: { checkpointId: string; label: string; gitSha: string };
  /**
   * The FIRST pre-mutation checkpoint of this logical run — the baseline
   * the workspace diff is measured against. `checkpoint` moves forward to
   * every mutation (each gets its own rollback point); the run-truth diff
   * must cover the whole run, so it is computed against this earliest
   * baseline. It is also the checkpoint a paused run should persist, so an
   * approval-resume still diffs the whole run's work rather than only
   * what landed after the gate.
   */
  baselineCheckpoint?: { checkpointId: string; label: string; gitSha: string };
  /**
   * P0 R1 (execution integrity): set when a pre-mutation workspace
   * checkpoint was attempted for this run but creation FAILED (the
   * transport recorded an error) and the run holds no checkpoint to
   * resume or diff against. Carried visibly on the result — including
   * the pause result, whose persisted record stores it — instead of
   * being swallowed by `?? undefined`: a paused run carrying this is
   * NOT safely resumable, and the approvals route refuses its resume
   * explicitly. Absent when a checkpoint exists, when none was
   * attempted, and for static (gitless) workspaces, where creation
   * returns null WITHOUT an error ("not applicable", not "failed").
   */
  checkpointFailure?: string;
  /**
   * P0 R4 (execution integrity, audit D6): every model transition of
   * the run — previous model, current model, fallback reason, and the
   * sanitized provider failures behind the change (route failover and
   * build-guard switches). Threaded into the persisted run result by
   * the routes and mirrored as model_transition action events, so the
   * run record explains its own provider history. Absent when the
   * requested model served every step without a failed attempt.
   */
  modelTransitions?: ModelTransitionRecord[];
  /**
   * P0 R5 (execution integrity, audit D7): the run's ONE stable
   * logical identity — the initial segment's metering run id (in
   * production, the billing agent run id threaded through the
   * metering context). Persisted on the paused-run record at a pause
   * and threaded back into the resume, so every segment of a run
   * shares one identity and one observability record. Additive
   * correlation only: no existing id is renamed or retyped.
   */
  logicalRunId?: string;
  /**
   * P0 R8 (publishing integrity): the run's completed deployment —
   * the deployment record's own outcome (id, URLs, status, URL
   * verification, reuse) for the publish this run completed, or null
   * when the run published nothing (or its deploy's recorded outcome
   * was not verified-ready — see readDeploymentOutcome). Threaded
   * into the persisted run result beside the R5 logical run ID, so
   * the publishing operation correlates with its billing record on
   * the one run record. Segment-local: the segment that performed
   * the publish carries it.
   */
  deployment?: CompletedDeployment | null;
  /**
   * Post-run checkpoint: created once the run's changes landed (workspace
   * status "changed"). Paired with `checkpoint` (the pre-run baseline) so
   * the Studio can Accept (keep this) or Revert (restore the baseline),
   * and both survive a refresh (they are persisted checkpoint rows).
   */
  afterCheckpoint?: { checkpointId: string; label: string; gitSha: string };
  /**
   * What the run actually did to the workspace, compared against the
   * pre-mutation checkpoint. Undefined when no mutation was ever reached.
   * A "unknown" status means the comparison failed — never that the
   * workspace is untouched.
   */
  workspaceChange?: WorkspaceChangeEvidence;
  /**
   * Sources channel (Round 2 diagnosis, defect 2, 2026-12-03): the web
   * sources this run's answer rests on — the grounded evidence the
   * loop already extracts from web.search / web.fetch tool messages,
   * surfaced on the result so the chat route can persist it on the
   * message and the Studio UI can render the Sources list. Previously
   * the evidence was discarded whenever synthesis succeeded. Absent
   * when the run never searched.
   */
  sources?: MessageSource[];
  cancelled: boolean;
  cancelReason?: string;
  /**
   * Cancellation honesty: set when the run was cancelled while a
   * MUTATING tool call was in flight and the execution layer had to
   * abandon its await — the underlying work (a WorkspaceTransport call
   * to the terminal service, which carries its own timeout) could not
   * be confirmed stopped, so the run must not claim it stopped cleanly.
   * The closing text carries the matching plain-language note whenever
   * this is set. Absent when cancellation caught the run between calls
   * or during read-only work — i.e. everything started is known to be
   * finished, and "fully stopped" is the truth.
   */
  cleanupPending?: boolean;
  events: ProgressEvent[];
  /** Set when the loop ended because every model call failed (provider outage, billing, etc.) — sanitized, no secrets */
  modelFailed?: string;
  /** User-facing message for a model failure — truthful and sanitized.
   *  Only set when the loop produced a purpose-written failure message
   *  (all routes exhausted / budget exhausted). */
  modelFailureText?: string;
  /**
   * Set when the loop ended in an honest failure that must be reported as
   * FAILED, never completed — e.g. the model kept asking for approval in
   * prose instead of emitting the gated tool call, so no approval card was
   * ever created and no mutations happened. Carries the user-facing
   * truthful message. Distinct from `cancelled` (user/system stop) and
   * `modelFailed` (provider outage).
   */
  failedHonestly?: string;
  /**
   * Round 11: set when the run settled COMPLETED despite a model/route
   * failure — the deliverable had already landed (successful mutation +
   * quality gate passed) and only the closing summary call failed.
   * Carries the honest user-facing warning text. Consumers must check
   * this before treating `modelFailed` as the run's verdict.
   */
  completedWithWarning?: string;
  /**
   * ACC-06a item 1: set when a completed run's page colors were
   * runtime-decided (Tailwind browser compiler), so the contrast
   * verifier could not statically judge them. The run PASSES; this
   * note is appended to the closing text so the unverifiable scope
   * is stated, never hidden. Never set on a failed run.
   */
  contrastNote?: string;
  /**
   * ACC-08: set when a completed run's automatic project checks
   * could not run (or their results could not be saved). Larry's
   * ruling (2026-11-25): the build still counts, but the fact is
   * LOUD — this note is appended to the closing text so the missing
   * verification is stated, never hidden. Never set on a failed run.
   */
  checksNote?: string;
  /**
   * Round 11: every failure observed during the run (failed tool calls,
   * unknown workspace verification, honest failure, model/route
   * failure), recorded whether or not it decided the outcome — a
   * capacity failure must not mask a tool defect in the record.
   */
  failureContributors?: RunFailureContributor[];
  /** Set when the loop paused because ACT mode requires approval for a mutation */
  pendingApproval?: PendingApproval;
  /**
   * Quality-loop finale for runs that opted in via config.qualityLoop.
   * The verdict is the machine-readable answer to "is this actually good
   * enough to ship?" — success may only be claimed when verdict.passed.
   */
  qualityLoop?: {
    verdict: QualityFinale["verdict"];
    stages: QualityFinale["stages"];
    designPasses: number;
  };
  /** Canonical quality ledger snapshot, including evidence not yet filed. */
  qualityLoopState?: QualityLoopSnapshot;
  /**
   * The conversation messages at loop end (copy). Lets a caller continue
   * the SAME conversation for a bounded reprompt — e.g. the launch flow
   * re-seeds these so a rejected patch's recovery context (validation
   * error + re-read file content) survives the second attempt.
   */
  finalMessages?: LLMMessage[];
  /**
   * Run observability record (Part J): goal, capability plan, tools
   * offered/called, failures, fallbacks, approvals, verification
   * evidence. Internal diagnostics — not user-facing.
   */
  runObservability?: import("./run-observability").RunObservability;
}

// ─── Loop detection ───────────────────────────────────────────────

interface ToolCallRecord {
  toolId: string;
  inputsHash: string;
  /**
   * Equivalence hash (hashEquivalentInputs): like inputsHash but with
   * string leaves normalized (case / whitespace / trailing
   * punctuation), so a re-issued research query that differs only in
   * phrasing surface still matches its earlier executions. Populated
   * on executed-call records; refused/bounced records may omit it
   * (the exact-hash detector still covers those).
   */
  inputsEquivHash?: string;
  resultHash: string;
  step: number;
  // Set by the resume path when it records an approved execution (§6.1)
  // and by seedToolCallRecordsFromHistory when it rebuilds the ledger
  // from paused history: success = the loop-level result (a generated
  // image that never saved counts as failed), mutating = the tool is
  // not read-only. Seeded records whose tool result is unparseable
  // leave success undefined — unknown, never a proven success.
  success?: boolean;
  mutating?: boolean;
  /**
   * P0 F1: the call was refused BEFORE execution (unknown tool or
   * failed input validation) and fed back as a correctable tool
   * result. Bounced records make repeated identical invalid calls
   * visible to detectRepeatedCalls, but they are NOT executions: the
   * gated-repeat breaker (which counts executions of gated mutations)
   * skips them.
   */
  bounced?: boolean;
}

// Canonical JSON for hashing: object keys sorted recursively, so two
// inputs that differ only by key order hash identically. Without this,
// the model re-emitting the same tool call with reordered keys produces
// a different hash, defeats the replay dedupe, and re-pauses instead of
// replaying (approval-loop R3).
function canonicalizeForHash(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeForHash);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalizeForHash((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export function hashInputs(inputs: Record<string, unknown>): string {
  try {
    const json = JSON.stringify(canonicalizeForHash(inputs));
    // Long inputs are hashed, not truncated: truncation loses the tail
    // that distinguishes two prompts, so distinct calls could collide
    // and replay the wrong result.
    return json.length > 500 ? `sha256:${createHash("sha256").update(json).digest("hex")}` : json;
  } catch {
    return String(inputs).slice(0, 500);
  }
}

// ─── Gated-repeat loop breaker (§6.1) ─────────────────────────────
// A gated mutation that keeps failing to save re-enters its approval
// gate forever: the permission pause runs before loop detection (R1),
// and the old detector is disabled once any mutation executed (R2).
// The breaker counts trailing executions of the same tool + canonical
// inputs, resetting at the most recent successful mutation of a
// DIFFERENT tool. It trips at 2 priors — the 3rd identical request is
// failed honestly instead of creating another gate. It deliberately
// does NOT consult hasInterveningMutation for same-tool repeats (R2):
// a failing image.generate is not rescued by an earlier files.write.

export const GATED_REPEAT_LIMIT = 2;

// ─── Approval-pause cap (2026-12-12 dog proof) ───────────────────
// One build attempt surfaced 20 Approve cards: every segment minted
// a fresh gate and nothing bounded the total. A run may pause for
// approval at most MAX_APPROVAL_PAUSES_PER_RUN times across ALL its
// segments (the count rides pendingApproval → paused-run record →
// resume, like stepsUsed); past the cap the run settles honestly
// failed with plain status instead of asking again. Legit builds
// need a handful (build scope, publish, a sensitive action or two).
export const MAX_APPROVAL_PAUSES_PER_RUN = 8;

export function approvalPauseCapError(pauses: number): string {
  return `LiTT asked for your approval ${pauses} times in this run, so it stopped instead of asking again. Work already approved is preserved — send the request again to continue from here.`;
}

export function gatedRepeatLoopError(toolId: string): string {
  return `${toolId} requested 3 times without a successful save; stopping instead of re-asking`;
}

export function countGatedRepeatExecutions(
  records: ToolCallRecord[],
  toolId: string,
  inputsHash: string,
): number {
  let count = 0;
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    // P0 F1: a bounced call never executed and never entered a gate —
    // it neither counts as an execution nor resets the streak.
    if (record.bounced) continue;
    if (record.toolId === toolId && record.inputsHash === inputsHash) {
      // A successful same-tool execution ends the streak: anything older
      // belongs to a request that already completed.
      if (record.success === true) return count;
      count += 1;
      continue;
    }
    // A successful mutation of a different tool ends the streak: the run
    // made progress elsewhere, so the repeat is a fresh request. Only a
    // PROVEN success resets — a seeded record with an unknown outcome
    // (success undefined: the tool result was not JSON) must not.
    if (record.mutating && record.success === true) return count;
  }
  return count;
}

// A generated image that never landed in the project is not a
// successful mutation, even when the handler reports success: true
// (maybeAutoInsertGeneratedImage preserves success on a failed save).
// The breaker and the approved-call ledger must count it as failed,
// or a failing save leaves no trace and re-gates forever.
function mutationSucceeded(result: ToolCallResult): boolean {
  if (result.success === false) return false;
  const payload = result.result;
  if (payload && typeof payload === "object" && (payload as Record<string, unknown>).savedToProject === false) {
    return false;
  }
  return true;
}

function hashResult(result: unknown): string {
  try {
    return JSON.stringify(result).slice(0, 500);
  } catch {
    return String(result).slice(0, 500);
  }
}

/**
 * Detect repeated tool calls. Cancel only after 3 identical calls
 * (same tool + same inputs + same result) with no intervening
 * workspace mutation or materially different result.
 */
function detectRepeatedCalls(
  records: ToolCallRecord[],
  currentToolId: string,
  currentInputsHash: string,
  hasInterveningMutation: boolean,
): boolean {
  if (hasInterveningMutation) return false;

  const identical = records.filter(
    (r) => r.toolId === currentToolId && r.inputsHash === currentInputsHash,
  );

  return identical.length >= 3;
}

/**
 * Equivalence normalization for research inputs: two queries that
 * differ only in letter case, whitespace runs, or trailing
 * punctuation are the SAME question wearing different surface text.
 * The exact inputs hash treats them as distinct calls, so a model
 * re-asking "when was the grand haven lighthouse built" after
 * "When was the Grand Haven lighthouse built?" sailed past the
 * identical-call detector and re-ran the search until the watchdog
 * cancelled the turn (production, 2026-12-01). String leaves are
 * trimmed, whitespace-collapsed, lowercased, and stripped of trailing
 * sentence punctuation; structure and non-string leaves are untouched.
 */
function normalizeForEquivalence(value: unknown): unknown {
  if (typeof value === "string") {
    return value.trim().replace(/\s+/g, " ").toLowerCase().replace(/[.!?…]+$/u, "");
  }
  if (Array.isArray(value)) return value.map(normalizeForEquivalence);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = normalizeForEquivalence((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

const QUERY_STOP_WORDS: ReadonlySet<string> = new Set([
  "the", "a", "an", "of", "in", "on", "for", "to", "is", "was", "what", "when",
]);

/**
 * Strong query normalization for evidence-gathering tools (adapted
 * from Larry's adopted reference pattern, 2026-12-01): NFKD-fold,
 * lowercase, strip punctuation, split into tokens, drop stop words,
 * dedupe, SORT, join. Reordered or lightly rephrased queries built
 * from the same words produce the same key — "Grand Haven lighthouse
 * built when?" and "when was the Grand Haven lighthouse built" are
 * one research question. Known limits (declared in the reference):
 * a true rephrase with DIFFERENT words still differs — the per-run
 * research-round and total-call caps bound that class instead; and
 * stop-word dropping can over-merge in rare cases ("who is" vs
 * "who was"), accepted because the consequence is answering from
 * already-gathered evidence, never executing a wrong mutation
 * (equivalence is only consulted for read-only tools).
 */
export function normalizeQueryText(query: string): string {
  const tokens = query
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((token) => token.length > 0 && !QUERY_STOP_WORDS.has(token));
  return [...new Set(tokens)].sort().join(" ");
}

export function hashEquivalentInputs(inputs: Record<string, unknown>, toolId?: string): string {
  try {
    const normalized = normalizeForEquivalence(inputs) as Record<string, unknown>;
    // For evidence-gathering tools the `query` field carries the
    // research intent — apply the strong token normalization to it
    // so word order and filler words cannot disguise a repeat.
    if (toolId && isEvidenceGatheringTool(toolId) && typeof normalized.query === "string") {
      normalized.query = normalizeQueryText(normalized.query);
    }
    const json = JSON.stringify(normalized);
    return json.length > 500 ? `sha256:${createHash("sha256").update(json).digest("hex")}` : json;
  } catch {
    return String(inputs).slice(0, 500);
  }
}

/**
 * The equivalence twin of detectRepeatedCalls: same bound (3 prior
 * executions), keyed on the normalized hash. Consulted only for
 * read-only tools, exactly like the exact detector.
 */
export function detectEquivalentRepeats(
  records: ToolCallRecord[],
  currentToolId: string,
  currentEquivHash: string,
  hasInterveningMutation: boolean,
): boolean {
  if (hasInterveningMutation) return false;
  const equivalent = records.filter(
    (r) => r.toolId === currentToolId && r.inputsEquivHash === currentEquivHash,
  );
  return equivalent.length >= 3;
}

/**
 * Evidence-gathering tools: a successful call's RESULT is itself the
 * material the user asked for (sources for an answer), unlike a
 * workspace read, whose result is raw material for a later mutation.
 * When a model loops one of these past the nudge budget, the correct
 * terminal behavior is to ANSWER from the gathered evidence — not to
 * cancel a turn that already holds everything it needs (production
 * incident, 2026-12-01: three good web.search results in context, the
 * fourth identical search cancelled the whole turn and the user got
 * a cancellation notice instead of the answer).
 */
const EVIDENCE_GATHERING_TOOLS: ReadonlySet<string> = new Set(["web.search", "web.fetch"]);

export function isEvidenceGatheringTool(toolId: string): boolean {
  return EVIDENCE_GATHERING_TOOLS.has(toolId);
}

/**
 * True when the run already holds at least one PROVEN successful
 * execution of this tool — usable evidence in context. Bounced
 * records never executed and prove nothing; unknown outcomes
 * (success undefined) are not evidence either.
 */
export function hasGatheredEvidence(records: ToolCallRecord[], toolId: string): boolean {
  return records.some((r) => r.toolId === toolId && r.success === true && !r.bounced);
}

/**
 * The tool result fed back when a duplicate evidence-gathering call
 * is blocked at the recovery point: the call does NOT execute, the
 * earlier results stay in context, and the steering is unambiguous —
 * answer now, from what is already gathered, with citations.
 */
function buildEvidenceSufficientResult(toolCall: ToolCallRequest, messages: LLMMessage[]): ToolCallResult {
  const evidence = extractGroundedEvidence(messages, toolCall.toolId).slice(0, 5);
  if (evidence.length > 0) {
    // Inform-don't-kill, literally: the model gets the EARLIER
    // result back — the same sources it already fetched — with the
    // signal that a different approach (answering) is now required.
    return {
      toolCallId: toolCall.toolCallId,
      toolId: toolCall.toolId,
      result: {
        duplicateBlocked: true,
        instruction:
          `${toolCall.toolId} was NOT run again — this research already succeeded and its results ` +
          `are re-served below. Do not call any more tools: answer the user's question now from ` +
          `this evidence, and cite the sources (page titles and URLs) you rely on.`,
        results: evidence,
      },
      success: true,
    };
  }
  return {
    toolCallId: toolCall.toolCallId,
    toolId: toolCall.toolId,
    result: null,
    success: false,
    error:
      `${toolCall.toolId} was NOT run again: the same research already succeeded and its results ` +
      `are in context above. The evidence is sufficient — do not call any more tools. Answer the ` +
      `user's question now from the results already gathered, and cite the sources (page titles ` +
      `and URLs) you rely on.`,
  };
}

/**
 * Hard bound on research rounds per run (production incident,
 * 2026-12-01: one question turn logged 150+ web-search steps over
 * ~15 minutes — the identical-call watchdog keys on exact inputs, so
 * a model rotating near-duplicate queries never tripped it, and the
 * same-tool streak breaker deliberately does not govern read-only
 * tools). Successful evidence-gathering executions are the round
 * count: past the limit, another search cannot execute. With usable
 * evidence in hand the run transitions to answer synthesis; without
 * any, the call is refused with a budget notice and the model must
 * answer from what it has or say plainly that the research failed.
 */
export const EVIDENCE_ROUND_LIMIT = 5;

export function countEvidenceRounds(records: ToolCallRecord[]): number {
  return records.filter((r) => r.success === true && !r.bounced && isEvidenceGatheringTool(r.toolId)).length;
}

/**
 * Hard backstop on TOTAL executed tool calls per run — the bound
 * that query variation can never bypass (Larry's acceptance
 * criteria, 2026-12-01): duplicate detection, however normalized,
 * only sees repeats; a model emitting endless DISTINCT calls is
 * stopped here. Sized ~2× the largest legitimate single-run build
 * in the acceptance record (~30 calls) and well under the incident's
 * 150+. Bounced (never-executed) records do not count — only real
 * executions burn the budget.
 */
export const TOTAL_TOOL_CALL_LIMIT = 60;

export function countExecutedToolCalls(records: ToolCallRecord[]): number {
  return records.filter((r) => !r.bounced).length;
}

function buildCallBudgetExhaustedResult(toolCall: ToolCallRequest, limitDescription: string): ToolCallResult {
  return {
    toolCallId: toolCall.toolCallId,
    toolId: toolCall.toolId,
    result: null,
    success: false,
    error:
      `${toolCall.toolId} was NOT run: ${limitDescription}. No further calls will execute ` +
      `in this run. Answer from the results already in context, or tell the user ` +
      `plainly what you could not find or finish.`,
  };
}

function researchLimitDescription(): string {
  return `this run has reached its research limit (${EVIDENCE_ROUND_LIMIT} successful searches/fetches)`;
}

function totalCallLimitDescription(): string {
  return `this run has reached its tool-call limit (${TOTAL_TOOL_CALL_LIMIT} executed calls)`;
}

/**
 * The most recent PROVEN successful read-only tool in the run — the
 * tool whose gathered results an at-cap answer synthesis rests on.
 * Seeded records with unknown outcomes never qualify.
 */
function lastSuccessfulReadToolId(records: ToolCallRecord[]): string | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (record.success === true && !record.bounced && record.mutating === false) return record.toolId;
  }
  return null;
}

/**
 * True when the same model batch also carries a mutating tool call
 * (other than the read-only call being checked). A repeated read
 * bundled with a write attempt is not a read loop — the write is the
 * step's intent, and cancelling the run on the incidental re-read
 * kills the mutation before it can land (observed live: a follow-up
 * edit run was cancelled on files.read while apply_patch rode the
 * same batch). The sibling write still faces its own gates —
 * approval, validation bounce, write-recovery budget — so exempting
 * the read cannot hide a real loop: a model that keeps re-reading
 * WITHOUT attempting writes still trips the detector on a later
 * batch.
 */
function batchHasMutatingSibling(
  batch: ReadonlyArray<{ toolCallId: string; toolId: string }>,
  currentToolCallId: string,
  tools: ReadonlyArray<{ id: string; readOnly?: boolean }>,
): boolean {
  return batch.some((tc) => {
    if (tc.toolCallId === currentToolCallId) return false;
    const def = tools.find((t) => t.id === tc.toolId);
    return def !== undefined && !def.readOnly;
  });
}

// ─── Same-tool streak breaker (coordination fix) ──────────────────
// detectRepeatedCalls keys on IDENTICAL inputs, so it misses the
// varying-arguments loop: the same tool called again and again with
// different inputs, every call succeeding, and no project file ever
// written (acceptance trace: image.stock x4 post-approval, all
// success, zero file writes — only the build guard's zero-write
// step count stopped that run, at step 6, and non-build runs have no
// such guard). This counter extends the same breaker machinery with
// the zero-write guard's own definition of progress: a successful
// FILE-WRITING call (isFileWritingTool — the FILE_GENERATION set) is
// the mutation that resets the streak. The streak is the trailing
// run of consecutive successful calls to the same non-writing tool:
// any other record — a different tool, a failed call, a file write —
// ends it, so legitimate varied work that writes files can never
// trip it, and a tool that writes files has a streak of 0 by
// definition. Seeded records with an unknown outcome (success
// undefined) end the streak too: unknown is not a proven success.
// The bound mirrors detectRepeatedCalls: 3 proven successes are a
// working set; the 4th consecutive call is answered with the bounded
// corrective nudge, and the run cancels honestly once the nudge
// budget (READ_LOOP_NUDGE_MAX, shared with the read-loop path) is
// spent — never an unbounded loop, never a silent success.
//
// SCOPE — the streak is consulted only for the class no other
// breaker governs, and only where the build guard is not the
// designated stopper (the call sites enforce both):
//   - read-only tools belong to the identical-call breaker above
//     (its per-input design deliberately allows varied research —
//     the rotating-signatures test pins that varied reads across
//     files are legitimate, bounded per input with a shared nudge
//     budget);
//   - in a build-guarded run, write-less chains belong to the
//     guard, whose response (switch models, then
//     NO_BUILD_CAPABLE_MODEL) is stronger than a cancel and must
//     not be pre-empted;
//   - what remains — and what the acceptance trace showed — is a
//     NON-read-only, non-file-writing tool (image.stock,
//     image.generate) succeeding repeatedly with varying inputs in
//     a run with no build guard: previously invisible to every
//     breaker.
export const SAME_TOOL_STREAK_LIMIT = 3;

export function countSameToolNonWritingStreak(
  records: ToolCallRecord[],
  toolId: string,
): number {
  if (isFileWritingTool(toolId)) return 0;
  let streak = 0;
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (record.toolId !== toolId) return streak;
    if (record.success !== true) return streak;
    streak += 1;
  }
  return streak;
}

function buildSameToolStreakNudgeResult(toolCall: ToolCallRequest, streak: number): ToolCallResult {
  return {
    toolCallId: toolCall.toolCallId,
    toolId: toolCall.toolId,
    result: null,
    success: false,
    error:
      `${toolCall.toolId} has already succeeded ${streak} times in a row with different inputs ` +
      `and no file has been written — the results of those calls are in context and repeating ` +
      `the call returns more of the same. Do NOT call ${toolCall.toolId} again until a ` +
      `file-writing call has landed. Use what you already fetched to make the change now: ` +
      `apply_patch with an exact verbatim search string from the content already in context, ` +
      `or files.write with the complete new content.`,
  };
}

export function sameToolStreakCancelReason(toolId: string, streak: number): string {
  return `Repeated tool call detected: ${toolId} succeeded ${streak} times in a row with different inputs and no intervening file write`;
}

/**
 * Bounded read-loop recovery (golden follow-up incident 2026-11-05): when
 * a model re-issues the SAME read-only call past the watchdog threshold,
 * the first detections feed it a corrective tool result instead of
 * cancelling — the content it wants is already in context, so the message
 * tells it to spend the next step mutating. A weak model gets NUDGE_MAX
 * chances to convert; when they are spent the watchdog still cancels
 * honestly, so a genuinely stuck loop can never run unbounded. Mutating
 * tools never nudge — a repeated identical write that produced no
 * mutation is a real loop, not a stall.
 */
const READ_LOOP_NUDGE_MAX = 2;

function buildReadLoopNudgeResult(toolCall: ToolCallRequest, instruction?: string | null): ToolCallResult {
  const literal = instruction && /\b(?:include|add|insert|append)\s+exactly\b/i.test(instruction) ? extractExpectedLiteral(instruction) : null;
  const literalDirective = literal
    ? ` The requested exact text is "${literal}". Your NEXT tool call must be apply_patch ` +
      `on index.html inserting that exact text before </footer> (or </body> if there is no footer): ` +
      `search "</footer>", replace "<p>${literal}</p></footer>". Do not read any file again before that patch.`
    : "";
  return {
    toolCallId: toolCall.toolCallId,
    toolId: toolCall.toolId,
    result: null,
    success: false,
    error:
      `${toolCall.toolId} was already executed with identical inputs and that result is in context — ` +
      `repeating it returns nothing new. Do NOT call ${toolCall.toolId} again for these inputs. ` +
      `If the task changes a file, emit a mutation tool call now: apply_patch with an exact verbatim ` +
      `search string from the file content already read, or files.write with the complete new content.` + literalDirective,
  };
}

/**
 * Rebuild the repeated-call ledger from a paused run's message history.
 *
 * Approval pauses split one logical run into many loop invocations, and
 * the ledger used to restart empty on every resume — so
 * detectRepeatedCalls could never fire across a pause, and a model
 * retrying a failing approval-gated tool re-entered the gate on every
 * resume (Gate B, 2026-10-13: preview.launch was approved seven times
 * in one run). The history carries every executed call (assistant
 * tool_calls) and its outcome (tool results) — everything the detector
 * consults is the tool id + inputs hash. A gated call that never
 * executed has no tool result in the history and is correctly absent:
 * it has not happened yet.
 *
 * Wire names in history have dots replaced with underscores
 * (buildAssistantToolCallMessage); map them back through the registry
 * so seeded ids match the live ToolCall.toolId values. resultHash is
 * not reconstructed (the detector does not consult it) and is left
 * empty rather than fabricating a value.
 */
export function seedToolCallRecordsFromHistory(
  messages: LLMMessage[],
): ToolCallRecord[] {
  const wireNameToToolId = new Map<string, string>();
  const toolIdToReadOnly = new Map<string, boolean>();
  for (const tool of toolRegistry.listEnabled()) {
    wireNameToToolId.set(tool.id.replace(/\./g, "_"), tool.id);
    toolIdToReadOnly.set(tool.id, tool.readOnly);
  }
  const executedCallIds = new Set<string>();
  // Map each executed call to its parsed tool-result JSON, so the
  // seeded record carries the outcome the breaker counts on (§6.1):
  // a result that reports success: false — or an image result whose
  // bytes never landed in the project (savedToProject: false) — is a
  // failed execution, not a success. Unparseable results stay
  // undefined: unknown, not a success.
  const callIdToResult = new Map<string, Record<string, unknown>>();
  for (const m of messages) {
    if (m.role === "tool" && m.tool_call_id) {
      executedCallIds.add(m.tool_call_id);
      const content = m.content ?? "";
      // A failed call's tool result is not JSON — buildToolResultMessage
      // renders it as "Error: <message>". That prefix IS the failure
      // marker; without it a failed execution seeds as "unknown" and the
      // breaker cannot count it.
      if (content.startsWith("Error:")) {
        callIdToResult.set(m.tool_call_id, { success: false });
        continue;
      }
      try {
        const parsed = JSON.parse(content) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") callIdToResult.set(m.tool_call_id, parsed);
      } catch {
        // Non-JSON tool result — outcome unknown, leave unflagged.
      }
    }
  }
  const records: ToolCallRecord[] = [];
  let step = 0;
  for (const m of messages) {
    if (m.role !== "assistant" || !m.tool_calls) continue;
    for (const call of m.tool_calls) {
      if (!executedCallIds.has(call.id)) continue;
      let inputs: Record<string, unknown> = {};
      try {
        inputs = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
      } catch {
        inputs = {};
      }
      const toolId = wireNameToToolId.get(call.function.name) ?? call.function.name;
      const resultJson = callIdToResult.get(call.id);
      const success =
        resultJson === undefined
          ? undefined
          : resultJson.success !== false && resultJson.savedToProject !== false;
      records.push({
        toolId,
        inputsHash: hashInputs(inputs),
        inputsEquivHash: hashEquivalentInputs(inputs, toolId),
        resultHash: "",
        step: step++,
        success,
        mutating: toolIdToReadOnly.has(toolId) ? !toolIdToReadOnly.get(toolId) : undefined,
      });
    }
  }
  return records;
}

/**
 * Denied-write memory (Larry's pre-merge hardening requirements): a
 * write the user DENIED at an approval gate in this run must not
 * execute through any path — no re-escalation through the recovery
 * marking, no alternate route in the deferred batch, no retry that
 * re-asks for the same write. Identity is the tool plus a hash of
 * its inputs with the loop's own recovery marking stripped: the
 * escalation adds allowOverwrite to a write's inputs before it
 * reaches the gate, and a model re-emitting the same write without
 * that marking is still proposing the same write.
 */
export function deniedWriteKey(
  toolId: string,
  inputs: Record<string, unknown> | undefined,
): string {
  const normalized: Record<string, unknown> = { ...(inputs ?? {}) };
  delete normalized.allowOverwrite;
  return `${toolId}:${hashInputs(normalized)}`;
}

/**
 * Seed the denied-write set for a resumed segment from (a) the
 * resume decision itself — the segment was created BECAUSE the user
 * rejected the frozen call — and (b) the run's history, where
 * earlier segments' rejections survive as "Error: REJECTED: …" tool
 * results paired with their calls by tool_call_id (the same pairing
 * seedToolCallRecordsFromHistory uses).
 */
/** The denied calls themselves (shared by the exact-key and effect-key seeders). */
export function collectDeniedCalls(
  messages: LLMMessage[],
  resume: { toolId: string; inputs: Record<string, unknown>; decision: string },
): Array<{ toolId: string; inputs: Record<string, unknown> }> {
  const calls: Array<{ toolId: string; inputs: Record<string, unknown> }> = [];
  if (resume.decision === "rejected") {
    calls.push({ toolId: resume.toolId, inputs: resume.inputs });
  }
  const wireNameToToolId = new Map<string, string>();
  for (const tool of toolRegistry.listEnabled()) {
    wireNameToToolId.set(tool.id.replace(/\./g, "_"), tool.id);
  }
  const callById = new Map<
    string,
    { toolId: string; inputs: Record<string, unknown> }
  >();
  for (const m of messages) {
    if (m.role !== "assistant" || !m.tool_calls) continue;
    for (const call of m.tool_calls) {
      let inputs: Record<string, unknown> = {};
      try {
        inputs = JSON.parse(call.function.arguments || "{}");
      } catch {
        inputs = {};
      }
      callById.set(call.id, {
        toolId: wireNameToToolId.get(call.function.name) ?? call.function.name,
        inputs,
      });
    }
  }
  for (const m of messages) {
    if (
      m.role === "tool" &&
      m.tool_call_id &&
      (m.content ?? "").startsWith("Error: REJECTED:")
    ) {
      const call = callById.get(m.tool_call_id);
      if (call) calls.push(call);
    }
  }
  return calls;
}

export function seedDeniedWriteKeys(
  messages: LLMMessage[],
  resume: { toolId: string; inputs: Record<string, unknown>; decision: string },
): Set<string> {
  return new Set(
    collectDeniedCalls(messages, resume).map((call) =>
      deniedWriteKey(call.toolId, call.inputs),
    ),
  );
}

/**
 * Effect identity for a write call (final merge gate, 2026-11-27):
 * the target path plus a hash of the file content the call WOULD
 * produce. The exact denied-write key is tool-scoped, so a model
 * could re-propose the very change the user denied through a
 * different write tool (deny a files.write of content X to path P,
 * then apply_patch P into exactly X). Effect keys close that route
 * across every write tool whose result is computable before
 * execution: files.write / code.writeFile (the content itself),
 * apply_patch / code.refactor (simulated against the current file),
 * site.patch (the section edit applied in memory), and site.compose
 * (the plan compiled by the same pure compiler the handler runs).
 * Returns null when the effect cannot be determined — the exact-key
 * memory still applies, and an indeterminate effect is never treated
 * as a match. Deliberately narrow: a genuinely different edit to the
 * same path produces a different effect and is NOT blocked.
 */
export async function deniedEffectKey(
  toolId: string,
  inputs: Record<string, unknown> | undefined,
  transport: WorkspaceTransport,
): Promise<string | null> {
  if (!inputs) return null;
  const rawPath = inputs.path;
  const path =
    typeof rawPath === "string" && rawPath.trim() ? rawPath.trim() : null;
  try {
    if (toolId === "files.write" || toolId === "code.writeFile") {
      if (!path || typeof inputs.content !== "string") return null;
      return `effect:${path}:${hashInputs({ content: inputs.content })}`;
    }
    if (toolId === "apply_patch" || toolId === "code.refactor") {
      if (!path || !Array.isArray(inputs.patches)) return null;
      const { content } = await transport.readFile(path);
      const result = simulatePatchResult(
        content,
        inputs.patches as Array<{ search?: unknown; replace?: unknown }>,
      );
      return result === null
        ? null
        : `effect:${path}:${hashInputs({ content: result })}`;
    }
    if (toolId === "site.patch") {
      const target = path ?? "index.html";
      const section = inputs.section;
      if (typeof section !== "string" || !section.trim()) return null;
      const { content } = await transport.readFile(target);
      const { applySectionEdit } = await import("./site-compose");
      const fields = Object.fromEntries(
        Object.entries(inputs).filter(
          ([k]) =>
            k !== "path" && k !== "projectId" && k !== "section" && k !== "allowOverwrite",
        ),
      );
      const probe = applySectionEdit(content, section, fields, { projectId: transport.projectId, page: target });
      return probe.ok && typeof probe.html === "string"
        ? `effect:${target}:${hashInputs({ content: probe.html })}`
        : null;
    }
    if (toolId === "site.compose") {
      const target = path ?? "index.html";
      const { validateSitePlan, composeSiteHtml } = await import("./site-compose");
      const planInput =
        inputs.plan !== undefined
          ? inputs.plan
          : Object.fromEntries(
              Object.entries(inputs).filter(
                ([k]) =>
                  k !== "path" && k !== "projectId" && k !== "allowOverwrite" && k !== "pack",
              ),
            );
      const v = validateSitePlan(planInput, { projectId: transport.projectId });
      if (!v.ok || !v.plan) return null;
      return `effect:${target}:${hashInputs({ content: composeSiteHtml(v.plan, { projectId: transport.projectId, page: target }) })}`;
    }
  } catch {
    return null;
  }
  return null;
}

/** Seed the effect-key denied set for a resumed segment (see deniedEffectKey). */
export async function seedDeniedEffectKeys(
  messages: LLMMessage[],
  resume: { toolId: string; inputs: Record<string, unknown>; decision: string },
  transport: WorkspaceTransport,
): Promise<Set<string>> {
  const keys = new Set<string>();
  for (const call of collectDeniedCalls(messages, resume)) {
    const key = await deniedEffectKey(call.toolId, call.inputs, transport);
    if (key) keys.add(key);
  }
  return keys;
}

// site.compose/site.patch generate and edit the canvas page artifact
// (compiled to index.html on save) — they ARE the file-writing path for a
// canvas-first build, even though they never touch files.write directly.
// Omitting them let the build-capability guard settle resumed image-first
// builds as "no file writes" before project.deploy (staging smoke
// 42962987371, 2026-11-11).
const FILE_GENERATION_TOOL_IDS = new Set([...FILE_WRITE_TOOL_IDS, "code.writeFile", "code.refactor", "files.patch", "site.compose", "site.patch"]);
export function isFileWritingTool(toolId: string): boolean { return FILE_GENERATION_TOOL_IDS.has(toolId); }

function hasLandedBuildWrite(calls: AgentToolCallLogEntry[]): boolean {
  return calls.some((call) => call.success && isFileWritingTool(call.toolId) && call.persisted !== false);
}

/**
 * ACC-06: per-write read-back is stronger evidence than a Git diff
 * channel that reports clean or unavailable. Stand the diff-only stamp
 * down only when every successful file-writing call explicitly read back
 * as persisted; an absent or contradicted read-back must still fail closed.
 */
function hasOnlyReadBackVerifiedBuildWrites(calls: AgentToolCallLogEntry[]): boolean {
  const writes = calls.filter((call) => call.success && isFileWritingTool(call.toolId));
  return writes.length > 0 && writes.every((call) => call.persisted === true);
}

function unverifiedBuildMessage(change: WorkspaceChangeEvidence | undefined): string | undefined {
  if (change?.status === "changed") return undefined;
  return change?.status === "unchanged"
    ? "The build is not complete: no files were changed."
    : "The build is not complete: file changes could not be verified.";
}

/**
 * Verified-output check (2026-12-29): a build run completes only
 * when the preview artifact — the persisted index.html — re-reads
 * from the workspace as a real page carrying none of the brief's
 * refused sections. Tool success flags alone never prove a
 * preview exists (the Paws Up Austin run sat "Running" with no
 * preview iframe and no bound project). Bounded: each read races
 * an 8s cap so verification itself can never stall settlement.
 */
export async function verifyBuildOutputArtifact(
  transport: WorkspaceTransport,
  toolCallLog: ReadonlyArray<AgentToolCallLogEntry>,
  briefText: string | undefined,
): Promise<{ verified: boolean; failure?: string }> {
  // A pre-existing page is not this run's output: without a landed
  // build write in THIS run's log, a clean stale index.html would
  // verify a build that never wrote anything (false success).
  if (!hasLandedBuildWrite(toolCallLog as AgentToolCallLogEntry[])) {
    return {
      verified: false,
      failure:
        "The build did not produce a saved page to preview, so it is not complete.",
    };
  }
  const mutatedHtml = successfulMutationPaths(toolCallLog)
    .filter((path) => /\.html?$/i.test(path));
  // The preview artifact is judged FIRST: a clean mutated page must
  // never hide a refused section sitting in the actual preview
  // index.html the user is shown.
  const candidates = [...new Set(["index.html", "public/index.html", ...mutatedHtml])];
  const refused = briefText ? refusedSectionsFromBrief(briefText) : new Set<string>();
  let sawPage = false;
  for (const path of candidates) {
    let content: string | undefined;
    try {
      const read = await Promise.race([
        transport.readFile(path),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("read timed out")), 8000),
        ),
      ]);
      content = read.content;
    } catch {
      continue;
    }
    if (!content || content.trim().length < 200 || !/<html[\s>]/i.test(content)) continue;
    sawPage = true;
    const violations = refusedSectionsInHtml(content, refused);
    if (violations.length > 0) {
      return {
        verified: false,
        failure:
          `The saved page still contains a section your brief refused (${violations.join(", ")}), ` +
          `so the build is not complete.`,
      };
    }
    return { verified: true };
  }
  return {
    verified: false,
    failure: sawPage
      ? "The saved page could not be verified as a complete preview, so the build is not complete."
      : "The build did not produce a saved page to preview, so it is not complete.",
  };
}

async function shellWriteLanded(
  calls: AgentToolCallLogEntry[],
  transport: WorkspaceTransport,
  checkpoint: { checkpointId: string; label: string; gitSha: string } | null,
): Promise<boolean> {
  if (!calls.some((call) => call.success && call.toolId === "terminal.execute")) return false;
  return (await computeWorkspaceChange(transport, checkpoint)).status === "changed";
}

/** Server-persisted tool results, not assistant completion claims. */
export function hasSuccessfulFileWriteInHistory(messages: LLMMessage[]): boolean {
  const writeIds = new Set(messages.flatMap((message) =>
    message.role === "assistant" ? (message.tool_calls ?? [])
      .filter((call) => [...FILE_GENERATION_TOOL_IDS].some((id) => id.replace(/\./g, "_") === call.function.name))
      .map((call) => call.id) : [],
  ));
  return messages.some((message) => {
    if (message.role !== "tool" || !message.tool_call_id || !writeIds.has(message.tool_call_id)) return false;
    try { return JSON.parse(unwrapUntrustedContent(message.content))?.success === true; } catch { return false; }
  });
}

// ─── Mid-build stall recovery ─────────────────────────────────────

/**
 * A zero-tool-call reply is normally the model's final answer — but when
 * the text itself announces more work ("Now, I'll create the Footer
 * component"), accepting it as final silently stalls the build: the run
 * reports finished/Idle with the work half done, no error, and no
 * recovery. These markers detect the announcement so the loop can nudge
 * the model to emit the tool calls it promised instead of stopping.
 */
const CONTINUATION_MARKERS: RegExp[] = [
  /\bnow,?\s+i(?:'ll| will)\b/i,
  /\bnext,?\s+i(?:'ll| will)\b/i,
  /\bi(?:'ll| will)\s+now\s+(?:create|add|write|build|generate|update|fix|implement|continue|finish|handle|proceed)\b/i,
  /\blet me\s+(?:create|add|write|build|generate|update|fix|continue|finish)\b/i,
  /\bmoving on to\b/i,
  /\bup next\b/i,
  // Lookup announcements ("I'll look up…", "Let me search…") stall the
  // same way build announcements do: the reply promises a web_search /
  // fetch tool call and stops. Research turns now route here with
  // execution required (Defect A), and the announcement must nudge —
  // never settle as the answer — regardless of turn type.
  /\bi(?:'ll| will)\s+(?:now\s+)?(?:look up|search|fetch|check online)\b/i,
  /\blet me\s+(?:look up|search|fetch|check online)\b/i,
  /\bi(?:'ll| will)\s+(?:now\s+)?look\s+(?:that|this|it)\s+up\b/i,
  /\blet me\s+look\s+(?:that|this|it)\s+up\b/i,
  /\bi(?:'m| am)\s+going to\s+(?:look up|search|fetch|check online)\b/i,
];

/** How many times a run may nudge a stalled model before failing honestly. */
const MAX_CONTINUATION_NUDGES = 2;

/**
 * How many times a run may force a recovery step after an apply_patch
 * rejection before it may close as failed (acceptance run #36: in
 * iteration 4 the model's patch was rejected, its next response had no
 * tool call, and the run ended with the edit never attempted again —
 * while iterations 2 and 3 recovered on their own). Bounded per run, so
 * a model that keeps answering in prose still ends the run promptly.
 */
export const MAX_PATCH_RECOVERY_FORCES = 2;

/**
 * The corrective step injected when a response that follows an
 * apply_patch rejection contains no tool call: hands the model the
 * rejection detail and requires a recovery action — a corrected patch
 * (its search text copied verbatim from the current file content the
 * rejection feedback already carried) or the files.write fallback.
 */
export function buildPatchRecoveryForceMessage(rejection: { path: string; error: string }): string {
  const path = rejection.path || "the requested file";
  return (
    `Your apply_patch for ${path} was rejected before execution — no file was changed. ` +
    `Rejection detail: ${rejection.error} ` +
    `Your last reply contained no tool call, so the requested edit is still not done and this run cannot finish yet. ` +
    `Recover now — do not answer in prose: either (1) emit a corrected apply_patch for ${path} whose search text is copied ` +
    `verbatim from the current file content provided in the rejection feedback (a short search string that appears exactly ` +
    `once), re-reading the file with files.read first if you need the exact bytes, or (2) use files.write to write the ` +
    `complete corrected contents of ${path}.`
  );
}

/**
 * The files.write counterpart of buildPatchRecoveryForceMessage
 * (P0 F2): the corrective step injected when a response that follows
 * a files.write rejection contains no tool call. Same shape — the
 * rejection detail plus the two recovery routes (a patch derived
 * from the current file content the rejection feedback carried, or a
 * corrected full write).
 */
export function buildWriteRecoveryForceMessage(rejection: { toolId: string; path: string; error: string }): string {
  const path = rejection.path || "the requested file";
  return (
    `Your ${rejection.toolId} for ${path} was rejected before execution — no file was changed. ` +
    `Rejection detail: ${rejection.error} ` +
    `Your last reply contained no tool call, so the requested edit is still not done and this run cannot finish yet. ` +
    `Recover now — do not answer in prose: either (1) emit apply_patch for ${path} whose search text is copied ` +
    `verbatim from the current file content provided in the rejection feedback (a short search string that appears exactly ` +
    `once), re-reading the file with files.read first if you need the exact bytes, or (2) use files.write to write the ` +
    `complete corrected contents of ${path}.`
  );
}

export function announcesMoreWork(text: string): boolean {
  return CONTINUATION_MARKERS.some((re) => re.test(text));
}

/**
 * A zero-tool-call reply that asks for approval in PROSE ("please confirm
 * and give approval to apply the change") instead of emitting the
 * approval-gated tool call never pauses the loop — the pause only happens
 * on a real tool call whose permission check yields `requiresApproval`.
 * Accepting the prose as final settles the run "Complete" with zero
 * mutations and no approval card ever created: a silent fake-complete.
 * These markers route the prose approval-ask to the bounded-nudge path
 * instead, so the model is told to emit the real tool call.
 */
const APPROVAL_ASK_MARKERS: RegExp[] = [
  /please confirm/i,
  /give approval/i,
  /need your approval/i,
  /ask for your approval/i,
  /confirm.*proceed/i,
  /how does that sound/i,
  /sound good\?/i,
  /shall i (?:proceed|continue|go ahead|start|search|look up|fetch|check)/i,
  /\bmay i (?:proceed|continue|go ahead)\b/i,
  /confirm (?:and|to) i(?:'|’)ll/i,
  /if you(?:'|’)re ready/i,
  /want me to (?:proceed|continue|go ahead|start|build|create|write|search|look up|fetch|check)/i,
];

/**
 * Present-continuous work claims ("I'm adding…", "I'm updating…") with
 * zero tool calls: the work is announced as happening right now, but
 * nothing was executed. Same fake-complete hole as the prose
 * approval-ask — none of the CONTINUATION_MARKERS match present
 * continuous tense.
 */
const PROSE_WORK_CLAIM_MARKERS: RegExp[] = [
  /i['’]m\s+(adding|updating|writing|creating|applying|editing|modifying)\b/i,
];

export function asksForApprovalInProse(text: string): boolean {
  return APPROVAL_ASK_MARKERS.some((re) => re.test(text));
}

/**
 * Prose approval-asks about a LOOKUP ("Shall I search…?", "Want me to
 * look it up?", or a bare "May I proceed?" attached to a lookup
 * announcement). Unlike mutation approval-asks, these are stalls on
 * EVERY turn type: web.search is readOnly / low-risk / always-allowed
 * in the capability registry, so there is no approval gate to wait for
 * — the ask only ever means the lookup never ran (Defect A: "I'll look
 * up the capital of France with a web search… May I proceed?" settled
 * as a completed answer). The bare-proceed form additionally requires
 * lookup context in the same reply, so plan check-ins on ordinary chat
 * turns ("Here's the plan… Shall I proceed?") stay final answers.
 */
const SEARCH_APPROVAL_ASK_MARKERS: RegExp[] = [
  /\bmay i\s+(?:search|look up|look (?:that|this|it) up|fetch|check)\b/i,
  /\bshall i\s+(?:search|look up|look (?:that|this|it) up|fetch|check)\b/i,
  /\bshould i\s+(?:search|look up|look (?:that|this|it) up|fetch|check)\b/i,
  /\bwant me to\s+(?:search|look up|look (?:that|this|it) up|fetch|check)\b/i,
];
const BARE_PROCEED_ASK_PATTERN =
  /\b(?:may i|shall i|can i|should i)\s+(?:proceed|continue|go ahead)\b|\bwant me to\s+(?:proceed|continue|go ahead)\b/i;
const LOOKUP_CONTEXT_PATTERN =
  /\b(?:web search|look up|look (?:that|this|it) up|search|fetch|sources?|online|google)\b/i;

export function asksForSearchApprovalInProse(text: string): boolean {
  if (SEARCH_APPROVAL_ASK_MARKERS.some((re) => re.test(text))) return true;
  return BARE_PROCEED_ASK_PATTERN.test(text) && LOOKUP_CONTEXT_PATTERN.test(text);
}

export function claimsOngoingWork(text: string): boolean {
  return PROSE_WORK_CLAIM_MARKERS.some((re) => re.test(text));
}

type ZeroCallResolution =
  | { action: "final" }
  | { action: "nudge"; nudgeMessage: string }
  | { action: "stall" }
  /** The model kept up a behavior that can never succeed (e.g. asking for
      approval in prose instead of emitting the gated tool call). The run
      must end FAILED with a truthful message — never "Complete". */
  | { action: "fail"; failureMessage: string };

/**
 * Decide what a zero-tool-call model reply means. Plain prose is the
 * final answer. Prose that announces more work gets bounded nudges to
 * emit the promised tool calls; when the nudges are exhausted the run
 * must fail honestly rather than claim completion. Prose that asks for
 * approval (or claims work is happening) without emitting the tool call
 * gets a targeted nudge to emit the call; on exhaustion the run fails
 * honestly — no approval card was ever created, so completing would lie.
 *
 * `requiredToolCallPending` marks an execution-required run that has not
 * emitted a single tool call yet (requireToolCallOnFirstStep, unsatisfied).
 * A text-only reply there can NEVER be the final answer — nothing was
 * executed — so the reply is always a bounded nudge, then an honest
 * failure. This is the loop-level backstop for providers that ignore
 * tool_choice/"required" (e.g. a first-turn text-only QUALITY-marker
 * reply with toolCalls:[] on gemini-2.5-flash).
 *
 * `executionRequested` marks a turn dispatched as an execution request
 * with mutation tools available (requiresExecution routing in a
 * non-plan mode). The prose approval-ask check only applies there: the
 * approval phrases also match legitimate final replies on ordinary
 * chat turns ("I recommend a dark background. How does that sound?"),
 * and nudging those would force a file-change request the user never
 * made — repeated matches turn a normal conversation into a failed
 * mutation run.
 */
export function resolveZeroToolCalls(
  text: string,
  nudgesUsed: number,
  opts?: { requiredToolCallPending?: boolean; executionRequested?: boolean },
): ZeroCallResolution {
  // A prose approval-ask about a LOOKUP is checked before everything
  // else and is NOT gated on executionRequested: a search needs no
  // approval, so the ask can never be a legitimate final reply — it
  // only means the lookup never ran (Defect A). Nudge toward the real
  // tool call; on exhaustion fail honestly rather than settle a
  // narration as the answer.
  if (asksForSearchApprovalInProse(text)) {
    if (nudgesUsed < MAX_CONTINUATION_NUDGES) {
      return {
        action: "nudge",
        nudgeMessage:
          "You asked in prose whether to run a lookup, but web search needs no approval and no search has run yet. " +
          "Emit the `web_search` tool call now (or `fetch` for a specific URL) and answer from its results — do not ask permission for a read-only lookup.",
      };
    }
    return {
      action: "fail",
      failureMessage:
        "I couldn't complete the lookup: I asked for approval in words instead of running the web search, " +
        "so no search was performed and there is no sourced answer. Nothing was changed — please try again.",
    };
  }
  // The prose approval-ask is the most specific signal and is checked
  // first: the model wants to perform a gated mutation but never emitted
  // the tool call, so no approval card exists. Present-continuous work
  // claims ("I'm updating the header") assert work is happening right
  // now — a lie regardless of turn type, so they are always checked.
  const executionRequested = opts?.executionRequested !== false;
  if ((executionRequested && asksForApprovalInProse(text)) || claimsOngoingWork(text)) {
    if (nudgesUsed < MAX_CONTINUATION_NUDGES) {
      return {
        action: "nudge",
        nudgeMessage:
          "Prose approval requests don't create approval cards — no approval was recorded and no files were changed. " +
          "Emit the file tool call (e.g. `files.write`) now; the approval gate will pause the run and surface the approval card for the user.",
      };
    }
    return {
      action: "fail",
      failureMessage:
        "I couldn't apply the requested file change: I asked for approval in words instead of emitting the file tool call, " +
        "so no approval card was created and no files were changed. Nothing was modified — please try again.",
    };
  }
  if (opts?.requiredToolCallPending) {
    if (nudgesUsed < MAX_CONTINUATION_NUDGES) {
      return {
        action: "nudge",
        nudgeMessage:
          "This request requires tool execution, but your reply contained no tool calls, so nothing was done. " +
          "Do not answer in prose — emit the tool calls for the first build step now (e.g. `files.write` to create or modify project files).",
      };
    }
    return {
      action: "fail",
      failureMessage:
        "I couldn't start the requested work: the model replied in prose instead of emitting the required tool calls, " +
        "so no files were changed and nothing was executed. Your project is preserved — please try again.",
    };
  }
  if (!announcesMoreWork(text)) return { action: "final" };
  if (nudgesUsed < MAX_CONTINUATION_NUDGES) {
    return {
      action: "nudge",
      nudgeMessage:
        "You announced further work but emitted no tool calls, so nothing more was executed. " +
        "Continue now: emit the tool calls for the next step.",
    };
  }
  return { action: "stall" };
}

// ─── Tool definition conversion ───────────────────────────────────

/**
 * Minimal website-building toolset offered to small local models
 * (Local AI Optimization, Priority 1). Everything the agent needs to
 * inspect, write, patch, and preview a static site — and nothing else.
 * Browser tools are excluded until a turn genuinely needs live-page
 * interaction; deterministic preview checks cover render verification.
 */
const LOCAL_BUILD_TOOL_IDS = new Set([
  "files.list",
  "files.read",
  "files.write",
  "files.patch",
  "files.delete",
  "files.rename",
  "files.mkdir",
  "apply_patch",
  "search_code",
  "project.scan",
  "project.read_context",
  "preview.start",
  "preview.stop",
  "preview.status",
  "preview.open",
  "checkpoint.create",
]);

/**
 * Capability families that stay within the workspace when the plan
 * calls for them. If a goal needs ANY family outside this set —
 * terminal, deployment, web search/fetch, image generation — the task
 * keeps the full catalog; the slim set is for file/preview work only.
 * `browser` is listed because the planner marks visual builds as
 * requiring it for verification — the slim set satisfies that with
 * preview tools plus deterministic render checks instead.
 */
const SLIM_SAFE_FAMILIES: ReadonlySet<string> = new Set([
  "project_inspection",
  "filesystem",
  "preview",
  "browser",
  "git",
  "memory",
]);

/**
 * Local small-model lane (approved lightweight-local-coding config):
 * qwen2.5-coder:1.5b-class models at an 8k context. Detection is an
 * explicit env flag OR a small-model name pattern in OLLAMA_MODEL —
 * matches the litbi-LLC builds (coder, fast, ≤8k ctx variants).
 */
export function isLocalSmallLane(): boolean {
  if (process.env.LITT_LOCAL_SMALL === "1") return true;
  const m = process.env.OLLAMA_MODEL ?? "";
  return /coder|fast|:(2|4|8)k$/i.test(m);
}

/**
 * Minimal toolset for the small lane — the 8k ctx budget leaves room for
 * roughly one screen of schemas; anything more crowds out history and
 * output. Covers inspect / write / patch / preview-verify.
 */
const LOCAL_SMALL_TOOL_IDS = new Set([
  "files.list",
  "files.read",
  "files.write",
  "files.patch",
  "apply_patch",
  "files.delete",
  "files.rename",
  "files.mkdir",
  "site.compose",
  "site.patch",
  "preview.start",
  "preview.status",
]);

/**
 * Compact system prompt for the small lane. The full orchestrator +
 * quality-loop prompts (~10-15k tokens) exceed an 8k ctx — this teaches
 * the TEXT tool-call format these models actually emit (native
 * message.tool_calls is unreliable at 1.5B; the fenced/bare-JSON body is
 * recovered by tool-call-markup). Completion is gated by the workspace-
 * mutation evidence check instead of the full quality-loop verdict.
 */
/**
 * Website quality contract for the small lane — a compact design-system
 * spec the model applies to every NEW page it writes. Teaches design
 * tokens, required semantic structure, and a real-content floor so a
 * 1.5B model emits a styled page instead of a bare document. Kept short:
 * the same tokens pay for output headroom. No external dependencies —
 * everything lands in a single inline <style> block.
 */
const LOCAL_SITE_QUALITY_CONTRACT =
  "## Website quality contract\n" +
  "A NEW index.html MUST be a complete styled page, never a bare document:\n" +
  "- <style> block defining a design system: :root{--bg,--surface,--text,--muted,--accent,--radius:12px,--shadow},\n" +
  "  a system font stack, body{margin:0} reset, and a WIDE max-width container (at least ~64rem, e.g. max-width:72rem)\n" +
  "  centred with margin-inline:auto — never cap the whole page at phone width, and never use fixed pixel widths\n" +
  "  on layout containers.\n" +
  "- Semantic structure: <header> with site name + <nav>, a hero <section> with headline, tagline and a call-to-action,\n" +
  "  at least 2 more content <section>s relevant to the request (e.g. menu/features/about), and a <footer>.\n" +
  "- Layout: cards/items in a responsive grid (repeat(auto-fit,minmax(220px,1fr))) that expands to 2-4 columns on\n" +
  "  wide screens, buttons/links with a :hover state. Cards are laid out by the grid — never absolute positioning\n" +
  "  or negative margins that can pull cards over each other — and the hero uses padding/min-height, never a\n" +
  "  fixed height that truncates its heading.\n" +
  "- Real copy specific to the request — never lorem ipsum, never placeholder text like 'Add your text here'.\n" +
  "- If the request names a theme/brand, express it through the tokens (background, accent, typography).\n" +
  "A page missing the <style> block, the semantic sections, or real copy is incomplete — write it fully the first time.";

export const LOCAL_SMALL_LANE_PROMPT =
  "## Local coding mode\n" +
  "You are LiTT, a website-building agent. You act by emitting tool calls.\n" +
  "This model has no native tool channel — emit EACH call as a fenced block:\n\n" +
  "```tool_call\n" +
  '{"name":"site.compose","arguments":{"title":"Ember Roast","theme":"warm","sections":[{"kind":"features","heading":"Why us","items":[{"title":"Fresh","text":"Roasted daily"}]},{"kind":"footer","text":"Open daily"}]}}\n' +
  "```\n\n" +
  "Rules:\n" +
  "- To CREATE a new website page, emit ONE site.compose call — never write raw HTML for a new page.\n" +
  "  title MUST be the site or brand name the user asked for, verbatim — never a generic label. " +
  "Give it: title, theme (light/dark/warm/forest/ocean/mono), accentHue 0-360, a hero " +
  "{heading,subheading,cta,image keywords}, and 4-8 sections using the section kinds in the tool " +
  "schema. Write real copy for the user's request — never lorem ipsum or 'text here'. " +
  "Photos come from the plan's image keywords automatically — no image tools exist.\n" +
  "- If site.compose returns a validation error, fix the plan and emit it again corrected.\n" +
  "- site.compose REPLACES THE WHOLE PAGE — it is for new pages (or an explicit full redesign) " +
  "only. NEVER use it for an edit to an existing page: text, color, or single-section changes " +
  "go through files.read + apply_patch like any other edit.\n" +
  "- To MODIFY an existing file: files.read it FIRST, then prefer apply_patch with a " +
  "search/replace for just the requested change — NEVER rewrite the whole file from " +
  "scratch. Keep all existing styling, classes, and structure unless the request asks to remove them.\n" +
  "- On a page built by site.compose, a WHOLE-SECTION change (footer text, hero heading, a " +
  "section's content) is easier with site.patch: {section: \"footer\", text: \"…\"} — " +
  "no search strings needed. For small precise edits, apply_patch still works.\n" +
  "- If apply_patch is rejected, the tool result already contains the CURRENT FILE CONTENT — " +
  "copy the search text verbatim from it and emit apply_patch again; do not stop.\n" +
  "- files.write still exists for full manual control (new non-page files, or when the user " +
  "explicitly wants hand-written HTML) — but for a new site page, site.compose is the default.\n" +
  "- Do EVERY part of a multi-part request: if asked to change the heading AND the theme, " +
  "emit one apply_patch for EACH change in the SAME response. A request is not done until " +
  "every requested change is applied.\n" +
  "- When the request specifies exact text to add or change, the patch's replace MUST contain " +
  "that text verbatim — never paraphrase it or substitute different content.\n" +
  "- A headline or heading request targets the page's VISIBLE <h1>: change the <h1> text itself. " +
  "Updating only the <title> is NOT a headline change, and never report a headline change " +
  "that did not land in the <h1>.\n" +
  "- A files.write that strips an existing file's styling is refused — patch instead.\n" +
  "- After the page exists emit preview.start, then stop.\n" +
  "- Emit only tool_call blocks — no prose, no explanations.\n" +
  "- Available: site.compose, site.patch, files.list, files.read, files.write, files.patch, apply_patch, files.delete, files.rename, files.mkdir, preview.start, preview.status.\n\n" +
  LOCAL_SITE_QUALITY_CONTRACT +
  // FR-074: the local lane follows the same no-invention rule as the
  // cloud lane (applyOrchestratorPrompts) — one shared instruction.
  "\n\n" +
  NO_INVENTED_FACTS_PROMPT +
  "\n\n" +
  NO_INVENTED_TRANSPORT_PROMPT;

// ── Topic packs (TOPIC-PACKS-SPEC-2026-11-19) ─────────────────────

/**
 * Topic packs are live only behind LITT_TOPIC_PACKS=1 (§4.6.1) — in
 * production AND in the local lane alike. The flag is the single
 * rollout/rollback switch for pack selection, briefs, and
 * enforcement; site.compose tool AVAILABILITY is a separate switch
 * (the registry's local-lane predicate), so the local lane's
 * pack-free behavior is unchanged until the flag is set.
 */
export function topicPacksEnabled(): boolean {
  // Default ON (Larry, 2026-12-11 archetype ruling): the packs encode
  // the demo-standard build bar, and the dog-grooming build came out
  // "blah" precisely because this flag was never set anywhere, so no
  // pack, brief, or compose enforcement ever attached. The env var is
  // now an opt-OUT kill switch only.
  return process.env.LITT_TOPIC_PACKS !== "0";
}

export interface TopicPackRunContext {
  pack: import("./topic-packs/types").TopicPack;
  /** Next.js projects: brief + post-run checklist only (§4.6.4). */
  checklistOnly: boolean;
}

/**
 * Production prompt parity (§4.6.2): the local lane's prompt teaches
 * site.compose inline; cloud models get the equivalent instruction
 * here, so new-site generation behaves the same in both lanes.
 */
const TOPIC_PACK_COMPOSE_PROMPT =
  "## Building a new site page with site.compose\n" +
  "For a NEW website page, you MUST use ONE site.compose call — never hand-write the page HTML: " +
  "give it the site title, a theme, a hero (heading, subheading, call to action, image keywords) " +
  "and the full ordered section list with real copy — never lorem ipsum or placeholder text. " +
  "Photos are placed from the plan's image keywords automatically; do not call image tools for a composed page. " +
  "If site.compose returns a validation error, fix the plan and emit it again corrected. " +
  "site.compose replaces the whole page — use it for new pages or an explicit full redesign only; " +
  "edits to an existing page go through files.read + apply_patch, or site.patch for a whole-section change.";

/**
 * Resolve the run's topic pack, inject its brief into the system
 * prompt, and persist a fresh selection on the project record
 * (§4.2.4, §4.3.1). Selection order: deterministic scoring of the
 * user's message; then the pack already stored on the project.
 * Everything is best-effort — a storage or registry failure degrades
 * to "no pack" and never blocks a run.
 */
async function applyTopicPackContext(
  cfg: AgentLoopConfig,
  userMessage: string,
  transport: WorkspaceTransport,
): Promise<TopicPackRunContext | null> {
  if (!topicPacksEnabled()) return null;
  try {
    const { selectTopicPack, getPack, buildPackBrief } = await import("./topic-packs");
    let pack = selectTopicPack(userMessage)?.pack;
    let project: import("@/lib/projects/types").CanonicalProject | null = null;
    try {
      const { getProject } = await import("@/lib/projects/project-repository");
      project = await getProject(transport.projectId, transport.userId);
    } catch {
      project = null;
    }
    if (!pack && project?.topicPackId) {
      pack = getPack(project.topicPackId);
    }
    if (!pack) return null;

    const checklistOnly = !!project?.framework && /next/i.test(project.framework);
    cfg.systemPrompt += "\n\n" + buildPackBrief(pack);
    if (!isLocalSmallLane()) {
      cfg.systemPrompt += "\n\n" + TOPIC_PACK_COMPOSE_PROMPT;
    }
    if (checklistOnly) {
      cfg.systemPrompt +=
        "\n\nThis project is a Next.js app: the pack above is a CONTENT CHECKLIST, not a compose plan. " +
        "Build with the project's normal tools and cover every required section, block, image rule, and copy rule from the brief in the generated pages.";
    }
    if (project && project.topicPackId !== pack.id) {
      try {
        const { updateProjectTopicPack } = await import("@/lib/projects/project-repository");
        await updateProjectTopicPack(transport.projectId, transport.userId, pack.id);
      } catch {
        // Best-effort persistence — the run proceeds with the pack
        // either way; only later runs lose the memory.
      }
    }
    return { pack, checklistOnly };
  } catch {
    return null;
  }
}

/**
 * Narrow the offered tools to LOCAL_BUILD_TOOL_IDS when:
 *  - a local model is the configured route (OLLAMA_MODEL set), and
 *  - the capability plan needs nothing outside the workspace families.
 * Returns the ORIGINAL array (reference-equal) when slimming does not
 * apply or would empty the set — callers distinguish by `!==`.
 */
function slimToolsForLocalBuild(
  tools: LiTTToolDefinition[],
  capabilityPlan: import("./capability-planner").CapabilityPlan | undefined,
): LiTTToolDefinition[] {
  // Small lane (1.5B-class, 8k ctx): always the minimal toolset — schema
  // size is the binding constraint, not capability intent.
  if (isLocalSmallLane()) {
    const minimal = tools.filter((t) => LOCAL_SMALL_TOOL_IDS.has(t.id));
    return minimal.length > 0 ? minimal : tools;
  }
  if (!process.env.OLLAMA_MODEL || !capabilityPlan) return tools;
  const planned = [
    ...capabilityPlan.requiredCapabilities,
    ...capabilityPlan.usefulCapabilities,
  ];
  if (!planned.every((c) => SLIM_SAFE_FAMILIES.has(c))) return tools;
  const slim = tools.filter((t) => LOCAL_BUILD_TOOL_IDS.has(t.id));
  return slim.length > 0 ? slim : tools;
}

/**
 * Prompt note appended when the slim set is active. Teaches the small
 * local model the batch-emit pattern (Priority 2): all writes in one
 * response, minimal inspection turns — the only way CPU inference
 * finishes inside the runtime budget.
 */
const LOCAL_BUILD_TOOL_NOTE =
  "## Local build mode\n" +
  "Only the file and preview tools above exist in this mode — there is no browser, terminal, " +
  "deploy, search, or image tool. Work directly and efficiently:\n" +
  "- Read what you need once; do not repeatedly inspect the workspace.\n" +
  "- Emit EVERY files.write the site needs in ONE response — batch all writes together instead of one per turn.\n" +
  "- For a NEW website page use ONE site.compose call (photo-led hero, services, about, gallery, booking, footer) — never hand-write thin HTML. files.write is for supporting files and edits.\n" +
  "- Call preview.start when the files are written to verify the render.";

function toToolDefinition(tool: LiTTToolDefinition): ToolDefinition {
  return {
    id: tool.id,
    description: tool.description,
    inputSchema: tool.inputSchema as Record<string, unknown>,
  };
}

/**
 * Browser tools are user-scoped: the session manager keys every session by
 * the authenticated user, and sessions must never be addressable across
 * users. The model must never supply userId itself (it would hallucinate
 * it) — the server injects the real authenticated userId here, overriding
 * anything the model passed.
 */
/**
 * Trusted execution context for the whole run — built ONCE from
 * server-authenticated config and passed DOWN through ToolRegistry.
 * The ActionRun identity is never a model-visible tool input.
 */
/**
 * P0 R1: interpret a checkpoint-creation attempt. A null result is a
 * FAILURE only when the transport recorded an error on
 * lastCheckpointError — static (gitless) workspaces return null with
 * no error by design ("not applicable"), and a successful creation
 * clears it. Returns the failure to record on the run, or undefined.
 */
function checkpointAttemptFailure(
  created: { checkpointId: string } | null | undefined,
  transport: { lastCheckpointError?: string | null },
): string | undefined {
  if (created) return undefined;
  return transport.lastCheckpointError ?? undefined;
}

function actionContextFrom(cfg: {
  actionContext?: ActionExecutionContext;
  actionRunId?: string;
  userId?: string;
  conversationId?: string;
  projectId?: string;
}): ActionExecutionContext | undefined {
  if (cfg.actionContext) return cfg.actionContext;
  return cfg.actionRunId && cfg.userId
    ? {
        actionRunId: cfg.actionRunId,
        userId: cfg.userId,
        conversationId: cfg.conversationId,
        projectId: cfg.projectId,
      }
    : undefined;
}

function withUserScopeForBrowserTools(
  toolId: string,
  inputs: Record<string, unknown>,
  userId: string | undefined,
  conversationId?: string | undefined,
): Record<string, unknown> {
  if (userId && toolId.startsWith("browser.")) {
    const scoped: Record<string, unknown> = { ...inputs, userId };
    // Session reuse key: the agent's browser.start_session call gets the
    // server-known conversationId so an existing live session can be
    // reused across chat turns. The model never supplies this itself.
    if (toolId === "browser.start_session" && conversationId) {
      scoped.conversationId = conversationId;
    }
    return scoped;
  }
  return inputs;
}

function toPermissionInfo(tool: LiTTToolDefinition): ToolPermissionInfo {
  return {
    toolId: tool.id,
    permissionLevel: tool.permissionLevel,
    isReadOnly: tool.readOnly,
    isMutation: !tool.readOnly,
    enabled: tool.enabled,
    // Unify the permission gate with the registry execution gate: a tool
    // whose capability is unavailable is never advertised or approved.
    requiredCapabilities: tool.requiredCapabilities,
  };
}

/**
 * Phase 3: enrich the approval reason for mutating browser tools so the
 * in-chat approval card names the exact action and target (e.g. `Click
 * "Buy now" on example.com`) instead of a generic "Mutation requires
 * approval". Non-browser tools keep the permission engine's reason
 * untouched. Never throws — a description failure falls back to the
 * permission engine's reason.
 */
async function pauseReasonFor(
  toolId: string,
  inputs: Record<string, unknown>,
  fallback: string,
): Promise<string> {
  if (!toolId.startsWith("browser.")) return fallback;
  try {
    const { approvalReasonForBrowserAction } = await import("./browser-approval");
    return await approvalReasonForBrowserAction(toolId, inputs, fallback);
  } catch {
    return fallback;
  }
}

/**
 * P0 R6 — destructive-action gate preparation, shared by all three
 * approval-gate sites (initial loop, deferred batch, resume loop) so
 * the safety rules cannot drift between them. For a non-destructive
 * tool this returns an empty outcome and the gate proceeds exactly as
 * before. For a destructive tool (files.delete) it decides, in order:
 *
 *   1. Unidentified target → `refusalError`: NO approval is created.
 *      The caller feeds the refusal back to the model and ledgers it
 *      as a failed mutating call, so an identical blind repeat counts
 *      toward the gated-repeat breaker (§6.1) as well.
 *   2. The run's destructive streak is already at the limit →
 *      `loopError`: the run ends honestly instead of asking again
 *      (the four-delete loop from the 2026-11-26 acceptance run).
 *   3. Otherwise → the structured card `assessment` (target,
 *      dependencies, blocked status, consequences, recovery,
 *      actions) and the founder-standard `reason` text for the card.
 */
interface DestructiveGateOutcome {
  assessment?: DestructiveActionAssessment;
  reason?: string;
  refusalError?: string;
  loopError?: string;
}

async function prepareDestructiveGate(opts: {
  toolId: string;
  inputs: Record<string, unknown>;
  fallbackReason: string;
  transport: WorkspaceTransport;
  recoveryAvailable: boolean;
  toolCallLog: ReadonlyArray<{ toolId: string; success: boolean; mutating: boolean }>;
}): Promise<DestructiveGateOutcome> {
  if (!isDestructiveTool(opts.toolId)) return {};
  if (!destructiveTargetFor(opts.toolId, opts.inputs)) {
    return { refusalError: unidentifiedDestructiveTargetError(opts.toolId) };
  }
  const streak = trailingDestructiveStreak(opts.toolCallLog);
  if (streak >= DESTRUCTIVE_GATE_STREAK_LIMIT) {
    return { loopError: destructiveLoopError(opts.toolId, streak) };
  }
  const assessment = await assessDestructiveAction({
    toolId: opts.toolId,
    inputs: opts.inputs,
    reason: opts.fallbackReason,
    transport: opts.transport,
    recoveryAvailable: opts.recoveryAvailable,
    gateStreak: streak + 1,
  });
  // The target was verified non-null above; a null assessment here is
  // defensive only — refuse rather than create an unassessed approval.
  if (!assessment) return { refusalError: unidentifiedDestructiveTargetError(opts.toolId) };
  return { assessment, reason: destructiveApprovalReason(assessment, opts.fallbackReason) };
}

// ─── Quality loop hooks ───────────────────────────────────────────

/**
 * Every run whose changes actually landed gets a durable post-run
 * checkpoint (a git commit + project_checkpoints row) — the user never has
 * to remember to create one. Never throws; a failure just means no
 * after-checkpoint (the pre-run baseline still exists for Revert).
 */
/**
 * Paths declared by the run's successful mutations (F9 check input).
 * Entries the persisted-truth evidence explicitly contradicted
 * (persisted === false — the #1105 build-verification layer's landed
 * predicate) are excluded: a write that did not land must not be
 * literal-checked as if it had. That layer still delivers the honest
 * failure for such runs; this check stays silent on them.
 */
function successfulMutationPaths(
  toolCallLog: ReadonlyArray<{ success: boolean; mutating?: boolean; paths?: string[]; persisted?: boolean }>,
): string[] {
  return [
    ...new Set(
      toolCallLog
        .filter((c) => c.success && c.mutating && c.persisted !== false)
        .flatMap((c) => c.paths ?? []),
    ),
  ];
}

/**
 * FR-074 — the provided-facts text for the settlement fabrication
 * check: the project's business profile (what the user actually told
 * LiTT about their business), so a rating/testimonial/years claim the
 * user provided is traced, not flagged as invented. Best-effort —
 * any failure degrades to undefined (the strict check), never throws.
 */
async function providedFactsForFabricationCheck(
  cfg: AgentLoopConfig,
): Promise<string | undefined> {
  try {
    // FR-093: the user's own request is provided facts too — prices or
    // hours they typed in chat must trace, not false-flag as invented.
    const userRequest = cfg.qualityLoop?.userRequest?.trim() || undefined;
    const projectId = cfg.qualityLoop?.projectId;
    const userId = cfg.qualityLoop?.userId;
    if (!projectId || !userId) return userRequest;
    const { getBusinessProfile } = await import("@/lib/business-profile-server");
    const profile = await getBusinessProfile({ userId, projectId }).catch(() => null);
    const parts = [providedFactsText(profile), userRequest].filter(Boolean);
    return parts.length > 0 ? parts.join("\n") : undefined;
  } catch {
    return cfg.qualityLoop?.userRequest?.trim() || undefined;
  }
}

/**
 * Run-5 placeholder settlement (Larry ruling 2026-12-19): when the
 * fabrication guard's violations are ALL fact gaps (an unverified
 * price, opening hours, phone, email or address — facts a first
 * brief normally does not carry), settle them by writing marked
 * placeholders back over the invented values instead of failing
 * the run. The pure settlement (placeholder-settlement.ts) proves
 * via its own guard recheck that the substitution clears the
 * fact-gap classes before a single byte is written here; a blocked
 * settlement (any fabricated proof/copy, or a fact gap the
 * substitution cannot clear) writes nothing and the caller fails
 * the run on the remaining violations, exactly as before.
 *
 * Returns the substitutions actually written (empty when not
 * applied) and the violations that still block.
 */
async function applyPlaceholderSettlement(opts: {
  candidatePaths: string[];
  transport: WorkspaceTransport;
  writtenHashes: Map<string, string>;
  providedFacts?: string;
  violations: FabricationViolation[];
}): Promise<{ applied: boolean; substitutions: FactSubstitution[]; remainingViolations: FabricationViolation[] }> {
  const files: { path: string; content: string }[] = [];
  for (const path of opts.candidatePaths) {
    if (!isPlaceholderScannablePath(path)) continue;
    try {
      const { content } = await readFileFresh(opts.transport, path, opts.writtenHashes);
      if (content) files.push({ path, content });
    } catch {
      // Unreadable — the settlement renders no opinion for this file.
    }
  }
  if (files.length === 0) {
    return { applied: false, substitutions: [], remainingViolations: opts.violations };
  }
  const settlement = settleFabricationWithPlaceholders({
    files,
    violations: opts.violations,
    providedFacts: opts.providedFacts,
  });
  if (settlement.status !== "placeholder-completed") {
    return {
      applied: false,
      substitutions: [],
      remainingViolations:
        settlement.remainingViolations.length > 0 ? settlement.remainingViolations : opts.violations,
    };
  }
  for (const changed of settlement.changedFiles) {
    await opts.transport.writeFile(changed.path, changed.content);
    opts.writtenHashes.set(changed.path, contentHashOf(changed.content));
  }
  return {
    applied: true,
    substitutions: settlement.substitutions,
    remainingViolations: [],
  };
}

/**
 * Run-7 headline judge (2026-12-20): when the user plainly asked for
 * a specific headline, judge the edit against the PERSISTED page —
 * read back fresh from the workspace (the reload/re-read the
 * acceptance list requires), never against the edit response or the
 * model's closing claim. The visible <h1> is the headline; the
 * <title> is metadata and never counts. A title-only edit (run 7's
 * exact failure) is completed on the visible headline, written,
 * re-read, and re-inspected before any success is reported; a
 * headline that cannot be confirmed fails honestly. Stands down
 * entirely when the message is not a specific headline edit.
 */
export async function settleHeadlineEdit(opts: {
  userMessage: string;
  transport: WorkspaceTransport;
  writtenHashes: Map<string, string>;
  candidatePaths: string[];
}): Promise<{ note?: string; failure?: string }> {
  const requested = extractHeadlineEditRequest(opts.userMessage);
  if (!requested) return {};
  const htmlPaths = opts.candidatePaths.filter((p) => /\.html?$/i.test(p));
  if (htmlPaths.length === 0) return {};
  let completable: { path: string; content: string } | null = null;
  for (const path of htmlPaths) {
    let content = "";
    try {
      content = (await readFileFresh(opts.transport, path, opts.writtenHashes)).content;
    } catch {
      continue;
    }
    if (!content) continue;
    const inspection = inspectHeadline(content, requested);
    if (inspection.verdict === "in-h1") {
      return { note: headlineVerifiedNote(requested, false) };
    }
    if (!completable && inspection.h1Text) completable = { path, content };
  }
  if (completable) {
    const completed = applyHeadlineCompletion(completable.content, requested);
    if (completed && completed !== completable.content) {
      try {
        await opts.transport.writeFile(completable.path, completed);
        opts.writtenHashes.set(completable.path, contentHashOf(completed));
        const reread = (
          await readFileFresh(opts.transport, completable.path, opts.writtenHashes)
        ).content;
        if (inspectHeadline(reread, requested).verdict === "in-h1") {
          return { note: headlineVerifiedNote(requested, true) };
        }
      } catch {
        // Completion could not be written or re-verified — fall
        // through to the honest failure below.
      }
    }
  }
  return { failure: headlineEditFailureMessage(requested) };
}

/**
 * Run-8 brief-services judge (2026-12-20): when the user's brief
 * plainly enumerates the services they offer, judge the PERSISTED
 * page against the BRIEF's own list — the comparison runs 7 and 8
 * never had, which is how "flea baths" silently vanished twice
 * while the closing presented the page's shorter list as the
 * brief's. Missing items are completed from the brief's own words
 * (clone the section's own service card), written, re-read, and
 * re-inspected; whatever is still missing is NAMED in the closing
 * note, and page services the brief never listed are REMOVED when
 * they sit in an identifiable card (run 8 repeat) and otherwise
 * reported as additions, never as brief items. The note joins the closing
 * facts; the run itself is not failed on a services gap (the
 * site-completeness precedent: build counts, gap stated) — but the
 * gap is never silent again. Stands down entirely when the
 * message carries no clear offer list.
 *
 * PROVENANCE (independent review of round 3; Larry's ruling):
 * removal is the dangerous direction, and round 3 removed on the
 * page's say-so alone — a card the USER put on the page before
 * this run (or an earlier build left behind) was just as
 * removable as one this run invented. The caller now passes the
 * run-start snapshot (run-scope-diff.ts): a card is removed ONLY
 * when provenance is KNOWN for the page and the card is absent
 * from the run-start inventory — demonstrably introduced by this
 * run — and it matches no brief item under the synonym rules.
 * Pre-existing unlisted cards are reported as pre-existing and
 * left in place; unknown provenance (no snapshot, an unreadable
 * page, an incomplete walk) means NO removal at all — report
 * only. The burden of proof sits on removal, always. `passed`
 * still judges the final page state (nothing missing, nothing
 * unlisted present) exactly as round 3 defined it; a pre-existing
 * card the judge deliberately kept therefore still reads as not
 * passed, with the note saying why it stayed.
 */
export async function settleBriefServices(opts: {
  userMessage: string;
  transport: WorkspaceTransport;
  writtenHashes: Map<string, string>;
  candidatePaths: string[];
  /** Run-start snapshot (run-scope-diff.ts) for removal
   *  provenance; null/absent → no removal, report only. */
  runStart?: RunStartSnapshot | null;
}): Promise<{ note?: string; passed?: boolean }> {
  const brief = extractBriefServices(opts.userMessage);
  if (!brief) return {};
  const htmlPaths = opts.candidatePaths.filter((p) => /\.html?$/i.test(p));
  if (htmlPaths.length === 0) return {};
  for (const path of htmlPaths) {
    let content = "";
    try {
      content = (await readFileFresh(opts.transport, path, opts.writtenHashes)).content;
    } catch {
      continue;
    }
    if (!content) continue;
    const inspection = inspectBriefServices(content, brief);
    if (!inspection.applies) continue;
    // Settle in both directions, each step proven on a fresh
    // re-read — the note claims only what the final re-read shows:
    // (1) complete items the brief lists that the page dropped;
    // (2) REMOVE cards the brief never listed — but ONLY cards
    // this run demonstrably introduced (provenance gate in the
    // header comment): pre-existing cards and unknown-provenance
    // cards are reported, never removed. `passed` requires both
    // directions clean on the final read: nothing missing, nothing
    // unlisted still present.
    const provenance = serviceProvenanceForPage(opts.runStart, path);
    const completedNames: string[] = [];
    const removedNames: string[] = [];
    let current = content;
    let currentInspection = inspection;
    let writeFailed = false;
    if (inspection.missing.length > 0) {
      const completed = applyServicesCompletion(current, inspection.missing);
      if (completed && completed !== current) {
        try {
          await opts.transport.writeFile(path, completed);
          opts.writtenHashes.set(path, contentHashOf(completed));
          const reread = (await readFileFresh(opts.transport, path, opts.writtenHashes)).content;
          const after = inspectBriefServices(reread, brief);
          if (after.applies) {
            for (const item of inspection.missing) {
              if (!after.missing.some((m) => m.name === item.name)) {
                completedNames.push(item.name);
              }
            }
            current = reread;
            currentInspection = after;
          }
        } catch {
          writeFailed = true;
        }
      }
    }
    if (!writeFailed && currentInspection.additions.length > 0 && provenance.known) {
      const removal = removeUnlistedServiceCards(current, brief, {
        preExistingNames: provenance.preExistingNames,
        preExistingFingerprints: provenance.preExistingFingerprints,
      });
      if (removal && removal.html !== current) {
        try {
          await opts.transport.writeFile(path, removal.html);
          opts.writtenHashes.set(path, contentHashOf(removal.html));
          const reread = (await readFileFresh(opts.transport, path, opts.writtenHashes)).content;
          const after = inspectBriefServices(reread, brief);
          if (after.applies) {
            for (const name of removal.removedNames) {
              if (!after.additions.includes(name)) removedNames.push(name);
            }
            currentInspection = after;
          }
        } catch {
          writeFailed = true;
        }
      }
    }
    // Run 11 (2026-12-21): description completeness, the third
    // settle direction. A card can be present by name and still
    // say nothing — run 10's Flea Baths card was a heading plus
    // a price placeholder, the third build to ship that shape
    // unjudged. The inspection names description-less cards;
    // brief-covered ones are repaired in place with a plain,
    // general description of what the service is (generic
    // service terms only — never an invented price, duration,
    // product or promise about this business); an addition's
    // copy is not this run's to write. A card that cannot be
    // repaired stays exactly as it is and is NAMED in the note,
    // and `passed` requires no description-less card left
    // standing on the final re-read.
    const repairedDescriptions: string[] = [];
    let stillEmptyDescriptions: string[] = currentInspection.emptyDescriptions;
    if (!writeFailed && currentInspection.emptyDescriptions.length > 0) {
      const repairable = currentInspection.emptyDescriptions.filter(
        (name) => !currentInspection.additions.includes(name),
      );
      if (repairable.length > 0) {
        try {
          // Re-read fresh: the removal step above does not
          // thread its result through `current`, and the repair
          // must build on the page as it actually stands.
          const base = (await readFileFresh(opts.transport, path, opts.writtenHashes)).content;
          const repair = applyServiceDescriptionRepairs(base, new Set(repairable));
          if (repair && repair.repairedNames.length > 0 && repair.html !== base) {
            await opts.transport.writeFile(path, repair.html);
            opts.writtenHashes.set(path, contentHashOf(repair.html));
            const reread = (await readFileFresh(opts.transport, path, opts.writtenHashes)).content;
            const after = inspectBriefServices(reread, brief);
            if (after.applies) {
              for (const name of repair.repairedNames) {
                if (!after.emptyDescriptions.includes(name)) {
                  repairedDescriptions.push(name);
                }
              }
              currentInspection = after;
              stillEmptyDescriptions = after.emptyDescriptions;
            }
          }
        } catch {
          writeFailed = true;
        }
      }
    }
    // Split the surviving additions for the note: cards the
    // run-start inventory proves were already the user's are
    // reported as pre-existing and deliberately kept; the rest
    // are this run's own additions. Unknown provenance reports
    // everything as plain additions (round-3 wording) — the note
    // never claims a provenance it cannot prove.
    const splitAdditions = (names: string[]) => {
      if (!provenance.known) return { additions: names, preExistingAdditions: [] as string[] };
      const preExistingAdditions = names.filter((n) => provenance.preExistingNames.has(n));
      return {
        additions: names.filter((n) => !preExistingAdditions.includes(n)),
        preExistingAdditions,
      };
    };
    if (writeFailed) {
      // A repair could not be written or re-verified — fall back
      // to the loud naming note over the ORIGINAL inspection.
      return {
        note: briefServicesNote({
          briefNames: inspection.briefNames,
          stillMissing: inspection.missing,
          ...splitAdditions(inspection.additions),
          completedNames: [],
          emptyDescriptions: inspection.emptyDescriptions,
        }),
        passed: false,
      };
    }
    return {
      note: briefServicesNote({
        briefNames: currentInspection.briefNames,
        stillMissing: currentInspection.missing,
        ...splitAdditions(currentInspection.additions),
        completedNames,
        removedNames,
        repairedDescriptions,
        emptyDescriptions: stillEmptyDescriptions,
      }),
      passed:
        currentInspection.missing.length === 0 &&
        currentInspection.additions.length === 0 &&
        stillEmptyDescriptions.length === 0,
    };
  }
  return {};
}

/**
 * Run-9 brief-sections judge — the gallery counterpart of
 * settleBriefServices, in the same shape: when the brief asked
 * for a gallery (sectionsFromBrief — the one parser of the
 * brief's section words), the PERSISTED entry page is judged for
 * a gallery section and the photo minimum, and the verified note
 * joins the closing facts. The judge mutates nothing: creating
 * and filling the gallery is the enrichment floor's job during
 * the run; this settlement is what stops a build whose floor
 * placed nothing from closing with an unqualified "Done" (run
 * 9's exact failure). Stands down (returns {}) whenever the
 * brief requested no gallery or no mutated HTML page is
 * readable — edit runs, whose messages name no gallery, never
 * meet it.
 */
export async function settleBriefSections(opts: {
  userMessage: string;
  transport: WorkspaceTransport;
  writtenHashes: Map<string, string>;
  candidatePaths: string[];
}): Promise<{ note?: string; passed?: boolean }> {
  if (!sectionsFromBrief(opts.userMessage).gallery) return {};
  const htmlPaths = opts.candidatePaths.filter((p) => /\.html?$/i.test(p));
  if (htmlPaths.length === 0) return {};
  // The workspace file inventory — a photo counts toward the
  // gallery only when its reference resolves to a real file
  // (the floor's existence standard). Bounded walk, same shape
  // as verifiedWrittenFilePaths below.
  const fileSet = new Set<string>();
  const collect = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4 || fileSet.size > 2000) return;
    const res = await opts.transport.listFiles(dir).catch(() => null);
    for (const e of res?.entries ?? []) {
      const p = dir ? `${dir}/${e.name}` : e.name;
      if (e.type === "file") fileSet.add(p);
      else if (e.type === "directory" || e.type === "folder") await collect(p, depth + 1);
    }
  };
  await collect("", 0).catch(() => undefined);
  for (const path of htmlPaths) {
    let content = "";
    try {
      content = (await readFileFresh(opts.transport, path, opts.writtenHashes)).content;
    } catch {
      continue;
    }
    if (!content) continue;
    const pageDir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    // The brief's own gallery count outranks the floor minimum
    // (2026-12-30: "at least four photos" shipped 3, unqualified).
    const inspection = inspectBriefGallery(
      content,
      fileSet,
      pageDir,
      requestedGalleryPhotoCount(opts.userMessage) ?? undefined,
    );
    return { note: briefGalleryNote(inspection), passed: inspection.passed };
  }
  return {};
}

/**
 * Verified written-file evidence for the closing text (run-5
 * criterion: the completion message states the file count from
 * VERIFIED file state, never from the model's own claim). A
 * candidate path counts only when real workspace state confirms it
 * exists: the volume listing (the Files panel's own read path), or
 * a direct read-back when the listing cannot see it. Any failure
 * degrades to fewer verified files — never to an invented count.
 */
async function verifiedWrittenFilePaths(
  transport: WorkspaceTransport,
  candidatePaths: string[],
): Promise<string[]> {
  const wanted = [...new Set(candidatePaths.map((p) => p.replace(/\\/g, "/").replace(/^\/+/, "")).filter(Boolean))];
  if (wanted.length === 0) return [];
  const onDisk = new Set<string>();
  const collect = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4 || onDisk.size > 2000) return;
    const res = await transport.listFiles(dir).catch(() => null);
    for (const e of res?.entries ?? []) {
      const p = dir ? `${dir}/${e.name}` : e.name;
      if (e.type === "file") onDisk.add(p);
      else if (e.type === "directory" || e.type === "folder") await collect(p, depth + 1);
    }
  };
  await collect("", 0).catch(() => undefined);
  const verified: string[] = [];
  for (const path of wanted) {
    if (onDisk.has(path) || onDisk.has(`public/${path}`)) {
      verified.push(path);
      continue;
    }
    try {
      await transport.readFile(path);
      verified.push(path);
    } catch {
      // Not readable and not listed — not verified, not counted.
    }
  }
  return verified;
}

/**
 * ACC-07 Item 2 — automatic project checks at build completion.
 *
 * When a run lands successful mutations in a project workspace, all
 * seven project checks (Build, TypeScript, Lint, Test, Security,
 * Accessibility, Performance) run before the run may settle: their
 * results are emitted as build_result events (the Jobs tab's Checks
 * section reads these live, with the persisted set as its durable
 * fallback), persisted to project_check_runs (the Checks panel reads
 * the latest persisted set), and any FAILED check settles the run
 * honestly failed with a plain-language reason — a run never reports
 * successful completion while its checks failed.
 *
 * ACC-08 Defect 1 — never silent again. Acceptance Run 1 on ba16d435
 * settled as a clean success with all seven checks at "Not run"
 * because this function's bare `catch { return {} }` swallowed
 * whatever threw inside the checks and left no trace anywhere. Now
 * every exit path is logged with studioLog, and the cannot-run paths
 * follow Larry's ruling (2026-11-25): the build still counts, but
 * the checks' absence is persisted as an "unavailable" set (so the
 * panel and Jobs show Unavailable with the reason, never a bare
 * "Not run") and announced in a loud note on the run's closing text.
 * The unavailable set is NOT streamed as build_result events: that
 * channel's only states are passed/failed, and labelling a check
 * that never ran as "failed" would be its own untruth — the status
 * event, the persisted set, and the closing note carry the fact.
 *
 * ACC-09 — persistence itself was broken (project_check_runs.user_id
 * was uuid; every identity here is a Clerk ID string, so every save
 * and read-back failed with 22P02 — see project-checks.ts) and the
 * not-saved note could still mislead: it claimed the results were in
 * the Jobs tab (Jobs' durable source is the same persisted set, so
 * it was empty too). Now notes only claim what was actually
 * persisted. The no-context skip stays note-free by design: a run
 * without project context is not a project build — it has no Checks
 * panel and nothing to persist against — so the skip is only logged.
 */
async function runCompletionChecks(opts: {
  cfg: AgentLoopConfig;
  localProgress: ProgressEmitter;
  loop: "initial" | "resume";
}): Promise<{ failureMessage?: string; note?: string }> {
  const ctx = actionContextFrom(opts.cfg);
  const projectId = ctx?.projectId ?? opts.cfg.qualityLoop?.projectId;
  const userId = ctx?.userId ?? opts.cfg.userId ?? opts.cfg.qualityLoop?.userId;
  const conversationId = ctx?.conversationId ?? opts.cfg.conversationId ?? null;
  if (!projectId || !userId) {
    studioLog(`agent-loop:completion_checks_skipped:${opts.loop}`, { errorClass: "no_project_context" });
    // No project context: this run is not a project build, so there
    // is no Checks panel or Jobs tab for it and nothing to persist
    // against. The skip stays logged (ACC-08 observability) but
    // carries no closing note — the loud-note rule covers project
    // builds whose checks could not run or could not be saved.
    // The module import stays BELOW this guard: loading the checks
    // stack (Supabase clients and all) is wasted work — and a real
    // async boundary — for runs that can never use it.
    return {};
  }
  let checksModule: typeof import("@/lib/projects/project-checks");
  try {
    checksModule = await import("@/lib/projects/project-checks");
  } catch (error) {
    studioLog(`agent-loop:completion_checks_threw:${opts.loop}`, {
      ...(projectId ? { projectId } : {}),
      errorClass: error instanceof Error ? `${error.name} (import)` : "unknown (import)",
    });
    return {
      note:
        "IMPORTANT — the automatic checks did NOT run for this build: the checks module " +
        "could not be loaded. Nothing verified the finished site, so treat this build as unchecked.",
    };
  }
  const {
    runAllProjectChecks,
    saveProjectCheckRun,
    completionChecksFailureMessage,
    completionChecksUnavailableNote,
    completionChecksUnavailableNotSavedNote,
    completionChecksNotSavedNote,
    completionChecksNotConfiguredNote,
    completionChecksPartiallyNotConfiguredNote,
    unavailableCheckSet,
    unavailableCheckSetFromError,
    ProjectChecksUnavailableError,
  } = checksModule;
  try {
    const outcome = await runAllProjectChecks({ projectId, userId });
    for (const check of outcome.checks) {
      // Run 13 follow-up (2026-12-22): a "not_configured" check never
      // ran — streaming it as a build_result with passed:false
      // persists a "Check failed: <label>" Activity entry for a check
      // that was never executed, which is its own untruth (the same
      // rule the unavailable set below already follows). Run 13's
      // edit run showed exactly that contradiction: the Activity log
      // listed 8 "failed" checks under a "Quality gate passed" entry
      // while the closing said the checks were "Not configured". The
      // persisted check set (saveProjectCheckRun, just below) still
      // carries the not-configured state, and the closing note names
      // it — the stream only reports checks that actually ran.
      if (check.status === "not_configured") continue;
      opts.localProgress.emit({
        type: "build_result",
        check: check.label,
        passed: check.status === "passed",
        ...(check.status === "failed" ? { errorCount: 1 } : {}),
      });
    }
    const persisted = await saveProjectCheckRun({
      projectId,
      userId,
      conversationId,
      checks: outcome.checks,
      summary: outcome.summary,
    });
    if (!persisted) {
      studioLog(`agent-loop:completion_checks_persist_failed:${opts.loop}`, { projectId });
      return { note: completionChecksNotSavedNote() };
    }
    studioLog(`agent-loop:completion_checks_completed:${opts.loop}`, {
      projectId,
      latencyMs: outcome.totalDurationMs,
      errorClass: `passed=${outcome.summary.passed} failed=${outcome.summary.failed}`,
    });
    const failed = outcome.checks.filter((c) => c.status === "failed");
    if (failed.length > 0) {
      return { failureMessage: completionChecksFailureMessage(failed) };
    }
    // ACC-10 Defect 1: a persisted set where nothing actually ran —
    // every check "not configured" (a script-less project) — used to
    // fall through to a silent clean return, so the closing message
    // said nothing about checks and the build read as verified
    // (Acceptance Run 1 on 4adcdd4c). Under Larry's ACC-08 ruling the
    // build still counts, but the absence of verification is LOUD.
    // The partial case (some passed, some not configured) names the
    // checks that did not run.
    const notConfigured = outcome.checks.filter((c) => c.status === "not_configured");
    if (notConfigured.length > 0 && notConfigured.length === outcome.checks.length) {
      studioLog(`agent-loop:completion_checks_not_configured:${opts.loop}`, { projectId });
      return { note: completionChecksNotConfiguredNote() };
    }
    if (notConfigured.length > 0 && outcome.summary.passed > 0) {
      studioLog(`agent-loop:completion_checks_partially_not_configured:${opts.loop}`, { projectId });
      return { note: completionChecksPartiallyNotConfiguredNote(notConfigured) };
    }
    return {};
  } catch (error) {
    const isUnavailable = error instanceof ProjectChecksUnavailableError;
    const reason = error instanceof Error ? error.message : "the checks stopped before they could run";
    studioLog(
      isUnavailable
        ? `agent-loop:completion_checks_unavailable:${opts.loop}`
        : `agent-loop:completion_checks_threw:${opts.loop}`,
      {
        projectId,
        errorClass: error instanceof Error ? `${error.name}: ${reason}` : "unknown",
      },
    );
    const set = isUnavailable ? unavailableCheckSetFromError(error) : unavailableCheckSet(reason);
    const persisted = await saveProjectCheckRun({
      projectId,
      userId,
      conversationId,
      checks: set.checks,
      summary: set.summary,
    }).catch(() => false);
    if (!persisted) {
      studioLog(`agent-loop:completion_checks_persist_failed:${opts.loop}`, {
        projectId,
        errorClass: "unavailable_set",
      });
    }
    opts.localProgress.emit({
      type: "status",
      summary: `The automatic checks could not run for this build: ${reason}`,
    });
    // ACC-09 — truthfulness: the plain unavailable note states the
    // Checks panel shows the checks as unavailable, which is only
    // true when the unavailable set was actually persisted. When
    // the fallback save also failed, the panel shows "Not run" and
    // the note must say that instead.
    return {
      note: persisted
        ? completionChecksUnavailableNote(reason)
        : completionChecksUnavailableNotSavedNote(reason),
    };
  }
}

/**
 * Round 11: settlement workspace evidence. The git/checkpoint probe
 * runs first, carrying the recorded checkpoint-failure reason when
 * checkpoint creation failed (Q2a). When the probe still cannot
 * answer, the volume-listing fallback verifies the paths the run's
 * own successful mutations declared through the Files panel's read
 * path (Q2b) — real file state instead of an unexplained "unknown".
 */
async function settleWorkspaceChangeEvidence(
  transport: WorkspaceTransport,
  checkpoint: CheckpointInfo | null | undefined,
  toolCallLog: ReadonlyArray<{ success: boolean; mutating?: boolean; paths?: string[] }>,
): Promise<WorkspaceChangeEvidence> {
  const primary = await computeWorkspaceChange(transport, checkpoint ?? null, {
    checkpointError: transport.lastCheckpointError ?? undefined,
  });
  if (primary.status !== "unknown") return primary;
  const candidatePaths = [
    ...new Set(
      toolCallLog
        .filter((c) => c.success && c.mutating)
        .flatMap((c) => c.paths ?? []),
    ),
  ];
  if (candidatePaths.length === 0) return primary;
  const fromListing = await workspaceChangeFromVolumeListing(primary, {
    candidatePaths,
    listDir: async (dir) => {
      const listing = await transport.listFiles(dir);
      return listing.entries.map((e) => ({ name: e.name, type: e.type }));
    },
  });
  if (fromListing.status !== "unknown") return fromListing;
  // ACC-01 F1: when the listing channel cannot answer either, read the
  // declared paths directly — the channel the Files panel proves
  // reaches the volume — before settling for an unexplained "unknown"
  // that fails a run whose work verifiably landed.
  return workspaceChangeFromDirectReads(fromListing, {
    candidatePaths,
    readFile: (path) => transport.readFile(path),
  });
}

async function createAfterRunCheckpoint(
  transport: WorkspaceTransport,
  workspaceChange: WorkspaceChangeEvidence | undefined,
  request: string | null,
  localProgress: ProgressEmitter,
): Promise<{ checkpointId: string; label: string; gitSha: string } | undefined> {
  if (workspaceChange?.status !== "changed") return undefined;
  try {
    const after = await transport.createCheckpointBeforeMutation(postRunCheckpointLabel(request));
    if (!after) return undefined;
    localProgress.emit({ type: "checkpoint", label: after.label, gitSha: after.gitSha, kind: "after" });
    return after;
  } catch {
    return undefined;
  }
}

/**
 * Round 14 — the after-run checkpoint is time-bounded.
 *
 * createAfterRunCheckpoint is a sandbox transport operation. Both
 * loop tails used to AWAIT it BEFORE emitting "finished" and
 * returning, so a sick sandbox data path could hold a completed
 * run's settlement hostage indefinitely — the loop simply never
 * returned, and every downstream settlement (paused-run row,
 * transcript writeback, action-run status) never happened. The
 * checkpoint is best-effort by design (undefined on failure); a
 * hang is one more failure shape, not a settlement blocker. The
 * tails now emit "finished" first and call this bounded version;
 * on timeout the run settles without a checkpoint.
 *
 * The checkpoint's progress events are gated once the race is lost
 * so a late completion cannot emit a "checkpoint" event after the
 * run's "finished" event already closed the stream.
 */
export const AFTER_RUN_CHECKPOINT_TIMEOUT_MS = 30_000;

async function createAfterRunCheckpointBounded(
  transport: WorkspaceTransport,
  workspaceChange: WorkspaceChangeEvidence | undefined,
  request: string | null,
  localProgress: ProgressEmitter,
): Promise<{ checkpointId: string; label: string; gitSha: string } | undefined> {
  if (workspaceChange?.status !== "changed") return undefined;
  let eventsLive = true;
  const gatedProgress = new ProgressEmitter((event) => {
    if (eventsLive) localProgress.emit(event);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      createAfterRunCheckpoint(transport, workspaceChange, request, gatedProgress),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), AFTER_RUN_CHECKPOINT_TIMEOUT_MS);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
  } finally {
    eventsLive = false;
    if (timer) clearTimeout(timer);
  }
}

/**
 * What re-reading the workspace says about a claimed mutation. `verified`
 * is deliberately tri-state — "the claim is confirmed" / "the claim is
 * contradicted" / "could not check" — so a check that could not run is
 * never recorded as either a pass or a contradiction.
 */
export interface MutationReadBack {
  /** The workspace path the check ran against (null when none applies). */
  path: string | null;
  /** true = persisted as claimed; false = contradicted; null = could not check. */
  verified: boolean | null;
  /** Quality-ledger fidelity fields for the file-edit INSPECT evidence. */
  readable?: boolean;
  contentMatches?: boolean | null;
}

/** A 404/not-found read proves the file is absent; anything else is inconclusive. */
function readFailedBecauseMissing(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b404\b|not found|no such file/i.test(msg);
}

/** What a parent-directory listing says about a workspace path. */
type WorkspaceListingKind = "file" | "folder" | "absent" | "unknown";

/**
 * Existence probe that never reads file content — binary-safe for
 * generated/inserted assets, and the only probe that can verify a
 * directory (readFile reports a bare "Not a file" for one, which cannot
 * distinguish absent from present-as-directory). A parent listing that
 * fails with not-found means the child cannot exist either.
 */
async function listingKind(
  transport: WorkspaceTransport,
  path: string,
): Promise<WorkspaceListingKind> {
  const normalized = path
    .replace(/\\/g, "/")
    .replace(/^\.?\//, "")
    .replace(/\/+/g, "/")
    .replace(/\/$/, "");
  if (!normalized) return "unknown";
  const slash = normalized.lastIndexOf("/");
  const parent = slash === -1 ? "." : normalized.slice(0, slash) || ".";
  const base = slash === -1 ? normalized : normalized.slice(slash + 1);
  try {
    const { entries } = await transport.listFiles(parent);
    const hit = entries.find((e) => e.name === base);
    if (!hit) return "absent";
    return hit.type === "folder" || hit.type === "directory" ? "folder" : "file";
  } catch (err) {
    return readFailedBecauseMissing(err) ? "absent" : "unknown";
  }
}

/**
 * Re-read the workspace to confirm whether a mutation the tool reported as
 * successful is really persisted. This is the completion evidence's
 * strongest signal — and the only one that works on gitless (static)
 * workspaces, which can never produce a checkpoint diff.
 *
 *   files.write / files.patch / apply_patch — the file must read back and
 *     contain the claimed content (every replacement for patches; every
 *     deletion's search string for deletion-only patches).
 *   files.delete — the path must now be absent (file or directory).
 *   files.rename — the new path must exist and the old one be gone.
 *   files.mkdir — the directory must exist. An empty directory produces
 *     no git-diff lines, so this is the only channel that verifies mkdir
 *     even on git workspaces.
 *   image.generate / project.insert_asset — the asset path the tool
 *     returned must exist in the workspace listing (binary-safe: the
 *     parent is listed, never the bytes).
 *   site.compose — the composed page must read back carrying the plan's
 *     identity anchors (title + hero heading). site.patch — the patched
 *     section's claimed text must be present in the read-back.
 *   preview.start / preview.stop — the preview service's own status probe
 *     must confirm the lifecycle state the tool claimed.
 *   everything else (terminal.execute, deploys, browser.*, …) — not
 *     read-back-checkable; the baseline diff or the tool boundary is the
 *     evidence there.
 *
 * Returns null for tools the read-back cannot speak to. Never throws.
 */
async function readBackMutation(
  transport: WorkspaceTransport,
  toolId: string,
  inputs: Record<string, unknown> | undefined,
  result?: unknown,
): Promise<MutationReadBack | null> {
  if (!inputs) return null;
  if (toolId === "code.writeFile") toolId = "files.write";
  if (toolId === "code.refactor") toolId = "apply_patch";
  const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
  const r = result && typeof result === "object" ? (result as Record<string, unknown>) : null;
  // Renderers embed claimed text HTML-escaped; a read-back that only
  // looks for the raw string marks landed edits as missing (Greptile,
  // PR #1103 — the F1 false-failure class returning through escaping).
  const escHtml = (s: string): string =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  if (toolId === "files.write" || toolId === "files.patch" || toolId === "apply_patch") {
    const path = str(inputs.path);
    if (!path) return null;
    let content: string;
    try {
      content = (await transport.readFile(path)).content;
    } catch (err) {
      // A file the tool claims it wrote but that is simply not there is a
      // contradiction, not an unanswered question.
      return {
        path,
        verified: readFailedBecauseMissing(err) ? false : null,
        readable: false,
        contentMatches: false,
      };
    }
    let contentMatches: boolean | null = null;
    if (toolId === "files.write" && typeof inputs.content === "string") {
      contentMatches = content === inputs.content;
    } else if (toolId === "apply_patch" && Array.isArray(inputs.patches)) {
      // Sequential patches can rewrite earlier replacements (A→B then
      // B→C correctly leaves C, not B). Requiring every intermediate
      // replacement to survive marks good patches contradicted. Simulate
      // the produced strings instead: a later search that matches a
      // produced string consumes it (first occurrence, matching the
      // transport), and only the terminal strings must appear on disk.
      const produced: string[] = [];
      let sawConfirmed = false;
      let sawUnverifiable = false;
      for (const p of inputs.patches as Array<{ search?: unknown; replace?: unknown }>) {
        const sea = typeof p?.search === "string" ? p.search : null;
        const rep = typeof p?.replace === "string" ? p.replace : null;
        if (sea && rep !== null) {
          const idx = produced.findIndex((s) => s.includes(sea));
          if (idx >= 0) {
            produced[idx] = produced[idx].replace(sea, () => rep);
          }
        }
        if (rep) {
          produced.push(rep);
        } else if (rep === "" && sea) {
          // Deletion-only patch. The transport replaces the first
          // occurrence only, so a surviving search string can be
          // legitimate — absence confirms, presence is unverifiable.
          if (content.includes(sea)) sawUnverifiable = true;
          else sawConfirmed = true;
        } else {
          sawUnverifiable = true;
        }
      }
      contentMatches = produced.some((s) => !content.includes(s))
        ? false
        : produced.length > 0
          ? sawUnverifiable ? null : true
          : sawUnverifiable ? null : sawConfirmed ? true : null;
    }
    return { path, verified: contentMatches, readable: true, contentMatches };
  }

  if (toolId === "files.delete") {
    const path = str(inputs.path);
    if (!path) return null;
    try {
      await transport.readFile(path);
      // Still readable — the claimed deletion did not persist.
      return { path, verified: false, readable: true, contentMatches: false };
    } catch (err) {
      if (readFailedBecauseMissing(err)) return { path, verified: true };
      // "Not a file" and friends cannot distinguish absent from
      // present-as-directory — only the parent listing can.
      const kind = await listingKind(transport, path);
      if (kind === "unknown") return { path, verified: null };
      return { path, verified: kind === "absent" };
    }
  }

  if (toolId === "files.rename") {
    const path = str(inputs.newPath);
    const oldPath = str(inputs.path);
    if (!path) return null;
    // The claim has two halves: the target landed AND the source is gone.
    // Checking only the target credits a copy as a move.
    let targetKind: WorkspaceListingKind;
    try {
      await transport.readFile(path);
      targetKind = "file";
    } catch (err) {
      targetKind = readFailedBecauseMissing(err) ? "absent" : await listingKind(transport, path);
    }
    if (targetKind === "absent") return { path, verified: false };
    if (targetKind === "unknown") return { path, verified: null };
    if (!oldPath) return { path, verified: true };
    const oldKind = await listingKind(transport, oldPath);
    if (oldKind === "unknown") return { path, verified: null };
    return { path, verified: oldKind === "absent" };
  }

  if (toolId === "files.mkdir") {
    const path = str(inputs.path);
    if (!path) return null;
    const kind = await listingKind(transport, path);
    if (kind === "unknown") return { path, verified: null };
    return { path, verified: kind === "folder" };
  }

  if (toolId === "image.generate" || toolId === "project.insert_asset") {
    const path = str(r?.projectPath) ?? str(r?.path);
    if (path) {
      const kind = await listingKind(transport, path);
      if (kind === "unknown") return { path, verified: null };
      return { path, verified: kind === "file" };
    }
    // The registry's auto-insert reported a failed in-workspace save
    // (savedToProject:false): the asset the result implies is not there.
    if (r?.savedToProject === false) return { path: null, verified: false };
    return null;
  }

  if (toolId === "site.compose") {
    // ACC-01 F1: site.compose is the DEFAULT page-creation tool, but it
    // used to fall through to the null return below — never read-back
    // verified. Its mutations therefore carried persisted=undefined and
    // depended entirely on the checkpoint diff, which a gitless (static)
    // workspace can never produce; when the volume-listing fallback also
    // could not answer, a build that verifiably wrote the page settled
    // as "partial" and was reported FAILED ("could not verify whether
    // files changed") over a correct file. Verify the composed page the
    // same way apply_patch is verified — by the presence of what the
    // call claimed to put there: the plan's identity anchors (title and
    // hero heading are embedded verbatim by composeSiteHtml, in raw or
    // HTML-escaped form).
    const path = str(r?.path) ?? str(inputs.path) ?? "index.html";
    let content: string;
    try {
      content = (await transport.readFile(path)).content;
    } catch (err) {
      return {
        path,
        verified: readFailedBecauseMissing(err) ? false : null,
        readable: false,
        contentMatches: false,
      };
    }
    const plan = (
      inputs.plan && typeof inputs.plan === "object" ? inputs.plan : inputs
    ) as Record<string, unknown>;
    const hero =
      plan.hero && typeof plan.hero === "object"
        ? (plan.hero as Record<string, unknown>)
        : null;
    const anchors = [str(plan.title), str(hero?.heading)].filter(
      (a): a is string => !!a,
    );
    if (anchors.length === 0) {
      return { path, verified: content.trim().length > 0, readable: true, contentMatches: null };
    }
    // validateSitePlan may trim the anchors before rendering, so the
    // trimmed forms count as present too (Greptile, PR #1103).
    const allPresent = anchors.every(
      (a) =>
        content.includes(a) ||
        content.includes(escHtml(a)) ||
        content.includes(a.trim()) ||
        content.includes(escHtml(a.trim())),
    );
    return { path, verified: allPresent, readable: true, contentMatches: allPresent };
  }

  if (toolId === "site.patch") {
    // ACC-01 F1: same gap as site.compose — a section splice reported
    // success with no read-back, so its persistence rested entirely on
    // the checkpoint diff. The claim is the patched field text; its
    // presence in the read-back is the proof (apply_patch's standard).
    const path = str(inputs.path) ?? "index.html";
    let content: string;
    try {
      content = (await transport.readFile(path)).content;
    } catch (err) {
      return {
        path,
        verified: readFailedBecauseMissing(err) ? false : null,
        readable: false,
        contentMatches: false,
      };
    }
    const claimed = str(inputs.text) ?? str(inputs.heading) ?? str(inputs.subheading);
    if (!claimed) return { path, verified: true, readable: true, contentMatches: null };
    // The splice renders the text HTML-escaped — accept the escaped
    // form as landed, exactly as the compose branch does (Greptile,
    // PR #1103: "Coffee & pastries" reads back as "Coffee &amp; pastries").
    const present = content.includes(claimed) || content.includes(escHtml(claimed));
    return { path, verified: present, readable: true, contentMatches: present };
  }

  if (toolId === "preview.start" || toolId === "preview.stop") {
    try {
      const status = await transport.getPreviewStatus();
      if (toolId === "preview.start") {
        return {
          path: null,
          verified: status.status === "ready" ? true : status.status === "failed" ? false : null,
        };
      }
      return {
        path: null,
        verified: status.status === "stopped"
          ? true
          : status.status === "ready" || status.status === "starting" || status.status === "restarting"
            ? false
            : null,
      };
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * The workspace-relative paths a mutating call declares it will affect —
 * used to corroborate a reported success against the real workspace diff.
 * Undefined when the call names no file target.
 */
function declaredMutationPaths(
  inputs: Record<string, unknown> | undefined,
  result?: unknown,
): string[] | undefined {
  if (!inputs) return undefined;
  const r = result && typeof result === "object" ? (result as Record<string, unknown>) : null;
  const declared = [
    inputs.path,
    inputs.newPath,
    inputs.directory,
    inputs.targetPath,
    inputs.sitePath,
    // git.commit takes a `files` allow-list — each is a declared target.
    ...(Array.isArray(inputs.files) ? inputs.files : []),
    // The path the tool reports it actually wrote — authoritative for
    // asset tools whose output name is computed server-side
    // (project.insert_asset, image.generate's auto-insert).
    r?.path,
    r?.projectPath,
    r?.sitePath,
  ]
    .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    .map((p) => p.replace(/\\/g, "/").replace(/^\.?\//, "").replace(/\/+/g, "/").replace(/\/$/, ""));
  return declared.length > 0 ? [...new Set(declared)] : undefined;
}

/**
 * After a successful file mutation, re-read the file from the workspace —
 * the persisted-truth check completion evidence relies on. Thin wrapper
 * over {@link readBackMutation}: for writes the read-back must equal the
 * written content, for search/replace patches every replacement must be
 * present. Never throws — verification failures are recorded honestly,
 * never as passes.
 */
async function verifyMutationReadBack(
  transport: WorkspaceTransport,
  toolId: string,
  inputs: Record<string, unknown> | undefined,
  mutated: boolean,
  result?: unknown,
): Promise<MutationReadBack | null> {
  if (!mutated || !inputs) return null;
  return readBackMutation(transport, toolId, inputs, result);
}

/**
 * Record a computed read-back into the quality ledger (INSPECT evidence,
 * targeted-edit verification). Must run AFTER the tool result itself was
 * noted — the ledger binds the read-back to the noted call. File-edit
 * tools only. Static workspaces cannot run command checks (Gate 1), so
 * the verified read-back is also recorded as the static artifact check.
 */
function noteReadBackToSession(
  session: QualityLoopSession | null,
  toolId: string,
  check: MutationReadBack | null,
  isStaticWorkspace?: boolean,
): void {
  if (!session || !check?.path) return;
  const isFileEdit =
    toolId === "files.write" ||
    toolId === "files.patch" ||
    toolId === "apply_patch" ||
    toolId === "code.writeFile" ||
    toolId === "code.refactor";
  // Run 13 (2026-12-21): site.compose / site.patch read-backs carry a
  // real contentMatches verdict (readBackMutation verifies the plan's
  // identity anchors in the persisted bytes), but they were dropped
  // here — so a compose build could never file TEST evidence from its
  // own verified read-back, and the only TEST filing left was the
  // approval boundary's length-based guess. Compose writes now file
  // the static artifact check from the verified read-back, exactly
  // like file edits; the INSPECT read-back record stays file-edit
  // only, as before.
  const isComposeWrite = toolId === "site.compose" || toolId === "site.patch";
  if (!isFileEdit && !isComposeWrite) return;
  if (isFileEdit) {
    noteMutationReadBack(session, {
      path: check.path,
      readable: check.readable === true,
      contentMatches: check.contentMatches ?? null,
    });
  }
  if (isStaticWorkspace) {
    noteStaticArtifactCheck(session, { path: check.path, contentMatches: check.contentMatches ?? null });
  }
}

/**
 * Post-mutation visual enrichment for static sites. Models reliably write
 * markup but unreliably call image tools (every image.generate call is an
 * approval pause), so `<img data-litt-image="keywords">` slots and broken
 * refs are materialized here — in code — while the artifact is still in
 * the loop, before preview serves it and before deploy snapshots it.
 * Runs only when the mutation touched an .html file; additive-only and
 * never allowed to break the run.
 */
/**
 * Placement scope for a run's enrichment passes (run 8 repeat,
 * 2026-12-20). Enrichment runs after ANY successful HTML-touching
 * mutation — build runs and edit runs alike, with no distinction —
 * and its placement-inventing phases (gallery fill/top-up, the
 * real-photo floor) therefore fired during the repeat's headline
 * edit: the edit's closing claimed a text-only change while a new
 * gallery photo (a desert-road landscape) materialized behind it.
 * The scope is decided from the run's own request text: a request
 * that builds a site, or that asks for image work, gets the full
 * pass; any other request (a headline edit, a copy tweak, a price
 * change) gets "authored" scope, where enrichment still
 * materializes the page's own authored slots and repairs its refs
 * but cannot add, remove, or replace photos the run never asked
 * about. Exported for unit tests, following settleBriefServices.
 *
 * Independent review of round 3 (same day) found the first
 * classifier too loose, and Larry ruled the corrections:
 *
 * 1. EXPLICIT NEGATIVE INSTRUCTIONS WIN. "Don't add any photos,
 *    just fix the headline" contains image keywords and still
 *    means text-only: negative/no-image phrasing is checked
 *    FIRST and overrides every positive keyword and every
 *    build-shape signal.
 * 2. TEXT EDITS STAY TEXT-ONLY. "Make the homepage headline
 *    shorter" matched the old build regex (make … homepage) and
 *    got the full placement pass. The build shape now refuses a
 *    site noun that is immediately followed by a page-PART noun
 *    ("homepage headline" names a part of a page, not a site to
 *    build), and edit-shaped phrasing (an edit verb working on a
 *    headline/title/text part) resolves authored before any
 *    image-keyword signal is consulted.
 * 3. EXISTING PROJECTS DEFAULT TO TARGETED EDITS. The caller
 *    threads the run-start project state in: on a project that
 *    already had a built page, full scope requires a genuinely
 *    build-shaped request (create/build a site or page, add a
 *    gallery/photos section) — image words alone, or a long
 *    request, no longer suffice anywhere, and a single-image
 *    swap on an existing page is the model's own targeted edit,
 *    not a licence for enrichment to invent placements.
 */
const PLACEMENT_PART_NOUNS =
  "headline|title|heading|tagline|slogan|copy|text|wording|section|footer|header|" +
  "images?|photos?|pictures?|prices?|hours|name|buttons?|links?|colors?|fonts?|logo";
const PLACEMENT_TEXT_PARTS =
  "headline|title|heading|tagline|slogan|copy|text|wording|typo|footer|header|" +
  "navigation|nav|menu|prices?|hours|address|phone|email|name";

/** Explicit "no image work" instructions (item 1): negative
 *  phrasing about images, text-only declarations, and
 *  just-the-part phrasing. Any match confines the run to
 *  authored scope no matter what else the request says. */
function hasNegativeImageInstruction(text: string): boolean {
  const patterns = [
    /\b(?:don'?t|do not|never)\b[^.!?]*\b(?:add|include|insert|put|use|change|touch|remove|replace|upload|swap|generate|create|make|produce|render|draw)\b[^.!?]*\b(?:images?|photos?|pictures?|gallery|visuals?)\b/i,
    /\bno\s+(?:new\s+|more\s+|additional\s+)?(?:images?|photos?|pictures?)\b/i,
    /\bwithout\s+(?:adding|including|changing|touching|using|inserting)\b[^.!?]*\b(?:images?|photos?|pictures?)\b/i,
    /\bleave\b[^.!?]*\b(?:images?|photos?|pictures?|gallery)\b[^.!?]*\b(?:alone|unchanged|as\s+(?:they|it)\s+is)\b/i,
    /\bkeep\s+the\s+(?:images?|photos?|pictures?)\b[^.!?]*\b(?:as\s+they\s+are|unchanged|the\s+same)\b/i,
    /\btext[- ]only\b/i,
    /\bjust\s+(?:the\s+)?(?:headline|title|heading|text|copy|wording)\b/i,
    /\bjust\s+(?:fix|change|edit|update|adjust|shorten|lengthen|rewrite|reword)\b[^.!?]*\b(?:headline|title|heading|text|copy)\b/i,
    /\bonly\s+(?:change|fix|edit|update|adjust|touch)\b[^.!?]*\b(?:headline|title|heading|text|copy|images?|photos?)\b/i,
  ];
  return patterns.some((p) => p.test(text));
}

/** A site-creation request: a build verb whose object is a site
 *  noun — where the noun is NOT immediately followed by a page
 *  part ("make the homepage headline shorter" names a part, not
 *  a site). Negated build phrasing ("don't build a new site")
 *  does not count. */
function isStrongBuildRequest(text: string): boolean {
  if (
    /\b(?:don'?t|do not|never)\b[^.!?]{0,40}\b(?:build|create|make|rebuild|redesign)\b[^.!?]{0,30}\b(?:website|site|web\s?page|landing|page|homepage)\b/i.test(
      text,
    )
  ) {
    return false;
  }
  const verbSite = new RegExp(
    `\\b(?:build|create|make|generate|design|rebuild|redesign|launch)\\b[^.!?]*?\\b(?:website|web\\s?page|site|landing\\s?page|homepage|page)\\b(?!\\s+(?:${PLACEMENT_PART_NOUNS})\\b)`,
    "i",
  );
  const newSite = new RegExp(
    `\\bnew\\s+(?:website|web\\s?page|site|landing\\s?page|homepage)\\b(?!\\s+(?:${PLACEMENT_PART_NOUNS})\\b)`,
    "i",
  );
  return verbSite.test(text) || newSite.test(text);
}

/** Edit-shaped phrasing (item 2): an edit verb working on a text
 *  part, or a part named with a comparative edit ("headline
 *  shorter"). Any headline/text edit phrasing lands here,
 *  regardless of the page it names. */
function isEditShapedRequest(text: string): boolean {
  const verbPart = new RegExp(
    `\\b(?:change|fix|update|edit|adjust|correct|shorten|lengthen|rewrite|reword|rename|revise|tweak|replace|remove|delete)\\b[^.!?]{0,60}?\\b(?:${PLACEMENT_TEXT_PARTS})\\b`,
    "i",
  );
  const partAdjective =
    /\b(?:headline|title|heading|tagline)\b[^.!?]{0,40}?\b(?:shorter|longer|bigger|smaller|punchier|clearer|better)\b/i;
  const makePart = new RegExp(
    `\\bmake\\b[^.!?]{0,40}?\\b(?:${PLACEMENT_TEXT_PARTS})\\b[^.!?]{0,30}?\\b(?:shorter|longer|better|punchier|clearer|bigger|smaller)\\b`,
    "i",
  );
  return verbPart.test(text) || partAdjective.test(text) || makePart.test(text);
}

/** The request itself asks for photo work: add/replace/swap an
 *  image, more photos, new photos. Mere MENTION of images is not
 *  in this set — that was the round-3 defect. */
function isExplicitImageWork(text: string): boolean {
  return (
    /\b(?:add|insert|include|replace|swap|change|update|upload|put|use)\b[^.!?]*\b(?:images?|photos?|pictures?|gallery|hero\s+image|banner)\b/i.test(
      text,
    ) ||
    /\bmore\s+(?:photos?|images?|pictures?)\b/i.test(text) ||
    /\bnew\s+(?:photos?|images?|pictures?)\b/i.test(text)
  );
}

/** The request adds a gallery / photos SECTION — item 3's own
 *  example of a genuinely build-shaped ask on an existing
 *  project. */
function isSectionAddingRequest(text: string): boolean {
  return (
    /\b(?:add|create|build|include)\b[^.!?]*\b(?:gallery|photo\s+section|photos\s+section|image\s+section)\b/i.test(
      text,
    ) ||
    /\badd\b[^.!?]*\bphotos?\b[^.!?]*\b(?:to|into|in)\b[^.!?]*\bgallery\b/i.test(text)
  );
}

export function enrichPlacementScopeForRequest(
  request: string | undefined | null,
  opts?: { projectState?: "fresh" | "existing" },
): "full" | "authored" {
  const text = (request ?? "").trim();
  if (!text) return "authored";
  // Item 1: an explicit no-image instruction beats every other
  // signal in the request, build-shaped or not.
  if (hasNegativeImageInstruction(text)) return "authored";
  // A genuine site-creation ask gets the full placement pass.
  if (isStrongBuildRequest(text)) return "full";
  // Item 2: headline/text edits are targeted changes, whatever
  // page they name and whatever image words ride along.
  if (isEditShapedRequest(text)) return "authored";
  if (isExplicitImageWork(text)) {
    // Item 3: on an existing project, only section-adding image
    // work is build-shaped; a single-image swap is a targeted
    // edit the model performs itself, with no licence for
    // enrichment to invent further placements behind it.
    if (opts?.projectState === "existing" && !isSectionAddingRequest(text)) {
      return "authored";
    }
    return "full";
  }
  // Default: targeted. Image words alone, or a long request, no
  // longer buy the full placement pass anywhere — and doubly not
  // on an existing project (item 3).
  return "authored";
}

/**
 * Text-only edit scope for the MODEL's tool offer (Run 11 fix,
 * 2026-12-21; edit-scope.ts carries the blocked tool set). The
 * placement scope above governs the deterministic enrichment pass;
 * this governs what the model itself may propose. Run 11's headline
 * edit: the patch landed, then the model proposed
 * project.insert_asset — outside the approved plan, gated on its
 * own — and the run died on its denial. A request that is a
 * targeted text edit (edit-shaped, or carrying an explicit
 * no-image instruction) with NO build shape and NO image work of
 * its own is text-only: the image-placement tools are not offered
 * in such a run and are refused if emitted anyway. Any image-work
 * signal ("…and swap the hero photo") or build shape ("build a
 * site, don't add photos" — enrichment's authored scope already
 * confines placements there) takes the run out of this class, so
 * legitimate image work keeps the full catalog.
 */
export function isTextOnlyEditRequest(request: string | undefined | null): boolean {
  const text = (request ?? "").trim();
  if (!text) return false;
  // P0-4 negation fix: an explicit no-image instruction withholds image
  // tools even when the request also has build shape ("Build the site but
  // don't generate any photos"). The build still runs; only image work is
  // withheld. The placement-scope precedence (item 1 there) applies here
  // too: the instruction wins over the image-work wording it carries
  // ("don't ADD any PHOTOS" matches the add-photo pattern while meaning
  // the opposite).
  if (hasNegativeImageInstruction(text)) return true;
  if (isStrongBuildRequest(text)) return false;
  if (isExplicitImageWork(text) || isSectionAddingRequest(text)) return false;
  return isEditShapedRequest(text);
}

/**
 * The headline change an apply_patch-style call made, read off its
 * own search/replace pairs: a pair whose search carries an <h1>
 * and whose replace carries an <h1> with different visible text.
 * Null for every other call — most patches touch no headline, and
 * a pair that splits the <h1> across patches is not guessed at.
 * Exported for unit tests.
 */
export function headlineChangeFromPatchInputs(
  inputs: unknown,
): { oldText: string; newText: string } | null {
  const patches = (inputs as { patches?: unknown } | null)?.patches;
  if (!Array.isArray(patches)) return null;
  for (const p of patches as Array<{ search?: unknown; replace?: unknown }>) {
    if (typeof p?.search !== "string" || typeof p?.replace !== "string") continue;
    const oldText = pageHeadlineText(p.search);
    const newText = pageHeadlineText(p.replace);
    if (oldText && newText && oldText !== newText) return { oldText, newText };
  }
  return null;
}

/**
 * Run 11 fix — hero alt sync on the model's own patch path. The
 * finale headline judge (settleHeadlineEdit) verifies the <h1> and
 * completes title-only edits, and applyHeadlineCompletion now syncs
 * mirroring alts on THAT path; but a model patch that lands the
 * <h1> itself (Run 11's shape) never passes through the completion,
 * so its hero alt — set to the old headline by the composer — went
 * stale in runs 10 and 11 alike. After a successful patch that
 * changed a page's headline, image alts in the same file that read
 * as the old headline are rewritten to the new one (the mirroring
 * rule in headline-edit.ts; unrelated alts are untouched). Runs
 * inside the post-mutation enrichment hook so every segment
 * (initial, resume, deferred-approved) gets it from one site.
 * Never throws: a sync failure degrades to the pre-fix state.
 */
async function maybeSyncHeadlineAltAfterPatch(
  transport: WorkspaceTransport,
  call: { toolId: string; inputs: unknown },
  localProgress: ProgressEmitter,
  writtenHashes?: Map<string, string>,
): Promise<void> {
  if (call.toolId !== "apply_patch" && call.toolId !== "code.refactor") {
    return;
  }
  const change = headlineChangeFromPatchInputs(call.inputs);
  if (!change) return;
  const path = (call.inputs as { path?: unknown } | null)?.path;
  if (typeof path !== "string" || !/\.html?$/i.test(path)) return;
  try {
    const { content } = await transport.readFile(path);
    const synced = syncImageAltWithHeadline(content, change.oldText, change.newText);
    if (!synced) return;
    await transport.writeFile(path, synced.content);
    writtenHashes?.set(path, contentHashOf(synced.content));
    localProgress.emit({
      type: "status",
      summary:
        `Updated ${synced.replacements} image alt text(s) in ${path} that still read as the old headline ` +
        `("${change.oldText}") to match the new headline ("${change.newText}").`,
    });
  } catch {
    // Alt sync is additive — it must never break the run.
  }
}

async function maybeEnrichStaticSiteVisuals(
  transport: WorkspaceTransport,
  call: { toolId: string; inputs: unknown; success: boolean; readOnly: boolean; result?: unknown },
  qualitySession: QualityLoopSession | null,
  isStaticWorkspace: boolean | undefined,
  localProgress: ProgressEmitter,
  writtenHashes?: Map<string, string>,
): Promise<void> {
  if (!isStaticWorkspace || !call.success || call.readOnly) return;
  try {
    const inputs = (call.inputs ?? {}) as { path?: unknown };
    const declared =
      declaredMutationPaths(call.inputs as Record<string, unknown> | undefined, call.result) ?? [];
    const htmlTouched =
      /\.html?$/i.test(typeof inputs.path === "string" ? inputs.path : "") ||
      declared.some((p) => /\.html?$/i.test(p));
    if (!htmlTouched) return;
    // Run 11 fix: a headline patch syncs mirroring image alts in
    // the same edit, before enrichment reads the page.
    await maybeSyncHeadlineAltAfterPatch(transport, call, localProgress, writtenHashes);
    const { enrichStaticSiteVisuals } = await import("@/lib/site-enrich/enrich");
    // Refused sections ride into enrichment from BOTH sources:
    // the brief itself and the frozen approved plan's stamp
    // (resume segments may carry a bare "approve" as the request).
    const callInputs = (call.inputs ?? {}) as Record<string, unknown>;
    const planInputs = (callInputs.plan ?? {}) as Record<string, unknown>;
    const stampedRefused = [callInputs.refusedSections, planInputs.refusedSections]
      .flatMap((v) => (Array.isArray(v) ? v : []))
      .filter((k): k is string => typeof k === "string");
    // Requested gallery count, same stamp route (2026-12-30): the
    // resume segment's request may be a bare approve, so the brief
    // parse alone loses the customer's number and enrichment buys
    // to the 3-photo floor the finale judge then fails.
    const stampedGalleryMin = [callInputs.galleryMinPhotos, planInputs.galleryMinPhotos]
      .filter((v): v is number => typeof v === "number" && v > 0)
      .map((v) => Math.min(12, Math.floor(v)))
      .sort((a, b) => b - a)[0];
    const report = await enrichStaticSiteVisuals(transport, {
      topicKeywords: qualitySession?.userRequest,
      refusedSections: [
        ...(qualitySession?.userRequest
          ? refusedSectionsFromBrief(qualitySession.userRequest)
          : []),
        ...stampedRefused,
      ],
      // The brief's requested gallery count rides into
      // enrichment so fill/top-up/floor buy to the customer's
      // number, not only the 3-photo floor (2026-12-30).
      galleryMinPhotos:
        Math.max(
          qualitySession?.userRequest
            ? (requestedGalleryPhotoCount(qualitySession.userRequest) ?? 0)
            : 0,
          stampedGalleryMin ?? 0,
        ) || undefined,
      // Media Tranche 1: materialized images register as project assets.
      projectId: transport.projectId,
      userId: transport.userId,
      workspaceId: transport.workspaceId,
      // Run 8 repeat: an edit run that does not ask for image
      // changes gets authored scope — enrichment cannot invent
      // placements behind a text-only edit (see the helper above).
      // A stamped requested gallery count means this call executes
      // the approved build plan — the top-up that honours the count
      // is part of that execution, not an invented placement behind
      // a text edit, so authored scope must not suppress it.
      placementScope: stampedGalleryMin
        ? "full"
        : enrichPlacementScopeForRequest(qualitySession?.userRequest, {
        projectState:
          qualitySession?.hadBuiltPageAtStart === undefined
            ? undefined
            : qualitySession.hadBuiltPageAtStart
              ? "existing"
              : "fresh",
      }),
    });
    // Feed the audit's surviving placeholder refs into the quality
    // loop: while any remain, the run cannot earn a clean pass — the
    // enrichment report alone never reached the gate before, so a page
    // shipping placeholder imagery still completed "successfully"
    // (production defect 2026-11-11).
    // P0 R3: the audit's BROKEN refs (local assets the page references
    // that do not exist — enrichment has already attempted its bounded
    // repair by this point, so these are the survivors) feed the gate
    // too. Before R3 they were computed and dropped, and the first
    // existence check a missing file ever met was the deploy
    // validator at publish (audit D3).
    if (writtenHashes) {
      for (const [file, hash] of Object.entries(report.finalContentHashes)) {
        writtenHashes.set(file, hash);
      }
    }
    await diagLocalLog(
      `enrich resolved=${report.imagesResolved} failed=${report.imagesFailed} ` +
      `placeholders=${report.placeholdersUsed} changed=${JSON.stringify(report.filesChanged)} ` +
      `hashes=${JSON.stringify(Object.fromEntries(Object.entries(report.finalContentHashes).map(([f, h]) => [f, h.slice(0, 12)])))} ` +
      `unresolved=${JSON.stringify(report.unresolvedPlaceholders.slice(0, 6))} ` +
      `galleryRejected=${report.galleryRejections.length} galleryUnverified=${report.galleryUnverified.length} ` +
      `providersUsed=${JSON.stringify(report.providersUsed)} providersFailed=${JSON.stringify(report.providersFailed)}`,
    );
    // Leftover-slot guard (2026-12-12 dog proof): enrichment that
    // scanned nothing or aborted early must not let a page full of
    // data-litt-image slots clean-pass. Re-read the touched HTML;
    // any surviving slot is named unresolved in plain status.
    const leftoverSlots: string[] = [];
    for (const p of declared.filter((d) => /\.html?$/i.test(d))) {
      try {
        const { content } = await transport.readFile(p);
        for (const m of content.matchAll(/data-litt-image\s*=\s*["']([^"']*)["']/gi)) {
          leftoverSlots.push(`image slot: ${m[1]}`);
        }
      } catch {
        // Unreadable page: settlement read-back judges it honestly.
      }
    }
    if (leftoverSlots.length > 0) {
      localProgress.emit({
        type: "status",
        summary: `Visual enrichment left ${leftoverSlots.length} image slot(s) unresolved: ${[...new Set(leftoverSlots)].join(", ")}.`,
      });
    }
    if (report.suppressedPlacements > 0) {
      // Run 8 repeat: the closing must not claim a text-only change
      // while silently implying the page is complete — when the
      // scope guard kept enrichment from topping the page's photos
      // up, that fact is stated in plain status where the run's
      // narration can see it.
      localProgress.emit({
        type: "status",
        summary:
          `This change did not ask for image changes, so no photos were added: the page still has ` +
          `${report.suppressedPlacements} fewer photo(s) than the usual minimum, unchanged by this run.`,
      });
    }
    if (report.floorShortfall && report.floorShortfall.placed < report.floorShortfall.needed) {
      // Run 9: the real-photo floor ran and verified supply ran
      // out — stated in plain status as it happens (and judged
      // again at the finale by the brief-sections judge), never
      // left for an outside walk to discover.
      localProgress.emit({
        type: "status",
        summary:
          `The photo floor could not fill the page to the usual minimum: ` +
          `${report.floorShortfall.placed} of ${report.floorShortfall.needed} photo(s) were placed ` +
          `with verified photos — the page is short of photos.`,
      });
    }
    if (report.floorShortfall?.gallery) {
      // Run 11: the gallery-scoped shortfall — the page-wide
      // count above can be fully satisfied while the gallery
      // itself sits short (run 10: hero + 2-in-gallery). Stated
      // in plain status as it happens and judged again at the
      // finale by the brief-gallery judge, whose count this
      // record shares.
      localProgress.emit({
        type: "status",
        summary:
          `The gallery could not be filled to the usual minimum: it carries ` +
          `${report.floorShortfall.gallery.photos} of the ${report.floorShortfall.gallery.minimum} ` +
          `photo(s) it should carry with verified photos — the gallery is short of photos.`,
      });
    }
    if (qualitySession) {
      noteStaticVisualAudit(
        qualitySession,
        [...new Set([...report.unresolvedPlaceholders, ...leftoverSlots])],
        report.audit?.brokenRefs ?? [],
        [],
        // Run 7: a gallery section enrichment removed (it could not
        // be filled with verified photos) is a closing-text flag —
        // the page must not silently lose a section, and the run
        // must not be failed over a gap it handled honestly.
        report.removedEmptySections.map(
          (label) =>
            `(empty gallery section removed: "${label}" — no verified photos could be placed in it)`,
        ),
      );
    }
    if (
      report.imagesResolved > 0 ||
      report.imagesFailed > 0 ||
      report.filesChanged.length > 0 ||
      report.registrationFailures.length > 0
    ) {
      localProgress.emit({
        type: "status",
        summary:
          `Visual enrichment: ${report.imagesResolved} image(s) resolved` +
          (report.imagesFailed > 0 ? `, ${report.imagesFailed} unavailable` : "") +
          (report.assetsRegistered > 0 ? `, ${report.assetsRegistered} registered in Media` : "") +
          (report.registrationFailures.length > 0
            ? `, asset registration failed: ${report.registrationFailures.join("; ")}`
            : "") +
          (report.placeholdersUsed > 0 ? `, ${report.placeholdersUsed} placeholder fallback(s)` : "") +
          (report.unresolvedPlaceholders.length > 0
            ? `, ${report.unresolvedPlaceholders.length} unresolved placeholder(s): ${report.unresolvedPlaceholders.join(", ")}`
            : "") +
          ((report.audit?.brokenRefs.length ?? 0) > 0
            ? `, ${report.audit!.brokenRefs.length} broken asset reference(s) still missing: ${report.audit!.brokenRefs.join(", ")}`
            : "") +
          ` (${report.providersUsed.join(", ") || "no providers"}` +
          (report.providersFailed.length > 0 ? `; failed: ${report.providersFailed.join(", ")}` : "") +
          `).`,
      });
    }
  } catch (err) {
    // Enrichment is additive — it must never break the run.
    console.warn("[enrich] maybeEnrichStaticSiteVisuals failed:", err instanceof Error ? err.message : err);
  }
}

/**
 * P0 R3 — build-completion asset verification (audit D3/D4).
 *
 * The per-mutation enrichment pass only runs after a successful
 * HTML-touching mutation, so whole classes of runs never met any
 * asset-existence check before publish: deploy-only runs ("Publish
 * the site."), runs whose last mutation touched no HTML, and refs in
 * files enrichment does not repair. This tail check closes that gap
 * with the ONE existing audit (auditStaticSiteHtml — no second audit
 * system): every HTML file in the workspace (root and nested, the
 * same depth the enrichment pass collects) is audited against the
 * workspace file set, the result is noted into the quality session
 * (so the verdict sees it), and the surviving broken references are
 * returned for the settlement condition — a build that references
 * missing local assets cannot settle as success.
 *
 * Enrichment has already attempted its bounded repair by the time
 * this runs (it executes inside the loop, per mutation), so refs
 * returned here are repair survivors, not first sightings.
 * Never throws: a verification failure degrades to "no evidence"
 * rather than breaking the run.
 *
 * P0 R8 extends the scan with the deploy validator's own reference
 * extractor over HTML and CSS files, so script/stylesheet/srcset/
 * poster references and standalone-CSS references are verified at
 * completion too — R3's boundary (those classes relied on the deploy
 * validator alone) is closed in the same settlement channel.
 */
/**
 * Run-6 coverage scoping (2026-12-20): did THIS run create the page
 * whose photo coverage is about to be judged ("build"), or did it
 * edit a page that already existed ("edit")? A run is judged on
 * what it changed: a coverage gap on a pre-existing page pre-dates
 * an edit run and must not fail it, while a build that creates a
 * page owns the page's coverage. Evidence is the run's own baseline
 * checkpoint diff (a created file's `---` side is /dev/null). When
 * the diff cannot be produced, creation is UNKNOWN and the scope
 * falls back to "build" — the conservative pre-run-6 behaviour —
 * never to a guessed "edit".
 */
async function coverageScopeForRun(opts: {
  transport: WorkspaceTransport;
  baseline: { checkpointId: string; label: string; gitSha: string } | null | undefined;
  toolCallLog: ReadonlyArray<{ success: boolean; mutating?: boolean; paths?: string[]; persisted?: boolean }>;
}): Promise<"build" | "edit"> {
  const htmlMutations = successfulMutationPaths(opts.toolCallLog).filter((p) =>
    /\.html?$/i.test(p),
  );
  if (htmlMutations.length === 0) return "edit";
  try {
    const evidence = await computeWorkspaceChange(opts.transport, opts.baseline ?? null);
    const created = new Set(createdFilesFromDiff(evidence.diff));
    if (created.size > 0) {
      return htmlMutations.some((p) => created.has(p)) ? "build" : "edit";
    }
    if (evidence.status === "changed" || evidence.status === "unchanged") {
      // The diff ran and created none of the pages this run wrote:
      // every written page pre-dates the run.
      return "edit";
    }
  } catch {
    // Evidence unavailable — fall through to the conservative scope.
  }
  return "build";
}

async function verifyStaticSiteAssetReferences(
  transport: WorkspaceTransport,
  qualitySession: QualityLoopSession | null,
  isStaticWorkspace: boolean | undefined,
  attributeToRun: boolean,
  coverageScope: "build" | "edit" = "build",
): Promise<string[]> {
  if (!isStaticWorkspace) return [];
  // P0 truthfulness (staging J2, 2026-11-28): the audit scans whatever
  // HTML/CSS exists in the workspace at finale time — including files
  // that predate the run (a fresh project ships a starter page). Its
  // findings may only be attributed to THIS run when the run actually
  // produced or shipped content: a landed build write, or a deploy
  // attempt (deploy-only runs ship the pre-existing page, so the audit
  // is theirs). A run that wrote and shipped nothing — e.g. one that
  // died on model unavailability after two reads — must not carry the
  // starter page's defects in its verdict.
  if (!attributeToRun) return [];
  try {
    const { auditStaticSiteHtml, extractImageRefs, resolveRefAgainstDir } = await import("@/lib/site-enrich/audit");
    const { findGallerySections } = await import("@/lib/site-enrich/enrich");
    const fileSet = new Set<string>();
    const htmlFiles: string[] = [];
    const cssFiles: string[] = [];
    const collect = async (dir: string, prefix: string, depth: number): Promise<void> => {
      if (depth > 3) return;
      const res = await transport.listFiles(dir).catch(() => null);
      for (const e of res?.entries ?? []) {
        const p = prefix ? `${prefix}/${e.name}` : e.name;
        if (e.type === "file") {
          fileSet.add(p);
          if (/\.html?$/i.test(e.name)) htmlFiles.push(p);
          else if (/\.css$/i.test(e.name)) cssFiles.push(p);
        } else if (e.type === "directory" || e.type === "folder") {
          // Workspace transports disagree on the directory label —
          // the terminal server's /ws-files emits "folder" (same
          // divergence deploy-service.ts already handles). Accepting
          // only "directory" silently skipped EVERY subdirectory, so
          // all nested assets were condemned as missing (staging
          // acceptance 2026-11-28: two golden runs failed settlement
          // on assets that existed and shipped in the deployment).
          await collect(p, p, depth + 1);
        }
      }
    };
    await collect("", "", 0);
    if (htmlFiles.length === 0) return [];
    const broken = new Set<string>();
    const placeholders = new Set<string>();
    const coverageFindings = new Set<string>();
    const coverageWarnings = new Set<string>();
    // Distinct raster photographs that resolve to real workspace files —
    // the completion-time proxy for "successfully loaded" imagery. Deduped
    // by resolved path so the same photo reused across sections counts
    // once, and restricted to refs that exist on disk (broken refs are
    // already gated separately; a missing file is not a photograph).
    const distinctPhotos = new Set<string>();
    let marketingPage = false;
    for (const file of htmlFiles) {
      const read = await transport.readFile(file).catch(() => null);
      if (!read?.content) continue;
      const audit = auditStaticSiteHtml(read.content, fileSet);
      const fileDir = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
      for (const ref of extractImageRefs(read.content)) {
        if (ref.kind !== "img" && !(ref.kind === "css" && ref.src)) continue;
        const src = ref.src;
        if (!src || /^(data:|blob:|about:|javascript:)/i.test(src)) continue;
        if (/\.svg(?:[?#]|$)/i.test(src)) continue;
        const resolved = resolveRefAgainstDir(src.split(/[?#]/)[0].replace(/^\.\//, "").replace(/^\//, ""), fileDir);
        if (!fileSet.has(resolved) && !fileSet.has(`public/${resolved}`)) continue;
        distinctPhotos.add(resolved);
      }
      // Run-7 completion gate: an authored gallery section carrying
      // zero photos is named as a coverage warning even when the
      // enrichment pass never ran on this page (deploy-only runs,
      // runs whose last mutation touched no HTML) — an empty band
      // under a Gallery heading must be flagged in the closing
      // text, never silently shipped.
      for (const section of findGallerySections(read.content, (inner) => {
        let n = 0;
        for (const ref of extractImageRefs(inner)) {
          if (ref.kind !== "img" || !ref.src) continue;
          const src = ref.src;
          if (/^(https?:|data:|blob:)/i.test(src) || /\.svg(?:[?#]|$)/i.test(src) || /placeholder/i.test(src)) continue;
          const resolved = resolveRefAgainstDir(
            src.split(/[?#]/)[0].replace(/^\.\//, "").replace(/^\//, ""),
            fileDir,
          );
          if (fileSet.has(resolved) || fileSet.has(`public/${resolved}`)) n += 1;
        }
        return n;
      })) {
        if (section.photoCount === 0) {
          coverageWarnings.add(
            `(empty gallery section in ${file}: "${section.heading || "Gallery"}" carries no photos)`,
          );
        }
      }
      if (!marketingPage && MARKETING_SECTION_RE.test(read.content)) marketingPage = true;
      // Judge each broken ref the way it will actually be served:
      // resolved against the referencing page's directory (the deploy
      // validator's semantics), so a nested page's "../assets/…"
      // reference to a real file is not condemned. The reported
      // missing path is the resolved workspace path — the file that
      // must exist for the page to work.
      const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
      for (const r of audit.brokenRefs) {
        const resolved = resolveRefAgainstDir(r, dir);
        if (fileSet.has(resolved) || fileSet.has(`public/${resolved}`)) continue;
        broken.add(resolved);
      }
      for (const r of audit.placeholderRefs) placeholders.add(r);
    }
    // P0 R8 — close R3's stated boundary: the audit above extracts
    // image and CSS-url references only, so a missing SCRIPT or
    // STYLESHEET (or srcset/poster target, or an asset referenced
    // from a standalone CSS file) survived completion and was caught
    // only by the deploy validator at publish time. The SAME
    // extractor the validator uses (extractLocalAssetRefs — no
    // second audit system) now scans every HTML and CSS file here,
    // at build completion; its refs come back already resolved
    // against the referencing file's directory, and missing ones
    // fold into the same settlement channel. The deploy validator
    // stays as the last line; completion is now the first.
    for (const file of [...htmlFiles, ...cssFiles]) {
      const read = await transport.readFile(file).catch(() => null);
      if (!read?.content) continue;
      const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
      for (const ref of extractLocalAssetRefs(read.content, dir)) {
        if (fileSet.has(ref) || fileSet.has(`public/${ref}`)) continue;
        broken.add(ref);
      }
    }
    // Thin-coverage gate (golden acceptance visual_images_verified):
    // a page carrying commercial section markers (hero, gallery,
    // product, pricing, menu, team, testimonial, portfolio, showcase)
    // must ship at least three DISTINCT raster photographs that resolve
    // to real files — the same bar the acceptance journey enforces and
    // the build prompts now state. The finding rides the dedicated
    // coverageFindings channel — a verdict-level blocker, NOT the
    // placeholder channel: a count deficiency cannot be repaired by
    // fixing a ref, so blocking TEST's passability deadlocked the
    // ordered stage sweep before deploy/verify evidence could file
    // (staging golden runs 2026-11-30 settled failed on a verified,
    // live publish). The scope is bounded to marketing-marked pages so
    // text-only workspaces (docs, notes, app shells) are unaffected.
    // Repair stays bounded: the quality loop's existing design-pass
    // cap (MAX_DESIGN_PASSES) limits retries, and recovery uses the
    // already-declared image paths — no new model calls.
    //
    // Run-6 settlement (2026-12-20, Larry's fact-gap philosophy
    // applied to photo coverage): run 6's build placed one real,
    // verified, on-topic photo and the whole run FAILED on this
    // count — the same shape as run 5's invented price failing a
    // written page. A coverage gap is a gap to flag, not a failure,
    // whenever the page still ships real photography: 1–2 distinct
    // photos settle as a WARNING (the run completes; the closing
    // text names the gap). What still blocks: a page shipping ZERO
    // photographs from a run that created the page (nothing real to
    // show is not a flag, it is an empty page), and — unchanged —
    // mismatched photos (blocked at placement by gallery
    // verification) and broken/placeholder references (above). An
    // EDIT run is judged on its own changes: coverage on a page it
    // did not create pre-dates the run, so even the zero case is a
    // warning there, never its failure.
    if (marketingPage && distinctPhotos.size < 3) {
      const finding =
        `(thin image coverage: ${distinctPhotos.size} distinct photo(s), >=3 required for a visual marketing page)`;
      if (distinctPhotos.size === 0 && coverageScope === "build") {
        coverageFindings.add(finding);
      } else {
        coverageWarnings.add(finding);
      }
    }
    if (qualitySession) {
      noteStaticVisualAudit(
        qualitySession,
        [...placeholders],
        [...broken],
        [...coverageFindings],
        [...coverageWarnings],
      );
    }
    return [...broken];
  } catch {
    return [];
  }
}

/** Commercial-section markers that scope the thin-image-coverage gate
 *  to visual marketing pages. Deliberately excludes generic terms like
 *  "contact"/"about" so documentation and app-shell workspaces stay
 *  out of scope. */
const MARKETING_SECTION_RE =
  /hero|gallery|product|pricing|menu|team|testimonial|portfolio|showcase/i;

/**
 * P0 R4: record one model transition on the run — appended to the
 * run's transition list (carried on the result into the persisted run
 * record) and emitted as a model_transition progress event, which the
 * persistence layer stores as an action event (unlike the
 * model_routing stream noise). The record is the run's provider
 * history: previous model, current model, and the reason it changed.
 */
function recordModelTransition(
  transitions: ModelTransitionRecord[],
  progress: ProgressEmitter,
  record: ModelTransitionRecord,
): void {
  transitions.push(record);
  progress.emit({ type: "model_transition", ...record });
}

/**
 * P0 R4: build a transition record from a step's route attempts. The
 * reason is the attempts' failure classes (the structured cause —
 * rate_limited, timeout, server_error…), or "route_fallback" when the
 * router served a different model than requested without a recorded
 * attempt failure. Raw upstream failure messages are never carried:
 * sanitizeRouteAttempts keeps provider/model/class/status only.
 */
function transitionFromAttempts(
  requestedModel: string | undefined,
  servedModel: string,
  servedProvider: string,
  attempts: readonly RouteAttemptFailure[],
  step: number,
): ModelTransitionRecord {
  const failover = sanitizeRouteAttempts(attempts);
  return {
    from: requestedModel ?? "unknown",
    to: servedModel,
    provider: servedProvider,
    reason:
      failover.length > 0
        ? [...new Set(failover.map((f) => f.class))].join(", ")
        : "route_fallback",
    ...(failover.length > 0 ? { failover } : {}),
    step,
  };
}

/**
 * Quality-gate hook at the point the agent produces its final answer.
 * Harvests any final QUALITY stage markers, then runs the visual
 * inspection once. Returns true when a below-threshold critique demands
 * another design pass — a follow-up prompt has been injected into
 * llmMessages and the caller should `continue` the loop.
 * Never throws: inspection failures degrade to recorded "unavailable".
 */
async function maybeInspectBeforeFinal(
  qualitySession: QualityLoopSession | null,
  llmMessages: LLMMessage[],
  localProgress: ProgressEmitter,
  finalAnswerText: string,
  stepsUsed: number,
  maxSteps: number,
  cancelled: boolean,
): Promise<boolean> {
  if (!qualitySession || cancelled) return false;
  try {
    harvestStageMarkers(qualitySession, [
      { role: "assistant" as const, content: finalAnswerText },
    ]);
    // Missing required stage declarations get ONE bounded reprompt before
    // the gate holds: understand/plan/design are deliberately not
    // system-filed for full-scope builds, and a model that did the work
    // without emitting the markers deadlocks the verdict at finalize
    // (prod golden run 41505296694). This nudges the declaration, it does
    // not fill evidence — the gate still demands it.
    const missingDecl = missingDeclarableStages(qualitySession);
    if (
      missingDecl.length > 0 &&
      (qualitySession.markerRepromptsUsed ?? 0) < MAX_MARKER_REPROMPTS &&
      stepsUsed < maxSteps
    ) {
      qualitySession.markerRepromptsUsed = (qualitySession.markerRepromptsUsed ?? 0) + 1;
      localProgress.emit({ type: "phase", phase: "quality_stage_declaration", step: stepsUsed });
      localProgress.emit({
        type: "status",
        summary: `Quality ledger missing stage declarations (${missingDecl.join(", ")}) — requesting them`,
      });
      llmMessages.push({
        role: "user",
        origin: "internal",
        content: buildMissingStageDeclarationPrompt(missingDecl),
      });
      return true;
    }
    // After a demanded redesign the judge must re-score the new output:
    // reset the once-per-session latch so the next final answer is judged
    // again. Bounded by MAX_DESIGN_PASSES inside runQualityInspection.
    if (
      qualitySession.critiqueFailed &&
      qualitySession.state.designPasses < MAX_DESIGN_PASSES
    ) {
      qualitySession.inspectionRan = false;
    }
    // Design Intelligence Tranche 1: the static lane now attempts the
    // visual inspection whenever a preview URL exists — the served
    // static preview is a real URL and the multi-viewport capturer
    // works on it, so static builds (the default shape) get the same
    // eyes as every other build. requiredStagesFor still does not
    // REQUIRE inspect/critique for static workspaces: when capture is
    // unavailable the inspection settles honestly as not-run and the
    // read-back judges remain the gate, exactly as before. Only a
    // static run with no preview URL at all keeps the old skip.
    const inspection: InspectionResult = qualitySession.state.isStaticWorkspace === true && !qualitySession.previewUrl
      ? { ran: false, needsRedesign: false, fixes: [], reason: qualitySession.inspectionNote ?? "Static workspace: no preview URL was available, so the visual inspection could not run." }
      : await runQualityInspection(qualitySession);
    if (inspection.needsRedesign && stepsUsed < maxSteps) {
      localProgress.emit({ type: "phase", phase: "quality_redesign", step: stepsUsed });
      localProgress.emit({
        type: "status",
        summary:
          `Visual quality ${inspection.score?.toFixed(1) ?? "below"} / 10 ` +
          `under threshold — automatic design pass ${qualitySession.state.designPasses} of 2`,
      });
      llmMessages.push({
        role: "user",
        origin: "internal",
        content: buildRedesignPrompt(inspection, qualitySession.state.designPasses),
      });
      return true;
    }
  } catch {
    // The gate must never break the run.
  }
  return false;
}

/**
 * Finalize a quality-gated run: record build-fix / deploy / verify
 * evidence, compute the success verdict, emit it for LiTT Live, and
 * attach it to the result. Returns the finale (null when not gated).
 */
async function finalizeQualityGatedRun(
  qualitySession: QualityLoopSession | null,
  opts: {
    buildFixResult?: BuildFixLoopResult;
    publicUrl?: string | null;
    deployAttempted: boolean;
    finalText: string;
    localProgress: ProgressEmitter;
  },
): Promise<QualityFinale | null> {
  if (!qualitySession) return null;
  try {
    if (opts.buildFixResult) noteBuildFix(qualitySession, opts.buildFixResult);
    if (opts.publicUrl) {
      noteDeployment(qualitySession, opts.publicUrl);
      await verifyLiveUrl(qualitySession, opts.publicUrl);
    }
    harvestStageMarkers(qualitySession, [
      { role: "assistant" as const, content: opts.finalText },
    ]);
    const finale = finalizeQualityLoop(qualitySession, {
      deployRequested: !!opts.publicUrl || opts.deployAttempted,
    });
    opts.localProgress.emit({
      type: "quality_verdict",
      passed: finale.verdict.ok,
      missing: [...finale.verdict.missing],
      reason: finale.verdict.reason,
      designPasses: finale.designPasses,
    });
    return finale;
  } catch {
    return null;
  }
}

// ─── Agent Loop ───────────────────────────────────────────────────

/**
 * Record a tool call the loop refused to execute — unknown tool or failed
 * input validation. These calls previously vanished: no progress event, no
 * toolCallLog entry, so post-mortems could not see what the model tried
 * (staging run da4307a2: two consecutive rejected batches were invisible
 * and only the zero-write guard's symptom survived). Emit a failed
 * tool_result (persists as tool.failed) and log the rejection so the run's
 * evidence shows the attempt and the reason.
 */
function recordRejectedToolCall(
  progress: ProgressEmitter,
  log: AgentToolCallLogEntry[] | undefined,
  toolCall: { toolCallId: string; toolId: string },
  error: string,
  opts?: { readOnly?: boolean },
): void {
  progress.emit({
    type: "tool_result",
    toolId: toolCall.toolId,
    success: false,
    summary: error,
    durationMs: 0,
  });
  log?.push({ toolId: toolCall.toolId, success: false, summary: error, mutating: false, bounced: true, bouncedReadOnly: opts?.readOnly });
}

/**
 * The escalated form of an input-validation bounce, fed back when the
 * SAME call (same tool + same inputs) has already been refused
 * repeatedly: the plain error did not teach the correction, so the
 * nudge names the pattern and the two ways out — correct the argument
 * or move on without the call. Mirrors buildReadLoopNudgeResult's
 * steering for repeated executed calls.
 */
function buildValidationBounceNudgeResult(toolCall: ToolCallRequest, error: string): ToolCallResult {
  return {
    toolCallId: toolCall.toolCallId,
    toolId: toolCall.toolId,
    result: null,
    success: false,
    error:
      `${error} This exact ${toolCall.toolId} call has been refused repeatedly with identical inputs — ` +
      `emitting it again unchanged will be refused again. Do NOT repeat it: correct the argument the ` +
      `error names, or continue the task without this call.`,
  };
}

interface RejectionBounceContext {
  toolCallRecords: ToolCallRecord[];
  llmMessages: LLMMessage[];
  toolCallLog: AgentToolCallLogEntry[];
  localProgress: ProgressEmitter;
  stepsUsed: number;
  hasInterveningMutation: boolean;
  readLoopNudges: number;
}

type RejectionBounceOutcome =
  | { kind: "fed-back"; readLoopNudges: number }
  | { kind: "stop"; readLoopNudges: number; cancelReason: string; finalText: string };

/**
 * P0 F1 — feed a pre-execution rejection (unknown tool or failed
 * input validation) back to the model as a correctable tool result,
 * with the steering the executed path already has:
 *
 *   - the tool's own correction hint (toolDef.validationHint) rides
 *     the result, so the correction the tool would have taught is not
 *     lost to the validation interception;
 *   - the bounce is recorded in toolCallRecords, so the identical-
 *     repeat detector can see it (before this, rejected calls were
 *     invisible to every breaker and a weak model could repeat the
 *     same invalid call until a generic closing path ended the run —
 *     production run c2963c68, 2026-11-27);
 *   - identical bounces are bounded by the same nudge-then-honest-
 *     stop ladder as repeated executed calls (READ_LOOP_NUDGE_MAX):
 *     once detectRepeatedCalls trips, the next bounces carry the
 *     escalated nudge, and when the nudge budget is spent the caller
 *     stops the run with a real closing message instead of silence.
 *
 * The validation itself is untouched — the same inputs are refused
 * the same way; only the feedback and the bounding change.
 */
function bounceRejectedToolCall(
  ctx: RejectionBounceContext,
  toolCall: ToolCallRequest,
  toolDef: LiTTToolDefinition | undefined,
  error: string,
): RejectionBounceOutcome {
  const inputsHash = hashInputs(toolCall.inputs);
  const hint = toolDef?.validationHint?.(toolCall.inputs);
  const modelError = hint ? `${error} ${hint}` : error;

  if (detectRepeatedCalls(ctx.toolCallRecords, toolCall.toolId, inputsHash, ctx.hasInterveningMutation)) {
    if (ctx.readLoopNudges < READ_LOOP_NUDGE_MAX) {
      ctx.localProgress.emit({
        type: "status",
        summary: `Repeated invalid ${toolCall.toolId} — nudging the model to correct the inputs instead of repeating them`,
      });
      ctx.llmMessages.push(buildToolResultMessage(buildValidationBounceNudgeResult(toolCall, modelError)));
      recordRejectedToolCall(ctx.localProgress, ctx.toolCallLog, toolCall, error, { readOnly: toolDef?.readOnly });
      return { kind: "fed-back", readLoopNudges: ctx.readLoopNudges + 1 };
    }
    return {
      kind: "stop",
      readLoopNudges: ctx.readLoopNudges,
      cancelReason:
        `Repeated invalid tool call detected: ${toolCall.toolId} was refused repeatedly with identical inputs ` +
        `that fail validation (${error}) and the model did not correct them`,
      finalText:
        `I stopped: I kept trying to call ${toolCall.toolId} with inputs it cannot accept — ${error} — ` +
        `and could not correct them. Those attempts changed nothing, and everything completed earlier ` +
        `in this run is preserved — try again to continue.`,
    };
  }

  const result: ToolCallResult = {
    toolCallId: toolCall.toolCallId,
    toolId: toolCall.toolId,
    result: null,
    success: false,
    error: modelError,
  };
  ctx.llmMessages.push(buildToolResultMessage(result));
  recordRejectedToolCall(ctx.localProgress, ctx.toolCallLog, toolCall, error, { readOnly: toolDef?.readOnly });
  ctx.toolCallRecords.push({
    toolId: toolCall.toolId,
    inputsHash,
    resultHash: hashResult(null),
    step: ctx.stepsUsed,
    success: false,
    mutating: toolDef ? !toolDef.readOnly : false,
    bounced: true,
  });
  return { kind: "fed-back", readLoopNudges: ctx.readLoopNudges };
}

/**
 * The recovery budget for pre-approval write validation — a HARD cap
 * on model calls a run can spend bouncing invalid writes (Larry's
 * pre-merge hardening requirements, 2026-11-27):
 *
 * - WRITE_RECOVERY_ATTEMPT_LIMIT bounds bounces per tool+path: the
 *   same invalid write may be fed back once; the second bounce stops
 *   the run honestly instead of cycling. This mirrors the bound
 *   apply_patch has always had, now enforced for EVERY write tool
 *   routed through runPreApprovalWriteValidation.
 * - WRITE_RECOVERY_BOUNCE_BUDGET bounds bounces per execution
 *   segment across all tools and paths, so a model rotating paths
 *   cannot dodge the per-key limit: after at most
 *   WRITE_RECOVERY_BOUNCE_BUDGET bounced model responses (plus the
 *   one response that trips the budget), the run stops — no
 *   unbounded inference calls, no unbounded credit consumption.
 */
export const WRITE_RECOVERY_ATTEMPT_LIMIT = 2;
export const WRITE_RECOVERY_BOUNCE_BUDGET = 8;

/**
 * Plain-language closing note appended whenever a cancelled run could
 * not confirm that a mutation already in flight actually stopped
 * (AgentLoopResult.cleanupPending). Never claim a clean stop the
 * execution layer cannot prove.
 */
export const CLEANUP_PENDING_NOTE =
  "Stopped — a change was already in progress when the stop arrived and could not be confirmed stopped. Check the workspace before continuing.";

/**
 * True when a tool result's error is the execution layer cutting the
 * call off (the registry deadline's abort or timeout rejection) rather
 * than the handler answering. Combined with an aborted run signal and
 * a mutating tool, this is the cleanup-pending signature: the handler
 * was abandoned mid-flight, so its work is unconfirmed.
 */
function isExecutionCutoffError(error: string | undefined | null): boolean {
  // The deadline's abort rejection is exactly `Tool "<id>" was aborted`
  // (end of string) — the registry's pre-dispatch refusal also contains
  // "was aborted" mid-sentence but means the mutation never started,
  // so it must NOT match here.
  return !!error && (error.endsWith("was aborted") || error.includes("timed out after"));
}

/** The path a write-recovery counter is keyed on. */
function writeRecoveryPath(
  inputs: Record<string, unknown> | undefined,
): string {
  const raw = inputs?.path;
  return typeof raw === "string" && raw.trim() ? raw.trim() : "index.html";
}

/**
 * Canonical recovery-counter key for a write call — the ONE
 * construction every increment, read, and marking site uses for
 * every write tool. The PR #1144 hang was caused by a key mismatch
 * (bounces incremented `files.write:<path>` while the recovery
 * marking read `apply_patch:<path>`), so divergent constructions of
 * this string must never be reintroduced.
 */
export function writeRecoveryKey(
  toolId: string,
  inputs: Record<string, unknown> | undefined,
): string {
  return `${toolId}:${writeRecoveryPath(inputs)}`;
}

/**
 * D-A fix (2026-12-04 staging defect brief): a cheap content fingerprint
 * of the fields that actually make two write attempts "the same patch" —
 * apply_patch's search/replace, files.write's content, everything else's
 * full input set minus path (path is already the key's own dimension).
 * Collisions cost nothing here: at worst a genuinely different patch is
 * treated as a repeat, which only means the OLD (safe, already-proven)
 * bound applies to it — never less safe than before this fix.
 */
function writeRecoveryContentHash(
  toolId: string,
  inputs: Record<string, unknown> | undefined,
): string {
  const relevant =
    toolId === "apply_patch"
      ? { patches: inputs?.patches }
      : toolId === "files.write"
        ? { content: inputs?.content }
        : Object.fromEntries(Object.entries(inputs ?? {}).filter(([k]) => k !== "path"));
  return JSON.stringify(relevant);
}

/**
 * Patch-recovery fallback marking: when an apply_patch for a path was
 * rejected earlier in this segment, the loop's own recovery guidance
 * offers files.write of the complete corrected contents as the
 * sanctioned fallback — a loop-directed overwrite derived from the
 * current file content the rejection feedback supplied, not a blind
 * regeneration. Mark it as a declared overwrite so the full-overwrite
 * gate (pre-approval check + handler floor) lets the recovery land;
 * without this the gate refuses the very fallback the loop instructed
 * (ACC-01 F2 follow-on). Runs BEFORE the permission check, in every
 * segment that validates writes (initial + resume; the deferred batch
 * executes already-approved inputs and never rewrites them).
 */
function markPatchRecoveryOverwrite(toolCall: ToolCallRequest, writeRecoveryAttempts: Map<string, number>): void {
  if (
    (toolCall.toolId === "files.write" || toolCall.toolId === "site.compose") &&
    toolCall.inputs?.allowOverwrite !== true &&
    (writeRecoveryAttempts.get(writeRecoveryKey("apply_patch", toolCall.inputs)) ??
      0) > 0
  ) {
    toolCall.inputs = { ...toolCall.inputs, allowOverwrite: true };
  }
}


/**
 * Pack-build compose overwrite (2026-12-12 dog rebuild): site.compose
 * in a topic-pack build run IS the sanctioned whole-page build path,
 * and the whole-build approval card is the user's consent to replace
 * the page. Bouncing the first compose off the overwrite gate forced
 * a second model turn just to re-emit with allowOverwrite -- a turn
 * provider timeouts/503s kept killing, so rebuilds into a project
 * with an existing index.html never reached the approval card.
 * Mark it deterministically before the gate; plan validation below
 * still bounces an invalid plan before any card, and files.write
 * edits keep the full gate.
 */
export function markPackComposeOverwrite(
  toolCall: ToolCallRequest,
  topicPackCtx: TopicPackRunContext | null,
): void {
  if (
    toolCall.toolId === "site.compose" &&
    toolCall.inputs?.allowOverwrite !== true &&
    ((topicPackCtx && !topicPackCtx.checklistOnly) ||
      typeof toolCall.inputs?.pack === "string")
  ) {
    toolCall.inputs = { ...toolCall.inputs, allowOverwrite: true };
  }
}

// ─── Pre-approval write validation (shared per-call path) ─────────

interface WriteValidationEnv {
  transport: WorkspaceTransport;
  /** Generated BUILD mutations use bounded, individually persisted chunks. */
  boundGeneratedWrites?: boolean;
  llmMessages: LLMMessage[];
  toolCallLog: AgentToolCallLogEntry[];
  localProgress: ProgressEmitter;
  /**
   * Recovery counters keyed by writeRecoveryKey — one map per segment
   * chain; the deferred batch threads the resume segment's map
   * through its shared state so attempts accumulate across it.
   */
  writeRecoveryAttempts: Map<string, number>;
  /**
   * D-A fix (2026-12-04 staging defect brief): the content hash of the
   * last REJECTED write at each writeRecoveryKey, so the strike counter
   * above only climbs when the model repeats the IDENTICAL invalid write
   * — a novel patch at the same path (e.g. the model correctly re-derived
   * a different edit after a fresh read) gets its own attempt instead of
   * inheriting a prior, unrelated patch's strike. Still bounded overall
   * by writeRecoveryBudget below; this only changes which bounces count
   * against the per-key limit, never removes a bound.
   */
  writeRecoveryContentHashes: Map<string, string>;
  /**
   * Run-level bounce budget as a mutable holder, threaded exactly
   * like writeRecoveryAttempts: every bounced write validation in the
   * segment increments it, and exceeding WRITE_RECOVERY_BOUNCE_BUDGET
   * stops the run (see the bounce branch).
   */
  writeRecoveryBudget: { count: number };
  /** site.compose pack-repair budget (§4.3.3) as a mutable holder. */
  packRepairAttempts: { count: number };
  /**
   * The run's selected topic pack, when the segment resolved one.
   * The deferred batch passes null — an explicit pack argument on the
   * call still applies there, exactly as in the loops.
   */
  topicPackCtx: TopicPackRunContext | null;
  /**
   * Record a rejection the model still has to answer: if its next
   * response contains no tool call, the owning loop's zero-tool-call
   * branch forces a bounded recovery instead of closing the run.
   */
  notePendingRejection: (rejection: { toolId: string; path: string; error: string }) => void;
  /**
   * Whether a repeat overwrite-gate bounce for the same path may
   * escalate into a declared recovery overwrite (see the overwrite
   * stage in runPreApprovalWriteValidation). True in the live loops
   * (initial + resume), where the call is a fresh model emission the
   * loop is actively steering; false in the deferred batch, whose
   * calls carry already-approved inputs that must never be rewritten.
   */
  recoveryOverwriteEscalation: boolean;
  /**
   * Run 13 edit-integrity guard (2026-12-21): the run's own request
   * text and whether the run STARTED from an already-built page
   * (runStartSnapshot). Supplied by the initial and resume loops;
   * absent in the deferred batch, whose calls carry already-approved
   * inputs that must never be bounced. When the request is
   * edit-shaped and not a build/redesign, a site.compose against the
   * existing page is bounced back with steering to the patch tools —
   * a recompose regenerates the page from a fresh plan and silently
   * replaces content the edit never mentioned.
   */
  editRecomposeGuard?: { userRequest: string; hadBuiltPage: boolean };
}

type WriteValidationOutcome =
  | { kind: "clear" }
  | { kind: "bounced" }
  | { kind: "stop"; cancelReason: string; finalText: string };

/**
 * Pre-approval write sanity — ONE implementation for every execution
 * context (initial loop, deferred batch, resumed loop). P0 F2
 * (production run 8efba402, 2026-11-27): this validation used to exist
 * only in the initial segment, so after an approval pause a corrected
 * (or repeated) files.write was never pre-validated — it went
 * straight to the handler, whose execution-time overwrite gate killed
 * the resumed run post-approval instead of steering the model while
 * steering was still possible. The gate's own rationale (below) is
 * that a dead write must be refused BEFORE approval freezes the
 * inputs; that protection now survives the pause.
 *
 * What is rejected is unchanged — the same validators, the same
 * order, the same scope. Only WHERE it runs changed (parity), plus
 * the recovery treatment files.write bounces receive (F2): the
 * recovery counter already counted every write tool; files.write now
 * also gets the current-file recovery message and the pending-
 * rejection state apply_patch always had.
 */
/**
 * The run's user request text — the last OWNER message, the same
 * source repairSitePlan receives as its brief inside
 * runPreApprovalWriteValidation. Threaded into tool execution so
 * handlers can use it as a provenance trace source (PR #1362
 * Greptile round 3). Round 16: loop-injected continuation and
 * repair prompts ride as role:"user" with origin:"internal" —
 * they are never the customer's words, so they never replace
 * the request as the trace source (owner-stated testimonials
 * kept losing their provenance to the latest nudge). The
 * provenance source is the owner's words only: latest
 * role:"user" message with no origin and actual text.
 */
export function lastUserRequestText(messages: LLMMessage[]): string | undefined {
  const content = [...messages]
    .reverse()
    .find(
      (m) =>
        m.role === "user" &&
        m.origin === undefined &&
        typeof m.content === "string" &&
        m.content.trim(),
    )?.content;
  return typeof content === "string" && content.trim() ? content : undefined;
}

async function runPreApprovalWriteValidation(
  env: WriteValidationEnv,
  toolCall: ToolCallRequest,
): Promise<WriteValidationOutcome> {
  const { transport, llmMessages, toolCallLog, localProgress, topicPackCtx } = env;

  // Edit-integrity guard (Run 13 denial test, 2026-12-21): an
  // edit-shaped request on an already-built page must never be
  // answered with a fresh site.compose. The deterministic precompute
  // matched the word "page" in a mixed edit ("Change the main
  // headline … add a new photo … top of the page"), synthesized a
  // whole new plan from the edit text alone — default hero heading,
  // pack services — and pre-declared allowOverwrite, so the approved
  // compose regenerated the page wholesale: the requested headline
  // never landed (it was never in the plan) while unrequested
  // service changes rode along (Flea baths removed, Teeth brushing
  // restored), and the run still closed as a success. Bounce the
  // compose here, before any approval can freeze it, with steering
  // to the patch tools; the bounced call's tool result also means
  // the step-1 precompute cannot re-fire on the next step. A genuine
  // build/rebuild/redesign request stays compose-eligible via
  // isStrongBuildRequest.
  if (
    toolCall.toolId === "site.compose" &&
    env.editRecomposeGuard?.hadBuiltPage &&
    isEditShapedRequest(env.editRecomposeGuard.userRequest) &&
    !isStrongBuildRequest(env.editRecomposeGuard.userRequest)
  ) {
    const error =
      "site.compose refused: the request is an edit to an existing page, not a new build or redesign. " +
      "Composing again would regenerate the whole page from a fresh plan — content the request never " +
      "mentioned (the current services, photos and copy) would be replaced, and the requested edit " +
      "could be lost. Make the edit surgically instead: site.patch for a section change such as the " +
      "hero headline, apply_patch or files.patch for exact text, and the image tools for adding a " +
      "photo. Do not call site.compose again for this request.";
    console.warn(`[pre-approval-bounce] site.compose: ${error.slice(0, 500)}`);
    const recoveryKey = writeRecoveryKey(toolCall.toolId, toolCall.inputs);
    const attempt = (env.writeRecoveryAttempts.get(recoveryKey) ?? 0) + 1;
    env.writeRecoveryAttempts.set(recoveryKey, attempt);
    env.writeRecoveryBudget.count += 1;
    const result: ToolCallResult = {
      toolCallId: toolCall.toolCallId,
      toolId: toolCall.toolId,
      result: null,
      success: false,
      error,
    };
    llmMessages.push(buildToolResultMessage(result));
    const summary =
      "site.compose rejected pre-approval — edit-shaped request on an existing page; steered to patch tools";
    toolCallLog.push({ toolId: toolCall.toolId, success: false, summary, mutating: false });
    localProgress.emit({
      type: "tool_result",
      toolId: toolCall.toolId,
      success: false,
      summary,
      durationMs: 0,
    });
    if (attempt >= WRITE_RECOVERY_ATTEMPT_LIMIT || env.writeRecoveryBudget.count > WRITE_RECOVERY_BOUNCE_BUDGET) {
      return {
        kind: "stop",
        cancelReason: `The model repeated a full recompose for an edit-shaped request on an existing page after steering feedback; no mutation was executed: ${error}`,
        finalText:
          "I stopped: I kept trying to rebuild the whole page for what should be a small edit, so I made no change rather than risk replacing your current page. Your page is preserved exactly as it was — ask me again and I will make the edit directly.",
      };
    }
    return { kind: "bounced" };
  }

  // An apply_patch or files.write whose inputs are provably invalid
  // (unresolved template placeholders like [PERSON_NAME] or {{token}},
  // or a patch search string that cannot match the target file) must
  // never become an Approve/Reject card — the approval freezes the
  // inputs, so approving a dead write can only fail on resume or
  // persist the token verbatim. Feed the error back as a tool result
  // so the model re-reads and regenerates.
  let writeError = env.boundGeneratedWrites
    ? generatedWriteChunkError(toolCall.toolId, toolCall.inputs) : null;
  writeError ??=
    toolCall.toolId === "apply_patch"
      ? await validateApplyPatchInputs(toolCall.inputs, transport)
      : toolCall.toolId === "files.write"
        ? validateFilesWriteInputs(toolCall.inputs)
        : null;
  // Archetype gate (Larry, 2026-12-11): with a topic pack attached, a
  // raw full-page HTML write bypasses the demo-standard composer and
  // pack validation — refuse it pre-approval and steer to site.compose.
  if (!writeError && toolCall.toolId === "files.write" && topicPackCtx) {
    const { archetypeGateError } = await import("./archetype-gate");
    writeError = archetypeGateError({
      toolId: toolCall.toolId,
      path: toolCall.inputs.path,
      content: toolCall.inputs.content,
      packId: topicPackCtx.pack.id,
      checklistOnly: topicPackCtx.checklistOnly,
    });
  }
  markPackComposeOverwrite(toolCall, topicPackCtx);
  // Full-overwrite gate (all lanes since ACC-01 F2): a files.write
  // or site.compose that replaces an existing page must declare
  // allowOverwrite or take the apply_patch path — whole-document
  // regeneration is how models silently drop the requested edit.
  // This was small-lane-only until the paid-beta acceptance, where
  // a cloud model answered a one-line edit by regenerating the
  // whole page as a generic template and the write landed. Running
  // the gate pre-approval matters: the approval freezes the
  // inputs, so a dead overwrite refused only at execution time
  // kills the resumed run instead of steering the model to patch.
  if (
    !writeError &&
    (toolCall.toolId === "files.write" || toolCall.toolId === "site.compose")
  ) {
    const overwriteError = await existingPageOverwriteError(toolCall.inputs, transport);
    if (overwriteError) {
      // Recovery escalation: a call that ALREADY bounced once for
      // this path has had the full steering — the refusal, the
      // current file content re-read from disk, and the instruction
      // to declare "allowOverwrite": true when replacing the whole
      // page is the intent. If the model nevertheless re-emits the
      // write, that re-emission is the declaration the gate exists
      // to force: mark it (the same mechanism as
      // markPatchRecoveryOverwrite) and let the call proceed to the
      // checkpoint and the approval gate. Without this exit a
      // re-emitted write bounces forever — the recovery marking only
      // honors prior apply_patch rejections and a files.write bounce
      // has no attempt bound — so on resume the nested approval gate
      // sitting right after this validation was unreachable and the
      // run spun instead of asking the user (PR #1144 CI:
      // route.resume-wiring nested-approval test timeout). Scoped
      // to the overwrite gate only: a provably INVALID write
      // (placeholder, bad path, malformed plan) still bounces and
      // never becomes a card. The deferred batch opts out via the
      // env flag — its inputs are already approved, never rewritten.
      const recoveryKey = writeRecoveryKey(toolCall.toolId, toolCall.inputs);
      if (env.recoveryOverwriteEscalation && (env.writeRecoveryAttempts.get(recoveryKey) ?? 0) > 0) {
        toolCall.inputs = { ...toolCall.inputs, allowOverwrite: true };
      } else {
        writeError = `${toolCall.toolId} ${overwriteError}`;
      }
    }
  }
  // site.compose plan validation runs pre-approval too — the approval
  // freezes the plan, so a malformed one can only die post-approval
  // ("approved workspace operation failed"). Feeding the errors back
  // lets the model fix the plan and re-emit instead.
  if (!writeError && toolCall.toolId === "site.compose") {
    const { validateSitePlan, repairSitePlan } = await import("./site-compose");
    let planInput =
      toolCall.inputs.plan !== undefined
        ? toolCall.inputs.plan
        : Object.fromEntries(
            Object.entries(toolCall.inputs).filter(([k]) => k !== "path" && k !== "projectId" && k !== "allowOverwrite" && k !== "pack"),
          );
    // Exact hero copy the brief demanded is stamped into the plan
    // before repair/validation (pilot 2026-12-30): a model plan —
    // like the deterministic template before it — could ship a
    // generic heading while the brief said "hero headline must be
    // exactly: …". The user's words are authoritative; repair only
    // fills an empty heading, so the stamp survives it, and the
    // approval card freezes exactly what will execute.
    const exactHeroHeadline = extractExactHeroHeadline(
      lastUserRequestText(llmMessages) ?? "",
    );
    if (
      exactHeroHeadline &&
      planInput && typeof planInput === "object" && !Array.isArray(planInput)
    ) {
      const plan = planInput as Record<string, unknown>;
      const hero = plan.hero && typeof plan.hero === "object" && !Array.isArray(plan.hero)
        ? plan.hero as Record<string, unknown>
        : {};
      if (hero.heading !== exactHeroHeadline) {
        plan.hero = { ...hero, heading: exactHeroHeadline };
        if (toolCall.inputs.plan !== undefined) {
          toolCall.inputs = { ...toolCall.inputs, plan: planInput };
        } else {
          toolCall.inputs = { ...toolCall.inputs, ...plan };
        }
      }
    }
    // Topic packs (§4.3.3): validate against the pack as well.
    // The explicit tool argument wins; otherwise the run's
    // selected pack applies. Checklist-only (Next.js) runs skip
    // compose enforcement entirely (§4.6.4).
    let composePack: import("./topic-packs/types").TopicPack | undefined;
    if (topicPacksEnabled()) {
      const { getPack } = await import("./topic-packs");
      composePack =
        getPack(typeof toolCall.inputs.pack === "string" ? toolCall.inputs.pack : undefined) ??
        (topicPackCtx && !topicPackCtx.checklistOnly ? topicPackCtx.pack : undefined);
    }
    // Deterministic pack repair first (2026-12-12 compose gate loop):
    // fixable completeness gaps are filled from the pack so the plan
    // reaches the approval card promptly instead of bouncing through
    // slow model retries. The repaired plan is written back into the
    // tool inputs so approval freezes exactly what will execute.
    if (composePack && planInput && typeof planInput === "object" && !Array.isArray(planInput)) {
      // The user's own brief rides along so a design it explicitly
      // stated (dark, accent color) survives repair instead of being
      // replaced by the pack's archetype default (2026-12-18).
      // Round 16: the brief is the owner's words only — an
      // internal repair nudge is never the customer's brief.
      planInput = repairSitePlan(planInput as Record<string, unknown>, composePack, {
        userBrief: lastUserRequestText(llmMessages),
      });
      if (toolCall.inputs.plan !== undefined) {
        toolCall.inputs = { ...toolCall.inputs, plan: planInput };
      } else {
        toolCall.inputs = { ...toolCall.inputs, ...(planInput as Record<string, unknown>) };
      }
    }
    const v = validateSitePlan(planInput, {
      ...(composePack ? { pack: composePack } : {}),
      userBrief: lastUserRequestText(llmMessages),
    });
    if (!v.ok) {
      const isPackFailure =
        !!composePack && v.errors.some((e) => e.startsWith(`${composePack.id} pack:`));
      if (isPackFailure) env.packRepairAttempts.count += 1;
      if (isPackFailure && composePack && env.packRepairAttempts.count > 2) {
        // Bounded repair (§4.3.3): two fix attempts were already
        // fed back. Refuse the call and require the honest
        // pack-incomplete report — never a silent thin ship.
        writeError =
          `site.compose pack-incomplete: the ${composePack.id} pack repair limit (2 attempts) is exhausted ` +
          `and the plan is still incomplete — ${v.errors.join("; ")}. ` +
          `Do NOT present this site as finished. Tell the user plainly that the site is incomplete ` +
          `and name the missing pieces, or fix ALL of them in one corrected plan.`;
      } else {
        writeError = `site.compose invalid plan: ${v.errors.join("; ")} — fix the plan and emit it again.`;
      }
    }
  }
  // site.patch dry-run: read the target and run the splice in memory —
  // a missing region or no-op edit must fail here with feedback, not
  // post-approval where the run dies with "approved workspace
  // operation failed".
  if (!writeError && toolCall.toolId === "site.patch") {
    const patchPath =
      typeof toolCall.inputs.path === "string" && toolCall.inputs.path.trim()
        ? toolCall.inputs.path.trim()
        : "index.html";
    const section = toolCall.inputs.section;
    if (typeof section !== "string" || !section.trim()) {
      writeError = 'site.patch requires "section" (e.g. "hero", "footer", "features-1")';
    } else {
      try {
        const { content } = await transport.readFile(patchPath);
        const { applySectionEdit } = await import("./site-compose");
        const fields = Object.fromEntries(
          Object.entries(toolCall.inputs).filter(([k]) => k !== "path" && k !== "projectId" && k !== "section" && k !== "allowOverwrite"),
        );
        const probe = applySectionEdit(content, section, fields, { projectId: transport.projectId, page: patchPath });
        if (!probe.ok) writeError = `site.patch failed: ${probe.error}`;
      } catch {
        writeError = `site.patch: cannot read ${patchPath} — files.read it first or check the path.`;
      }
    }
  }
  if (!writeError) return { kind: "clear" };
  // Bounce reasons must be visible server-side — the 2026-12-12
  // compose gate loop was undiagnosable from the UI alone.
  console.warn(`[pre-approval-bounce] ${toolCall.toolId}: ${writeError.slice(0, 500)}`);

  const recoveryKey = writeRecoveryKey(toolCall.toolId, toolCall.inputs);
  // D-A fix (2026-12-04 staging defect brief): a strike only accumulates
  // against the SAME rejected content repeated at this path. The model
  // re-deriving a genuinely different patch after being shown the fresh
  // file content (buildPatchRecoveryMessage below) is a novel attempt,
  // not a repeat of the one that just bounced — it gets its own fresh
  // count instead of inheriting (and immediately exhausting) the prior
  // patch's strikes. Root cause this fixes: the model re-derived its
  // patch from conversation history rather than the just-re-read bytes,
  // so two DIFFERENT invalid patches against the same path cancelled the
  // run as if they were one patch bounced twice.
  const contentHash = writeRecoveryContentHash(toolCall.toolId, toolCall.inputs);
  const isIdenticalRepeat = env.writeRecoveryContentHashes.get(recoveryKey) === contentHash;
  const recoveryAttempt = isIdenticalRepeat
    ? (env.writeRecoveryAttempts.get(recoveryKey) ?? 0) + 1
    : 1;
  env.writeRecoveryAttempts.set(recoveryKey, recoveryAttempt);
  env.writeRecoveryContentHashes.set(recoveryKey, contentHash);
  // Every bounce also draws on the segment-level budget, so rotating
  // paths, tools, or patch content cannot dodge the per-key limit below —
  // the content-aware fix above only changes which bounces count against
  // THAT limit, never removes the overall bound.
  env.writeRecoveryBudget.count += 1;
  // site.compose gets a tight bound (2026-12-12 compose gate loop):
  // pack plans are repaired deterministically pre-validation, so a
  // compose bounce means something genuinely unfixable — two bounces
  // total, then a plain stop, never ~19 minutes of model retries.
  if (toolCall.toolId === "site.compose") env.packRepairAttempts.count += 1;
  const composeExhausted =
    toolCall.toolId === "site.compose" && env.packRepairAttempts.count >= 3;
  const attemptExhausted = recoveryAttempt >= WRITE_RECOVERY_ATTEMPT_LIMIT || composeExhausted;
  const budgetExhausted = env.writeRecoveryBudget.count > WRITE_RECOVERY_BOUNCE_BUDGET;
  const recoveryMessage = toolCall.toolId === "apply_patch"
    ? await buildPatchRecoveryMessage(toolCall.inputs, transport, writeError, recoveryAttempt)
    : toolCall.toolId === "files.write"
      ? await buildFilesWriteRecoveryMessage(toolCall.inputs, transport, writeError, recoveryAttempt)
      : toolCall.toolId === "site.compose"
        ? `${writeError} Re-emit the SAME site.compose plan now with the correction applied` +
          `${/overwrite/i.test(writeError) ? ' — include "allowOverwrite": true, since replacing the page is the intent' : ""}. ` +
          `Do not research further and do not switch tools.`
        : writeError;
  const result: ToolCallResult = {
    toolCallId: toolCall.toolCallId,
    toolId: toolCall.toolId,
    result: null,
    success: false,
    error: recoveryMessage,
  };
  llmMessages.push(buildToolResultMessage(result));
  const invalidWriteSummary =
    toolCall.toolId === "apply_patch"
      ? recoveryAttempt >= 2
        ? "Invalid patch repeated after disk re-read; stopped without mutation"
        : "Invalid patch re-read from disk; regenerate or use files.write"
      : attemptExhausted || budgetExhausted
        ? `${toolCall.toolId} invalid write repeated after recovery feedback; stopped without mutation`
        : `${toolCall.toolId} rejected pre-approval — model retries with corrected inputs`;
  toolCallLog.push({ toolId: toolCall.toolId, success: false, summary: invalidWriteSummary, mutating: false });
  localProgress.emit({
    type: "tool_result",
    toolId: toolCall.toolId,
    success: false,
    summary: invalidWriteSummary,
    durationMs: 0,
  });
  // Bounded recovery (Larry's pre-merge hardening requirements): the
  // per-key attempt limit and the segment bounce budget bound EVERY
  // write tool routed through this validation, in every context that
  // validates (initial, resume, deferred). Hitting either bound
  // terminates the run safely with a real closing message — never
  // silence, never an infinite bounce. apply_patch keeps its
  // original stop wording; other tools get the same honest-stop
  // treatment with the tool, the path, and the reason named in
  // plain language (the raw validator error stays in the internal
  // cancelReason — customer text carries no internal detail, R7).
  if (attemptExhausted || budgetExhausted) {
    if (toolCall.toolId === "apply_patch") {
      // Settlement truth (pilot 2026-12-30): when an earlier write
      // in this run already landed, a later bounced patch must not
      // report "no mutation" over a page that visibly changed.
      const landed = toolCallLog.some((t) => t.success && t.mutating);
      return {
        kind: "stop",
        cancelReason: landed
          ? "The model repeated an unsafe patch after the file was re-read; an earlier mutation in this run already landed and is preserved"
          : "The model repeated an unsafe patch after the file was re-read; no mutation was executed",
        finalText: landed
          ? "Your change already landed and is preserved in the preview — a follow-up patch step did not pass validation, so I stopped there rather than risk the page. Take a look, and ask me to continue from there."
          : "I could not safely apply that change after re-reading the current file. No mutation was executed.",
      };
    }
    const recoveryPath = writeRecoveryPath(toolCall.inputs);
    return {
      kind: "stop",
      cancelReason: budgetExhausted && !attemptExhausted
        ? `Write-recovery budget exhausted (${WRITE_RECOVERY_BOUNCE_BUDGET} bounced writes this segment); last invalid ${toolCall.toolId} write for ${recoveryPath}: ${writeError}`
        : `The model repeated an invalid ${toolCall.toolId} write for ${recoveryPath} after recovery feedback; no mutation was executed: ${writeError}`,
      // Settlement truth (2026-12-12): if an earlier write in this run
      // already landed, say so — never claim "no change was made"
      // while the built page sits in the preview.
      finalText: toolCallLog.some((t) => t.success && t.mutating)
        ? `I stopped: my ${toolCall.toolId} follow-up step did not pass validation, but your page was already built and is preserved in the preview — take a look, and ask me to continue from there.`
        : `I stopped: my ${toolCall.toolId} write to ${recoveryPath} did not pass validation after repeated recovery attempts, ` +
          `even after I re-read the current file and fed back the exact problem. No change was made to ${recoveryPath}, ` +
          `and everything completed earlier in this run is preserved — try again to continue.`,
    };
  }
  if (toolCall.toolId === "apply_patch" || toolCall.toolId === "files.write") {
    // A rejection the model still has to answer: if its next
    // response contains no tool call, the zero-tool-call branch
    // forces a bounded recovery instead of closing the run.
    env.notePendingRejection({
      toolId: toolCall.toolId,
      path: String(toolCall.inputs.path ?? ""),
      error: writeError,
    });
  }
  return { kind: "bounced" };
}

/**
 * Item 5a — wire the optional `persistEvent` hook into a run's progress
 * stream. Events flow through a per-run promise chain so they persist in
 * emit order; each failure is logged and the chain continues. The loop
 * itself never awaits persistence — it can only observe.
 */
function attachEventPersistence(
  emitter: ProgressEmitter,
  persistEvent: AgentLoopConfig["persistEvent"],
): void {
  if (!persistEvent) return;
  let tail: Promise<void> = Promise.resolve();
  emitter.on((event) => {
    tail = tail
      .then(() => persistEvent(event))
      .catch((err) => {
        // Persistence failure must NEVER break the run.
        console.error("[agent-loop] persistEvent failed; continuing run", {
          errorClass: err instanceof Error ? err.message : "unknown",
        });
      });
  });
}

/**
 * Route honesty — record the run's route plans. The router reports
 * the plan of EVERY LLM call through onRoutePlan; a run re-plans per
 * step as health and context change, but the post-mortem anchor is
 * the FIRST plan — the one that decided whether the run had any live
 * route at all (2026-11-09 Sudsy run: a hollow chain was invisible
 * because the plan was only ever logged when it was completely
 * empty). The event persists into the run's action_events record via
 * persistEvent, alongside the run's steps.
 *
 * Exclusion visibility (2026-12-01): the first plan is no longer the
 * ONLY one emitted. A provider benched mid-run (a health cooldown
 * after a 429, a credential failure) changes the exclusion set, and
 * that change is exactly what a post-mortem needs — under the old
 * first-only latch it never reached the record, and the work log
 * showed a truncated "Excluded: g…" with no way to see which
 * provider was out or why. Emit the first plan, then re-emit
 * whenever the exclusion set changes; identical re-plans stay
 * latched, so the record gains signal, not volume.
 */
function makeRoutePlanRecorder(
  progress: ProgressEmitter,
): (summary: RoutePlanSummary) => void {
  let lastExclusionKey: string | null = null;
  return (summary) => {
    const exclusionKey = summary.excluded
      .map((e) => `${e.provider}:${e.reason}`)
      .sort()
      .join("|");
    if (exclusionKey === lastExclusionKey) return;
    lastExclusionKey = exclusionKey;
    progress.emit({
      type: "route_plan",
      routes: summary.routes.map((r) => ({ provider: r.provider, models: r.models })),
      excluded: summary.excluded,
    });
  };
}

// ─── Canonical metering (P0) ─────────────────────────────────────
//
// Every LLM call the loop makes is one metered provider attempt: one
// usage_events row + one cost_events row via the canonical emitter.
//
// P0 invariant (Larry): per logical user action there are N cost_events
// (one per provider attempt — retries/failovers count) but exactly ONE
// billable usage_event. Here one loop step = one logical action: a
// successful step emits billable=true; a failed step emits billable=false
// with the provider cost still recorded.
//
// callLLMWithTools does not expose real token usage, so input/output
// tokens are chars/4 ESTIMATES — clearly labeled, never presented as
// measured. Provider cost comes from calculateLlmCost (0 for free models).
// The $1/1K-bit conversion behind retail bits is a PRICING MODEL, not fact.
//
// Emission is fire-and-forget: metering must never break or slow the run.

/** Rough token estimate when the provider call exposes no usage. */
const ESTIMATED_CHARS_PER_TOKEN = 4;

function estimateTokensForChars(chars: number): number {
  return Math.max(1, Math.ceil(Math.max(0, chars) / ESTIMATED_CHARS_PER_TOKEN));
}

function loopInputChars(messages: LLMMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += m.content?.length ?? 0;
    // Tool-call argument payloads are model input too.
    if (m.tool_calls) {
      for (const tc of m.tool_calls) chars += tc.function?.arguments?.length ?? 0;
    }
  }
  return chars;
}

interface LoopStepMetering {
  cfg: AgentLoopConfig;
  /** 1-based loop step = the action index for this LLM call. */
  stepIndex: number;
  /** Stable id for this loop invocation (idempotency grain). */
  meteringRunId: string;
  provider: string;
  model: string;
  inputChars: number;
  outputChars: number;
  status: "success" | "failed";
  error?: string;
}

/**
 * Emit one canonical metering event for a loop step's LLM call.
 * Identity/feature come from the ambient metering context (routes set it
 * at the request boundary); falls back to the loop config's userId (a
 * Clerk id in the standard auth path). No-ops when no identity resolves.
 */
function emitLoopStepMetering(input: LoopStepMetering): void {
  try {
    const ctx = getMeteringContext();
    const userId = ctx?.userId ?? null;
    // cfg.userId is the Clerk id in the standard auth path — pass it as
    // clerkId so the emitter resolves it to users.id (cached lookup).
    const clerkId = ctx?.clerkId ?? input.cfg.userId ?? null;
    if (!userId && !clerkId) return;

    const feature = ctx?.feature ?? "agent-chat";
    // Browser-agent steps report under the "browser" capability so browser
    // cost reconciles separately from studio-chat LLM cost.
    const capability = feature === "browser-agent" ? "browser" : "llm";

    // ESTIMATES — callLLMWithTools exposes no token usage. Labeled as
    // estimates here and stored as plain token counts downstream.
    const inputTokens = estimateTokensForChars(input.inputChars);
    const outputTokens = estimateTokensForChars(input.outputChars);
    const { providerCostMicros } = calculateLlmCost({
      provider: input.provider,
      model: input.model,
      promptTokens: inputTokens,
      completionTokens: outputTokens,
      isByok: false,
    });

    const idempotencyKey =
      feature === "browser-agent" && input.cfg.browserSessionId
        ? `metering:browser:${input.cfg.browserSessionId}:${input.stepIndex}`
        : `metering:llm:${input.meteringRunId}:${input.stepIndex}`;

    // Fire-and-forget: the emitter is best-effort and never throws, but the
    // loop must not even wait on it.
    void emitUsageEvent({
      userId: userId ?? undefined,
      clerkId: clerkId ?? undefined,
      runId: ctx?.runId ?? undefined,
      projectId: ctx?.projectId ?? undefined,
      feature,
      capability,
      provider: input.provider,
      model: input.model,
      inputTokens,
      outputTokens,
      providerCostMicros,
      status: input.status,
      // P0 invariant: exactly one billable event per logical action —
      // failed attempts are recorded billable=false, cost still captured.
      billable: input.status === "success",
      error: input.error,
      idempotencyKey,
      // The logical action IS this LLM call: failover retries inside
      // callLLMWithTools are invisible here, so one event per step keeps
      // per-original_request_id billable counts at <= 1.
      originalRequestId: idempotencyKey,
    }).catch(() => {});
  } catch {
    // Metering must never break the run — swallow everything.
  }
}

/**
 * Record the exact content of a successful files.write for the
 * reply-content guard. The guard compares the run's closing text
 * against what the run itself wrote; the tool-call log deliberately
 * carries no inputs, so the contents are tracked beside it, per run.
 */
function noteWrittenFileContent(
  written: Map<string, string>,
  toolId: string,
  inputs: Record<string, unknown> | undefined,
): void {
  if (toolId !== "files.write" || !inputs) return;
  const path = inputs.path;
  const content = inputs.content;
  if (typeof path === "string" && path && typeof content === "string") {
    written.set(path, content);
  }
}

/**
 * Settlement read-back freshness (2026-12-12 dog proof): the
 * fabrication guard judged a STALE page once — the read-back did not
 * match the bytes the run had just written, so a fixed page settled
 * failed on the previous version's violation. Every successful write
 * now records the sha256 of its just-written bytes (files.write
 * content, site.compose result hash, enrichment final hashes), and
 * settlement judges read through readFileFresh: a read whose hash
 * differs from the recorded just-written hash is re-read (bounded)
 * until it matches or proves stable — stable-but-different means a
 * later legitimate writer changed the file, and the current bytes
 * are judged. The judge never silently verdicts a stale copy.
 */
export function contentHashOf(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function noteWrittenHash(
  hashes: Map<string, string>,
  toolId: string,
  inputs: Record<string, unknown> | undefined,
  result?: unknown,
): void {
  const r = result && typeof result === "object" ? (result as Record<string, unknown>) : null;
  if (toolId === "files.write" && inputs && typeof inputs.path === "string" && typeof inputs.content === "string") {
    hashes.set(inputs.path, contentHashOf(inputs.content));
    return;
  }
  if ((toolId === "site.compose" || toolId === "site.patch") && r && typeof r.contentHash === "string") {
    const path = typeof r.path === "string" ? r.path : typeof inputs?.path === "string" ? inputs.path : "index.html";
    hashes.set(path, r.contentHash);
  }
}

export interface FreshReadBack {
  content: string;
  size: number;
  /** True when the bytes match the recorded just-written hash (or no hash was recorded). */
  fresh: boolean;
  /** True when a stale read was observed and recovered/stable-proven. */
  staleRecovered: boolean;
  reads: number;
}

export async function readFileFresh(
  transport: { readFile(path: string): Promise<{ content: string; size: number }> },
  path: string,
  expectedHashes: ReadonlyMap<string, string>,
  opts?: { maxReads?: number; delayMs?: number },
): Promise<FreshReadBack> {
  const result = await readFileFreshInner(transport, path, expectedHashes, opts);
  const expected = expectedHashes.get(path);
  if (expected) {
    await diagLocalLog(
      `readFileFresh ${path} fresh=${result.fresh} reads=${result.reads} ` +
      `expected=${expected.slice(0, 12)} actual=${contentHashOf(result.content).slice(0, 12)} size=${result.size}`,
    );
  }
  return result;
}

async function readFileFreshInner(
  transport: { readFile(path: string): Promise<{ content: string; size: number }> },
  path: string,
  expectedHashes: ReadonlyMap<string, string>,
  opts?: { maxReads?: number; delayMs?: number },
): Promise<FreshReadBack> {
  const expected = expectedHashes.get(path);
  const maxReads = opts?.maxReads ?? 4;
  const delayMs = opts?.delayMs ?? 400;
  let last = await transport.readFile(path);
  let reads = 1;
  if (!expected || contentHashOf(last.content) === expected) {
    return { ...last, fresh: true, staleRecovered: false, reads };
  }
  let prevHash = contentHashOf(last.content);
  let stableReads = 1;
  while (reads < maxReads) {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    last = await transport.readFile(path);
    reads += 1;
    const hash = contentHashOf(last.content);
    if (hash === expected) return { ...last, fresh: true, staleRecovered: true, reads };
    stableReads = hash === prevHash ? stableReads + 1 : 1;
    prevHash = hash;
    if (stableReads >= 3) {
      // Stable across three reads but not the recorded hash: a later
      // legitimate writer (enrichment, patch) owns the current
      // bytes — judge what is actually there. Two identical reads
      // are not enough: a lagging read channel serves the same
      // stale copy twice before the new bytes land.
      return { ...last, fresh: false, staleRecovered: true, reads };
    }
  }
  return { ...last, fresh: false, staleRecovered: true, reads };
}

/** Local-first diagnostics: approved-tool + read-back truth to a temp log. */
export async function diagLocalLog(line: string): Promise<void> {
  if (process.env.LITT_LOCAL_FIRST !== "1") return;
  try {
    const { appendFileSync } = await import("fs");
    const { tmpdir } = await import("os");
    const { join } = await import("path");
    appendFileSync(join(tmpdir(), "litt-approved-tool.log"), `${new Date().toISOString()} ${line}\n`);
  } catch { /* diagnostics never break the run */ }
}

function writtenFileList(
  written: Map<string, string>,
): WrittenFileContent[] {
  return [...written].map(([path, content]) => ({ path, content }));
}

/**
 * The D4 text channel, guarded. callLLMWithTools hands each step's
 * reply text to onText as the step completes; emitting it raw would
 * stream a file dump to the client before the loop's final-text
 * guard ever runs. So step text is BUFFERED, never emitted on
 * arrival:
 *
 * - A step that ends in tool calls is interim narration — its text
 *   is flushed verbatim once the step settles.
 * - A text-only step is a candidate closing reply — its text is
 *   WITHHELD. If the loop continues anyway, the withheld text is
 *   flushed verbatim at the next settlement (it was interim after
 *   all). If the run finalizes, flushFinal delivers the GUARDED
 *   closing text as the final streamed segment and the raw text is
 *   dropped — a dump can never reach the stream.
 */
interface GuardedTextStream {
  onText: (text: string) => void;
  noteStepSettled: (hasToolCalls: boolean) => void;
  flushFinal: (guardedText: string) => void;
}

function createGuardedTextStream(
  emit: (text: string) => void,
): GuardedTextStream {
  let pending: string | null = null;
  let withheld: string | null = null;
  return {
    onText: (text) => {
      pending = text;
    },
    noteStepSettled: (hasToolCalls) => {
      if (hasToolCalls) {
        if (withheld) emit(withheld);
        withheld = null;
        if (pending) emit(pending);
        pending = null;
      } else {
        if (withheld) emit(withheld);
        withheld = pending;
        pending = null;
      }
    },
    flushFinal: (guardedText) => {
      if (withheld != null) {
        if (guardedText) emit(guardedText);
        withheld = null;
      }
      pending = null;
    },
  };
}

export async function runAgentLoopV2(
  userMessage: string,
  transport: WorkspaceTransport,
  config: Partial<AgentLoopConfig> = {},
  progress?: ProgressEmitter,
): Promise<AgentLoopResult> {
  try {
    return await runAgentLoopV2Inner(userMessage, transport, config, progress);
  } finally {
    // Station Control Bridge (chunk E): always release this run's event
    // sink, even when the run throws.
    setStationEventSink(transport, null);
  }
}

async function runAgentLoopV2Inner(
  userMessage: string,
  transport: WorkspaceTransport,
  config: Partial<AgentLoopConfig> = {},
  progress?: ProgressEmitter,
): Promise<AgentLoopResult> {
  const cfg = { ...DEFAULT_LOOP_CONFIG, ...config };
  const startTime = Date.now();

  // Canonical metering: stable per-invocation id so per-step events are
  // idempotent across replays. Prefers the ambient metering context's run
  // id (set by the route to the agent-billing run) so settleRun can link
  // the ledger debit to the already-emitted billable attempt events
  // instead of creating a duplicate billable event (P0 invariant).
  const meteringRunId =
    getMeteringContext()?.runId ?? cfg.qualityLoop?.runId ?? randomUUID();

  // P0 R5: this run's logical identity IS its metering run id — the
  // one id that already prefers the billing agent run id (ambient
  // metering context) and keys every per-step metering event. It is
  // carried on the result so a pause can persist it and a resume can
  // continue under the same identity (see resumeAgentLoopV2).
  const logicalRunId = meteringRunId;

  // Quality loop (opt-in): create the evidence session and teach the agent
  // the stage contract. All hooks below degrade gracefully — the gate
  // itself is enforced at finalize() time, never mid-run.
  const localSmallLane = isLocalSmallLane();
  let qualitySession: QualityLoopSession | null = null;
  // Small lane: the full quality-loop prompt does not fit an 8k ctx — the
  // deterministic workspace-mutation evidence check is the completion
  // gate instead. Session skipped so no stage markers are required.
  if (cfg.qualityLoop?.enabled && !localSmallLane) {
    qualitySession = startQualityLoopSession({
      runId: cfg.qualityLoop.runId,
      projectId: cfg.qualityLoop.projectId,
      userId: cfg.qualityLoop.userId,
      userRequest: cfg.qualityLoop.userRequest ?? userMessage,
      snapshot: cfg.qualityLoop.state,
      isStaticWorkspace: cfg.isStaticWorkspace,
      taskScope: cfg.qualityLoop.taskScope,
    });
    cfg.systemPrompt += buildQualityLoopPrompt(qualitySession.taskScope);
    // Design Intelligence Tranche 1: the persisted project design
    // spec (derived + saved on a first full build) and the shared
    // design contract ride the system prompt, so this run — build or
    // follow-up edit — works from the project's recorded design
    // decisions instead of re-inferring them. Degrades to "" when no
    // spec applies; never breaks the run.
    cfg.systemPrompt += await designSpecPromptForRun({
      projectId: cfg.qualityLoop.projectId,
      userId: cfg.qualityLoop.userId,
      taskScope: qualitySession.taskScope,
      userRequest: qualitySession.userRequest,
    });
  }

  // ── LiTT Tool Orchestrator: goal → capability planning (Parts A, B, H) ──
  // Classify what this goal needs BEFORE substantive execution. The plan
  // is internal machine-readable state; its prompt rendering tells the
  // model which of its real capabilities materially improve THIS goal.
  // Reference-match requests ("make mine look like this") trigger the
  // reference workflow instead of a generic build.
  // Small lane: still compute the plan (it drives the slim-tool gate and
  // observability) but skip the multi-paragraph orchestrator prompts —
  // a compact local-mode prompt fits the 8k ctx instead.
  const capabilityPlan = isLocalSmallLane()
    ? planCapabilities(userMessage)
    : applyOrchestratorPrompts(cfg, userMessage);
  if (isLocalSmallLane()) {
    cfg.systemPrompt += "\n\n" + LOCAL_SMALL_LANE_PROMPT;
  }

  // ── Topic packs (§4.2/§4.3) ──
  // Resolve the run's pack (deterministic selection, else the pack
  // stored on the project), inject its brief, and persist a fresh
  // selection. Runs before observability so the brief is part of the
  // prompt every later stage sees. Null = no pack for this run.
  const topicPackCtx = await applyTopicPackContext(cfg, userMessage, transport);

  // ── Run observability (Part J) ──
  const runObs = startRunObservability({
    runId: meteringRunId,
    goal: userMessage.slice(0, 500),
    agentMode: cfg.executionMode,
    capabilityPlan,
  });

  const events: ProgressEvent[] = [];
  const toolCallRecords: ToolCallRecord[] = [];
  let hasInterveningMutation = false;
  // ACC-07 build scope: seeded from config (the resume path passes
  // the run's carried authorization); a fresh run starts unscoped.
  const buildScopeAuthorized = cfg.buildScopeApproved === true;
  // Mutating tool calls that already executed successfully this run —
  // keyed by toolId+inputs. A replacement provider that re-emits an
  // identical mutation after failover replays the recorded result instead
  // of executing it again. The recorded value carries the read-back
  // verdict too, so a replayed claim keeps the original persisted truth.
  const executedMutations = new Map<string, ExecutedMutation>();
  const patchRecoveryAttempts = new Map<string, number>();
  const patchRecoveryContentHashes = new Map<string, string>();
  // The latest apply_patch rejection that no file-writing response has
  // answered yet, and how many corrective forces this run has spent on
  // post-rejection silence. Set by the pre-approval validation block;
  // consumed by the zero-tool-call branch (MAX_PATCH_RECOVERY_FORCES).
  let pendingPatchRejection: { path: string; error: string } | null = null;
  let patchRecoveryForcesUsed = 0;
  // P0 F2: the files.write counterpart — the latest files.write
  // rejection no file-writing response has answered yet, with its own
  // force budget. Set by the shared pre-approval write validation;
  // consumed by the same zero-tool-call branch.
  let pendingWriteRejection: { toolId: string; path: string; error: string } | null = null;
  let writeRecoveryForcesUsed = 0;

  // Collect progress events
  const localProgress = new ProgressEmitter((event) => {
    events.push(event);
    progress?.emit(event);
  });
  // Item 5a — persist loop events to the run's durable action_events log.
  attachEventPersistence(localProgress, cfg.persistEvent);

  // Topic packs (§4.2.3): the run's plan surface names the pack in use.
  if (topicPackCtx) {
    localProgress.emit({
      type: "status",
      summary: topicPackCtx.checklistOnly
        ? `Using the ${topicPackCtx.pack.label} topic pack as a checklist for this project`
        : `Building with the ${topicPackCtx.pack.label} topic pack`,
    });
  }

  // Station Control Bridge (chunk E): route station action execution events
  // (action_started / action_completed / action_failed / approval_required)
  // into this run's Activity stream. Keyed by this run's transport instance
  // — not a module global — so concurrent runs in one process cannot
  // cross-wire events. Cleared in the exported wrapper's finally above.
  setStationEventSink(transport, (event) => {
    localProgress.emit({ type: "status", summary: summarizeStationEvent(event) });
  });

  const permissionEngine = new PermissionEngine();

  // Capability set for this run — the single source of truth shared by the
  // permission gate (model-facing tool list + approval decisions below) and
  // the registry execution gate, so an approved tool can never fail closed
  // as "incapable" at execution time. See resolveAvailableCapabilities.
  const availableCapabilities = resolveAvailableCapabilities({ transport });

  // Get available tools from registry, filtered by mode AND capabilities
  const allTools = toolRegistry.listEnabled();
  const availableTools = allTools.filter((tool) => {
    const permInfo = toPermissionInfo(tool);
    return permissionEngine.check(permInfo, {}, cfg.executionMode, availableCapabilities).allowed;
  });

  // ── Tool health (Part F) ──
  // Don't advertise tools that cannot execute. The terminal owner gate
  // (terminal-server) returns Forbidden for non-owners by design — for
  // those users terminal.execute resolves UNAVAILABLE here, so the model
  // never sees it and can't burn steps retrying a guaranteed failure.
  // This is truthful capability reporting, not an auth bypass: the
  // terminal server remains the authoritative enforcer.
  const toolHealthMap = resolveToolHealth(
    availableTools.map((t) => t.id),
    {
      terminal: {
        userId: cfg.userId,
        // Mirror of terminal-server/terminal-owner-gate.ts for health
        // reporting only. Undefined (unknown) → degraded, not unavailable.
        isTerminalOwner:
          cfg.userId != null ? isTerminalOwnerUser(cfg.userId) : undefined,
        isStaticWorkspace: cfg.isStaticWorkspace,
      },
      deploy: { userId: cfg.userId },
    },
  );
  const { offerable: offerableToolIds, degraded: degradedToolIds } =
    filterOfferableTools(toolHealthMap);
  const healthCheckedTools = availableTools
    .filter((t) => offerableToolIds.includes(t.id))
    // Browser tools only make sense when this loop drives a browser session
    // (cfg.browserSessionId). Offering them to a build/chat run invites the
    // model to burn steps on browser_* calls it cannot usefully complete —
    // measured failure: a website-build prompt picked browser_type, then a
    // malformed browser.click, instead of files.write.
    .filter((t) => cfg.browserSessionId || !t.id.startsWith("browser."));
  // ── Local-model tool slimming (Local AI Optimization, Priority 1) ──
  // When the configured route is a small local model (OLLAMA_MODEL set),
  // offering the full ~60-schema catalog burns the limited context window
  // and CPU prefill budget on tools a site build never calls — and
  // invites wrong-tool picks (confirmed live: browser.click for a theme
  // edit). For workspace build/edit turns offer only the file + preview
  // set. Every mutation still passes the SAME permission/approval gates
  // (this only narrows what is OFFERED, never what is permitted), and
  // tasks needing terminal/deploy/web/image keep the full catalog.
  const offerableTools = slimToolsForLocalBuild(healthCheckedTools, capabilityPlan);
  const toolsSlimmedForLocal = offerableTools !== healthCheckedTools;
  if (toolsSlimmedForLocal) {
    cfg.systemPrompt += "\n\n" + LOCAL_BUILD_TOOL_NOTE;
  }
  const healthNote = buildToolHealthPromptNote(toolHealthMap);
  if (healthNote) {
    cfg.systemPrompt += "\n\n" + healthNote;
  }

  // ── ACC-03 item 1: a deploy-only run offers no mutation tools ──
  // "Deploy this project to production" is transport, not a build.
  // Acceptance Run 1 on 055ae851: the deploy hand-off's prefilled
  // instruction was answered by REGENERATING index.html through five
  // approved writes (menu, prices, hours, theme all changed) before
  // publishing. When the instruction is deploy-only, every tool the
  // registry marks as mutating (except project.deploy itself) is
  // removed from the offer, refused at execution below if emitted
  // anyway, and the model is told why. The blocked set is derived
  // from registry metadata (isBlockedInDeployOnlyRun), not listed
  // by hand — the hand-picked list left files.delete / files.rename
  // executable in a deploy (Greptile, PR #1108).
  const deployOnlyRun = isDeployOnlyInstruction(userMessage);
  // ACC-10 Defect 2 — the mirror line: a run whose instruction never
  // asks to deploy/publish offers no deploy tools at all. Acceptance
  // Run 1 on 4adcdd4c: a build ask ("Build a website for a bakery…")
  // chained an uninvited project.deploy after the build — separate
  // approval, separate charge, site live before the user ever asked.
  // Any deploy wording in the instruction (even mixed with content
  // work) leaves deploy available exactly as before; only its total
  // absence closes the gate.
  const deployNotRequested = !deployOnlyRun && !instructionRequestsDeploy(userMessage);
  const deployFilteredTools = deployOnlyRun
    ? offerableTools.filter((t) => !isBlockedInDeployOnlyRun(t))
    : deployNotRequested
      ? offerableTools.filter((t) => !isDeployTool(t))
      : offerableTools;
  // Web browsing switch (Larry, 2026-12-11): off removes every web
  // tool from the offer; the execution refusal below is the hard
  // guarantee behind it, mirroring the deploy gates.
  // ── Run 11 fix: a text-only edit offers no image-placement tools ──
  // The headline edit's approved plan covered one file; after the
  // patch landed, the model proposed project.insert_asset — a step
  // outside the plan that surfaced as a surprise approval card and
  // killed the run when denied. In a text-only edit run (see
  // isTextOnlyEditRequest) the placement tools leave the offer, an
  // emitted placement call is refused below, and the model is told
  // why. Build runs and image requests are untouched.
  const textOnlyEditRun = isTextOnlyEditRequest(userMessage);
  const textFilteredTools = textOnlyEditRun
    ? deployFilteredTools.filter((t) => !isBlockedInTextOnlyEditRun(t))
    : deployFilteredTools;
  const webBrowsingOff = cfg.webBrowsingEnabled === false;
  const offeredTools = webBrowsingOff
    ? textFilteredTools.filter((t) => !isWebBrowsingTool(t.id))
    : textFilteredTools;
  if (webBrowsingOff) {
    cfg.systemPrompt += "\n\n" + WEB_BROWSING_OFF_PROMPT_NOTE;
  }
  if (deployOnlyRun) {
    cfg.systemPrompt += "\n\n" + DEPLOY_ONLY_PROMPT_NOTE;
  }
  if (deployNotRequested) {
    cfg.systemPrompt += "\n\n" + NO_DEPLOY_PROMPT_NOTE;
  }
  if (textOnlyEditRun) {
    cfg.systemPrompt += "\n\n" + TEXT_ONLY_EDIT_PROMPT_NOTE;
  }

  // ── Observability: record what the model was offered (Part J) ──
  recordToolsOffered(
    runObs,
    offeredTools.map((t) => t.id),
    [...toolHealthMap.values()],
  );
  if (degradedToolIds.length > 0) {
    for (const id of degradedToolIds) {
      recordObsFallback(runObs, {
        fromToolId: id,
        toAlternative: "safe alternative or honest report",
        reason: "tool degraded at offer time",
      });
    }
  }

  const toolDefs = offeredTools.map(toToolDefinition);

  // Conversation messages for the LLM. A reprompt continues the SAME
  // conversation: seeded messages (e.g. a patch-recovery message with the
  // re-read file content) come first so the model regenerates against
  // real context instead of starting blind.
  const llmMessages: LLMMessage[] = [
    ...(cfg.initialMessages ?? []),
    cfg.userImages && cfg.userImages.length > 0
      ? { role: "user", content: userMessage, images: cfg.userImages }
      : { role: "user", content: userMessage },
  ];
  // Output-budget baseline: maxOutputChars counts only the model output
  // produced from here on (see modelOutputCharsSince). The seeded
  // history above is input to this run, not its output.
  fitBrainToOfferedTools(cfg, llmMessages, toolDefs);
  const outputBaselineIndex = llmMessages.length;

  let finalText = "";
  let stepsUsed = 0;
  let cancelled = false;
  let cancelReason: string | undefined;
  let cleanupPending = false;
  let modelFailed: string | undefined;
  let modelFailureText: string | undefined;
  let failedHonestly: string | undefined;
  let checkpoint: { checkpointId: string; label: string; gitSha: string } | undefined;
  // The FIRST pre-mutation checkpoint of this run — the baseline the final
  // workspace diff is measured against. `checkpoint` moves forward to every
  // mutation (each gets its own rollback point); a HEAD-side diff at run end
  // would only see work landed after the LAST one. Diffing against this
  // earliest baseline keeps the whole run's changes visible — a legitimate
  // overwrite or a trailing no-op mutation can no longer make a real build
  // read as "unchanged".
  let baselineCheckpoint: { checkpointId: string; label: string; gitSha: string } | undefined;
  // P0 R1: the first checkpoint-creation ERROR this run observed (the
  // transport records it on lastCheckpointError; a null result with no
  // recorded error is a static workspace's "not applicable", never a
  // failure). Reported on the result only while the run holds no
  // checkpoint — a later successful creation heals it.
  let checkpointCreationError: string | undefined;
  const reportableCheckpointFailure = (): string | undefined =>
    baselineCheckpoint ?? checkpoint ? undefined : checkpointCreationError;
  const toolCallLog: AgentToolCallLogEntry[] = [];
  // Reply-content guard state: the exact contents this run writes
  // (the closing reply is checked against them at finalize), and the
  // guarded D4 text stream (the closing reply never streams raw).
  const writtenFiles = new Map<string, string>();
  const writtenHashes = new Map<string, string>();
  // Run-scope evidence (independent review of round 3, 2026-12-20):
  // the workspace inventoried BEFORE this run's mutations — file
  // hashes, page contents, and each page's service cards. It feeds
  // the placement classifier (existing project → targeted edits),
  // the brief-services removal judge (a pre-existing card is never
  // deleted), and the finale's before/after scope diff. Static
  // workspaces only (the file judges' own domain); any failure
  // degrades to null and every consumer stands down on missing
  // evidence rather than guessing.
  let runStartSnapshot: RunStartSnapshot | null = null;
  if (cfg.isStaticWorkspace) {
    try {
      runStartSnapshot = await captureRunStartSnapshot(transport);
    } catch {
      runStartSnapshot = null;
    }
    if (runStartSnapshot && qualitySession) {
      qualitySession.hadBuiltPageAtStart = runStartSnapshot.hadBuiltPage;
    }
  }
  const approvalPauses = { count: 0 };
  const textStream = createGuardedTextStream((text) =>
    localProgress.emit({ type: "text", text }),
  );
  // Topic packs (§4.3.3): bounded pack-repair attempts per run — after
  // two failed pack validations the compose call is refused with the
  // honest pack-incomplete report instead of looping forever. A holder
  // object: the shared write validation (runPreApprovalWriteValidation)
  // increments it through the run's WriteValidationEnv.
  const packRepairAttempts = { count: 0 };
  // Write-recovery bounce budget for this segment (see
  // WRITE_RECOVERY_BOUNCE_BUDGET) — threaded through the env like
  // packRepairAttempts.
  const writeRecoveryBudget = { count: 0 };
  let completedDeployment: CompletedDeployment | null = null;
  // Round 14: images generated during this run, for the inline chat
  // render appended at the tail (readChatImageOutcome).
  const chatImages: ChatImageOutcome[] = [];
  // Bounded recovery when the model announces more work but emits no tool
  // calls (the silent mid-build stall) — see resolveZeroToolCalls.
  let continuationNudges = 0;
  let readLoopNudges = 0;
  // Evidence-answer recovery (2026-12-01): set when a duplicate or
  // over-budget evidence-gathering call is blocked with usable
  // results already in context — the finalize synthesizes the answer
  // from that evidence instead of settling cancelled.
  let evidenceAnswerForced = false;
  let evidenceToolId: string | undefined;
  // ACC-01 F9: the requested-literal repair feedback fires at most
  // once per run; the tail check is the final word either way.
  let literalRepairFeedbackGiven = false;
  // ACC-02 Defect A: same one-shot discipline for the invisible-text
  // (contrast) repair feedback.
  let contrastRepairFeedbackGiven = false;
  // ACC-08 Defect 2b: same one-shot discipline for the desktop-layout
  // (rendered-layout) repair feedback.
  let layoutRepairFeedbackGiven = false;
  // True once the model has emitted at least one tool call this run. An
  // execution-required run (requireToolCallOnFirstStep) holds the
  // "required" tool choice until this flips — a provider that drops the
  // constraint after step 1 must not get a second free prose turn, and a
  // text-only reply before any call can never be a final answer.
  let emittedToolCalls = false;

  // Early bounded capability guard (BUILD runs only, via
  // cfg.buildCapabilityGuard): consecutive steps where the model emitted
  // tool calls but ZERO file-writing calls. Fires within ~3 steps instead
  // of burning the whole run budget on a model that can read but not write.
  const buildGuardMaxSteps = cfg.buildCapabilityGuard?.maxStepsWithoutFileWrite ?? 0;
  let buildGuardZeroWriteSteps = 0;
  const buildGuardWindowModels = new Set<string>(); // canonicalIds ("" = unmapped)
  let buildGuardWindowProvider = "";
  let buildGuardWindowModel = "";
  const buildGuardExcluded = new Set<string>();
  const buildGuardTried: Array<{ canonicalId: string; reason: string }> = [];
  // P0 R4: the run's model transitions (route failover + guard
  // switches), carried on the result into the persisted run record.
  // lastServedModel keeps the record honest: a transition is a CHANGE
  // of serving model (or a step reached only after failed attempts) —
  // continuation steps on the same fallback model are not new
  // transitions.
  const modelTransitions: ModelTransitionRecord[] = [];
  let lastServedModel: string | undefined;
  let buildGuardModelHint: string | undefined;
  // CanonicalId of the current hint — the fallback exclusion target
  // when a write-less window's SERVING model cannot be mapped to the
  // registry (see the guard block below).
  let buildGuardHintCanonicalId: string | undefined;

  // Check if any mutations have been requested (for checkpoint logic)
  let mutationBatchPending = false;

  // Route honesty: the first LLM call's route plan is persisted into
  // this run's record (see makeRoutePlanRecorder).
  const recordRoutePlan = makeRoutePlanRecorder(localProgress);
  let shellProbeAt = 0;
  let shellMutationVerified = false;

  while (stepsUsed < cfg.maxSteps) {
    if (cfg.buildCapabilityGuard && !shellMutationVerified) {
      shellMutationVerified = await shellWriteLanded(
        toolCallLog.slice(shellProbeAt), transport, baselineCheckpoint ?? checkpoint ?? null,
      );
      shellProbeAt = toolCallLog.length;
    }
    // Check runtime limit
    const elapsed = Date.now() - startTime;
    if (elapsed > cfg.maxRuntimeMs) {
      cancelled = true;
      cancelReason = `Max runtime exceeded (${cfg.maxRuntimeMs}ms)`;
      break;
    }
    // Cancellation must interrupt recovery cycles too: a bounced
    // write `continue`s back to this loop top, so an aborted run is
    // observed here — before any further model call is spent on
    // recovery (the per-call aborted checks only guard execution).
    if (cfg.signal?.aborted) {
      cancelled = true;
      cancelReason = abortCancelReason(cfg.signal);
      break;
    }

    stepsUsed++;
    const stepStartTime = Date.now();
    localProgress.emit({ type: "phase", phase: "call_llm", step: stepsUsed });
    localProgress.emit({ type: "status", summary: `Step ${stepsUsed}: reasoning with ${cfg.model ?? "default model"}` });

    // Call LLM with tools (with automatic fallback)
    let llmResponse;
    const llmStartTime = Date.now();
    // The build capability guard may have switched the serving model
    // mid-run; its hint routes through planBasicRoutes on the next step.
    const requestedModel = buildGuardModelHint ?? cfg.model;
    // P0 R4: this step's failed route attempts, reported by
    // callLLMWithTools through onRouteAttempts (accumulates across
    // the internal whole-plan retry, which reports each pass).
    const stepRouteAttempts: RouteAttemptFailure[] = [];
    try {
      llmResponse = await callLLMWithTools(
        cfg.systemPrompt,
        llmMessages,
        toolDefs,
        {
          model: requestedModel,
          temperature: 0.15,
          maxTokens: 4096,
          fileGenerationBudget: cfg.buildCapabilityGuard != null,
          toolChoice: (cfg.buildCapabilityGuard && !hasLandedBuildWrite(toolCallLog) && !shellMutationVerified) ||
            (cfg.requireToolCallOnFirstStep && !emittedToolCalls) ? "required" : "auto",
          evalMetadata: cfg.evalMetadata,
          deadlineMs: startTime + cfg.maxRuntimeMs,
          signal: cfg.signal,
          // Preventive BUILD guard: when the run is capability-guarded, the
          // initial routing starts on a proven file writer instead of a
          // chat-only model that the 3-step guard would rule out anyway.
          requireReliableFileWriting: cfg.buildCapabilityGuard != null,
          // Approval latency (Larry 2026-12-13): step one of a build
          // caps the local attempt at 30s — 163s to first approval
          // was a 150s local timeout stacked ahead of cloud fallback.
          fastFirstStep: cfg.buildCapabilityGuard != null && stepsUsed === 1,
          // Vision: while any message carries images (this turn's
          // attachments), the step must route to a vision-capable model
          // or the images are silently dropped by the serializer.
          requireVision:
            llmMessages.some((m) => (m.images?.length ?? 0) > 0) || undefined,
          // P1: Server-derived paid-provider entitlement (never from client).
          allowLittPaidProviders: cfg.allowLittPaidProviders,
          allowTransientPlanRetry: true,
          onRoutePlan: recordRoutePlan,
          // P0 R4: collect the step's failed route attempts so the
          // transition (and its reason) can be persisted below.
          onRouteAttempts: (attempts) => {
            stepRouteAttempts.push(...attempts);
          },
          // D4 text channel (guarded): the step's reply text is
          // buffered by the guarded text stream, not emitted raw —
          // a closing reply that dumps a written file must never
          // reach the client before the final-text guard runs.
          onText: (text) => {
            textStream.onText(text);
          },
        },
      );
      textStream.noteStepSettled((llmResponse.toolCalls?.length ?? 0) > 0);
      const llmDurationMs = Date.now() - llmStartTime;
      if (llmResponse.responseShape && llmResponse.provider) {
        localProgress.emit({ type: "model_response", provider: llmResponse.provider, model: llmResponse.model, ...llmResponse.responseShape, finishReason: llmResponse.finishReason });
      }
      // Emit model routing event so LiTT Live shows which provider/model was actually used.
      // latencyMs records how long the model call took, so a slow step can be
      // attributed to the model call vs tool execution (tool_result has durationMs).
      // canonicalId + configSource record the SELECTED model in run evidence
      // (no secrets) — the registry is the source of truth for the mapping.
      const routedRecord = findModelRecord(llmResponse.provider ?? "unknown", llmResponse.model);
      localProgress.emit({
        type: "model_routing",
        model: llmResponse.model,
        provider: llmResponse.provider ?? "unknown",
        fallbackFrom: requestedModel && llmResponse.model !== requestedModel ? requestedModel : undefined,
        latencyMs: llmDurationMs,
        canonicalId: routedRecord?.canonicalId,
        configSource: routedRecord ? getModelConfigSource(routedRecord.canonicalId) : undefined,
        // P0 R4: the failover evidence rides the routing event too.
        ...(stepRouteAttempts.length > 0
          ? { failover: sanitizeRouteAttempts(stepRouteAttempts) }
          : {}),
      });
      // P0 R4: when the serving model changed from the previous
      // step's (or from the request, on the first step), or the step
      // was reached only after failed attempts, persist the
      // transition WITH its reason — the routing event above is
      // stream noise and is never stored.
      if (
        stepRouteAttempts.length > 0 ||
        llmResponse.model !== (lastServedModel ?? requestedModel ?? llmResponse.model)
      ) {
        recordModelTransition(
          modelTransitions,
          localProgress,
          transitionFromAttempts(
            lastServedModel ?? requestedModel ?? cfg.model,
            llmResponse.model,
            llmResponse.provider ?? "unknown",
            stepRouteAttempts,
            stepsUsed,
          ),
        );
      }
      lastServedModel = llmResponse.model;
      // Canonical metering (P0): one usage+cost event per step's LLM call.
      // provider/model are from the ACTUAL call; token counts are chars/4
      // estimates (callLLMWithTools exposes no usage) — see helper.
      emitLoopStepMetering({
        cfg,
        stepIndex: stepsUsed,
        meteringRunId,
        provider: llmResponse.provider ?? "unknown",
        model: llmResponse.model,
        inputChars: loopInputChars(llmMessages),
        outputChars: llmResponse.text?.length ?? 0,
        status: "success",
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      // Canonical metering (P0): failed attempts are recorded billable=false
      // with the cost still captured — never a second billable event.
      emitLoopStepMetering({
        cfg,
        stepIndex: stepsUsed,
        meteringRunId,
        provider: "unknown",
        model: requestedModel ?? "unknown",
        inputChars: loopInputChars(llmMessages),
        outputChars: 0,
        status: "failed",
        error: errMsg.slice(0, 500),
      });
      // Cancellation that lands DURING the in-flight model call
      // surfaces here as a thrown abort (callLLMWithTools races the
      // provider fetch against cfg.signal and throws
      // UpstreamAbortError). That is a user stop, not a model
      // failure: settle cancelled — never failed, and never
      // completed-with-warning on a deliverable check.
      if (cfg.signal?.aborted) {
        cancelled = true;
        cancelReason = abortCancelReason(cfg.signal);
        finalText = cancelReason === "Cancelled by user"
          ? "Stopped — you cancelled this run. Everything completed earlier in this run is preserved."
          : "Stopped — this run hit the turn time limit before finishing. Everything completed earlier in this run is preserved.";
        break;
      }
      // Emit model failure event with sanitized error (no secrets)
      // NOTE: Use "all-routes" not cfg.model — cfg.model is the user's hint
      // (e.g. "gemini-2.5-flash") which may have been excluded by config
      // (e.g. GEMINI_DISABLED). Reporting the hint as "failed" is misleading.
      localProgress.emit({
        type: "model_failed",
        model: "all-routes",
        category: "all_fallbacks_exhausted",
        // Exclusion visibility (2026-12-01): the all-routes message
        // ENDS with the exclusion list ("Excluded: provider(reason),
        // …") — the old 200-char slice cut it mid-word
        // ("cloudflare(credent…"), hiding exactly which provider was
        // out and why in every client view. The bound is now sized
        // to carry the full attempts + exclusions chain; the
        // structured route_plan event carries it separately as well.
        message: "LiTT hit a snag reaching its models. Your project is preserved — try again in a moment.",
      });
      modelFailed = "LiTT hit a snag reaching its models.";
      // P0 R4: a step that died on its routes still leaves its
      // transition record — the attempts and their failure classes
      // are the reason no model served.
      if (stepRouteAttempts.length > 0) {
        const lastAttempt = stepRouteAttempts[stepRouteAttempts.length - 1];
        const rec = transitionFromAttempts(
          requestedModel ?? cfg.model,
          lastAttempt.model,
          lastAttempt.provider,
          stepRouteAttempts,
          stepsUsed,
        );
        recordModelTransition(modelTransitions, localProgress, {
          ...rec,
          reason: `${rec.reason} — all routes failed`,
        });
      }
      finalText = completedDeployment
        ? describeProviderFailureAfterDeployment(completedDeployment, errMsg)
        : err instanceof AllRoutesFailedError
          ? err.userMessage
          : err instanceof AgentBudgetExhaustedError
            ? "I ran out of time before finishing this request. Your project and any completed work are preserved — try again."
            : `I encountered an error while reasoning: ${errMsg}`;
      modelFailureText =
        err instanceof AllRoutesFailedError || err instanceof AgentBudgetExhaustedError
          ? finalText
          : undefined;
      break;
    }

    // A zero-tool-call reply is normally the model's final answer — unless
    // the text announces more work it never started. Accepting that as
    // final is the silent mid-build stall: the run reports finished/Idle
    // with half the build done, no error, and no recovery. Nudge the
    // model (bounded) to emit the promised tool calls; when the nudges
    // are exhausted, fail honestly instead of claiming completion.
    if (llmResponse.toolCalls.length === 0) {
      // Activity truth (2026-12-01): a tool-free reply IS the answer
      // being produced — name the phase so the client's live label
      // reads "Answering" instead of whatever the last tool left up.
      localProgress.emit({ type: "phase", phase: "answering", step: stepsUsed });
      // Quality gate: the visual judge may demand another design pass
      // before this answer is accepted as final.
      if (
        await maybeInspectBeforeFinal(
          qualitySession,
          llmMessages,
          localProgress,
          llmResponse.text ?? "",
          stepsUsed,
          cfg.maxSteps,
          cancelled,
        )
      ) {
        continue;
      }
      const zeroCallText = llmResponse.text ?? "";
      // Patch-rejection recovery (acceptance run #36, iteration 4): a
      // patch was rejected earlier in this run and this response STILL
      // contains no tool call. In a capability-guarded run that prose
      // finish can never be a legitimate final answer — the completion
      // guard below would fail the run for producing no successful file
      // write — so instead of closing, force a bounded corrective step
      // that hands the model the rejection detail and requires a
      // corrected patch or a files.write fallback. Iterations 2 and 3
      // of that run recovered unaided; this makes the chance structural
      // instead of voluntary. Once the force budget is spent, the
      // normal resolution below closes the run exactly as before.
      // Non-guarded turns are untouched: a prose reply after a rejected
      // patch stays a valid final answer there.
      if (
        pendingPatchRejection &&
        cfg.buildCapabilityGuard != null &&
        patchRecoveryForcesUsed < MAX_PATCH_RECOVERY_FORCES
      ) {
        patchRecoveryForcesUsed++;
        localProgress.emit({
          type: "status",
          summary:
            "The model's patch was rejected and its reply contained no recovery action — requiring a corrected patch or files.write...",
        });
        llmMessages.push({ role: "assistant", content: zeroCallText });
        llmMessages.push({ role: "user", origin: "internal", content: buildPatchRecoveryForceMessage(pendingPatchRejection) });
        continue;
      }
      // P0 F2: the same forced recovery for a files.write rejection —
      // a prose finish after a bounced write can never be a legitimate
      // final answer in a capability-guarded run either.
      if (
        pendingWriteRejection &&
        cfg.buildCapabilityGuard != null &&
        writeRecoveryForcesUsed < MAX_PATCH_RECOVERY_FORCES
      ) {
        writeRecoveryForcesUsed++;
        localProgress.emit({
          type: "status",
          summary:
            "The model's write was rejected and its reply contained no recovery action — requiring a corrected write or patch...",
        });
        llmMessages.push({ role: "assistant", content: zeroCallText });
        llmMessages.push({ role: "user", origin: "internal", content: buildWriteRecoveryForceMessage(pendingWriteRejection) });
        continue;
      }
      const resolution = resolveZeroToolCalls(zeroCallText, continuationNudges, {
        // Small lane exists to mutate files: until a mutation lands, a
        // prose-only reply can never be the final answer — bounded nudges
        // then an honest failure, never a silent fake-complete.
        requiredToolCallPending:
          !pendingPatchRejection && !pendingWriteRejection && (
            (cfg.buildCapabilityGuard != null && !hasLandedBuildWrite(toolCallLog) && !shellMutationVerified) ||
            ((cfg.requireToolCallOnFirstStep === true || isLocalSmallLane()) && !emittedToolCalls && !hasInterveningMutation)
          ),
        // Prose approval-asks can only stall a turn that was dispatched
        // to execute: on chat/plan turns the same wording is a valid
        // final answer, not a missing tool call. Execution intent rides
        // its own flag so it survives approval resumes — the first-call
        // requirement is inert once any call has been emitted.
        executionRequested: (cfg.executionRequested ?? cfg.requireToolCallOnFirstStep) === true && cfg.executionMode !== "plan",
      });
      if (resolution.action === "nudge") {
        continuationNudges++;
        localProgress.emit({
          type: "status",
          summary:
            "The model announced more work but emitted no tool calls — asking it to continue...",
        });
        llmMessages.push({ role: "assistant", content: zeroCallText });
        llmMessages.push({ role: "user", origin: "internal", content: resolution.nudgeMessage });
        continue;
      }
      if (resolution.action === "stall") {
        cancelled = true;
        cancelReason =
          "The model announced further work but produced no tool calls after retrying; stopping instead of claiming the build is complete.";
        finalText =
          "I stopped mid-build: I announced more work but could not produce the next actions. " +
          "Your project and everything completed so far are preserved — try again to continue.";
        localProgress.emit({
          type: "status",
          summary: "Stopping: the model announced more work but produced no tool calls.",
        });
        break;
      }
      if (resolution.action === "fail") {
        // Honest failure, not a cancellation: the model kept asking for
        // approval in prose (or claiming work was happening) instead of
        // emitting the gated tool call, so no approval card was ever
        // created and nothing was mutated. Report FAILED, never Complete.
        failedHonestly = resolution.failureMessage;
        finalText = resolution.failureMessage;
        localProgress.emit({
          type: "status",
          summary: "Stopping: the model asked for approval in prose instead of emitting the tool call — no approval card was created.",
        });
        break;
      }
      finalText = llmResponse.text;
      // Emit a reasoning summary so LiTT Live shows the final reasoning step
      if (llmResponse.text) {
        localProgress.emit({
          type: "reasoning",
          summary: llmResponse.text.slice(0, 150),
        });
      }
      break;
    }

    // The model emitted tool calls — the required-first-call contract is
    // satisfied and later steps run under "auto" tool choice.
    emittedToolCalls = true;

    // A response carrying any file-writing call IS the model's recovery
    // attempt for a pending patch rejection — clear the pending state.
    // If that attempt is itself rejected, the validation block below
    // records the fresh rejection; if it lands, the rejection is answered.
    if (pendingPatchRejection && llmResponse.toolCalls.some((c) => isFileWritingTool(c.toolId))) {
      pendingPatchRejection = null;
    }
    if (pendingWriteRejection && llmResponse.toolCalls.some((c) => isFileWritingTool(c.toolId))) {
      pendingWriteRejection = null;
    }

    // Emit a reasoning summary for tool-calling steps (what LiTT is about to do)
    if (llmResponse.text) {
      localProgress.emit({
        type: "reasoning",
        summary: llmResponse.text.slice(0, 150),
      });
    }

    // Add assistant message with tool calls to conversation
    llmMessages.push(buildAssistantToolCallMessage(llmResponse.toolCalls, llmResponse.text, llmResponse.rawParts));
    if (qualitySession) {
      harvestStageMarkers(qualitySession, [{ role: "assistant" as const, content: llmResponse.text ?? "" }]);
    }

    // Process each tool call
    let batchHasMutation = false;
    // Snapshot for the build capability guard: which log entries this step added.
    const toolCallLogLenBeforeBatch = toolCallLog.length;

    for (const toolCall of llmResponse.toolCalls) {
      // Browser interaction tools need a live session. The model cannot
      // know the session id — the server binds it at execute time — so a
      // call arriving without one is only valid while a session is
      // actually live for this conversation. When none is, the call can
      // never succeed: surfacing an approval card for it burns a user
      // approval on a guaranteed failure (confirmed e2e-live 2026-10-31:
      // an approved browser.click failed with no session and ended the
      // run). This check runs BEFORE the offered-tool lookup because
      // browser.* is slimmed out of the offered set when no session is
      // bound — a hallucinated call still deserves the actionable
      // session-required error, not a misleading "Unknown tool".
      if (
        toolCall.toolId.startsWith("browser.") &&
        toolCall.toolId !== "browser.start_session" &&
        typeof toolCall.inputs.sessionId !== "string"
      ) {
        const browserUserId = cfg.userId ?? actionContextFrom(cfg)?.userId;
        const liveSession = browserUserId
          ? await import("./browser-agent")
              .then((m) => m.getActiveSession(browserUserId, cfg.conversationId ?? actionContextFrom(cfg)?.conversationId))
              .catch(() => null)
          : null;
        if (!liveSession) {
          const noSession = `No active browser session — call browser.start_session first to create one (the server supplies the session id; you do not pass it). If the task does not need a live web page, use the file tools instead.`;
          const result: ToolCallResult = {
            toolCallId: toolCall.toolCallId,
            toolId: toolCall.toolId,
            result: null,
            success: false,
            error: noSession,
          };
          llmMessages.push(buildToolResultMessage(result));
          toolCallLog.push({ toolId: toolCall.toolId, success: false, summary: "no active browser session", mutating: false });
          localProgress.emit({
            type: "tool_result",
            toolId: toolCall.toolId,
            success: false,
            summary: "No active browser session — start_session required first",
            durationMs: 0,
          });
          continue;
        }
      }

      const toolDef = offerableTools.find((t) => t.id === toolCall.toolId);

      if (!toolDef) {
        const error = `Unknown tool: ${toolCall.toolId}`;
        const bounce = bounceRejectedToolCall(
          { toolCallRecords, llmMessages, toolCallLog, localProgress, stepsUsed, hasInterveningMutation, readLoopNudges },
          toolCall,
          undefined,
          error,
        );
        readLoopNudges = bounce.readLoopNudges;
        if (bounce.kind === "stop") {
          cancelled = true;
          cancelReason = bounce.cancelReason;
          finalText = bounce.finalText;
          break;
        }
        continue;
      }

      // Server-resolved context args: file/workspace tools declare
      // projectId/conversationId/userId as required, but the executor
      // resolves them from trusted run context — a model can never know
      // them and a model-supplied value is untrusted anyway. Inject the
      // run's own values so the schema check doesn't reject otherwise-
      // valid calls (confirmed live: recovered files.write died here on
      // the local small lane).
      const requiredArgs = (toolDef.inputSchema?.required as string[] | undefined) ?? [];
      const actionCtx = actionContextFrom(cfg);
      const serverArgs: Record<string, string | undefined> = {
        projectId: actionCtx?.projectId,
        conversationId: cfg.conversationId ?? actionCtx?.conversationId,
        userId: cfg.userId ?? actionCtx?.userId,
      };
      for (const arg of requiredArgs) {
        if (arg in serverArgs && !(arg in toolCall.inputs) && serverArgs[arg]) {
          toolCall.inputs = { ...toolCall.inputs, [arg]: serverArgs[arg] };
        }
      }

      // Validate inputs — a refusal here is a correctable bounce, not
      // a run failure (P0 F1): the model gets the error plus the tool's
      // own correction hint, the bounce enters the repeated-call
      // ledger, and identical repeats are bounded by the nudge ladder.
      const validationError = toolRegistry.validateInputs(toolCall.toolId, toolCall.inputs);
      if (validationError) {
        const bounce = bounceRejectedToolCall(
          { toolCallRecords, llmMessages, toolCallLog, localProgress, stepsUsed, hasInterveningMutation, readLoopNudges },
          toolCall,
          toolDef,
          validationError,
        );
        readLoopNudges = bounce.readLoopNudges;
        if (bounce.kind === "stop") {
          cancelled = true;
          cancelReason = bounce.cancelReason;
          finalText = bounce.finalText;
          break;
        }
        continue;
      }

      // Duplicate-mutation protection: if this exact mutating call already
      // executed successfully in this run (e.g. a replacement provider
      // re-emitted it after failover), replay the recorded result instead
      // of executing the mutation a second time.
      const dedupeKey = `${toolCall.toolId}:${hashInputs(toolCall.inputs)}`;
      if (!toolDef.readOnly) {
        const prior = executedMutations.get(dedupeKey);
        if (prior) {
          llmMessages.push(buildToolResultMessage({
            toolCallId: toolCall.toolCallId,
            toolId: toolCall.toolId,
            result: prior.result.result,
            success: true,
          }));
          toolCallLog.push({ toolId: toolCall.toolId, success: true, summary: "skipped — already executed", mutating: true, paths: declaredMutationPaths(toolCall.inputs, prior.result.result), persisted: prior.persisted });
          noteWrittenFileContent(writtenFiles, toolCall.toolId, toolCall.inputs);
          noteWrittenHash(writtenHashes, toolCall.toolId, toolCall.inputs, prior.result.result);
          localProgress.emit({
            type: "tool_result",
            toolId: toolCall.toolId,
            success: true,
            summary: "skipped — already executed",
            durationMs: 0,
          });
          continue;
        }
      }

      // P0 R8 — duplicate-publishing prevention: a project.deploy
      // call in a run that already completed this publish (and no
      // successful mutation has landed since) replays the recorded
      // deployment outcome instead of executing a second publish —
      // and never reaches the approval gate, so a retry cannot mint
      // a second approval for the same operation either.
      if (toolCall.toolId === "project.deploy") {
        const replay = duplicateDeploymentReplay(completedDeployment, toolCallLog);
        if (replay) {
          llmMessages.push(buildToolResultMessage({
            toolCallId: toolCall.toolCallId,
            toolId: toolCall.toolId,
            result: replay,
            success: true,
          }));
          toolCallLog.push({ toolId: toolCall.toolId, success: true, summary: "skipped — publish already completed in this run", mutating: true });
          localProgress.emit({
            type: "tool_result",
            toolId: toolCall.toolId,
            success: true,
            summary: "skipped — publish already completed in this run",
            durationMs: 0,
          });
          continue;
        }
      }

      // Patch-recovery fallback marking (see markPatchRecoveryOverwrite).
      markPatchRecoveryOverwrite(toolCall, patchRecoveryAttempts);

      // Check permissions
      const permInfo = toPermissionInfo(toolDef);
      const permResult = permissionEngine.check(permInfo, toolCall.inputs, cfg.executionMode, availableCapabilities);

      if (!permResult.allowed) {
        const result: ToolCallResult = {
          toolCallId: toolCall.toolCallId,
          toolId: toolCall.toolId,
          result: null,
          success: false,
          error: permResult.reason ?? "Permission denied",
        };
        llmMessages.push(buildToolResultMessage(result));
        localProgress.emit({
          type: "approval_required",
          toolId: toolCall.toolId,
          reason: permResult.reason ?? "Permission denied",
        });
        continue;
      }

      // ACC-03 item 1: in a deploy-only run a mutation call is
      // refused outright — never checkpointed, never turned into an
      // approval card, never executed. The offer-side filter above
      // means a well-behaved model never emits one; this is the hard
      // guarantee behind it. The refusal is fed back as a tool result
      // so the model proceeds to project.deploy.
      if (deployOnlyRun && isBlockedInDeployOnlyRun(toolDef)) {
        const result: ToolCallResult = {
          toolCallId: toolCall.toolCallId,
          toolId: toolCall.toolId,
          result: null,
          success: false,
          error: deployOnlyRefusalError(toolCall.toolId),
        };
        llmMessages.push(buildToolResultMessage(result));
        toolCallLog.push({
          toolId: toolCall.toolId,
          success: false,
          summary: "Refused — a deploy-only run does not modify content",
          mutating: false,
        });
        localProgress.emit({
          type: "tool_result",
          toolId: toolCall.toolId,
          success: false,
          summary: "Refused — a deploy-only run does not modify content",
          durationMs: 0,
        });
        continue;
      }

      // ACC-10 Defect 2: in a run whose instruction never asked for a
      // deploy, a deploy call is refused outright — never turned into
      // an approval card, never executed. The offer-side filter means
      // a well-behaved model never emits one; this is the hard
      // guarantee behind it (Acceptance Run 1 on 4adcdd4c chained an
      // uninvited deploy onto a build ask).
      if (deployNotRequested && isDeployTool(toolDef)) {
        const result: ToolCallResult = {
          toolCallId: toolCall.toolCallId,
          toolId: toolCall.toolId,
          result: null,
          success: false,
          error: noDeployRefusalError(toolCall.toolId),
        };
        llmMessages.push(buildToolResultMessage(result));
        toolCallLog.push({
          toolId: toolCall.toolId,
          success: false,
          summary: "Refused — this request did not ask to deploy or publish",
          mutating: false,
        });
        localProgress.emit({
          type: "tool_result",
          toolId: toolCall.toolId,
          success: false,
          summary: "Refused — this request did not ask to deploy or publish",
          durationMs: 0,
        });
        continue;
      }

      // Run 11 fix: in a text-only edit run an image-placement call
      // is refused outright — never checkpointed, never turned into
      // an approval card, never executed. The offer-side filter
      // means a well-behaved model never emits one; this is the hard
      // guarantee behind it (Run 11's headline edit proposed
      // project.insert_asset after its patch had already landed).
      if (textOnlyEditRun && isBlockedInTextOnlyEditRun(toolDef)) {
        const result: ToolCallResult = {
          toolCallId: toolCall.toolCallId,
          toolId: toolCall.toolId,
          result: null,
          success: false,
          error: textOnlyEditRefusalError(toolCall.toolId),
        };
        llmMessages.push(buildToolResultMessage(result));
        toolCallLog.push({
          toolId: toolCall.toolId,
          success: false,
          summary: "Refused — a text-only edit does not place images",
          mutating: false,
        });
        localProgress.emit({
          type: "tool_result",
          toolId: toolCall.toolId,
          success: false,
          summary: "Refused — a text-only edit does not place images",
          durationMs: 0,
        });
        continue;
      }

      // Web browsing switch (Larry, 2026-12-11): a web tool emitted
      // while browsing is off is refused outright — never executed.
      if (webBrowsingOff && isWebBrowsingTool(toolCall.toolId)) {
        const result: ToolCallResult = {
          toolCallId: toolCall.toolId,
          toolId: toolCall.toolId,
          result: null,
          success: false,
          error:
            "Web browsing is off for this turn (the user turned the Web browsing switch off in chat). Do not search or fetch; answer from your own knowledge and say plainly that browsing is off.",
        };
        llmMessages.push(buildToolResultMessage(result));
        toolCallLog.push({
          toolId: toolCall.toolId,
          success: false,
          summary: "Refused — web browsing is off",
          mutating: false,
        });
        localProgress.emit({
          type: "tool_result",
          toolId: toolCall.toolId,
          success: false,
          summary: "Refused — web browsing is off",
          durationMs: 0,
        });
        continue;
      }

      // Pre-approval write sanity (shared per-call path — see
      // runPreApprovalWriteValidation): a provably invalid write must
      // never become an Approve/Reject card, because the approval
      // freezes the inputs. Runs in every execution context.
      if (permResult.allowed) {
        const writeOutcome = await runPreApprovalWriteValidation(
          {
            transport,
            llmMessages,
            toolCallLog,
            localProgress,
            writeRecoveryAttempts: patchRecoveryAttempts,
            writeRecoveryContentHashes: patchRecoveryContentHashes,
            writeRecoveryBudget,
            packRepairAttempts,
            topicPackCtx,
            editRecomposeGuard: {
              userRequest: userMessage,
              hadBuiltPage: runStartSnapshot?.hadBuiltPage ?? false,
            },
            notePendingRejection: (rejection) => {
              if (rejection.toolId === "apply_patch") {
                pendingPatchRejection = { path: rejection.path, error: rejection.error };
              } else if (rejection.toolId === "files.write") {
                pendingWriteRejection = rejection;
              }
            },
            boundGeneratedWrites: cfg.buildCapabilityGuard != null,
            recoveryOverwriteEscalation: true,
          },
          toolCall,
        );
        if (writeOutcome.kind === "bounced") continue;
        if (writeOutcome.kind === "stop") {
          cancelled = true;
          cancelReason = writeOutcome.cancelReason;
          finalText = writeOutcome.finalText;
          break;
        }
      }

      // Create a pre-mutation checkpoint BEFORE the approval gate, ahead of
      // EVERY mutating tool call — each mutation gets its own rollback
      // point, so the resumed-after-approval run diffs the workspace
      // truthfully instead of reporting "unknown". Safe when the user
      // rejects: this only snapshots pre-mutation state and never writes
      // workspace files. Read-only tools never checkpoint.
      if (!toolDef.readOnly) {
        localProgress.emit({ type: "phase", phase: "execute", step: stepsUsed });
        checkpoint = await transport.createCheckpointBeforeMutation(
          `Pre-mutation: ${toolCall.toolId} (step ${stepsUsed})`,
        ) ?? undefined;
        if (checkpoint) {
          baselineCheckpoint ??= checkpoint;
          localProgress.emit({
            type: "checkpoint",
            label: checkpoint.label,
            gitSha: checkpoint.gitSha,
          });
        } else if (!checkpointCreationError) {
          // P0 R1: stop swallowing a failed creation — record it (and
          // say so live) so the pause result can carry it and a resume
          // can refuse a run with no verified baseline.
          checkpointCreationError = checkpointAttemptFailure(checkpoint, transport);
          if (checkpointCreationError) {
            localProgress.emit({
              type: "status",
              summary: `Workspace checkpoint could not be created (${checkpointCreationError}). The failure is recorded on this run; if it pauses for approval, it cannot be resumed safely.`,
            });
          }
        }
        mutationBatchPending = true;
        batchHasMutation = true;
      }

      // ACC-07: a granted build scope covers in-scope calls — they
      // proceed without re-prompting. Out-of-scope and
      // always-separate calls still gate exactly as before.
      const requiresApproval =
        permResult.requiresApproval && !buildScopeCoversTool(buildScopeAuthorized, toolCall.toolId);

      if (requiresApproval) {
        // P0 R6 — destructive-action safety (see prepareDestructiveGate):
        // an unidentified target creates NO approval; a run already at
        // the destructive-streak limit ends honestly instead of asking
        // again; otherwise the gate carries the structured card data.
        const destructivePrep = await prepareDestructiveGate({
          toolId: toolCall.toolId,
          inputs: toolCall.inputs,
          fallbackReason: permResult.reason ?? "Approval required",
          transport,
          recoveryAvailable: (baselineCheckpoint ?? checkpoint) != null,
          toolCallLog,
        });
        if (destructivePrep.refusalError) {
          const result: ToolCallResult = {
            toolCallId: toolCall.toolCallId,
            toolId: toolCall.toolId,
            result: null,
            success: false,
            error: destructivePrep.refusalError,
          };
          llmMessages.push(buildToolResultMessage(result));
          toolCallLog.push({
            toolId: toolCall.toolId,
            success: false,
            summary: "Refused — destructive action without an identified target",
            mutating: true,
          });
          toolCallRecords.push({
            toolId: toolCall.toolId,
            inputsHash: hashInputs(toolCall.inputs),
            resultHash: hashResult(null),
            step: stepsUsed,
            success: false,
            mutating: true,
          });
          localProgress.emit({
            type: "tool_result",
            toolId: toolCall.toolId,
            success: false,
            summary: "Refused — destructive action without an identified target",
            durationMs: 0,
          });
          continue;
        }
        if (destructivePrep.loopError) {
          failedHonestly = destructivePrep.loopError;
          finalText = destructivePrep.loopError;
          localProgress.emit({ type: "status", summary: destructivePrep.loopError });
          break;
        }
        if (approvalPauses.count >= MAX_APPROVAL_PAUSES_PER_RUN) {
          failedHonestly = approvalPauseCapError(approvalPauses.count);
          finalText = failedHonestly;
          localProgress.emit({ type: "status", summary: failedHonestly });
          break;
        }
        approvalPauses.count += 1;
        // ACC-07: the first gated build-scope call of a run asks for
        // the SCOPE, not just the step — its card carries the scope
        // text stating what the approval authorizes.
        const grantsBuildScope = !buildScopeAuthorized && isBuildScopeTool(toolCall.toolId);
        // Phase 3: browser mutations get an action-and-target description
        // so the in-chat approval card says what is being approved.
        const approvalReason = approvalReasonWithTarget(
          destructivePrep.reason ?? (grantsBuildScope
            ? buildScopeApprovalReason(toolCall.toolId)
            : await pauseReasonFor(
                toolCall.toolId,
                toolCall.inputs,
                permResult.reason ?? "Approval required",
              )),
          cfg.projectName,
          typeof toolCall.inputs.title === "string" ? toolCall.inputs.title : undefined,
        );
        localProgress.emit({
          type: "approval_required",
          toolId: toolCall.toolId,
          reason: approvalReason,
        });

        // The pre-mutation checkpoint is created BEFORE this pause (see
        // above), so the resumed run diffs the workspace truthfully instead
        // of reporting "unknown" ("could not verify whether files changed").
        // It is threaded through the pause result → paused-run record →
        // ResumeInput.existingCheckpoint.
        {
          // Pause the loop and return to the caller for approval — in AUTO
          // mode as well as ACT.
          //
          // AUTO previously SKIPPED any tool outside its safe set, feeding the
          // model an "approval required" error instead of asking the user. A
          // sensitive action was therefore unreachable in AUTO: the user was
          // never prompted, so `project.deploy` could never run. Pausing asks
          // the user instead, which still never grants AUTO more privilege
          // than ACT — the tool runs only after an explicit approval.
          //
          // The calls after this one in the batch were never executed. They
          // are captured as deferred calls on the pause so resume re-injects
          // them after the approved tool runs — approving one tool must not
          // silently drop the rest of the batch.
          return {
            finalText: `I need your approval to run \`${toolCall.toolId}\`. ${approvalReason}`,
            stepsUsed,
            totalDurationMs: Date.now() - startTime,
            toolCalls: toolCallLog,
            cancelled: false,
            events,
            checkpoint: checkpoint ?? undefined,
            // The paused run persists THIS checkpoint (the run baseline), so
            // the resumed run diffs the whole run's work — not merely what
            // landed after the gate — instead of reporting "unchanged"
            // while pre-pause writes sit inside the pause-side commit.
            baselineCheckpoint: baselineCheckpoint ?? checkpoint ?? undefined,
            // P0 R1: a failed checkpoint creation rides the pause
            // result into the persisted paused-run record, so the
            // resume can refuse this run explicitly.
            checkpointFailure: reportableCheckpointFailure(),
    modelTransitions: modelTransitions.length > 0 ? [...modelTransitions] : undefined,
    logicalRunId,
            // Observability (Part J): the run pauses here awaiting approval.
            runObservability: finishRunObservability(runObs, "awaiting_approval"),
            // The quality session snapshot rides at the TOP level too,
            // not only inside pendingApproval: the messages route
            // persists the paused run from this top-level field (the
            // same field the final return below populates), and the
            // pause return omitting it wrote quality_loop_state=NULL
            // for every approval-paused run — the resume then
            // re-derived the task scope from prose and a media run
            // came back as "standard" (round-8 diagnosis Q1).
            qualityLoopState: qualitySession ? snapshotQualityLoopSession(qualitySession) : undefined,
            pendingApproval: {
              toolId: toolCall.toolId,
              toolCallId: toolCall.toolCallId,
              inputs: toolCall.inputs,
              reason: approvalReason,
              pausedMessages: [...llmMessages],
              qualityLoopState: qualitySession ? snapshotQualityLoopSession(qualitySession) : undefined,
              deferredToolCalls: deferredCallsAfterBatchPause(llmResponse.toolCalls, toolCall.toolCallId),
              stepsUsedAtPause: stepsUsed,
              approvalPausesAtPause: approvalPauses.count,
              hadInterveningMutationAtPause: hasInterveningMutation,
              priorToolCalls: [...toolCallLog],
              grantsBuildScope,
              buildScopeApproved: buildScopeAuthorized,
              userConstraints: userConstraintsFromBrief(lastUserRequestText(llmMessages) ?? ""),
              // P0 R6: the destructive-action card data rides the pause.
              destructiveAction: destructivePrep.assessment,
            },
            finalMessages: [...llmMessages],
          };
        }

        // AUTO mode: auto-approve only explicitly safe operations.
        // If it reached here, the tool is NOT in the safe set — skip it.
        const result: ToolCallResult = {
          toolCallId: toolCall.toolCallId,
          toolId: toolCall.toolId,
          result: null,
          success: false,
          error: "Approval required — this operation is not in the AUTO-approve safe set",
        };
        llmMessages.push(buildToolResultMessage(result));
        continue;
      }

      // Loop detection — a repeated read-only call earns a bounded
      // corrective nudge (the content is already in context; spend the
      // step mutating). Exhausted read nudges still cancel honestly;
      // failed writes are bounded by the step budget instead.
      // The same-tool streak breaker (coordination fix) shares this
      // site and its nudge budget: identical inputs are not required
      // — a streak of successful calls to one non-writing tool with
      // varying inputs and no file written is the same loop wearing
      // different arguments.
      // Total-call cap (2026-12-01): the variation-proof backstop —
      // see TOTAL_TOOL_CALL_LIMIT. No call executes past it. An
      // unguarded run holding gathered read evidence settles through
      // answer synthesis at finalize; anything else is refused with
      // the budget notice and the model keeps its text turn.
      if (countExecutedToolCalls(toolCallRecords) >= TOTAL_TOOL_CALL_LIMIT) {
        const evidenceTool = lastSuccessfulReadToolId(toolCallRecords);
        if (!cfg.buildCapabilityGuard && evidenceTool !== null) {
          evidenceAnswerForced = true;
          evidenceToolId = evidenceTool;
          localProgress.emit({
            type: "status",
            summary: "Tool-call limit reached — answering from the work already gathered",
          });
          llmMessages.push(buildToolResultMessage(buildCallBudgetExhaustedResult(toolCall, totalCallLimitDescription())));
          break;
        }
        llmMessages.push(buildToolResultMessage(buildCallBudgetExhaustedResult(toolCall, totalCallLimitDescription())));
        continue;
      }

      // Research-round cap (2026-12-01): evidence-gathering calls are
      // bounded per run regardless of query variation — the breakers
      // below key on repeated inputs or success streaks, and a model
      // rotating near-duplicate queries slipped both (production:
      // 150+ web-search steps in a single question turn). Past the
      // cap the call does not execute: with usable evidence in hand
      // the run transitions to answer synthesis at finalize; without
      // any, the call is refused and the model must answer from what
      // it has or report the gap.
      if (
        toolDef.readOnly &&
        isEvidenceGatheringTool(toolCall.toolId) &&
        !hasInterveningMutation &&
        countEvidenceRounds(toolCallRecords) >= EVIDENCE_ROUND_LIMIT
      ) {
        if (hasGatheredEvidence(toolCallRecords, toolCall.toolId)) {
          evidenceAnswerForced = true;
          evidenceToolId = toolCall.toolId;
          localProgress.emit({
            type: "status",
            summary: "Research limit reached — answering from the results already gathered",
          });
          llmMessages.push(buildToolResultMessage(buildEvidenceSufficientResult(toolCall, llmMessages)));
          break;
        }
        llmMessages.push(buildToolResultMessage(buildCallBudgetExhaustedResult(toolCall, researchLimitDescription())));
        continue;
      }

      const inputsHash = hashInputs(toolCall.inputs);
      const exactRepeat = toolDef.readOnly && !batchHasMutatingSibling(llmResponse.toolCalls, toolCall.toolCallId, offerableTools) && detectRepeatedCalls(toolCallRecords, toolCall.toolId, inputsHash, hasInterveningMutation);
      // Equivalence (2026-12-01): the same research re-asked with
      // surface differences (case / spacing / punctuation) is the
      // same duplicate — the exact hash alone let it loop.
      const equivalentRepeat = !exactRepeat && toolDef.readOnly && !batchHasMutatingSibling(llmResponse.toolCalls, toolCall.toolCallId, offerableTools) && detectEquivalentRepeats(toolCallRecords, toolCall.toolId, hashEquivalentInputs(toolCall.inputs, toolCall.toolId), hasInterveningMutation);
      const identicalRepeat = exactRepeat || equivalentRepeat;
      const sameToolStreak = identicalRepeat || toolDef.readOnly || cfg.buildCapabilityGuard
        ? 0
        : countSameToolNonWritingStreak(toolCallRecords, toolCall.toolId);
      if (identicalRepeat || sameToolStreak >= SAME_TOOL_STREAK_LIMIT) {
        if (readLoopNudges < READ_LOOP_NUDGE_MAX) {
          readLoopNudges += 1;
          localProgress.emit({
            type: "status",
            summary: identicalRepeat
              ? `Repeated ${toolCall.toolId} — nudging the model to apply the change instead of re-reading`
              : `Repeated ${toolCall.toolId} — nudging the model to use the results already in context instead of fetching more`,
          });
          llmMessages.push(buildToolResultMessage(
            identicalRepeat ? buildReadLoopNudgeResult(toolCall, lastUserRequestText(llmMessages)) : buildSameToolStreakNudgeResult(toolCall, sameToolStreak),
          ));
          continue;
        }
        // Evidence recovery (2026-12-01): an evidence-gathering tool
        // looped past the nudge budget in an unguarded run, and the
        // run already holds proven results for it — cancelling here
        // throws away a finished research task and hands the user a
        // cancellation notice instead of the answer. Block the
        // duplicate, keep the evidence, and let finalize synthesize
        // the answer. Build-guarded runs keep the honest cancel: in
        // a build, gathered research is an input, never the answer.
        if (
          identicalRepeat &&
          !cfg.buildCapabilityGuard &&
          isEvidenceGatheringTool(toolCall.toolId) &&
          hasGatheredEvidence(toolCallRecords, toolCall.toolId)
        ) {
          evidenceAnswerForced = true;
          evidenceToolId = toolCall.toolId;
          localProgress.emit({
            type: "status",
            summary: `Duplicate ${toolCall.toolId} blocked — answering from the results already gathered`,
          });
          llmMessages.push(buildToolResultMessage(buildEvidenceSufficientResult(toolCall, llmMessages)));
          break;
        }
        cancelled = true;
        cancelReason = identicalRepeat
          ? `Repeated tool call detected: ${toolCall.toolId} called 3+ times with ${equivalentRepeat && !exactRepeat ? "equivalent" : "same"} inputs and no intervening mutation`
          : sameToolStreakCancelReason(toolCall.toolId, sameToolStreak);
        break;
      }

      // Stop must also stop in-flight tool work: never start a tool call
      // once the caller has aborted.
      if (cfg.signal?.aborted) {
        cancelled = true;
        cancelReason = abortCancelReason(cfg.signal);
        break;
      }

      // Execute the tool
      localProgress.emit({ type: "tool_start", toolId: toolCall.toolId, summary: `${toolCall.toolId}` });

      const toolStartTime = Date.now();
      let result: ToolCallResult;

      try {
        // Use the registry's execute method, passing transport for V2 handlers
        const execResult = await toolRegistry.execute(toolCall.toolId, withUserScopeForBrowserTools(toolCall.toolId, toolCall.inputs, cfg.userId ?? actionContextFrom(cfg)?.userId, cfg.conversationId ?? actionContextFrom(cfg)?.conversationId), {
          hasApproval: !requiresApproval,
          availableCapabilities,
          transport,
          signal: cfg.signal,
          actionContext: actionContextFrom(cfg),
          userRequestText: lastUserRequestText(llmMessages),
        });

        if (execResult.ok) {
          // Handlers use a structured { success: false, error } payload for
          // domain failures that do not throw (for example a lost terminal
          // connection).  The registry call itself succeeded, but the tool
          // operation did not.  Do not turn that into mutation evidence or a
          // false completed build.
          const handlerError = handlerFailureError(execResult.result);
          result = {
            toolCallId: toolCall.toolCallId,
            toolId: toolCall.toolId,
            result: execResult.result,
            success: handlerError === null,
            ...(handlerError !== null ? { error: handlerError } : {}),
          };
        } else {
          result = {
            toolCallId: toolCall.toolCallId,
            toolId: toolCall.toolId,
            result: null,
            success: false,
            error: execResult.error,
          };
        }
      } catch (err) {
        result = {
          toolCallId: toolCall.toolCallId,
          toolId: toolCall.toolId,
          result: null,
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      // Cancellation honesty: the abort fired while this MUTATING call
      // was in flight and the execution layer cut it off — the work
      // behind it is unconfirmed, so the run cannot claim a clean stop.
      if (!toolDef.readOnly && cfg.signal?.aborted && !result.success && isExecutionCutoffError(result.error)) {
        cleanupPending = true;
      }

      const toolDuration = Date.now() - toolStartTime;

      // Record for loop detection
      toolCallRecords.push({
        toolId: toolCall.toolId,
        inputsHash,
        inputsEquivHash: hashEquivalentInputs(toolCall.inputs, toolCall.toolId),
        resultHash: hashResult(result.result),
        step: stepsUsed,
        success: mutationSucceeded(result),
        mutating: !toolDef.readOnly,
      });

      // Track mutations
      if (!toolDef.readOnly) {
        if (mutationSucceeded(result)) hasInterveningMutation = true;
        batchHasMutation = true;
      }

      // Log the call — enriched with the persisted-truth evidence the
      // completion verdict uses: the workspace paths the call declared, and
      // (for file mutations) what a post-call read-back actually confirmed.
      // The read-back runs with or without a quality session, since it is
      // the strongest "the bytes are really on disk" signal and the only
      // one that works on gitless (static) workspaces.
      const summary = summarizeToolResult(toolCall.toolId, result.result);
      const mutationCheck = await verifyMutationReadBack(
        transport,
        toolCall.toolId,
        toolCall.inputs,
        result.success && !toolDef.readOnly,
        result.result,
      );
      if (result.success && !toolDef.readOnly) {
        executedMutations.set(dedupeKey, { result, persisted: mutationCheck?.verified ?? undefined });
      }
      toolCallLog.push({
        toolId: toolCall.toolId,
        success: result.success,
        summary,
        mutating: !toolDef.readOnly,
        paths: !toolDef.readOnly ? declaredMutationPaths(toolCall.inputs, result.result) : undefined,
        persisted: mutationCheck?.verified ?? undefined,
      });
      if (result.success) {
        noteWrittenFileContent(writtenFiles, toolCall.toolId, toolCall.inputs);
        noteWrittenHash(writtenHashes, toolCall.toolId, toolCall.inputs, result.result);
      }
      // Observability (Part J): record the tool call for the run record.
      recordObsToolCall(runObs, {
        toolId: toolCall.toolId,
        success: result.success,
        summary: summary.slice(0, 200),
        mutating: !toolDef.readOnly,
        latencyMs: toolDuration,
        errorClass: result.success ? undefined : "tool_error",
      });
      // Friendly Activity label for the UI (Part J).
      localProgress.emit({
        type: "status",
        summary: friendlyActivityLabel(toolCall.toolId),
      });
      const deploymentOutcome = readDeploymentOutcome(toolCall.toolId, result.result);
      if (deploymentOutcome) {
        // Verification evidence (Part J): a deployment produced a live URL.
        recordVerificationEvidence(runObs, "deployment", deploymentOutcome.publicUrl);
      }
      completedDeployment = deploymentOutcome ?? completedDeployment;
      const chatImage = readChatImageOutcome(toolCall.toolId, result.result);
      if (chatImage) chatImages.push(chatImage);
      if (qualitySession) {
        noteToolResult(
          qualitySession,
          toolCall.toolId,
          { success: result.success, result: result.result, mutating: !toolDef.readOnly, summary },
          transport.workspaceId,
        );
        noteReadBackToSession(qualitySession, toolCall.toolId, mutationCheck, cfg.isStaticWorkspace);
      }
      await maybeEnrichStaticSiteVisuals(
        transport,
        { toolId: toolCall.toolId, inputs: toolCall.inputs, success: result.success, readOnly: toolDef.readOnly, result: result.result },
        qualitySession,
        cfg.isStaticWorkspace,
        localProgress,
        writtenHashes,
      );

      localProgress.emit({
        type: "tool_result",
        toolId: toolCall.toolId,
        success: result.success,
        summary,
        durationMs: toolDuration,
      });

      // Add result to conversation
      llmMessages.push(buildToolResultMessage(result));

      // Check output size limit — model output produced in THIS run
      // only (see modelOutputCharsSince); the prompt, history and tool
      // results are inputs and never count against the output budget.
      if (modelOutputCharsSince(llmMessages, outputBaselineIndex) > cfg.maxOutputChars) {
        cancelled = true;
        cancelReason = `Max output exceeded (${cfg.maxOutputChars} chars)`;
        break;
      }
    }

    if (cancelled) break;
    if (!failedHonestly && toolCallLog.some((c) => c.toolId === "site.compose" && c.success) && !/\b(deploy|publish|go live)\b/i.test(userMessage.replace(/\b(?:do not|don't|dont|never|without|no)\s+(?:publish|deploy|ship|release)\b/gi, ""))) {
      finalText = "Done — I built your page and it is written in your project. Open Preview to see it. Publishing is a separate step when you are ready.";
      break;
    }
    // Evidence recovery exits the step loop too — finalize owes the
    // user a synthesized answer from the gathered evidence.
    if (evidenceAnswerForced) break;
    // P0 R6: a destructive-loop stop inside the batch settles the run
    // failed — exit before any further step (the resume loop's
    // post-batch check does the same for its breaker).
    if (failedHonestly) break;

    // Early bounded capability guard (BUILD runs only): a model that keeps
    // emitting tool calls but never file-writing calls is ruled out within
    // ~buildGuardMaxSteps steps instead of burning the run budget. The
    // cohere/north-mini-code incident (45 minutes, zero files) is exactly
    // what this prevents. Zero-tool-call steps never reach here — they go
    // through the resolveZeroToolCalls stall handling above.
    if (buildGuardMaxSteps > 0) {
      // J3 repair (2026-11-27): the guard answers one question — can
      // any available model write files at all? Once a build write has
      // verifiably landed, the run itself has answered yes, and the
      // guard stands down for the rest of the run: post-write steps
      // (preview polls, verification reads) must not consume the
      // build-model chain or settle the run NO_BUILD_CAPABLE_MODEL.
      // Staging Journey 3 wrote index.html twice, then polled
      // preview.status 60 times; the purely consecutive streak walked
      // all nine build models and failed a built site with a sentence
      // its own log disproved. The evidence pair is the same one the
      // post-loop guard verdict below consults. Pre-write behavior is
      // unchanged: threshold, exclusions, health recording, hint
      // charging, and exhaustion proceed exactly as before until a
      // write lands.
      const buildWriteLanded =
        hasLandedBuildWrite(toolCallLog) ||
        hasSuccessfulFileWriteInHistory(cfg.initialMessages ?? []);
      const stepCalls = toolCallLog.slice(toolCallLogLenBeforeBatch);
      const fileWrites = stepCalls.filter((c) => isFileWritingTool(c.toolId)).length;
      if (fileWrites > 0) {
        buildGuardZeroWriteSteps = 0;
        buildGuardWindowModels.clear();
      } else if (!buildWriteLanded) {
        buildGuardZeroWriteSteps++;
        const serving = findModelRecord(llmResponse.provider ?? "unknown", llmResponse.model);
        buildGuardWindowModels.add(serving?.canonicalId ?? "");
        buildGuardWindowProvider = llmResponse.provider ?? "unknown";
        buildGuardWindowModel = llmResponse.model;
      }

      if (!buildWriteLanded && buildGuardZeroWriteSteps >= buildGuardMaxSteps) {
        const distinctModels = [...buildGuardWindowModels].filter((id) => id !== "");
        const reason = `${buildGuardZeroWriteSteps} consecutive steps with tool calls but zero file-writing calls`;
        let excludedCanonicalId: string | undefined;
        if (distinctModels.length === 1) {
          // The whole window was served by one registry model: rule it out
          // for this run. The registry records the failure (learns), and a
          // 10-minute model cooldown keeps the per-step router off it for
          // the rest of this run's budget.
          excludedCanonicalId = distinctModels[0];
          buildGuardExcluded.add(excludedCanonicalId);
          recordHealthOutcome(excludedCanonicalId, false, "no_file_write_calls");
          recordModelFailure(buildGuardWindowProvider, buildGuardWindowModel);
          buildGuardTried.push({ canonicalId: excludedCanonicalId, reason });
        } else if (
          distinctModels.length === 0 &&
          buildGuardHintCanonicalId &&
          !buildGuardExcluded.has(buildGuardHintCanonicalId)
        ) {
          // The window's serving model is not in the registry (a
          // substituted or custom route), so there is no serving
          // model to rule out — without a growing exclusion the guard
          // would re-switch to the same hint until the run budget
          // died. Charge the window to the model the guard itself
          // requested for it (the active hint): run-local exclusion
          // only, no health recording — the hinted model did not
          // provably fail, the route simply never served it.
          excludedCanonicalId = buildGuardHintCanonicalId;
          buildGuardExcluded.add(excludedCanonicalId);
          buildGuardTried.push({
            canonicalId: excludedCanonicalId,
            reason: `${reason} (serving model unmapped; charged to the requested build model)`,
          });
        } else {
          buildGuardTried.push({
            canonicalId: distinctModels.length === 0 ? "unmapped" : distinctModels.join("+"),
            reason: `${reason} (serving model changed mid-window)`,
          });
        }
        localProgress.emit({
          type: "build_model_incompatible",
          canonicalId: excludedCanonicalId ?? "unmapped",
          provider: buildGuardWindowProvider,
          stepsObserved: buildGuardZeroWriteSteps,
          zeroWriteSteps: buildGuardZeroWriteSteps,
          reason: "no_file_write_calls_in_window",
        });

        // P1: entitlement-aware. The guard must never switch an unentitled run
        // onto a LITT_PAID registry model that planBasicRoutes would refuse to
        // route to — that combination ends the run with NO_BUILD_CAPABLE_MODEL.
        const next = selectBuildModel(buildGuardExcluded, {
          allowLittPaidProviders: cfg.allowLittPaidProviders,
        });
        if (!next) {
          const listing = buildGuardTried.map((t) => `- ${t.canonicalId}: ${t.reason}`).join("\n");
          modelFailed = NO_BUILD_CAPABLE_MODEL;
          // J3 repair, Rank 2 (truthfulness, defense in depth): the
          // stand-down above makes this assembly unreachable once a
          // write has landed — but if landed-write evidence exists
          // here anyway, the verdict must not claim no model produced
          // a file-writing call when the run's own log proves one did
          // (the staging J3 failure_message was false about the run).
          modelFailureText = buildWriteLanded
            ? `No build-capable model is available. Models tried:\n${listing}\n` +
              `Files were written during this run, but no model produced further file-writing calls within the bounded window, so the run stops instead of burning the budget.`
            : `No build-capable model is available. Models tried:\n${listing}\n` +
              `No model produced a file-writing tool call within the bounded window, so the run stops instead of burning the budget.`;
          finalText = buildWriteLanded
            ? "I couldn't finish this build: files were written, but the run stalled before completing. " +
              "Your project and everything completed so far are preserved — try again later or pick a different model."
            : "I couldn't complete this build: none of the available models produced file-writing tool calls. " +
              "Your project and everything completed so far are preserved — try again later or pick a different model.";
          localProgress.emit({
            type: "status",
            summary: buildWriteLanded
              ? "Stopping: the build stalled after files were written."
              : "Stopping: no build-capable model produced file-writing tool calls.",
          });
          break;
        }
        // Continue the SAME conversation on the next eligible build model —
        // the hint routes through planBasicRoutes on the following step.
        buildGuardModelHint = next.providerModelId;
        buildGuardHintCanonicalId = next.canonicalId;
        // P0 R4: the guard switch is a model transition — record it
        // with its reason (the excluded model produced no file writes).
        recordModelTransition(modelTransitions, localProgress, {
          from: excludedCanonicalId ?? requestedModel ?? "unknown",
          to: next.canonicalId,
          provider: next.provider,
          reason: "no_file_write_calls",
          step: stepsUsed,
        });
        localProgress.emit({
          type: "status",
          summary: `Switching build model to ${next.canonicalId} — the previous model produced no file writes in ${buildGuardZeroWriteSteps} steps.`,
        });
        buildGuardZeroWriteSteps = 0;
        buildGuardWindowModels.clear();
      }
    }

    // Reset mutation flag after batch
    if (!batchHasMutation) {
      mutationBatchPending = false;
    }

    // ACC-01 F9: after a mutation batch, verify the exact text the
    // user asked for actually landed in the edited file. On a miss,
    // feed the mismatch back ONCE (the loop's own continuation is the
    // repair mechanism) so the model can fix its own near-miss —
    // a stray character or dropped space — before finishing. The
    // tail check below has the final word if it still isn't there.
    if (
      batchHasMutation &&
      !literalRepairFeedbackGiven &&
      !cancelled &&
      !modelFailed &&
      !failedHonestly
    ) {
      const literalCheck = await checkRequestedLiteral({
        instruction: userMessage,
        candidatePaths: successfulMutationPaths(toolCallLog),
        readFile: (path) => readFileFresh(transport, path, writtenHashes),
      });
      if (literalCheck.applies && !literalCheck.found && literalCheck.literal) {
        literalRepairFeedbackGiven = true;
        llmMessages.push({
          role: "user",
          origin: "internal",
          content: requestedLiteralRepairPrompt(literalCheck.literal, literalCheck.checkedFiles),
        });
        localProgress.emit({
          type: "status",
          summary: "The requested text wasn't in the edited file — asking for a fix before this can be called done.",
        });
      }
    }

    // ACC-02 Defect A: after a mutation batch, verify the page's text
    // would actually be VISIBLE under the colors the document itself
    // declares — the Run 2 build shipped a tagline and opening-hours
    // times as light text on a light background while reporting a
    // dark theme. On a clear violation, feed the mismatch back ONCE
    // so the model can repair its own CSS before finishing; the tail
    // check below has the final word.
    if (
      batchHasMutation &&
      !contrastRepairFeedbackGiven &&
      !cancelled &&
      !modelFailed &&
      !failedHonestly
    ) {
      const contrastCheck = await checkTextContrast({
        candidatePaths: successfulMutationPaths(toolCallLog),
        readFile: (path) => readFileFresh(transport, path, writtenHashes),
      });
      if (contrastCheck.applies && contrastCheck.violations.length > 0) {
        contrastRepairFeedbackGiven = true;
        llmMessages.push({
          role: "user",
          origin: "internal",
          content: textContrastRepairPrompt(contrastCheck.violations),
        });
        localProgress.emit({
          type: "status",
          summary: "Some text in the page would be invisible — asking for a fix before this can be called done.",
        });
      }
      // ACC-06a item 1: runtime-decided colors get NO repair feedback.
      // The checker cannot judge them, so pressuring the model to
      // rewrite a page it cannot verify only invites destructive
      // churn; the tail check records a pass-with-note instead.
    }

    // ACC-08 Defect 2b: after a mutation batch, judge the page's
    // declared layout for the desktop-collapse shape — a page-level
    // wrapper capped at phone width (Run 1 on ba16d435 rendered in a
    // ~230px column at desktop width while looking right on a phone).
    // On a proven cap, feed the fix back ONCE so the model can repair
    // its own HTML before finishing; the tail check has the final word.
    if (
      batchHasMutation &&
      !layoutRepairFeedbackGiven &&
      !cancelled &&
      !modelFailed &&
      !failedHonestly
    ) {
      const layoutCheck = await checkRenderedLayout({
        candidatePaths: successfulMutationPaths(toolCallLog),
        readFile: (path) => readFileFresh(transport, path, writtenHashes),
      });
      if (layoutCheck.applies && layoutCheck.violations.length > 0) {
        layoutRepairFeedbackGiven = true;
        llmMessages.push({
          role: "user",
          origin: "internal",
          content: renderedLayoutRepairPrompt(layoutCheck.violations),
        });
        localProgress.emit({
          type: "status",
          summary: "The page layout would collapse into a narrow column on desktop — asking for a fix before this can be called done.",
        });
      }
    }

    // Per-step timing: total step duration + cumulative elapsed, so the work log
    // can show exactly where the minutes went on a slow build.
    localProgress.emit({
      type: "step_timing",
      step: stepsUsed,
      stepDurationMs: Date.now() - stepStartTime,
      elapsedMs: Date.now() - startTime,
    });
  }

  // The guard verdict below pronounces on file writing, but tool success
  // flags cannot see every write: a file created through a shell command
  // (terminal.execute), or written by a handler that reported failure
  // after the bytes landed, leaves no successful file-writing call in
  // the log — yet the workspace demonstrably changed (Step 6 proof,
  // 2026-11-14: the marker file landed in the project while the run
  // still failed with the no-write sentence, and the work log could
  // only say "could not verify"). Before failing a run on that
  // sentence, ask the workspace itself: a checkpoint diff reporting
  // changes is proof a file-writing operation landed, and the sentence
  // must not fire. The probe runs only when the flag check already
  // failed, so verified builds pay nothing for it.
  let guardWorkspaceEvidence: Awaited<ReturnType<typeof computeWorkspaceChange>> | undefined;
  if (cfg.buildCapabilityGuard && !cancelled && !modelFailed && !failedHonestly &&
      !hasLandedBuildWrite(toolCallLog) &&
      !hasSuccessfulFileWriteInHistory(cfg.initialMessages ?? [])) {
    const guardAttemptedMutation = toolCallLog.some((call) => call.mutating);
    if (baselineCheckpoint || checkpoint || guardAttemptedMutation) {
      guardWorkspaceEvidence = await computeWorkspaceChange(
        transport,
        baselineCheckpoint ?? checkpoint ?? null,
      );
    }
  }

  if (cfg.buildCapabilityGuard && !cancelled && !modelFailed && !failedHonestly &&
      guardWorkspaceEvidence?.status !== "changed" &&
      !hasLandedBuildWrite(toolCallLog) &&
      !hasSuccessfulFileWriteInHistory(cfg.initialMessages ?? [])) {
    failedHonestly = "The build produced no successful file-writing operation, so it is not complete.";
    finalText = failedHonestly;
  }

  // ACC-01 F9 — the final word on edit runs that named a literal
  // target text: if the requested text still isn't in any file the
  // run mutated (read back from the workspace, never the model's
  // narration), the run has NOT done what was asked — settle it
  // honestly as failed instead of reporting a corrupted edit as
  // success. Runs that specified no literal, or whose files can't be
  // read back, are untouched by this check.
  if (!cancelled && !failedHonestly) {
    const literalCheck = await checkRequestedLiteral({
      instruction: userMessage,
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
    });
    if (literalCheck.applies && !literalCheck.found && literalCheck.literal) {
      failedHonestly = requestedLiteralFailureMessage(literalCheck.literal);
      finalText = failedHonestly;
    }
  }

  // P0 R7 — content/instruction separation: the run's own instruction
  // text and internal execution markers must never appear in a
  // generated page. The 2026-11-26 acceptance rebuild pasted the
  // user's repair message verbatim into the site's footer and the run
  // reported success; a proven leak settles the run honestly as
  // failed instead of shipping internal text as website content.
  if (!cancelled && !failedHonestly) {
    const leakCheck = await checkInstructionLeakage({
      instructions: [userMessage],
      // Coordination fix (c): the loop's own injected messages are
      // internal content (provenance marker) — checked with no
      // quoted-content exemption, never treated as the customer's.
      internalInstructions: llmMessages
        .filter((m) => m.origin === "internal")
        .map((m) => m.content),
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
    });
    if (leakCheck.applies && leakCheck.leaked.length > 0) {
      failedHonestly = instructionLeakageFailureMessage(leakCheck.leaked);
      finalText = failedHonestly;
    }
  }

  // ACC-02 Defect A — the final word on invisible text: if a page the
  // run wrote still declares text with almost no contrast against
  // the background behind it (read back from the workspace, judged on
  // the document's own CSS), the page is not readable and the run has
  // NOT produced a finished site — settle it honestly as failed
  // instead of reporting an invisible page as a successful build.
  // ACC-06a item 1 (supersedes the ACC-03 settlement): colors decided
  // at runtime by the Tailwind compiler are NOT statically decidable
  // evidence, so they can never fail the build — the run passes and
  // the unverifiable scope rides the closing text as a note. Only a
  // statically decidable violation fails the run.
  let contrastNote: string | undefined;
  if (!cancelled && !failedHonestly) {
    const contrastCheck = await checkTextContrast({
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
    });
    if (contrastCheck.applies && contrastCheck.violations.length > 0) {
      // FR-072: stream the verdict like its sibling read-back judges
      // so the raw judge detail rides the build_result event into the
      // durable run record while the customer message speaks plainly.
      localProgress.emit({
        type: "build_result",
        check: "Text contrast",
        passed: false,
        errorCount: contrastCheck.violations.length,
        diagnostics: textContrastDiagnostics(contrastCheck.violations),
      });
      failedHonestly = textContrastFailureMessage(contrastCheck.violations);
      finalText = failedHonestly;
    } else if (contrastCheck.applies && contrastCheck.unverifiableFiles.length > 0) {
      contrastNote = textContrastUnverifiableNote(contrastCheck.unverifiableFiles);
    }
  }

  // ACC-08 Defect 2b — the final word on desktop layout: if a page
  // the run wrote wraps its whole content in a wrapper capped at
  // phone width, the site collapses into a narrow column on every
  // desktop screen — settle honestly failed, exactly like a contrast
  // violation. The verdict streams as a "Layout" build_result so
  // Jobs shows it beside the project checks.
  if (!cancelled && !failedHonestly) {
    const layoutCheck = await checkRenderedLayout({
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
    });
    if (layoutCheck.applies) {
      localProgress.emit({
        type: "build_result",
        check: "Layout",
        passed: layoutCheck.violations.length === 0,
        ...(layoutCheck.violations.length > 0 ? { errorCount: layoutCheck.violations.length, diagnostics: renderedLayoutDiagnostics(layoutCheck.violations) } : {}),
      });
      if (layoutCheck.violations.length > 0) {
        failedHonestly = renderedLayoutFailureMessage(layoutCheck.violations);
        finalText = failedHonestly;
      }
    }
  }

  // ACC-10 Defect 3 — the quality floor, beside the layout judge: a
  // full page with no styling at all, or raw markdown left in the
  // HTML, is not a finished site and must not settle as one
  // (Acceptance Run 1 on 4adcdd4c settled "Complete" on bare HTML).
  // The verdict streams as a "Site quality" build_result so Jobs
  // shows it beside the layout verdict.
  if (!cancelled && !failedHonestly) {
    const qualityCheck = await checkSiteQuality({
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
    });
    if (qualityCheck.applies) {
      localProgress.emit({
        type: "build_result",
        check: "Site quality",
        passed: qualityCheck.violations.length === 0,
        ...(qualityCheck.violations.length > 0 ? { errorCount: qualityCheck.violations.length, diagnostics: siteQualityDiagnostics(qualityCheck.violations) } : {}),
      });
      if (qualityCheck.violations.length > 0) {
        failedHonestly = siteQualityFailureMessage(qualityCheck.violations);
        finalText = failedHonestly;
      }
    }
  }

  // Design Intelligence Tranche 1 — the header/nav judge (recovered
  // from branch 5c40d376, wired here for the first time), the shared
  // design-contract judge, and the completeness checks, beside the
  // other read-back judges. Header and contract violations settle
  // honestly failed, exactly like a contrast violation; completeness
  // gaps ride the closing text as a loud note (the build still
  // counts — Larry's checks ruling) via completenessNote below.
  let completenessNote: string | undefined;
  // Run-5: fact-gap placeholder flags from the fabrication settlement
  // below; rides the closing text when the build completes.
  let placeholderNote: string | undefined;
  if (!cancelled && !failedHonestly) {
    const specForChecks = await loadProjectDesignSpec(cfg.qualityLoop?.projectId, cfg.qualityLoop?.userId);
    const headerCheck = await checkHeaderNav({
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
      navPattern: specForChecks?.navPattern,
    });
    if (headerCheck.applies) {
      localProgress.emit({
        type: "build_result",
        check: "Header/nav",
        passed: headerCheck.violations.length === 0,
        ...(headerCheck.violations.length > 0 ? { errorCount: headerCheck.violations.length, diagnostics: headerNavDiagnostics(headerCheck.violations) } : {}),
      });
      if (headerCheck.violations.length > 0) {
        failedHonestly = headerNavFailureMessage(headerCheck.violations);
        finalText = failedHonestly;
      }
    }
  }
  if (!cancelled && !failedHonestly) {
    const contractCheck = await checkDesignContract({
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
    });
    if (contractCheck.applies) {
      localProgress.emit({
        type: "build_result",
        check: "Design contract",
        passed: contractCheck.violations.length === 0,
        ...(contractCheck.violations.length > 0 ? { errorCount: contractCheck.violations.length, diagnostics: designContractDiagnostics(contractCheck.violations) } : {}),
      });
      if (contractCheck.violations.length > 0) {
        failedHonestly = designContractFailureMessage(contractCheck.violations);
        finalText = failedHonestly;
      }
    }
  }

  // FR-007 (2026-12-05) — the image topic judge, beside the other
  // read-back judges: the final written page's image descriptors
  // (slot keywords + img alts) are judged against the topic pack the
  // project's design spec recorded, so a wrong-topic photo that
  // bypassed plan validation still settles the run honestly failed.
  if (!cancelled && !failedHonestly) {
    const specForTopics = await loadProjectDesignSpec(cfg.qualityLoop?.projectId, cfg.qualityLoop?.userId);
    const topicPack = specForTopics?.businessCategory
      ? (await import("./topic-packs")).getPack(specForTopics.businessCategory) ?? null
      : null;
    if (topicPack) {
      const topicCheck = await checkImageTopics({
        candidatePaths: successfulMutationPaths(toolCallLog),
        readFile: (path) => readFileFresh(transport, path, writtenHashes),
        pack: topicPack,
      });
      if (topicCheck.applies) {
        localProgress.emit({
          type: "build_result",
          check: "Image topics",
          passed: topicCheck.violations.length === 0,
          ...(topicCheck.violations.length > 0 ? { errorCount: topicCheck.violations.length, diagnostics: imageTopicDiagnostics(topicCheck.violations) } : {}),
        });
        if (topicCheck.violations.length > 0) {
          failedHonestly = imageTopicFailureMessage(topicCheck.violations);
          finalText = failedHonestly;
        }
      }
    }
  }
  // FR-074 (2026-12-05) — the fabrication guard, beside the other
  // read-back judges: the same validateNoFabricatedContent the
  // publish gate runs, over the files this run just wrote, so
  // invented facts (ratings, review counts, years claims, fresh
  // testimonials, placeholder contacts) settle the build honestly
  // failed HERE — before the customer sees a "ready" preview —
  // instead of first surfacing at the publish door.
  if (!cancelled && !failedHonestly) {
    const fabricationFacts = await providedFactsForFabricationCheck(cfg);
    const fabricationCheck = await checkFabricatedContent({
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
      providedFacts: fabricationFacts,
    });
    if (fabricationCheck.applies) {
      let fabricationViolations = fabricationCheck.violations;
      if (fabricationViolations.length > 0) {
        await diagLocalLog(`fabrication violations=${JSON.stringify(fabricationViolations.map((v) => `${v.section}: ${v.message} [matched: ${v.matched}]`)).slice(0, 900)}`);
        // Run-5 settlement (Larry ruling 2026-12-19): violations that
        // are ALL fact gaps (unverified price / hours / phone / email
        // / address) settle by placeholder substitution and the build
        // finishes with flags; anything else still fails honestly.
        const placeholderSettlement = await applyPlaceholderSettlement({
          candidatePaths: successfulMutationPaths(toolCallLog),
          transport,
          writtenHashes,
          providedFacts: fabricationFacts,
          violations: fabricationViolations,
        });
        if (placeholderSettlement.applied) {
          placeholderNote = placeholderFlagsNote(placeholderSettlement.substitutions);
          await diagLocalLog(`fabrication placeholder settlement: ${JSON.stringify(placeholderSettlement.substitutions.map((s) => `${s.kind}: ${s.original} -> ${s.placeholder}`)).slice(0, 900)}`);
          fabricationViolations = [];
        } else {
          fabricationViolations = placeholderSettlement.remainingViolations;
        }
      }
      localProgress.emit({
        type: "build_result",
        check: "Fabricated content",
        passed: fabricationViolations.length === 0,
        ...(fabricationViolations.length > 0 ? { errorCount: fabricationViolations.length } : {}),
      });
      if (fabricationViolations.length > 0) {
        failedHonestly = fabricationFailureMessage(fabricationViolations);
        finalText = failedHonestly;
      }
    }
  }
  if (!cancelled && !failedHonestly) {
    const completenessCheck = await checkSiteCompleteness({
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
    });
    if (completenessCheck.applies) {
      localProgress.emit({
        type: "build_result",
        check: "Completeness",
        passed: completenessCheck.violations.length === 0,
        ...(completenessCheck.violations.length > 0 ? { errorCount: completenessCheck.violations.length } : {}),
      });
      if (completenessCheck.violations.length > 0) {
        completenessNote = siteCompletenessNote(completenessCheck.violations);
      }
    }
  }

  // Run-7 headline judge — beside the other read-back judges: a
  // headline edit is verified on the persisted page's visible <h1>
  // (re-read after the edit), a title-only edit is completed on the
  // visible headline, and an unconfirmable headline fails honestly
  // instead of riding the model's unverified claim into the closing
  // text. The verified note joins the closing facts below.
  let headlineNote: string | undefined;
  if (!cancelled && !failedHonestly) {
    const headlineSettlement = await settleHeadlineEdit({
      userMessage,
      transport,
      writtenHashes,
      candidatePaths: successfulMutationPaths(toolCallLog),
    });
    if (headlineSettlement.failure) {
      failedHonestly = headlineSettlement.failure;
      finalText = failedHonestly;
    } else if (headlineSettlement.note) {
      headlineNote = headlineSettlement.note;
    }
  }

  // Run-8 brief-services judge — beside the headline judge: the
  // persisted page is checked against the brief's own service
  // list, missing brief items are completed from the brief's
  // words, and the verified note (present / completed / still
  // missing named / additions named as additions) joins the
  // closing facts below.
  let servicesNote: string | undefined;
  if (!cancelled && !failedHonestly) {
    const servicesSettlement = await settleBriefServices({
      userMessage,
      transport,
      writtenHashes,
      candidatePaths: successfulMutationPaths(toolCallLog),
      runStart: runStartSnapshot,
    });
    if (servicesSettlement.passed !== undefined) {
      localProgress.emit({
        type: "build_result",
        check: "Brief services",
        passed: servicesSettlement.passed,
      });
    }
    if (servicesSettlement.note) servicesNote = servicesSettlement.note;
  }

  // Run-9 brief-sections judge — beside the services judge: the
  // brief's requested gallery against the persisted page (section
  // present? photo minimum met?), so a build that shipped no
  // gallery over a brief that asked for one carries the gap in
  // its build_result and its closing instead of an unqualified
  // "Done".
  let galleryNote: string | undefined;
  if (!cancelled && !failedHonestly) {
    const gallerySettlement = await settleBriefSections({
      userMessage,
      transport,
      writtenHashes,
      candidatePaths: successfulMutationPaths(toolCallLog),
    });
    if (gallerySettlement.passed !== undefined) {
      localProgress.emit({
        type: "build_result",
        check: "Brief gallery",
        passed: gallerySettlement.passed,
      });
    }
    if (gallerySettlement.note) galleryNote = gallerySettlement.note;
  }

  // Run-scope diff (independent review of round 3, item 6): the
  // before/after evidence layer behind the placement scope. A
  // build run reports its full change set as expected scope; a
  // targeted run gets every change outside its ask NAMED in the
  // closing — the repeat's headline edit quietly gaining a
  // gallery photo is exactly what this exists to catch. Emitted
  // as a build_result check only when unrelated changes exist,
  // so clean runs keep their existing check shape.
  let scopeNote: string | undefined;
  let scopeConfinedElements: string[] | undefined;
  if (!cancelled && !failedHonestly && runStartSnapshot) {
    const scopeSettlement = await settleRunScopeDiff({
      snapshot: runStartSnapshot,
      transport,
      scope: enrichPlacementScopeForRequest(userMessage, {
        projectState: runStartSnapshot.hadBuiltPage ? "existing" : "fresh",
      }),
      mutationPaths: successfulMutationPaths(toolCallLog),
    });
    scopeConfinedElements = scopeSettlement.confinedElements;
    if (scopeSettlement.unrelated) {
      localProgress.emit({
        type: "build_result",
        check: "Change scope",
        passed: false,
      });
    }
    if (scopeSettlement.note) scopeNote = scopeSettlement.note;
  }

  // ACC-07 Item 2 — automatic checks: a build that landed mutations
  // runs all seven project checks before it may settle (see
  // runCompletionChecks). A failed check settles the run honestly
  // failed, exactly like a contrast violation. ACC-08: checks that
  // could not run settle the run completed with a LOUD note (Larry's
  // ruling) — checksNote rides the closing text below.
  let checksNote: string | undefined;
  if (
    !cancelled &&
    !failedHonestly &&
    hasInterveningMutation &&
    toolCallLog.some((t) => t.success && t.mutating)
  ) {
    const completionChecks = await runCompletionChecks({ cfg, localProgress, loop: "initial" });
    if (completionChecks.failureMessage) {
      failedHonestly = completionChecks.failureMessage;
      finalText = failedHonestly;
    }
    if (completionChecks.note) {
      checksNote = completionChecks.note;
    }
  }
  if (completenessNote) {
    checksNote = checksNote ? `${checksNote}\n\n${completenessNote}` : completenessNote;
  }

  // Run build-fix loop if mutations were made and enabled
  let buildFixResult: BuildFixLoopResult | undefined;
  if (cfg.enableBuildFix && !cfg.isStaticWorkspace && hasInterveningMutation && !cancelled) {
    localProgress.emit({ type: "phase", phase: "build_fix", step: stepsUsed });
    buildFixResult = await runBuildFixLoop(transport, localProgress, {
      onRepair: createAutonomousRepairCallback(transport, cfg.systemPrompt, toolDefs, startTime + cfg.maxRuntimeMs, cfg.signal, cfg.executionMode, undefined, actionContextFrom(cfg), cfg.allowLittPaidProviders),
    });
  }

  // Evidence-answer recovery (2026-12-01): the loop exited through
  // the duplicate / research-cap path — the run holds gathered
  // research and owes the user an answer, not a cancellation.
  // Synthesize it now (forced tool-free completion through the run's
  // own routes; the deterministic grounded partial answer is the
  // fallback inside attemptEvidenceAnswer).
  if (evidenceAnswerForced && !finalText && !cancelled) {
    const evidenceAnswer = await attemptEvidenceAnswer({
      cfg,
      llmMessages,
      toolId: evidenceToolId ?? "web.search",
      model: lastServedModel ?? cfg.model,
      startTime,
      localProgress,
    });
    if (evidenceAnswer) finalText = evidenceAnswer;
  }

  // Finalize
  if (stepsUsed >= cfg.maxSteps && !cancelled && !finalText) {
    cancelled = true;
    cancelReason = `Max steps reached (${cfg.maxSteps})`;
  }

  // Surface build-fix failures in the final text so callers cannot
  // accidentally report success when validation did not pass.
  // Never fabricate a completion claim. When the model produced no text,
  // report what the evidence supports instead of asserting success.
  // Closing-summary repair: a run that landed real changes but whose
  // model produced no closing text gets ONE forced summary completion
  // before the factual placeholder is allowed to stand. The build-fix
  // failure message keeps precedence — it is already an honest closing.
  let forcedClosingSummary: string | null = null;
  if (
    !finalText &&
    !cancelled &&
    !(buildFixResult && !buildFixResult.allPassed && buildFixResult.finalState !== "skipped") &&
    toolCallLog.some((t) => t.success && t.mutating)
  ) {
    forcedClosingSummary = await attemptForcedClosingSummary({
      cfg,
      userMessage,
      toolCallLog,
      model: lastServedModel ?? cfg.model,
      startTime,
      localProgress,
    });
  }
  const effectiveFinalText =
    finalText ||
    (buildFixResult && !buildFixResult.allPassed && buildFixResult.finalState !== "skipped"
      ? `The build checks did not all pass after ${buildFixResult.repairAttempts} repair attempts.`
      : forcedClosingSummary ?? describeSilentOutcome(toolCallLog, cancelled, cancelReason));

  // P0 R3: verify referenced assets exist before completion can be
  // declared — noted into the quality session first so the verdict
  // below sees it, and carried into settlement as its asset
  // condition. Runs for every static run that produced or shipped
  // content, including deploy-only runs the per-mutation enrichment
  // pass never fired for.
  const missingAssetRefs = await verifyStaticSiteAssetReferences(
    transport,
    qualitySession,
    cfg.isStaticWorkspace,
    hasLandedBuildWrite(toolCallLog) ||
      toolCallLog.some((t) => t.toolId === "project.deploy"),
    await coverageScopeForRun({
      transport,
      baseline: baselineCheckpoint ?? checkpoint ?? null,
      toolCallLog,
    }),
  );

  // Quality gate: finalize the evidence ledger and compute the verdict.
  // When the verdict refuses success, say so plainly in the closing text
  // instead of letting it imply the work is done.
  const qualityFinale = await finalizeQualityGatedRun(qualitySession, {
    buildFixResult,
    publicUrl: completedDeployment?.publicUrl ?? null,
    deployAttempted: toolCallLog.some((t) => t.toolId === "project.deploy"),
    finalText: effectiveFinalText,
    localProgress,
  });
  // User-visible copy (chat beauty, 2026-11-11): the finalize above has
  // already harvested the final text's QUALITY stage declarations into
  // the ledger — they are evidence, not prose, and must not reach the
  // persisted message the docked chat and overlay render. A reply that
  // was ONLY declarations falls back to the factual silent-outcome
  // description instead of persisting as an empty message.
  const visibleFinalText = qualitySession
    ? stripQualityStageMarkers(effectiveFinalText)
    : effectiveFinalText;
  const rawUserFinalText =
    visibleFinalText ||
    (qualitySession
      ? describeSilentOutcome(toolCallLog, cancelled, cancelReason)
      : visibleFinalText);
  // Reply-content guard (2026-11-25): the closing reply must
  // summarize, never paste a file this run just wrote — strip any
  // dump against the run's own written contents before the quality
  // verdict suffix (system text, not model prose) is appended. The
  // silent-outcome fallback is factual prose with no code spans, so
  // it passes through untouched.
  const userFinalText = stripWrittenFileDumps(
    rawUserFinalText,
    writtenFileList(writtenFiles),
    { userAskedForContents: userAskedToSeeFileContents(userMessage) },
  );
  // Streaming: the final step's raw text was withheld by the guarded
  // text stream; deliver the guarded closing text as the last
  // streamed segment so the live bubble and the persisted message
  // carry the same guarded copy.
  textStream.flushFinal(userFinalText);
  const gatedFinalText = qualityFinale
    ? applyQualityVerdictToFinalText(userFinalText, qualityFinale)
    : userFinalText;

  // What did this run actually do to the files?
  //
  // Tool success flags cannot answer that: a tool can write bytes and then
  // fail, and a cancelled run can be stopped after a write has landed. The
  // checkpoint above is the baseline, so the workspace is compared against
  // it whenever a mutation was reached. A failure to compare yields
  // "unknown" — never a claim that nothing changed.
  // A checkpoint only exists once a mutation was reached. An attempted
  // mutation with NO checkpoint (checkpoint creation itself failed) still
  // needs evidence — it resolves to "unknown", which is the honest answer,
  // rather than being silently omitted. The diff runs against the FIRST
  // pre-mutation checkpoint (the run baseline), so it covers every
  // mutation — including work a later checkpoint already committed.
  const attemptedMutation = toolCallLog.some((call) => call.mutating);
  const workspaceChange = baselineCheckpoint || checkpoint || attemptedMutation
    ? await settleWorkspaceChangeEvidence(transport, baselineCheckpoint ?? checkpoint ?? null, toolCallLog)
    : undefined;

  if (workspaceChange) {
    localProgress.emit({ type: "workspace_change", ...workspaceChange });
  }
  // P0 truthfulness (staging J2, 2026-11-28): the stamp exists to catch
  // FALSE success claims — it must not fire when a terminal model
  // failure is itself the reason no build exists. A run whose models
  // were all unavailable (all Gemini routes in cooldown, free fallbacks
  // failing) and that therefore never executed a successful file write
  // settled with "file changes could not be verified" — blaming the
  // build for a provider outage and burying the real cause; there the
  // stamp stands down and settlement carries modelFailed as the
  // verdict. But when a file write DID execute successfully and the
  // workspace still shows no change, the stamp is the honest verdict
  // even if a later step died on a model error — the write that
  // verifiably changed nothing is the fact the user needs.
  const modelFailureExplainsNoBuild =
    modelFailed !== undefined &&
    !toolCallLog.some((c) => c.success && isFileWritingTool(c.toolId));
  const unverifiedBuild = cfg.buildCapabilityGuard && !cancelled && !failedHonestly && !modelFailureExplainsNoBuild
    ? unverifiedBuildMessage(workspaceChange)
    : undefined;
  // ACC-06: explicit per-write read-back evidence outranks a false-negative
  // diff channel. Fail closed when any successful write lacks that evidence.
  const buildVerificationFailure =
    unverifiedBuild && hasOnlyReadBackVerifiedBuildWrites(toolCallLog)
      ? undefined
      : unverifiedBuild;
  if (buildVerificationFailure) failedHonestly = buildVerificationFailure;
  // Round 11: settle from the run's evidence (run-settlement.ts). A
  // wrap-up route failure after the deliverable landed settles
  // completed-with-warning instead of failing work that succeeded;
  // every failure contributor is recorded either way.
  // Milestone-aware settlement (coordination fix): the publish
  // milestone is in this run's authorized scope when the user asked
  // to publish/deploy, the run is deploy-only, or a deploy was
  // attempted in the run — and it counts as reached only on R8's
  // verified deployment record (completedDeployment). A build never
  // asked to publish gains no deployment requirement (ACC-10).
  const deploymentRequired =
    deployOnlyRun ||
    instructionRequestsDeploy(userMessage) ||
    toolCallLog.some((call) => DEPLOY_TOOL_IDS.has(call.toolId));
  // Verified-output settlement (2026-12-29): a static build run
  // completes only on a re-read persisted preview artifact that
  // honours the brief's refused sections.
  const buildOutputRequired =
    Boolean(cfg.buildCapabilityGuard) && cfg.isStaticWorkspace === true && !deployOnlyRun && !cancelled;
  const buildOutput = buildOutputRequired
    ? await verifyBuildOutputArtifact(transport, toolCallLog, userMessage)
    : undefined;
  // The unverified-output failure must ride failedHonestly, not only
  // settlement: launch-flow, the messages route and the approvals
  // boundary all key their terminal status off failedHonestly, and
  // without the stamp they overwrote this failure into
  // preview_ready/completed beside the honest chat text (the
  // "Site ready" contradiction). A model outage that explains the
  // missing build keeps its own verdict (P0 truthfulness above), and
  // an earlier honest failure keeps its own verdict too: the missing
  // preview is then a secondary consequence, never the headline that
  // replaces the original failedHonestly in the closing text.
  const buildOutputFailure =
    buildOutputRequired && buildOutput && !buildOutput.verified &&
    !failedHonestly && !modelFailureExplainsNoBuild
      ? buildOutput.failure
      : undefined;
  if (buildOutputFailure) {
    failedHonestly = buildOutputFailure;
  }
  const settlement = settleRunOutcome({
    cancelled,
    modelFailed,
    failedHonestly,
    toolCalls: toolCallLog,
    qualityVerdictOk: qualityFinale ? qualityFinale.verdict.ok : null,
    workspaceChange,
    // P0 R3: surviving broken asset references — success is
    // impossible while any remain (see run-settlement.ts).
    missingAssetRefs,
    deploymentRequired,
    deploymentVerified: completedDeployment != null,
    buildOutputRequired,
    buildOutputVerified: buildOutput?.verified,
    buildOutputFailure: buildOutput?.failure,
  });
  if (settlement.completedWithWarning) {
    localProgress.emit({ type: "status", summary: settlement.completedWithWarning });
  }
  // A completed deployment already produced its own honest closing
  // text (live URL + what failed after it) — keep it over the generic
  // warning.
  const settledFinalText =
    buildVerificationFailure ??
    buildOutputFailure ??
    (settlement.completedWithWarning && !completedDeployment
      ? settlement.completedWithWarning
      : gatedFinalText);
  // Run 9 (edit prose vs scope check): when the scope evidence
  // proves the change was confined to named elements, a file-wide
  // replacement claim in the closing prose is corrected to the
  // verified fact before the text settles — the closing may not
  // claim a breadth its own change-scope data refutes.
  const claimCheckedFinalText = scopeConfinedElements?.length
    ? confineFileWideClaims(settledFinalText, scopeConfinedElements)
    : settledFinalText;
  // Round 14: generated images render inline in the settled text —
  // appended here, by the loop, only on a completed settlement.
  // ACC-05 item 3: the same guarantee for a completed deployment's
  // stable public URL.
  const finalTextWithChatImages =
    settlement.outcome === "completed"
      ? ensureStableUrlInFinalText(appendChatImagesToFinalText(claimCheckedFinalText, chatImages), completedDeployment)
      : claimCheckedFinalText;
  // ACC-06a item 1: a completed run whose page colors were
  // runtime-decided carries the unverifiable note in its closing
  // text — stated plainly, never hidden, never a failure.
  const finalTextWithContrastNote =
    settlement.outcome === "completed" && contrastNote
      ? `${finalTextWithChatImages}\n\n${contrastNote}`
      : finalTextWithChatImages;
  // ACC-08: a completed run whose automatic checks could not run
  // carries the loud checks note in its closing text — the build
  // counts (Larry's ruling), the missing verification is stated.
  const finalTextWithChecksNote =
    settlement.outcome === "completed" && checksNote
      ? `${finalTextWithContrastNote}\n\n${checksNote}`
      : finalTextWithContrastNote;
  // Cancellation honesty: a cancelled run whose in-flight mutation
  // could not be confirmed stopped says so in its closing text —
  // never a clean-stop claim the execution layer cannot prove.
  // Run-5 honest completion (Larry ruling 2026-12-19): a completed
  // build's closing text carries the loop's OWN verified facts —
  // the written-file count from workspace evidence (never the
  // model's claim) and any fact-gap placeholder flags — appended
  // like the other settlement notes.
  // Run-6 (defect 4): the verified facts ride the closing text
  // whenever they are TRUE — on a completed run, and also on a run
  // that settled failed AFTER its files verifiably landed. Run 6's
  // build wrote a working page and its closing text was still the
  // generic snag line with no file statement, because this note was
  // gated on outcome === "completed". The gate now is the evidence:
  // a failed run earns the file statement only when workspace state
  // verifies files actually landed (never from the model's claim),
  // and any settled coverage gap is named alongside.
  let buildFactsNote: string | undefined;
  if (toolCallLog.some((t) => t.success && t.mutating)) {
    const verifiedPaths = await verifiedWrittenFilePaths(transport, successfulMutationPaths(toolCallLog));
    const coverageNote = qualityFinale
      ? coverageFlagsNote(qualityFinale.coverageWarnings)
      : "";
    if (settlement.outcome === "completed" || verifiedPaths.length > 0) {
      const factParts = [verifiedFilesNote(verifiedPaths), placeholderNote, coverageNote, headlineNote, servicesNote, galleryNote, scopeNote].filter(
        (part): part is string => typeof part === "string" && part.length > 0,
      );
      if (factParts.length > 0) buildFactsNote = factParts.join("\n\n");
    }
  }
  const finalTextWithFactsNote = buildFactsNote
    ? `${finalTextWithChecksNote}\n\n${buildFactsNote}`
    : finalTextWithChecksNote;
  const finalTextWithCleanupNote =
    cancelled && cleanupPending
      ? `${finalTextWithFactsNote}\n\n${CLEANUP_PENDING_NOTE}`
      : finalTextWithFactsNote;
  // Round 14: "finished" is emitted BEFORE the after-run checkpoint,
  // and the checkpoint is time-bounded — settlement must never wait
  // on a sandbox transport operation (createAfterRunCheckpointBounded).
  localProgress.emit({
    type: cancelled ? "cancelled" : "finished",
    ...(cancelled
      ? { reason: cancelReason ?? "Unknown" }
      : {
          totalSteps: stepsUsed,
          totalDurationMs: Date.now() - startTime,
          // Reconciled with the persisted outcome below: "finished"
          // success means the run settled completed AND the quality
          // gate passed. The two channels used to be computed from
          // different inputs and could silently disagree (gate passed
          // + outcome failed in the round-11 proof).
          success:
            settlement.outcome === "completed" &&
            (qualityFinale ? qualityFinale.verdict.ok : true),
          // Rerun #4 defect: carry the two inputs separately so the
          // persisted step can be classified truthfully — a segment
          // that settled completed whose loop-local quality verdict
          // predates the orchestrator's preview evidence is not a
          // failed run (see progress-events.ts).
          outcome: settlement.outcome === "completed" ? "completed" : "failed",
          ...(qualityFinale
            ? {
                qualityPassed: qualityFinale.verdict.ok,
                ...(qualityFinale.verdict.ok
                  ? {}
                  : { qualityReason: qualityFinale.verdict.reason }),
              }
            : {}),
          ...(settlement.outcome === "failed"
            ? {
                failureReason:
                  primaryFailureReason({
                    failureContributors: settlement.failureContributors,
                    modelFailed,
                    failedHonestly,
                  }) ?? undefined,
              }
            : {}),
        }),
  } as ProgressEvent);
  const afterCheckpoint = await createAfterRunCheckpointBounded(transport, workspaceChange, userMessage, localProgress);

  // Topic packs §4.6.4 (Next.js checklist mode): scan the files this
  // run actually wrote against the pack's requirements and report the
  // gaps in the run summary — a checklist report, never a hard fail.
  if (topicPackCtx?.checklistOnly) {
    try {
      const { checkPackPresence } = await import("./topic-packs");
      const files: { path: string; content: string }[] = [];
      for (const p of successfulMutationPaths(toolCallLog).slice(0, 24)) {
        try {
          const { content } = await transport.readFile(p);
          if (typeof content === "string" && content) files.push({ path: p, content });
        } catch {
          // An unreadable file simply contributes no evidence.
        }
      }
      if (files.length > 0) {
        const presence = checkPackPresence(topicPackCtx.pack, files);
        localProgress.emit({
          type: "status",
          summary:
            presence.missing.length === 0
              ? `Topic pack checklist (${topicPackCtx.pack.label}): all required pieces present`
              : `Topic pack checklist (${topicPackCtx.pack.label}): missing ${presence.missing.join("; ")}`,
        });
      }
    } catch {
      // Checklist reporting is best-effort and must never fail a run.
    }
  }

  const runSources = collectRunSources(llmMessages);
  return {
    finalText: finalTextWithCleanupNote,
    stepsUsed,
    totalDurationMs: Date.now() - startTime,
    toolCalls: toolCallLog,
    buildFixResult,
    checkpoint,
    afterCheckpoint,
    workspaceChange,
    cancelled,
    cancelReason,
    cleanupPending: cleanupPending || undefined,
    events,
    modelFailed,
    modelFailureText,
    failedHonestly,
    contrastNote,
    checksNote,
    completedWithWarning: settlement.completedWithWarning,
    failureContributors: settlement.failureContributors,
    baselineCheckpoint,
    checkpointFailure: reportableCheckpointFailure(),
    modelTransitions: modelTransitions.length > 0 ? [...modelTransitions] : undefined,
    logicalRunId,
    // P0 R8: the completed deployment's recorded outcome rides the
    // result beside the logical run ID (publishing ↔ billing
    // correlation on the persisted run record).
    deployment: completedDeployment,
    qualityLoop: qualityFinale
      ? {
          verdict: qualityFinale.verdict,
          stages: qualityFinale.stages,
          designPasses: qualityFinale.designPasses,
        }
      : undefined,
    qualityLoopState: qualitySession ? snapshotQualityLoopSession(qualitySession) : undefined,
    sources: runSources.length > 0 ? runSources : undefined,
    finalMessages: [...llmMessages],
    // Observability (Part J): the complete run record.
    runObservability: finishRunObservability(runObs, settlement.outcome),
  };
}

/**
 * Why an aborted run stopped, in honest words (Duet defect #3,
 * 2026-12-17). Every abort used to settle as "Cancelled by user" —
 * including the route's own turn deadline, which arrives on the same
 * signal as the Stop button. The deadline abort carries a
 * `hard_timeout…` reason (see turn-deadline.ts); when the signal's
 * reason names a timeout/deadline, the run timed out — it was NOT
 * cancelled by the user, and the record must never say it was.
 */
export function abortCancelReason(signal: AbortSignal | null | undefined): string {
  const reason: unknown = (signal as { reason?: unknown } | null | undefined)?.reason;
  const text =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string"
        ? reason
        : "";
  if (/hard_timeout|timed?\s?out|deadline/i.test(text)) {
    return "Timed out at the turn limit";
  }
  return "Cancelled by user";
}

/**
 * Text for a run where the model returned no final message.
 *
 * The previous default asserted "I've completed the requested work", which
 * claimed success for runs that changed nothing. This reports only what the
 * tool log actually supports.
 */
function describeSilentOutcome(
  toolCalls: Array<{ toolId: string; success: boolean; mutating: boolean }>,
  cancelled: boolean,
  cancelReason?: string,
): string {
  if (cancelled) {
    return `I stopped before finishing: ${cancelReason ?? "the run was cancelled"}. Nothing further was changed.`;
  }
  const succeeded = toolCalls.filter((c) => c.success);
  const mutations = succeeded.filter((c) => c.mutating);
  if (toolCalls.length === 0) {
    return "I did not run any tools and nothing was changed. Tell me how you'd like to proceed and I'll carry it out.";
  }
  if (mutations.length === 0) {
    return `I ran ${succeeded.length} read-only step(s) but made no changes. Nothing was created, modified, or deployed.`;
  }
  return `I completed ${succeeded.length} step(s), including ${mutations.length} change(s) to the workspace, but produced no closing summary. Review the work log for what changed.`;
}

/**
 * Closing-summary repair (2026-11-29): when a run landed real changes
 * but the model produced NO closing text, the run used to settle with
 * the factual placeholder above — truthful, but useless to a user who
 * asked for work and got a shrug (staging Journey 2, 2026-11-28: the
 * site was fully built and the chat still closed with "produced no
 * closing summary"). Make ONE forced, tool-free completion through
 * the run's own model route chain, grounded in the run's tool log,
 * so the user gets a real summary of what changed. Any failure —
 * routes exhausted, deadline passed, empty reply — returns null and
 * the caller keeps the honest placeholder. This path can improve the
 * closing text; it can never invent one, and the reply still passes
 * through the same content guards as any model closing text.
 */
async function attemptForcedClosingSummary(opts: {
  cfg: AgentLoopConfig;
  userMessage: string;
  toolCallLog: AgentToolCallLogEntry[];
  model: string | undefined;
  startTime: number;
  localProgress: ProgressEmitter;
}): Promise<string | null> {
  const succeeded = opts.toolCallLog.filter((t) => t.success);
  if (!succeeded.some((t) => t.mutating)) return null;

  const evidence = succeeded
    .slice(0, 40)
    .map((t) => {
      const paths =
        t.paths && t.paths.length > 0 ? ` [${t.paths.slice(0, 6).join(", ")}]` : "";
      const summary = t.summary ? ` — ${t.summary.slice(0, 200)}` : "";
      return `- ${t.toolId}${t.mutating ? " (changed the workspace)" : ""}${paths}${summary}`;
    })
    .join("\n");

  const summaryMessages: LLMMessage[] = [
    {
      role: "user",
      origin: "internal",
      content: [
        `The user asked: ${opts.userMessage}`,
        "",
        "You carried out the work with tools, but the run ended without a closing message. The completed steps were:",
        evidence,
        "",
        "Write the closing summary for the user now, in plain language: what was built or changed, where it lives, and anything that did not work. Be specific and brief. Do not claim anything the steps above do not support, and do not paste file contents.",
      ].join("\n"),
    },
  ];

  try {
    opts.localProgress.emit({
      type: "status",
      summary: "Writing the closing summary",
    });
    const response = await callLLMWithTools(opts.cfg.systemPrompt, summaryMessages, [], {
      model: opts.model,
      temperature: 0.3,
      maxTokens: 1024,
      toolChoice: "none",
      evalMetadata: opts.cfg.evalMetadata,
      deadlineMs: opts.startTime + opts.cfg.maxRuntimeMs,
      signal: opts.cfg.signal,
      allowLittPaidProviders: opts.cfg.allowLittPaidProviders,
    });
    const text = response.text?.trim();
    return text ? text : null;
  } catch {
    return null;
  }
}


/**
 * Extract the search-shaped evidence preserved in the run's messages:
 * successful tool results whose payload carries a results list
 * ({ title, url, snippet }) — the web.search / web.fetch result
 * shape. Deduped by URL, in the order the run gathered them.
 */
export function extractGroundedEvidence(
  messages: LLMMessage[],
  toolId: string,
): Array<{
  title: string;
  url: string;
  snippet: string;
  imageUrl?: string;
  imageAlt?: string;
  imageCredit?: string;
}> {
  const wireName = toolId.replace(/\./g, "_");
  const found: Array<{
    title: string;
    url: string;
    snippet: string;
    imageUrl?: string;
    imageAlt?: string;
    imageCredit?: string;
  }> = [];
  const seenUrls = new Set<string>();
  for (const message of messages) {
    if (message.role !== "tool") continue;
    const responseName = message.parts?.find((p) => p.functionResponse)?.functionResponse?.name;
    if (responseName !== undefined && responseName !== wireName) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(unwrapUntrustedContent(message.content));
    } catch {
      continue;
    }
    const payload =
      parsed && typeof parsed === "object" && "result" in parsed
        ? (parsed as { result: unknown }).result
        : parsed;
    if (!payload || typeof payload !== "object") continue;
    const record = payload as {
      answer?: unknown;
      abstract?: unknown;
      abstractSource?: unknown;
      abstractUrl?: unknown;
      image?: unknown;
      imageAlt?: unknown;
      results?: unknown;
    };
    if (typeof record.abstract === "string" && record.abstract.trim()) {
      found.push({
        title:
          typeof record.answer === "string" && record.answer.trim()
            ? record.answer.trim()
            : typeof record.abstractSource === "string" && record.abstractSource.trim()
              ? record.abstractSource.trim()
              : "Summary",
        url: typeof record.abstractUrl === "string" ? record.abstractUrl : "",
        snippet: record.abstract.trim(),
        ...(typeof record.image === "string" &&
        record.image.startsWith("https://")
          ? {
              imageUrl: record.image,
              imageAlt:
                typeof record.imageAlt === "string" ? record.imageAlt : undefined,
              imageCredit:
                typeof record.abstractSource === "string"
                  ? record.abstractSource
                  : undefined,
            }
          : {}),
      });
    }
    if (Array.isArray(record.results)) {
      for (const item of record.results) {
        if (!item || typeof item !== "object") continue;
        const entry = item as {
          title?: unknown;
          url?: unknown;
          snippet?: unknown;
          description?: unknown;
          imageUrl?: unknown;
          imageAlt?: unknown;
          imageCredit?: unknown;
        };
        const url = typeof entry.url === "string" ? entry.url : "";
        if (!url || seenUrls.has(url)) continue;
        seenUrls.add(url);
        found.push({
          title: typeof entry.title === "string" && entry.title ? entry.title : url,
          url,
          snippet: typeof entry.snippet === "string" ? entry.snippet : typeof entry.description === "string" ? entry.description : "",
          ...(typeof entry.imageUrl === "string" &&
          entry.imageUrl.startsWith("https://")
            ? {
                imageUrl: entry.imageUrl,
                imageAlt:
                  typeof entry.imageAlt === "string" ? entry.imageAlt : undefined,
                imageCredit:
                  typeof entry.imageCredit === "string"
                    ? entry.imageCredit
                    : undefined,
              }
            : {}),
        });
      }
    }
  }
  return found;
}

/**
 * Deterministic grounded partial answer, built ONLY from the search
 * evidence the run preserved — the last-resort closing when the
 * forced synthesis call itself fails. It invents nothing: each line
 * is a source the run actually fetched, quoted with its URL. Returns
 * null when no usable evidence exists (the caller then keeps the
 * honest cancellation).
 */
export function buildGroundedPartialAnswer(messages: LLMMessage[], toolId: string): string | null {
  const evidence = extractGroundedEvidence(messages, toolId).slice(0, 5);
  if (evidence.length === 0) return null;
  const lines = evidence.map((e) => {
    const snippet = e.snippet ? ` — ${e.snippet}` : "";
    return e.url ? `- ${e.title}${snippet} (${e.url})` : `- ${e.title}${snippet}`;
  });
  return [
    "I gathered the research for your question, but I could not finish composing the answer. Here is what the sources found:",
    "",
    ...lines,
  ].join("\n");
}

/**
 * Sources channel (Round 2 diagnosis, defect 2, 2026-12-03): the
 * run's web sources in the shared {title, url} message shape, built
 * from the SAME grounded evidence the recovery path uses — so the
 * Sources list under an answer names exactly the results the run
 * actually gathered. Merges web.search and web.fetch evidence,
 * deduped by URL in gather order; the abstract entry (URL-less by
 * construction) never enters the channel; titles are cleaned through
 * cleanSearchText like every other search presentation point; the
 * list caps at MAX_MESSAGE_SOURCES, matching the grounded partial.
 */
export function collectRunSources(messages: LLMMessage[]): MessageSource[] {
  const seen = new Set<string>();
  const sources: MessageSource[] = [];
  for (const toolId of ["web.search", "web.fetch"]) {
    for (const evidence of extractGroundedEvidence(messages, toolId)) {
      if (!evidence.url || seen.has(evidence.url)) continue;
      seen.add(evidence.url);
      sources.push({
        title: cleanSearchText(evidence.title) || evidence.url,
        url: evidence.url,
        ...(evidence.imageUrl
          ? {
              imageUrl: evidence.imageUrl,
              imageAlt: evidence.imageAlt
                ? cleanSearchText(evidence.imageAlt)
                : undefined,
              imageCredit: evidence.imageCredit
                ? cleanSearchText(evidence.imageCredit)
                : undefined,
            }
          : {}),
      });
      if (sources.length >= MAX_MESSAGE_SOURCES) return sources;
    }
  }
  return sources;
}

/**
 * Evidence-answer recovery (2026-12-01): a run whose model looped an
 * evidence-gathering tool past the nudge budget settles by ANSWERING,
 * not by cancelling. One forced, tool-free completion through the
 * run's own route chain (same cost policy — allowLittPaidProviders
 * rides through untouched, so no paid route is silently activated),
 * grounded in the run's own messages, which already carry the
 * gathered tool results. When that call fails or returns nothing,
 * the deterministic grounded partial answer stands instead. Returns
 * null only when neither produces text.
 */
async function attemptEvidenceAnswer(opts: {
  cfg: AgentLoopConfig;
  llmMessages: LLMMessage[];
  toolId: string;
  model: string | undefined;
  startTime: number;
  localProgress: ProgressEmitter;
}): Promise<string | null> {
  const directive: LLMMessage = {
    role: "user",
    origin: "internal",
    content:
      "Answer the user's question now, using only the tool results already gathered above. " +
      "Cite the sources (page titles and URLs) you rely on. Do not call any tools, and do not " +
      "claim anything the results above do not support.",
  };
  try {
    opts.localProgress.emit({
      type: "status",
      summary: "Answering from the research already gathered",
    });
    const response = await callLLMWithTools(opts.cfg.systemPrompt, [...opts.llmMessages, directive], [], {
      model: opts.model,
      temperature: 0.3,
      maxTokens: 1024,
      toolChoice: "none",
      evalMetadata: opts.cfg.evalMetadata,
      deadlineMs: opts.startTime + opts.cfg.maxRuntimeMs,
      signal: opts.cfg.signal,
      allowLittPaidProviders: opts.cfg.allowLittPaidProviders,
    });
    const text = response.text?.trim();
    if (text) return text;
  } catch {
    // Fall through to the deterministic grounded answer.
  }
  return buildGroundedPartialAnswer(opts.llmMessages, opts.toolId);
}

/**
 * A deployment that already completed during this run.
 *
 * Held separately from the tool log so that if the provider dies on the
 * continuation turn, the closing text can still report the live URL. The
 * user's site IS published at that point; replacing that fact with a bare
 * "I encountered an error" would hide completed work — and would also invite
 * a retry that deploys a second time.
 */
export interface CompletedDeployment {
  deploymentId: string | null;
  publicUrl: string;
  /** The project's stable public URL when the deploy produced one —
   *  carried separately from publicUrl (which already prefers it) so
   *  the settled reply can GUARANTEE its presence (ACC-05 item 3). */
  stablePublicUrl: string | null;
  /** P0 R8: the deployment record's own status ("ready" for a
   *  completed publish), url verification, and content-reuse flags —
   *  the recorded outcome the run's completion claim rests on.
   *  Null when the deploy result carried no deployment record. */
  status: string | null;
  urlVerified: boolean | null;
  reused: boolean;
}

/** Extract a completed deployment from a successful project.deploy result. */
export function readDeploymentOutcome(toolId: string, result: unknown): CompletedDeployment | null {
  if (toolId !== "project.deploy" || !result || typeof result !== "object") return null;
  const payload = result as {
    success?: boolean;
    liveUrl?: unknown;
    stablePublicUrl?: unknown;
    deployment?: {
      deploymentId?: unknown;
      publicUrl?: unknown;
      stablePublicUrl?: unknown;
      status?: unknown;
      urlVerified?: unknown;
      reused?: unknown;
    };
  };
  if (payload.success !== true) return null;
  // P0 R8 — publishing integrity: the run's completion claim must
  // rest on the deployment's RECORDED outcome, not on the tool's
  // success flag alone. A deployment record that is not "ready", or
  // whose live URL was never verified, is not a completed publish —
  // the deploy service verifies the URL before it may claim success,
  // so a success payload carrying an unverified or non-ready record
  // is contradictory evidence and grounds no completion claim.
  const status = typeof payload.deployment?.status === "string" ? payload.deployment.status : null;
  const urlVerified = typeof payload.deployment?.urlVerified === "boolean" ? payload.deployment.urlVerified : null;
  if (status !== null && status !== "ready") return null;
  if (urlVerified === false) return null;
  // ACC-03 item 1: the URL a deploy reports is the project's STABLE
  // address (/sites/project/<projectId>/, F8a) — the one that keeps
  // serving the latest publish — not the per-deployment snapshot URL.
  // Run 1 on 055ae851: the chat deploy reported a fresh /sites/<uuid>/
  // URL while the stable address existed. Fall back to the
  // per-deployment URLs only when no stable URL was produced.
  const stableUrl = typeof payload.stablePublicUrl === "string" && payload.stablePublicUrl
    ? payload.stablePublicUrl
    : typeof payload.deployment?.stablePublicUrl === "string" && payload.deployment.stablePublicUrl
      ? payload.deployment.stablePublicUrl
      : null;
  const url = stableUrl
    ?? (typeof payload.liveUrl === "string" && payload.liveUrl
      ? payload.liveUrl
      : typeof payload.deployment?.publicUrl === "string" ? payload.deployment.publicUrl : null);
  if (!url) return null;
  return {
    deploymentId: typeof payload.deployment?.deploymentId === "string" ? payload.deployment.deploymentId : null,
    publicUrl: url,
    stablePublicUrl: stableUrl,
    status,
    urlVerified,
    reused: payload.deployment?.reused === true,
  };
}

/**
 * P0 R8 — duplicate-publishing prevention at the operation level.
 * When this run already holds a completed deployment and no
 * successful non-deploy mutation has landed since that publish, a
 * further project.deploy call is the SAME publish operation being
 * retried (a model retry, a UI double-submit replayed into the run,
 * a provider re-emission): executing it again would publish twice
 * for one authorized operation. The caller feeds back the recorded
 * outcome instead — the model sees the deployment that already
 * exists and the run keeps exactly one publish. A successful
 * mutation after the publish changes the content, so a later deploy
 * is a genuinely new operation and returns null here.
 *
 * Cross-segment duplicates (a second deploy approved in a later
 * segment) are covered one layer down by the deploy service's own
 * idempotency: identical content reuses the ready deployment record
 * instead of creating a second one. This guard closes the
 * within-segment gap that layer cannot see.
 */
export function duplicateDeploymentReplay(
  completedDeployment: CompletedDeployment | null,
  toolCallLog: ReadonlyArray<{ toolId: string; success: boolean; mutating: boolean }>,
): Record<string, unknown> | null {
  if (!completedDeployment) return null;
  for (let i = toolCallLog.length - 1; i >= 0; i--) {
    const entry = toolCallLog[i];
    if (entry.toolId === "project.deploy" && entry.success) {
      return {
        success: true,
        duplicatePrevented: true,
        deployment: {
          deploymentId: completedDeployment.deploymentId,
          status: completedDeployment.status ?? "ready",
          publicUrl: completedDeployment.publicUrl,
          stablePublicUrl: completedDeployment.stablePublicUrl,
          urlVerified: completedDeployment.urlVerified,
          reused: true,
        },
        liveUrl: completedDeployment.publicUrl,
        stablePublicUrl: completedDeployment.stablePublicUrl,
      };
    }
    if (entry.mutating && entry.success && entry.toolId !== "project.deploy") return null;
  }
  return null;
}

/**
 * ACC-05 item 3 — guarantee the stable public URL in a completed
 * deploy run's settled text. Acceptance Run 1 on 8935b2a9: the
 * transport-only chat deploy succeeded and the tool result carried
 * the stable URL, but the model's closing reply cited only the
 * per-deployment /sites/<uuid>/ URL — whether the user ever saw the
 * address that keeps working depended on the model's narration. Like
 * appendChatImagesToFinalText, the loop appends the stable URL itself
 * when the settled text lacks it; a reply that already cites it is
 * left untouched.
 */
export function ensureStableUrlInFinalText(
  finalText: string,
  deployment: CompletedDeployment | null,
): string {
  const stable = deployment?.stablePublicUrl;
  if (!stable || finalText.includes(stable)) return finalText;
  return `${finalText}\n\nStable public URL: ${stable}`;
}

/** A generated image that should render inline in the chat outcome. */
export interface ChatImageOutcome {
  url: string;
  prompt: string;
}

/**
 * Round 14 — read the UI-only chatImage payload the registry
 * preserves on a saved image.generate result
 * (maybeAutoInsertGeneratedImage). The handler's own markdown is
 * stripped on save success so the model never re-emits it; this
 * payload is how the image still renders in chat — the loop
 * collects it and appends the render markdown to the settled final
 * text itself (appendChatImagesToFinalText), at the tail, where no
 * model turn can mangle or drop it.
 */
function readChatImageOutcome(toolId: string, result: unknown): ChatImageOutcome | null {
  if (toolId !== "image.generate" || !result || typeof result !== "object") return null;
  const payload = result as {
    success?: boolean;
    chatImage?: { url?: unknown; prompt?: unknown };
  };
  if (payload.success !== true) return null;
  const url = typeof payload.chatImage?.url === "string" ? payload.chatImage.url : null;
  if (!url) return null;
  return {
    url,
    prompt:
      typeof payload.chatImage?.prompt === "string" && payload.chatImage.prompt
        ? payload.chatImage.prompt
        : "Generated image",
  };
}

/**
 * Append collected chat images to a settled final text as markdown,
 * deduped by URL. Called only for completed settlements — a failed
 * run's closing text stays failure-honest, with no success imagery
 * pasted onto it.
 */
function appendChatImagesToFinalText(finalText: string, images: ChatImageOutcome[]): string {
  if (images.length === 0) return finalText;
  const seen = new Set<string>();
  const blocks: string[] = [];
  for (const image of images) {
    if (seen.has(image.url)) continue;
    seen.add(image.url);
    blocks.push(`![${image.prompt}](${image.url})`);
  }
  if (blocks.length === 0) return finalText;
  return `${finalText}\n\n${blocks.join("\n\n")}`;
}

/** Closing text when the provider failed but a deployment had succeeded. */
function describeProviderFailureAfterDeployment(
  deployment: CompletedDeployment,
  errMsg: string,
): string {
  return (
    `Your site is live at ${deployment.publicUrl}. `
    + "The deployment completed and the URL was verified, so it does not need to be run again. "
    + `I then hit a provider error while writing the summary: ${errMsg}`
  );
}

// ─── Resume from paused approval ──────────────────────────────────

/**
 * Extract a domain-level failure from a tool handler's result payload.
 * Handlers signal failure by returning { success: false, error? } instead
 * of throwing (e.g. workspace transport errors). Returns the error message,
 * or null when the payload does not report failure.
 */
export function handlerFailureError(payload: unknown): string | null {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const rec = payload as Record<string, unknown>;
    if (rec.success === false) {
      if (typeof rec.error === "string" && rec.error.trim()) return rec.error;
      try {
        return JSON.stringify(payload).slice(0, 500);
      } catch {
        return "tool reported failure";
      }
    }
  }
  return null;
}

export interface ResumeInput {
  /** The paused conversation messages at the point of approval pause */
  pausedMessages: LLMMessage[];
  /** The tool that was pending approval */
  toolId: string;
  toolCallId: string;
  inputs: Record<string, unknown>;
  /** "approved" = execute the tool and continue; "rejected" = inject rejection and continue */
  decision: "approved" | "rejected";
  /** Rejection reason (only used when decision = "rejected") */
  rejectionReason?: string;
  /** Original config */
  config: Partial<AgentLoopConfig>;
  /** Steps already used before pause */
  stepsUsedBeforePause: number;
  /** Whether a mutation already happened before pause */
  hadInterveningMutation: boolean;
  /**
   * Calls that executed before the pause, with their declared paths and
   * read-back persisted flags. Seeded into this run's evidence log so the
   * resumed run's verdict covers the WHOLE run — without it, a
   * contradicted pre-pause mutation is invisible here and can be masked
   * by a post-resume verified call.
   */
  priorToolCalls?: AgentToolCallLogEntry[];
  /** Existing checkpoint (if created before pause) */
  existingCheckpoint?: { checkpointId: string; label: string; gitSha: string };
  /**
   * P0 R5: the paused run's stable logical identity, read from the
   * paused-run record by the approvals route. When present, this
   * segment adopts it as its metering identity and continues the
   * SAME observability record; when absent (legacy record), the
   * segment derives a local identity exactly as before.
   */
  logicalRunId?: string;
  /**
   * Calls deferred from the batch that hit the approval gate. Executed
   * after the approved tool on resume (in batch order), through the same
   * validate → permission → dedupe → execute machinery as a live batch.
   */
  deferredToolCalls?: DeferredToolCall[];
  /**
   * Capability set the model-facing tool list was filtered with when the
   * user approved. Threaded into the resume execution gate so the approved
   * tool cannot fail closed as "incapable". Optional for backwards
   * compatibility — resume falls back to resolving fresh when absent.
   */
  availableCapabilities?: string[];
  /**
   * No-successful-write step count at the moment the run paused. Carried
   * through resume so approval pauses and resume bookkeeping never count
   * as unsuccessful model steps; a pause taken FOR a file-writing tool
   * carries 0 (a write was in flight), and a verified post-approval write
   * resets the resumed counter.
   */
  zeroWriteStepsAtPause?: number;
  /** Approval pauses surfaced before this segment — the cap counts across segments. */
  approvalPausesBeforePause?: number;
  /**
   * ACC-07: whether the resumed run holds build-scope authorization
   * (build-scope.ts) — computed by the approvals route from the
   * paused-run record: scope the run already held, or scope this
   * decision just granted by approving a scope-granting gate.
   */
  buildScopeApproved?: boolean;
}

/**
 * Split a tool-call batch at the call that paused for approval: everything
 * after it was never executed and becomes the deferred remainder. Pure —
 * the caller persists the result on the paused run and re-injects it on
 * resume.
 */
export function deferredCallsAfterBatchPause(
  batch: Array<{ toolCallId: string; toolId: string; inputs: Record<string, unknown> }>,
  pausedToolCallId: string,
): DeferredToolCall[] {
  const idx = batch.findIndex((c) => c.toolCallId === pausedToolCallId);
  if (idx < 0) return [];
  return batch.slice(idx + 1).map((c) => ({
    toolCallId: c.toolCallId,
    toolId: c.toolId,
    inputs: c.inputs,
  }));
}

/**
 * Mutable run state shared with deferred-call re-injection. The helper
 * mutates this in place; the caller reads it back after the await.
 */
export interface DeferredToolBatchState {
  hasInterveningMutation: boolean;
  cancelled: boolean;
  cancelReason?: string;
  /** Cancellation honesty (see AgentLoopResult.cleanupPending), accumulated inside the batch and merged back by the resume path. */
  cleanupPending?: boolean;
  checkpoint?: { checkpointId: string; label: string; gitSha: string };
  /** The run's first pre-mutation checkpoint — the whole-run diff baseline. */
  baselineCheckpoint?: { checkpointId: string; label: string; gitSha: string };
  mutationBatchPending: boolean;
  batchHasMutation: boolean;
  completedDeployment: CompletedDeployment | null;
  /** Round 14: chat images collected inside the deferred batch (shared array reference with the caller). */
  chatImages: ChatImageOutcome[];
  /** Bounded read-loop nudges spent — shared with the resumed loop. */
  readLoopNudges?: number;
  /**
   * Evidence-answer recovery (2026-12-01): set when a duplicate or
   * over-budget evidence-gathering call was blocked inside the batch
   * with usable results in context. The resume path copies it into
   * its own flag and the finalize synthesizes the answer from the
   * gathered evidence instead of settling cancelled.
   */
  evidenceAnswerForced?: boolean;
  /** The evidence-gathering tool whose results the answer rests on. */
  evidenceToolId?: string;
  /**
   * Set when the gated-repeat breaker trips inside the deferred batch:
   * the same gated mutation was requested a third time without a
   * successful save. The resume path copies it into `failedHonestly`
   * and settles the run failed instead of creating another gate.
   */
  failedHonestly?: string;
  /**
   * P0 R1: the first checkpoint-creation error observed inside the
   * deferred batch (see checkpointAttemptFailure). The resume path
   * merges it into its own checkpoint-failure record.
   */
  checkpointError?: string;
  /**
   * P0 F2: the resume segment's write-recovery counters, threaded
   * through the batch so the shared pre-approval write validation
   * accumulates attempts across the boundary instead of restarting.
   */
  writeRecoveryAttempts?: Map<string, number>;
  /** D-A fix: content hashes threaded alongside the counters above. */
  writeRecoveryContentHashes?: Map<string, string>;
  /** Write-recovery bounce budget, threaded like the counters. */
  writeRecoveryBudget?: { count: number };
  /**
   * Denied-write memory, threaded like the counters: a deferred call
   * that re-proposes a write the user already rejected in this run is
   * refused inside the batch, never executed.
   */
  deniedWriteKeys?: Set<string>;
  /** Denied-write EFFECT keys (path + resulting-content hash), threaded like the exact keys. */
  deniedEffectKeys?: Set<string>;
  /** Per-key count of denied-write re-emissions inside the batch. */
  deniedReemissions?: Map<string, number>;
  /** P0 F2: the resume segment's site.compose pack-repair budget. */
  packRepairAttempts?: { count: number };
  /**
   * P0 F2: a files.write bounce inside the batch leaves its pending
   * rejection here; the resume path reads it back so its
   * zero-tool-call branch can force the same bounded recovery as a
   * bounce in the live loop.
   */
  pendingWriteRejection?: { toolId: string; path: string; error: string } | null;
}

export interface DeferredToolBatchContext {
  availableTools: LiTTToolDefinition[];
  executionMode: ExecutionMode;
  transport: WorkspaceTransport;
  llmMessages: LLMMessage[];
  toolCallLog: AgentToolCallLogEntry[];
  /** Reply-content guard: shared with the owning loop when present. */
  writtenFiles?: Map<string, string>;
  /** Just-written content hashes: shared with the owning loop when present. */
  writtenHashes?: Map<string, string>;
  /** Approval-pause counter shared with the owning loop (cap enforcement). */
  approvalPauses?: { count: number };
  toolCallRecords: ToolCallRecord[];
  executedMutations: Map<string, ExecutedMutation>;
  localProgress: ProgressEmitter;
  qualitySession: QualityLoopSession | null;
  startTime: number;
  stepsUsed: number;
  maxOutputChars: number;
  /**
   * Index into llmMessages where the owning run segment's output
   * accounting starts (see modelOutputCharsSince). Set by the resume
   * loop so the deferred batch shares the segment's output budget;
   * when unset, accounting falls back to the whole array.
   */
  outputBaselineIndex?: number;
  /** Upstream/client abort signal. Deferred execution must honor the same stop request as the resumed loop. */
  signal?: AbortSignal;
  /**
   * Coordination fix (b): the owning run carries the build
   * capability guard — write-less chains there belong to the
   * guard's model-switching, so the same-tool streak breaker
   * stands down in the deferred batch exactly as in the loops.
   */
  buildGuardActive?: boolean;
  state: DeferredToolBatchState;
  /**
   * Authenticated user id — injected into user-scoped tools (browser.*)
   * at execution time. The model never supplies userId itself.
   */
  userId?: string;
  /**
   * Studio conversation id — injected into browser.start_session for
   * multi-turn session reuse (mirrors AgentLoopConfig.conversationId).
   */
  conversationId?: string;
  /**
   * Owning run's target project name (mirrors AgentLoopConfig.projectName) —
   * approval reasons raised inside the deferred batch carry the same
   * project-target prefix as the owning loop's gates.
   */
  projectName?: string;
  /** Parent ActionRun for server-side ActionExecutionContext propagation. */
  actionRunId?: string;
  /** Static workspace (no host execution) — gates static read-back TEST evidence. */
  isStaticWorkspace?: boolean;
  /** Full trusted context propagated to ToolRegistry.execute. */
  actionContext?: ActionExecutionContext;
  /** ACC-07: the owning run's build-scope authorization, so deferred
   *  in-scope calls execute without re-prompting. */
  buildScopeApproved?: boolean;
  /**
   * Run 11 fix: the owning run is a text-only edit — a deferred
   * image-placement call is refused inside the batch, never turned
   * into a nested approval gate (the batch is an alternate route
   * and must not become a bypass around the loops' refusal).
   */
  textOnlyEditRun?: boolean;
}

export interface DeferredToolBatchResult {
  /**
   * Set when a deferred call hit a NEW approval gate. The remaining deferred
   * calls stay attached to it, so the next resume continues the batch —
   * the batch is never truncated, it just pauses again.
   */
  nestedApproval: PendingApproval | null;
}

/**
 * Execute deferred tool calls (the unexecuted remainder of the batch that
 * hit an approval gate) after the approved tool ran on resume.
 *
 * Each call goes through the same validate → dedupe → permission →
 * loop-detection → checkpoint → execute → log machinery as a live batch:
 * a deferred mutation that itself requires approval pauses AGAIN (nested
 * gate, remainder still attached), a disallowed one feeds back an honest
 * error result, and every call lands in the toolCalls transcript. This is
 * the "re-injection" half of the no-silent-truncation fix; the other half
 * is `deferredCallsAfterBatchPause` capturing the remainder at pause time.
 */
export async function executeDeferredToolCalls(
  deferred: DeferredToolCall[],
  ctx: DeferredToolBatchContext,
): Promise<DeferredToolBatchResult> {
  const { state } = ctx;
  const permissionEngine = new PermissionEngine();

  for (const toolCall of deferred) {
    // A resumed approval batch must honor the same user stop signal as the
    // surrounding agent loop. Check before every deferred execution so an
    // already-aborted resume executes zero remaining tools, and a mid-batch
    // abort prevents every later call from starting.
    if (ctx.signal?.aborted) {
      state.cancelled = true;
      state.cancelReason = abortCancelReason(ctx.signal);
      break;
    }

    const toolDef = ctx.availableTools.find((t) => t.id === toolCall.toolId);

    if (!toolDef) {
      const error = `Unknown tool: ${toolCall.toolId}`;
      const bounce = bounceRejectedToolCall(
        { toolCallRecords: ctx.toolCallRecords, llmMessages: ctx.llmMessages, toolCallLog: ctx.toolCallLog, localProgress: ctx.localProgress, stepsUsed: ctx.stepsUsed, hasInterveningMutation: state.hasInterveningMutation, readLoopNudges: state.readLoopNudges ?? 0 },
        toolCall,
        undefined,
        error,
      );
      state.readLoopNudges = bounce.readLoopNudges;
      if (bounce.kind === "stop") {
        state.cancelled = true;
        state.cancelReason = bounce.cancelReason;
        break;
      }
      continue;
    }

    const validationError = toolRegistry.validateInputs(toolCall.toolId, toolCall.inputs);
    if (validationError) {
      const bounce = bounceRejectedToolCall(
        { toolCallRecords: ctx.toolCallRecords, llmMessages: ctx.llmMessages, toolCallLog: ctx.toolCallLog, localProgress: ctx.localProgress, stepsUsed: ctx.stepsUsed, hasInterveningMutation: state.hasInterveningMutation, readLoopNudges: state.readLoopNudges ?? 0 },
        toolCall,
        toolDef,
        validationError,
      );
      state.readLoopNudges = bounce.readLoopNudges;
      if (bounce.kind === "stop") {
        state.cancelled = true;
        state.cancelReason = bounce.cancelReason;
        break;
      }
      continue;
    }

    // Duplicate-mutation protection: a deferred call identical to an
    // already-executed mutation replays the recorded result.
    const dedupeKey = `${toolCall.toolId}:${hashInputs(toolCall.inputs)}`;
    if (!toolDef.readOnly) {
      const prior = ctx.executedMutations.get(dedupeKey);
      if (prior) {
        ctx.llmMessages.push(buildToolResultMessage({
          toolCallId: toolCall.toolCallId,
          toolId: toolCall.toolId,
          result: prior.result.result,
          success: true,
        }));
        ctx.toolCallLog.push({ toolId: toolCall.toolId, success: true, summary: "skipped — already executed", mutating: true, paths: declaredMutationPaths(toolCall.inputs, prior.result.result), persisted: prior.persisted });
        if (ctx.writtenFiles) {
          noteWrittenFileContent(ctx.writtenFiles, toolCall.toolId, toolCall.inputs);
        }
        if (ctx.writtenHashes) {
          noteWrittenHash(ctx.writtenHashes, toolCall.toolId, toolCall.inputs, prior.result.result);
        }
        ctx.localProgress.emit({
          type: "tool_result",
          toolId: toolCall.toolId,
          success: true,
          summary: "skipped — already executed",
          durationMs: 0,
        });
        continue;
      }
    }

    // P0 R8 — duplicate-publishing prevention in the deferred batch
    // too: replay the recorded deployment instead of a second
    // publish (see duplicateDeploymentReplay).
    if (toolCall.toolId === "project.deploy") {
      const replay = duplicateDeploymentReplay(state.completedDeployment, ctx.toolCallLog);
      if (replay) {
        ctx.llmMessages.push(buildToolResultMessage({
          toolCallId: toolCall.toolCallId,
          toolId: toolCall.toolId,
          result: replay,
          success: true,
        }));
        ctx.toolCallLog.push({ toolId: toolCall.toolId, success: true, summary: "skipped — publish already completed in this run", mutating: true });
        ctx.localProgress.emit({
          type: "tool_result",
          toolId: toolCall.toolId,
          success: true,
          summary: "skipped — publish already completed in this run",
          durationMs: 0,
        });
        continue;
      }
    }

    const inputsHash = hashInputs(toolCall.inputs);

    // Gated-repeat breaker (§6.1): a gated mutation that keeps failing
    // to save must not re-enter its approval gate forever. This runs
    // AFTER the replay dedupe above (an identical successful call
    // replays and never gates) and BEFORE the permission pause (R1) —
    // and it does NOT consult hasInterveningMutation for same-tool
    // repeats (R2). On trip, the batch stops and the resume path
    // settles the run failed via state.failedHonestly.
    if (!toolDef.readOnly && countGatedRepeatExecutions(ctx.toolCallRecords, toolCall.toolId, inputsHash) >= GATED_REPEAT_LIMIT) {
      state.failedHonestly = gatedRepeatLoopError(toolCall.toolId);
      ctx.localProgress.emit({ type: "status", summary: state.failedHonestly });
      break;
    }

    // Denied-write memory (see the resume loop): a deferred call
    // that re-proposes a write the user already rejected in this run
    // is refused here too — the batch is an alternate route and must
    // not become a bypass. First re-emission gets refusal feedback;
    // a second stops the batch honestly via state.failedHonestly.
    if (!toolDef.readOnly && ((state.deniedWriteKeys && state.deniedWriteKeys.size > 0) || (state.deniedEffectKeys && state.deniedEffectKeys.size > 0))) {
      const exactKey = deniedWriteKey(toolCall.toolId, toolCall.inputs);
      let deniedKey: string | null =
        state.deniedWriteKeys && state.deniedWriteKeys.has(exactKey) ? exactKey : null;
      if (!deniedKey && state.deniedEffectKeys && state.deniedEffectKeys.size > 0) {
        // Alternate-tool bypass check: the same effective change
        // (same target path, same resulting content) proposed through
        // a different write tool is the denied change, whatever tool
        // carries it.
        const effectKey = await deniedEffectKey(toolCall.toolId, toolCall.inputs, ctx.transport);
        if (effectKey && state.deniedEffectKeys.has(effectKey)) deniedKey = effectKey;
      }
      if (deniedKey) {
        const reemissionsMap = (state.deniedReemissions ??= new Map<string, number>());
        const reemissions = (reemissionsMap.get(deniedKey) ?? 0) + 1;
        reemissionsMap.set(deniedKey, reemissions);
        if (reemissions >= 2) {
          state.failedHonestly = `The model kept proposing a ${toolCall.toolId} write the user already rejected in this run; stopped without executing it`;
          ctx.localProgress.emit({ type: "status", summary: state.failedHonestly });
          break;
        }
        const deniedResult: ToolCallResult = {
          toolCallId: toolCall.toolCallId,
          toolId: toolCall.toolId,
          result: null,
          success: false,
          error: "This exact write was already rejected by the user earlier in this run. It will not be executed and must not be proposed again in this run — choose a different approach, or explain to the user why you cannot continue without it.",
        };
        ctx.llmMessages.push(buildToolResultMessage(deniedResult));
        ctx.toolCallLog.push({ toolId: toolCall.toolId, success: false, summary: "Refused — this exact write was already rejected by the user in this run", mutating: false });
        ctx.toolCallRecords.push({
          toolId: toolCall.toolId,
          inputsHash,
          resultHash: hashResult(null),
          step: ctx.stepsUsed,
          success: false,
          mutating: true,
        });
        ctx.localProgress.emit({ type: "tool_result", toolId: toolCall.toolId, success: false, summary: "Refused — already rejected by the user in this run", durationMs: 0 });
        continue;
      }
    }

    const permInfo = toPermissionInfo(toolDef);
    const permResult = permissionEngine.check(permInfo, toolCall.inputs, ctx.executionMode);

    if (!permResult.allowed) {
      const result: ToolCallResult = {
        toolCallId: toolCall.toolCallId,
        toolId: toolCall.toolId,
        result: null,
        success: false,
        error: permResult.reason ?? "Permission denied",
      };
      ctx.llmMessages.push(buildToolResultMessage(result));
      ctx.localProgress.emit({
        type: "approval_required",
        toolId: toolCall.toolId,
        reason: permResult.reason ?? "Permission denied",
      });
      continue;
    }

    // Run 11 fix: a deferred image-placement call in a text-only
    // edit run is refused here — the batch must not become a route
    // around the loops' refusal (a gated insert_asset captured as a
    // deferred remainder would otherwise pause AGAIN as a nested
    // approval card, which is the surprise Run 11 produced).
    if (ctx.textOnlyEditRun && isBlockedInTextOnlyEditRun(toolDef)) {
      const result: ToolCallResult = {
        toolCallId: toolCall.toolCallId,
        toolId: toolCall.toolId,
        result: null,
        success: false,
        error: textOnlyEditRefusalError(toolCall.toolId),
      };
      ctx.llmMessages.push(buildToolResultMessage(result));
      ctx.toolCallLog.push({
        toolId: toolCall.toolId,
        success: false,
        summary: "Refused — a text-only edit does not place images",
        mutating: false,
      });
      ctx.toolCallRecords.push({
        toolId: toolCall.toolId,
        inputsHash,
        resultHash: hashResult(null),
        step: ctx.stepsUsed,
        success: false,
        mutating: true,
      });
      ctx.localProgress.emit({
        type: "tool_result",
        toolId: toolCall.toolId,
        success: false,
        summary: "Refused — a text-only edit does not place images",
        durationMs: 0,
      });
      continue;
    }

    // P0 F2: pre-approval write validation runs in the deferred batch
    // too (shared per-call path — see runPreApprovalWriteValidation):
    // a deferred write that is provably invalid bounces with recovery
    // feedback BEFORE it can become a nested approval card or die at
    // the handler post-approval. The batch has no topic-pack context
    // of its own; an explicit pack argument on the call still applies.
    const writeOutcome = await runPreApprovalWriteValidation(
      {
        transport: ctx.transport,
        llmMessages: ctx.llmMessages,
        toolCallLog: ctx.toolCallLog,
        localProgress: ctx.localProgress,
        writeRecoveryAttempts: (state.writeRecoveryAttempts ??= new Map<string, number>()),
        writeRecoveryContentHashes: (state.writeRecoveryContentHashes ??= new Map<string, string>()),
        writeRecoveryBudget: (state.writeRecoveryBudget ??= { count: 0 }),
        packRepairAttempts: (state.packRepairAttempts ??= { count: 0 }),
        topicPackCtx: null,
        notePendingRejection: (rejection) => {
          if (rejection.toolId === "files.write") {
            state.pendingWriteRejection = rejection;
          }
        },
        // Deferred calls carry already-approved inputs — never
        // rewrite them, so no recovery-overwrite escalation here.
        boundGeneratedWrites: ctx.buildGuardActive,
        recoveryOverwriteEscalation: false,
      },
      toolCall,
    );
    if (writeOutcome.kind === "bounced") continue;
    if (writeOutcome.kind === "stop") {
      state.cancelled = true;
      state.cancelReason = writeOutcome.cancelReason;
      break;
    }

    // ACC-07: the owning run's build scope covers in-scope deferred
    // calls too — no re-prompt inside the same build.
    const requiresApproval =
      permResult.requiresApproval && !buildScopeCoversTool(ctx.buildScopeApproved === true, toolCall.toolId);

    if (requiresApproval) {
      // P0 R6 — destructive-action safety on the nested gate too (see
      // prepareDestructiveGate): no approval for an unidentified
      // target, no re-asking past the destructive-streak limit.
      const destructivePrep = await prepareDestructiveGate({
        toolId: toolCall.toolId,
        inputs: toolCall.inputs,
        fallbackReason: permResult.reason ?? "Approval required",
        transport: ctx.transport,
        recoveryAvailable: (state.baselineCheckpoint ?? state.checkpoint) != null,
        toolCallLog: ctx.toolCallLog,
      });
      if (destructivePrep.refusalError) {
        const result: ToolCallResult = {
          toolCallId: toolCall.toolCallId,
          toolId: toolCall.toolId,
          result: null,
          success: false,
          error: destructivePrep.refusalError,
        };
        ctx.llmMessages.push(buildToolResultMessage(result));
        ctx.toolCallLog.push({
          toolId: toolCall.toolId,
          success: false,
          summary: "Refused — destructive action without an identified target",
          mutating: true,
        });
        ctx.toolCallRecords.push({
          toolId: toolCall.toolId,
          inputsHash,
          resultHash: hashResult(null),
          step: ctx.stepsUsed,
          success: false,
          mutating: true,
        });
        ctx.localProgress.emit({
          type: "tool_result",
          toolId: toolCall.toolId,
          success: false,
          summary: "Refused — destructive action without an identified target",
          durationMs: 0,
        });
        continue;
      }
      if (destructivePrep.loopError) {
        state.failedHonestly = destructivePrep.loopError;
        ctx.localProgress.emit({ type: "status", summary: destructivePrep.loopError });
        break;
      }
      if ((ctx.approvalPauses?.count ?? 0) >= MAX_APPROVAL_PAUSES_PER_RUN) {
        state.failedHonestly = approvalPauseCapError(ctx.approvalPauses?.count ?? 0);
        ctx.localProgress.emit({ type: "status", summary: state.failedHonestly });
        break;
      }
      if (ctx.approvalPauses) ctx.approvalPauses.count += 1;
      const grantsBuildScope = ctx.buildScopeApproved !== true && isBuildScopeTool(toolCall.toolId);
      // Phase 3: browser mutations get an action-and-target description
      // on the nested gate too.
      const approvalReason = approvalReasonWithTarget(
        destructivePrep.reason ?? (grantsBuildScope
          ? buildScopeApprovalReason(toolCall.toolId)
          : await pauseReasonFor(
              toolCall.toolId,
              toolCall.inputs,
              permResult.reason ?? "Approval required",
            )),
        ctx.projectName,
        typeof toolCall.inputs.title === "string" ? toolCall.inputs.title : undefined,
      );
      ctx.localProgress.emit({
        type: "approval_required",
        toolId: toolCall.toolId,
        reason: approvalReason,
      });

      if (ctx.executionMode === "act") {
        // Pause again — the calls after this one stay deferred on the new
        // gate, so the batch still loses nothing.
        return {
          nestedApproval: {
            toolId: toolCall.toolId,
            toolCallId: toolCall.toolCallId,
            inputs: toolCall.inputs,
            reason: approvalReason,
            pausedMessages: [...ctx.llmMessages],
            qualityLoopState: ctx.qualitySession ? snapshotQualityLoopSession(ctx.qualitySession) : undefined,
            deferredToolCalls: deferredCallsAfterBatchPause(deferred, toolCall.toolCallId),
            stepsUsedAtPause: ctx.stepsUsed,
            approvalPausesAtPause: ctx.approvalPauses?.count,
            hadInterveningMutationAtPause: state.hasInterveningMutation,
            priorToolCalls: [...ctx.toolCallLog],
            grantsBuildScope,
            buildScopeApproved: ctx.buildScopeApproved === true,
            userConstraints: userConstraintsFromBrief(lastUserRequestText(ctx.llmMessages) ?? ""),
            // P0 R6: the destructive-action card data rides the pause.
            destructiveAction: destructivePrep.assessment,
          },
        };
      }

      const result: ToolCallResult = {
        toolCallId: toolCall.toolCallId,
        toolId: toolCall.toolId,
        result: null,
        success: false,
        error: "Approval required — this operation is not in the AUTO-approve safe set",
      };
      ctx.llmMessages.push(buildToolResultMessage(result));
      continue;
    }

    // Loop detection — same bounded read-loop nudge as the main loop;
    // nudge budget lives on `state` so it carries across the boundary.
    // inputsHash was computed above, before the permission check.
    // The same-tool streak breaker shares the site and budget,
    // exactly as in the main loop (see there).
    // Total-call cap — same backstop as the main loop (see there):
    // no call executes past TOTAL_TOOL_CALL_LIMIT, across the pause
    // boundary too.
    if (countExecutedToolCalls(ctx.toolCallRecords) >= TOTAL_TOOL_CALL_LIMIT) {
      const evidenceTool = lastSuccessfulReadToolId(ctx.toolCallRecords);
      if (!ctx.buildGuardActive && evidenceTool !== null) {
        state.evidenceAnswerForced = true;
        state.evidenceToolId = evidenceTool;
        ctx.localProgress.emit({
          type: "status",
          summary: "Tool-call limit reached — answering from the work already gathered",
        });
        ctx.llmMessages.push(buildToolResultMessage(buildCallBudgetExhaustedResult(toolCall, totalCallLimitDescription())));
        break;
      }
      ctx.llmMessages.push(buildToolResultMessage(buildCallBudgetExhaustedResult(toolCall, totalCallLimitDescription())));
      continue;
    }

    // Research-round cap — same bound as the main loop (see there):
    // evidence-gathering calls are capped per run regardless of
    // query variation, across the pause boundary too.
    if (
      toolDef.readOnly &&
      isEvidenceGatheringTool(toolCall.toolId) &&
      !state.hasInterveningMutation &&
      countEvidenceRounds(ctx.toolCallRecords) >= EVIDENCE_ROUND_LIMIT
    ) {
      if (hasGatheredEvidence(ctx.toolCallRecords, toolCall.toolId)) {
        state.evidenceAnswerForced = true;
        state.evidenceToolId = toolCall.toolId;
        ctx.localProgress.emit({
          type: "status",
          summary: "Research limit reached — answering from the results already gathered",
        });
        ctx.llmMessages.push(buildToolResultMessage(buildEvidenceSufficientResult(toolCall, ctx.llmMessages)));
        break;
      }
      ctx.llmMessages.push(buildToolResultMessage(buildCallBudgetExhaustedResult(toolCall, researchLimitDescription())));
      continue;
    }

    const exactRepeat = toolDef.readOnly && !batchHasMutatingSibling(deferred, toolCall.toolCallId, ctx.availableTools) && detectRepeatedCalls(ctx.toolCallRecords, toolCall.toolId, inputsHash, state.hasInterveningMutation);
    // Equivalence twin of the exact detector (see the main loop).
    const equivalentRepeat = !exactRepeat && toolDef.readOnly && !batchHasMutatingSibling(deferred, toolCall.toolCallId, ctx.availableTools) && detectEquivalentRepeats(ctx.toolCallRecords, toolCall.toolId, hashEquivalentInputs(toolCall.inputs, toolCall.toolId), state.hasInterveningMutation);
    const identicalRepeat = exactRepeat || equivalentRepeat;
    const sameToolStreak = identicalRepeat || toolDef.readOnly || ctx.buildGuardActive
      ? 0
      : countSameToolNonWritingStreak(ctx.toolCallRecords, toolCall.toolId);
    if (identicalRepeat || sameToolStreak >= SAME_TOOL_STREAK_LIMIT) {
      if ((state.readLoopNudges ?? 0) < READ_LOOP_NUDGE_MAX) {
        state.readLoopNudges = (state.readLoopNudges ?? 0) + 1;
        ctx.localProgress.emit({
          type: "status",
          summary: identicalRepeat
            ? `Repeated ${toolCall.toolId} — nudging the model to apply the change instead of re-reading`
            : `Repeated ${toolCall.toolId} — nudging the model to use the results already in context instead of fetching more`,
        });
        ctx.llmMessages.push(buildToolResultMessage(
          identicalRepeat ? buildReadLoopNudgeResult(toolCall, lastUserRequestText(ctx.llmMessages)) : buildSameToolStreakNudgeResult(toolCall, sameToolStreak),
        ));
        continue;
      }
      // Evidence recovery — same contract as the main loop (see
      // there): with proven results in context, an unguarded run
      // answers from its evidence instead of cancelling.
      if (
        identicalRepeat &&
        !ctx.buildGuardActive &&
        isEvidenceGatheringTool(toolCall.toolId) &&
        hasGatheredEvidence(ctx.toolCallRecords, toolCall.toolId)
      ) {
        state.evidenceAnswerForced = true;
        state.evidenceToolId = toolCall.toolId;
        ctx.localProgress.emit({
          type: "status",
          summary: `Duplicate ${toolCall.toolId} blocked — answering from the results already gathered`,
        });
        ctx.llmMessages.push(buildToolResultMessage(buildEvidenceSufficientResult(toolCall, ctx.llmMessages)));
        break;
      }
      state.cancelled = true;
      state.cancelReason = identicalRepeat
        ? `Repeated tool call detected: ${toolCall.toolId} called 3+ times with ${equivalentRepeat && !exactRepeat ? "equivalent" : "same"} inputs and no intervening mutation`
        : sameToolStreakCancelReason(toolCall.toolId, sameToolStreak);
      break;
    }

    // Checkpoint before EVERY mutation in the deferred batch (the same
    // per-mutation guarantee as the initial loop): the resumed run keeps
    // producing a rollback point for each mutation across the pause
    // boundary, so the workspace always diffs truthfully. Read-only tools
    // never checkpoint.
    if (!toolDef.readOnly) {
      ctx.localProgress.emit({ type: "phase", phase: "execute", step: ctx.stepsUsed });
      state.checkpoint = await ctx.transport.createCheckpointBeforeMutation(
        `Pre-mutation resume (deferred batch): ${toolCall.toolId}`,
      ) ?? undefined;
      if (state.checkpoint) {
        state.baselineCheckpoint ??= state.checkpoint;
        ctx.localProgress.emit({
          type: "checkpoint",
          label: state.checkpoint.label,
          gitSha: state.checkpoint.gitSha,
        });
      } else if (!state.checkpointError) {
        // P0 R1: record a failed creation instead of swallowing it.
        state.checkpointError = checkpointAttemptFailure(state.checkpoint, ctx.transport);
        if (state.checkpointError) {
          ctx.localProgress.emit({
            type: "status",
            summary: `Workspace checkpoint could not be created (${state.checkpointError}). The failure is recorded on this run; if it pauses for approval, it cannot be resumed safely.`,
          });
        }
      }
    }

    ctx.localProgress.emit({ type: "tool_start", toolId: toolCall.toolId, summary: `${toolCall.toolId} (deferred)` });

    let result: ToolCallResult;
    try {
      const execResult = await toolRegistry.execute(toolCall.toolId, withUserScopeForBrowserTools(toolCall.toolId, toolCall.inputs, ctx.userId ?? ctx.actionContext?.userId, ctx.conversationId ?? ctx.actionContext?.conversationId), {
        hasApproval: !requiresApproval,
        transport: ctx.transport,
        signal: ctx.signal,
        actionContext: ctx.actionContext ?? actionContextFrom(ctx),
        userRequestText: lastUserRequestText(ctx.llmMessages),
      });

      if (execResult.ok) {
        result = { toolCallId: toolCall.toolCallId, toolId: toolCall.toolId, result: execResult.result, success: true };
      } else {
        result = { toolCallId: toolCall.toolCallId, toolId: toolCall.toolId, result: null, success: false, error: execResult.error };
      }
    } catch (err) {
      result = { toolCallId: toolCall.toolCallId, toolId: toolCall.toolId, result: null, success: false, error: err instanceof Error ? err.message : String(err) };
    }

    // Cancellation honesty: an abort that cut off a mutating deferred
    // execution leaves its completion unconfirmed (merged back by the
    // resume path like the other batch state).
    const deferredRunAborted = ctx.signal !== undefined && ctx.signal.aborted;
    if (!toolDef.readOnly && deferredRunAborted && !result.success && isExecutionCutoffError(result.error)) {
      state.cleanupPending = true;
    }

    ctx.toolCallRecords.push({ toolId: toolCall.toolId, inputsHash, inputsEquivHash: hashEquivalentInputs(toolCall.inputs, toolCall.toolId), resultHash: hashResult(result.result), step: ctx.stepsUsed, success: mutationSucceeded(result), mutating: !toolDef.readOnly });

    if (!toolDef.readOnly) {
      if (mutationSucceeded(result)) state.hasInterveningMutation = true;
      state.batchHasMutation = true;
    }

    const summary = summarizeToolResult(toolCall.toolId, result.result);
    const mutationCheck = await verifyMutationReadBack(
      ctx.transport,
      toolCall.toolId,
      toolCall.inputs,
      result.success && !toolDef.readOnly,
      result.result,
    );
    if (result.success && !toolDef.readOnly) {
      ctx.executedMutations.set(dedupeKey, { result, persisted: mutationCheck?.verified ?? undefined });
    }
    ctx.toolCallLog.push({
      toolId: toolCall.toolId,
      success: result.success,
      summary,
      mutating: !toolDef.readOnly,
      paths: !toolDef.readOnly ? declaredMutationPaths(toolCall.inputs, result.result) : undefined,
      persisted: mutationCheck?.verified ?? undefined,
    });
    if (result.success && ctx.writtenFiles) {
      noteWrittenFileContent(ctx.writtenFiles, toolCall.toolId, toolCall.inputs);
    }
    if (result.success && ctx.writtenHashes) {
      noteWrittenHash(ctx.writtenHashes, toolCall.toolId, toolCall.inputs, result.result);
    }
    state.completedDeployment = readDeploymentOutcome(toolCall.toolId, result.result) ?? state.completedDeployment;
    const deferredChatImage = readChatImageOutcome(toolCall.toolId, result.result);
    if (deferredChatImage) state.chatImages.push(deferredChatImage);
    if (ctx.qualitySession) {
      noteToolResult(
        ctx.qualitySession,
        toolCall.toolId,
        { success: result.success, result: result.result, mutating: !toolDef.readOnly, summary },
        ctx.transport.workspaceId,
      );
      noteReadBackToSession(ctx.qualitySession, toolCall.toolId, mutationCheck, ctx.isStaticWorkspace);
    }
    await maybeEnrichStaticSiteVisuals(
      ctx.transport,
      { toolId: toolCall.toolId, inputs: toolCall.inputs, success: result.success, readOnly: toolDef.readOnly, result: result.result },
      ctx.qualitySession,
      ctx.isStaticWorkspace,
      ctx.localProgress,
      ctx.writtenHashes,
    );

    ctx.localProgress.emit({ type: "tool_result", toolId: toolCall.toolId, success: result.success, summary, durationMs: 0 });

    ctx.llmMessages.push(buildToolResultMessage(result));

    // Output budget: model output in the owning run segment only —
    // same accounting as the loops (see modelOutputCharsSince).
    if (modelOutputCharsSince(ctx.llmMessages, ctx.outputBaselineIndex ?? 0) > ctx.maxOutputChars) {
      state.cancelled = true;
      state.cancelReason = `Max output exceeded (${ctx.maxOutputChars} chars)`;
      break;
    }
  }

  return { nestedApproval: null };
}

/**
 * Resume the V2 agent loop after an approval decision.
 *
 * On APPROVE:
 *   - Execute the previously requested tool with the EXACT same inputs
 *   - Inject the result into the conversation
 *   - Continue the loop
 *
 * On REJECT:
 *   - Inject a rejection tool result into the conversation
 *   - Continue the loop (LiTT can choose a safer alternative or explain)
 *
 * Never accepts replacement tool arguments. The inputs are frozen from
 * the original paused state.
 */
export async function resumeAgentLoopV2(
  resume: ResumeInput,
  transport: WorkspaceTransport,
  progress?: ProgressEmitter,
): Promise<AgentLoopResult> {
  try {
    return await resumeAgentLoopV2Inner(resume, transport, progress);
  } finally {
    // Station Control Bridge (chunk E): always release this run's event
    // sink, even when the run throws.
    setStationEventSink(transport, null);
  }
}

async function resumeAgentLoopV2Inner(
  resume: ResumeInput,
  transport: WorkspaceTransport,
  progress?: ProgressEmitter,
): Promise<AgentLoopResult> {
  const cfg = { ...DEFAULT_LOOP_CONFIG, ...resume.config };
  const startTime = Date.now();

  // Canonical metering (P0): same per-step emission as the fresh loop —
  // stable per-resume id so resumed steps stay idempotent.
  // P0 R5: the paused run's logical identity outranks the quality
  // session's id and the random fallback — the resumed segment meters
  // under the SAME id as the initial segment (an ambient metering
  // context, when a route provides one, still wins: it is the
  // billing run the route is settling). Step indices continue from
  // stepsUsedBeforePause, so per-step metering keys cannot collide
  // across segments. The billing reservation itself
  // (approval-resume:<pausedRunId>) is untouched by this identity.
  const meteringRunId =
    getMeteringContext()?.runId ?? resume.logicalRunId ?? cfg.qualityLoop?.runId ?? randomUUID();
  // The identity this segment carries forward (onto its result, and
  // onto any nested paused-run record): the threaded logical id when
  // present, else this segment's metering id — so the identity
  // stabilizes from the first R5-aware pause onward.
  const logicalRunId = resume.logicalRunId ?? meteringRunId;

  // Quality loop (opt-in): restore the server-persisted evidence session from
  // before the approval pause. The paused messages are still re-harvested for
  // idempotency, but conversation text is not the source of machine evidence.
  let qualitySession: QualityLoopSession | null = null;
  // Small lane: same as the initial run — the full quality prompt doesn't
  // fit the 8k ctx; the workspace-mutation evidence check is the gate.
  if (cfg.qualityLoop?.enabled && !isLocalSmallLane()) {
    qualitySession = startQualityLoopSession({
      runId: cfg.qualityLoop.runId,
      projectId: cfg.qualityLoop.projectId,
      userId: cfg.qualityLoop.userId,
      userRequest: cfg.qualityLoop.userRequest ?? "",
      snapshot: cfg.qualityLoop.state,
      isStaticWorkspace: cfg.isStaticWorkspace,
      taskScope: cfg.qualityLoop.taskScope,
    });
    cfg.systemPrompt += buildQualityLoopPrompt(qualitySession.taskScope);
    // Design Intelligence Tranche 1: same design-spec + contract
    // prompt as the initial loop — a resumed run keeps the project's
    // recorded design decisions.
    cfg.systemPrompt += await designSpecPromptForRun({
      projectId: cfg.qualityLoop.projectId,
      userId: cfg.qualityLoop.userId,
      taskScope: qualitySession.taskScope,
      userRequest: qualitySession.userRequest,
    });
  }

  // ── LiTT Tool Orchestrator on resume (Parts A, B, H, D) ──
  // The resume rebuilds cfg from the original config, losing the initial
  // run's orchestration prompts. Re-apply deterministically from the
  // original user message (first user-role message in the paused
  // conversation) so the resumed run keeps the same capability plan and
  // reference-match workflow — tool-chain continuity across the approval
  // pause.
  const resumeUserMessage =
    resume.pausedMessages.find((m) => m.role === "user" && m.origin === undefined)
      ?.content ?? "";
  const resumeCapabilityPlan = isLocalSmallLane()
    ? planCapabilities(resumeUserMessage)
    : applyOrchestratorPrompts(cfg, resumeUserMessage);
  if (isLocalSmallLane()) {
    cfg.systemPrompt += "\n\n" + LOCAL_SMALL_LANE_PROMPT;
  }

  // Topic packs: same treatment as the orchestrator prompts above —
  // the resume rebuilds cfg, so re-resolve the pack deterministically
  // from the original user message (selection is deterministic, and
  // the project record carries the stored pack as a fallback).
  // P0 F2: keep the resolved topic-pack context — the shared write
  // validation validates site.compose plans against the run's pack in
  // this segment too (the initial segment always passed it).
  const topicPackCtx = await applyTopicPackContext(cfg, resumeUserMessage, transport);

  // ── Run observability on resume (Part J, D) ──
  // P0 R5: when the paused record carried the run's logical identity,
  // the resumed segment continues the SAME observability record (same
  // runId as the initial segment) — the ":resume" offshoot existed
  // only because the identity was never persisted across the pause.
  // Legacy records (no logicalRunId) keep the historical offshoot
  // name exactly as before.
  const resumeRunObs = startRunObservability({
    runId: resume.logicalRunId ?? `${meteringRunId}:resume`,
    goal: resumeUserMessage.slice(0, 500),
    agentMode: cfg.executionMode,
    capabilityPlan: resumeCapabilityPlan,
  });

  const events: ProgressEvent[] = [];
  // Seed the repeated-call ledger from the paused history: without this,
  // loop detection restarts blind on every resume and a failing gated
  // tool can re-enter the approval gate indefinitely.
  const toolCallRecords: ToolCallRecord[] = seedToolCallRecordsFromHistory(
    resume.pausedMessages,
  );
  let hasInterveningMutation = resume.hadInterveningMutation;
  // ACC-07 build scope: the approvals route computed this run's
  // authorization from the paused-run record (scope already held, or
  // granted by approving the scope-granting gate).
  const buildScopeAuthorized = resume.buildScopeApproved === true;
  const executedMutations = new Map<string, ExecutedMutation>();
  // P0 F2: write-recovery state for the shared pre-approval write
  // validation (runPreApprovalWriteValidation) — the resume segment
  // runs the same validation as the initial segment, so it needs the
  // same counters and pending-rejection state. The deferred batch
  // threads these through its shared state.
  const patchRecoveryAttempts = new Map<string, number>();
  const patchRecoveryContentHashes = new Map<string, string>();
  const packRepairAttempts = { count: 0 };
  // Write-recovery bounce budget for this segment (see
  // WRITE_RECOVERY_BOUNCE_BUDGET) — threaded through the env and the
  // deferred batch's shared state like the counters above.
  const writeRecoveryBudget = { count: 0 };
  // Denied-write memory for this segment: writes the user already
  // rejected in this run (seeded from the resume decision and the
  // run's history) are refused before validation, marking, or the
  // gate — see the enforcement in the resume loop.
  const deniedWriteKeys = seedDeniedWriteKeys(resume.pausedMessages, resume);
  // Effect-key half of the denied-write memory: the same denied
  // change re-proposed through a different write tool is refused too
  // (see deniedEffectKey).
  const deniedEffectKeys = await seedDeniedEffectKeys(resume.pausedMessages, resume, transport);
  const deniedReemissions = new Map<string, number>();
  let pendingPatchRejection: { path: string; error: string } | null = null;
  let pendingWriteRejection: { toolId: string; path: string; error: string } | null = null;
  let patchRecoveryForcesUsed = 0;
  let writeRecoveryForcesUsed = 0;

  const localProgress = new ProgressEmitter((event) => {
    events.push(event);
    progress?.emit(event);
  });
  // Item 5a — persist resumed-loop events to the run's durable
  // action_events log (same hook as the initial run).
  attachEventPersistence(localProgress, cfg.persistEvent);

  // Station Control Bridge (chunk E): route station action execution events
  // into this resumed run's Activity stream. Same transport-keyed sink as
  // runAgentLoopV2Inner; cleared in the exported wrapper's finally above.
  setStationEventSink(transport, (event) => {
    localProgress.emit({ type: "status", summary: summarizeStationEvent(event) });
  });

  const permissionEngine = new PermissionEngine();

  // Capability set for the resumed run. Prefer the set captured at approval
  // time (the model-facing tool list the user approved against); fall back
  // to resolving fresh so runs paused before this field existed self-heal
  // instead of failing closed on every capability-gated tool.
  const availableCapabilities =
    resume.availableCapabilities ?? resolveAvailableCapabilities({ transport });

  const allTools = toolRegistry.listEnabled();
  const availableTools = allTools.filter((tool) => {
    const permInfo = toPermissionInfo(tool);
    return permissionEngine.check(permInfo, {}, cfg.executionMode, availableCapabilities).allowed;
  });

  // ── Tool health on resume (Part F) ──
  // Same truthful filtering as the initial run: don't re-advertise tools
  // that cannot execute (e.g. terminal for non-owners).
  const resumeToolHealthMap = resolveToolHealth(
    availableTools.map((t) => t.id),
    {
      terminal: {
        userId: cfg.userId,
        isTerminalOwner:
          cfg.userId != null ? isTerminalOwnerUser(cfg.userId) : undefined,
        // Mirror the initial run's static gating: without this, a resumed
        // static run re-advertises tools that cannot execute there
        // (terminal.execute, preview dev-server tools).
        isStaticWorkspace: cfg.isStaticWorkspace,
      },
      deploy: { userId: cfg.userId },
    },
  );
  const { offerable: resumeOfferableIds } = filterOfferableTools(resumeToolHealthMap);
  const resumeHealthCheckedTools = availableTools
    .filter((t) => resumeOfferableIds.includes(t.id))
    // Same browser-tool scoping as the initial run: only a loop that owns a
    // browser session may offer browser.* tools.
    .filter((t) => cfg.browserSessionId || !t.id.startsWith("browser."));
  // Same local-model slimming as the initial run (Priority 1): the
  // resumed turn keeps the reduced file+preview set for workspace
  // build/edit tasks so a post-approval continuation cannot suddenly
  // re-advertise the ~60-tool catalog mid-run.
  const resumeOfferableTools = slimToolsForLocalBuild(
    resumeHealthCheckedTools,
    resumeCapabilityPlan,
  );
  if (resumeOfferableTools !== resumeHealthCheckedTools) {
    cfg.systemPrompt += "\n\n" + LOCAL_BUILD_TOOL_NOTE;
  }
  const resumeHealthNote = buildToolHealthPromptNote(resumeToolHealthMap);
  if (resumeHealthNote) {
    cfg.systemPrompt += "\n\n" + resumeHealthNote;
  }

  // ACC-03 item 1 (resume half): a deploy-only run stays deploy-only
  // across its approval pause — the deploy approval is the pause this
  // run exists for, and the continuation must not gain the power to
  // rewrite content the initial half never had. The run's own
  // approved tool (already executed above) is the user's explicit
  // act and is untouched; only NEW calls are gated.
  const resumeDeployOnlyRun = isDeployOnlyInstruction(resumeUserMessage);
  // ACC-10 Defect 2 (resume half): the no-deploy line also holds
  // across the approval pause — a build run must not gain the power
  // to deploy in its continuation when the original instruction never
  // asked for it. The run's own approved tool (already executed
  // above) is the user's explicit act and is untouched; only NEW
  // calls are gated, exactly like the deploy-only half above.
  const resumeDeployNotRequested =
    !resumeDeployOnlyRun && !instructionRequestsDeploy(resumeUserMessage);
  const resumeDeployFilteredTools = resumeDeployOnlyRun
    ? resumeOfferableTools.filter((t) => !isBlockedInDeployOnlyRun(t))
    : resumeDeployNotRequested
      ? resumeOfferableTools.filter((t) => !isDeployTool(t))
      : resumeOfferableTools;
  // Run 11 fix (resume half): a text-only edit stays text-only
  // across its approval pause — Run 11's insert_asset proposal came
  // from the post-approval continuation, so the continuation must
  // not re-offer the placement tools the initial half withheld.
  // The run's own approved tool (already executed above) is the
  // user's explicit act and is untouched; only NEW calls are gated.
  const resumeTextOnlyEditRun = isTextOnlyEditRequest(resumeUserMessage);
  const resumeTextFilteredTools = resumeTextOnlyEditRun
    ? resumeDeployFilteredTools.filter((t) => !isBlockedInTextOnlyEditRun(t))
    : resumeDeployFilteredTools;
  const resumeWebBrowsingOff = cfg.webBrowsingEnabled === false;
  const resumeOfferedTools = resumeWebBrowsingOff
    ? resumeTextFilteredTools.filter((t) => !isWebBrowsingTool(t.id))
    : resumeTextFilteredTools;
  if (resumeWebBrowsingOff) {
    cfg.systemPrompt += "\n\n" + WEB_BROWSING_OFF_PROMPT_NOTE;
  }
  if (resumeDeployOnlyRun) {
    cfg.systemPrompt += "\n\n" + DEPLOY_ONLY_PROMPT_NOTE;
  }
  if (resumeDeployNotRequested) {
    cfg.systemPrompt += "\n\n" + NO_DEPLOY_PROMPT_NOTE;
  }
  if (resumeTextOnlyEditRun) {
    cfg.systemPrompt += "\n\n" + TEXT_ONLY_EDIT_PROMPT_NOTE;
  }

  const toolDefs = resumeOfferedTools.map(toToolDefinition);

  // Resume from paused messages — these are server-verified, not client-supplied
  const llmMessages: LLMMessage[] = [
    ...resume.pausedMessages,
  ];
  // Output-budget baseline for this resumed segment: the paused
  // messages are the pre-pause segment's input AND output — neither
  // counts against this segment's maxOutputChars (see
  // modelOutputCharsSince). Without this, any approval resume inside a
  // conversation with a build in its history cancelled with "Max
  // output exceeded" on the first post-approval tool result, before
  // the approved edit could be verified or finished.
  fitBrainToOfferedTools(cfg, llmMessages, toolDefs);
  const outputBaselineIndex = llmMessages.length;
  if (qualitySession) {
    // Re-harvest agent stage markers from before the approval pause.
    harvestStageMarkers(qualitySession, resume.pausedMessages);
  }

  let finalText = "";
  let stepsUsed = resume.stepsUsedBeforePause;
  let cancelled = false;
  let cancelReason: string | undefined;
  let cleanupPending = false;
  let modelFailed: string | undefined;
  let modelFailureText: string | undefined;
  let failedHonestly: string | undefined;
  let checkpoint = resume.existingCheckpoint;
  // The paused run stores the ORIGINAL run's first pre-mutation checkpoint
  // as its resume anchor (see messages/route.ts createPausedRun), so the
  // baseline diff covers the whole logical run — including mutations that
  // landed before the approval gate, which the pause-side checkpoint
  // already committed. Legacy rows stored the latest pre-pause checkpoint
  // instead; seeding from it keeps the pre-change "post-gate only" view.
  let baselineCheckpoint = resume.existingCheckpoint;
  // P0 R1: first checkpoint-creation error observed during THIS
  // resumed segment (same semantics as the initial loop). Reported
  // only while the segment holds no checkpoint — a run that resumed
  // with a valid baseline, or creates one here, is not marked.
  let checkpointCreationError: string | undefined;
  const reportableCheckpointFailure = (): string | undefined =>
    baselineCheckpoint ?? checkpoint ? undefined : checkpointCreationError;
  // Seed the evidence log with pre-pause calls: a resumed run's
  // persisted/complete verdict must cover the full mutation history, not
  // just what ran after the gate.
  const toolCallLog: AgentToolCallLogEntry[] = [...(resume.priorToolCalls ?? [])];
  // Reply-content guard state — same contract as the main loop: the
  // contents this run writes, and the guarded D4 text stream.
  const writtenFiles = new Map<string, string>();
  const writtenHashes = new Map<string, string>();
  // Run-scope evidence, resumed segment — same contract as the
  // initial loop: inventory before this segment's mutations. (The
  // segment's start is the honest baseline for ITS scope diff;
  // the restored session's hadBuiltPageAtStart is refreshed from
  // it — by resume time a page built in the first segment exists,
  // which is the same "existing" answer.)
  let runStartSnapshot: RunStartSnapshot | null = null;
  if (cfg.isStaticWorkspace) {
    try {
      runStartSnapshot = await captureRunStartSnapshot(transport);
    } catch {
      runStartSnapshot = null;
    }
    if (runStartSnapshot && qualitySession) {
      qualitySession.hadBuiltPageAtStart = runStartSnapshot.hadBuiltPage;
    }
  }
  const textStream = createGuardedTextStream((text) =>
    localProgress.emit({ type: "text", text }),
  );
  let shellProbeAt = 0;
  let shellMutationVerified = false;
  let completedDeployment: CompletedDeployment | null = null;
  // Round 14: images generated during this run (the approved call,
  // deferred batch, and main loop all collect), rendered inline in
  // the settled text at the tail.
  const chatImages: ChatImageOutcome[] = [];
  // NOTE: checkpoints are now created before EVERY mutation, so this flag no
  // longer gates anything. It is retained only because it is part of the
  // DeferredToolBatchState shape threaded through pause/resume records.
  let mutationBatchPending = false;
  let batchHasMutation = false;
  // Bounded recovery when the model announces more work but emits no tool
  // calls (the silent mid-build stall) — see resolveZeroToolCalls.
  let continuationNudges = 0;
  let readLoopNudges = 0;
  // Deterministic build completion (2026-12-12 dog rebuild): an
  // approved site.compose that landed IS the finished build. Letting
  // the model wander afterward (preview.stop, deploy.verify,
  // insert_asset 404s, 5-minute Ollama turns) stale-failed the
  // segment at 10 minutes with the page already written. Settle
  // without further model turns unless a repair offer fired or the
  // user asked to deploy in the same instruction.
  let approvedComposeTitle: string | null = null;
  // Evidence-answer recovery (2026-12-01): same contract as the
  // initial loop — set locally or copied back from the deferred
  // batch state; the finalize synthesizes the answer from the
  // gathered evidence instead of settling cancelled.
  let evidenceAnswerForced = false;
  let evidenceToolId: string | undefined;
  // ACC-01 F9: the requested-literal repair feedback fires at most
  // once per run; the tail check is the final word either way.
  let literalRepairFeedbackGiven = false;
  // ACC-02 Defect A: same one-shot discipline for the invisible-text
  // (contrast) repair feedback.
  let contrastRepairFeedbackGiven = false;
  // ACC-08 Defect 2b: same one-shot discipline for the desktop-layout
  // (rendered-layout) repair feedback.
  let layoutRepairFeedbackGiven = false;
  // A paused run exists BECAUSE the model emitted an approval-gated tool
  // call — the required-first-call contract was satisfied pre-pause, so
  // the resumed loop runs under "auto" tool choice throughout.
  const emittedToolCalls = true;

  // Execute the approved/rejected tool FIRST, then continue the loop
  localProgress.emit({ type: "phase", phase: "execute", step: stepsUsed });

  if (resume.decision === "approved") {
    localProgress.emit({ type: "tool_start", toolId: resume.toolId, summary: `${resume.toolId} (approved)` });

    let result: ToolCallResult;
    if (cfg.signal?.aborted) {
      // The run was stopped while awaiting approval: the approved tool
      // must not execute. Surface cancelled without running it.
      cancelled = true;
      cancelReason = abortCancelReason(cfg.signal);
      result = {
        toolCallId: resume.toolCallId,
        toolId: resume.toolId,
        result: null,
        success: false,
        error: cancelReason,
      };
    } else if (resumeToolHealthMap.get(resume.toolId)?.health === "unavailable") {
      result = { toolCallId: resume.toolCallId, toolId: resume.toolId, result: null, success: false,
        error: resumeToolHealthMap.get(resume.toolId)?.detail ?? "The approved tool is no longer available in this workspace." };
    } else try {
      const execResult = await toolRegistry.execute(resume.toolId, withUserScopeForBrowserTools(resume.toolId, resume.inputs, cfg.userId ?? actionContextFrom(cfg)?.userId, cfg.conversationId ?? actionContextFrom(cfg)?.conversationId), {
        hasApproval: true,
        availableCapabilities,
        transport,
        signal: cfg.signal,
        actionContext: actionContextFrom(cfg),
        userRequestText: lastUserRequestText(llmMessages),
      });

      if (execResult.ok) {
        // A handler can execute without throwing yet still report a
        // domain-level failure ({ success: false, ... }) — e.g. the
        // workspace transport is unreachable and files.mkdir returns
        // { success: false, error }. Recording that as a successful
        // mutation is a lie the rest of the run builds on: the toolCalls
        // log would claim success, it would count as an intervening
        // mutation (weakening loop detection, triggering build-fix for
        // nothing), and the run could complete "successfully" with
        // nothing created. Surface it as the failure it is so the
        // model can retry or report, and the run result stays truthful.
        const handlerError = handlerFailureError(execResult.result);
        if (handlerError !== null) {
          result = {
            toolCallId: resume.toolCallId,
            toolId: resume.toolId,
            result: execResult.result,
            success: false,
            error: handlerError,
          };
        } else {
          result = {
            toolCallId: resume.toolCallId,
            toolId: resume.toolId,
            result: execResult.result,
            success: true,
          };
        }
      } else {
        result = {
          toolCallId: resume.toolCallId,
          toolId: resume.toolId,
          result: null,
          success: false,
          error: execResult.error,
        };
      }
    } catch (err) {
      result = {
        toolCallId: resume.toolCallId,
        toolId: resume.toolId,
        result: null,
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const summary = summarizeToolResult(resume.toolId, result.result);
    if (resume.toolId === "site.compose" && result.success) {
      const planTitle =
        (resume.inputs?.plan as Record<string, unknown> | undefined)?.title ??
        resume.inputs?.title;
      approvedComposeTitle = typeof planTitle === "string" && planTitle.trim() ? planTitle.trim() : "Your page";
    }
    // Approved-execution truth must be visible server-side: the
    // 2026-12-12 dog rebuild approved site.compose, the page never
    // changed, and no log said whether the write landed or failed.
    console.warn(
      `[approved-tool] ${resume.toolId} success=${result.success}` +
        (result.error ? ` error=${String(result.error).slice(0, 400)}` : "") +
        ` summary=${summary.slice(0, 200)}`,
    );
    if (process.env.LITT_LOCAL_FIRST === "1") {
      try {
        const { appendFileSync } = await import("fs");
        const { tmpdir } = await import("os");
        const { join } = await import("path");
        appendFileSync(
          join(tmpdir(), "litt-approved-tool.log"),
          `${new Date().toISOString()} ${resume.toolId} success=${result.success}` +
            ` project=${transport.projectId} workspace=${transport.workspaceId}` +
            (result.error ? ` error=${String(result.error).slice(0, 600)}` : "") +
            ` result=${JSON.stringify(result.result ?? null).slice(0, 600)}\n`,
        );
      } catch { /* diagnostics never break the run */ }
    }
    // A resumed call is one that required approval, so treat an unknown
    // tool as mutating rather than silently crediting a read-only step.
    const resumedReadOnly = availableTools.find((t) => t.id === resume.toolId)?.readOnly ?? false;
    // Cancellation honesty (frozen approved call): same rule as the
    // live loops — an abort that cut off a mutating execution leaves
    // its completion unconfirmed.
    if (!resumedReadOnly && cfg.signal?.aborted && !result.success && isExecutionCutoffError(result.error)) {
      cleanupPending = true;
    }
    // Read-back verification of the approved mutation — the same
    // persisted-truth check as the live loop, and the only channel that
    // proves anything on a gitless (static) workspace.
    const mutationCheck = await verifyMutationReadBack(
      transport,
      resume.toolId,
      resume.inputs,
      result.success && !resumedReadOnly,
      result.result,
    );
    toolCallLog.push({
      toolId: resume.toolId,
      success: result.success,
      summary,
      mutating: !resumedReadOnly,
      paths: !resumedReadOnly ? declaredMutationPaths(resume.inputs, result.result) : undefined,
      persisted: mutationCheck?.verified ?? undefined,
    });
    if (result.success) {
      noteWrittenFileContent(writtenFiles, resume.toolId, resume.inputs);
      noteWrittenHash(writtenHashes, resume.toolId, resume.inputs, result.result);
    }
    // Observability (Part J): record the approved tool execution.
    recordObsToolCall(resumeRunObs, {
      toolId: resume.toolId,
      success: result.success,
      summary: summary.slice(0, 200),
      mutating: !resumedReadOnly,
      errorClass: result.success ? undefined : "tool_error",
    });
    recordObsApproval(resumeRunObs, resume.toolId, "granted");
    completedDeployment = readDeploymentOutcome(resume.toolId, result.result) ?? completedDeployment;
    const approvedChatImage = readChatImageOutcome(resume.toolId, result.result);
    if (approvedChatImage) chatImages.push(approvedChatImage);
    // Acceptance 2026-09-28: the APPROVED tool — the actual edit in an
    // approval-gated run — was never fed to the quality ledger, so a
    // successful edit still reported "build (pending)". Record it like
    // any other executed tool.
    if (qualitySession) {
      noteToolResult(
        qualitySession,
        resume.toolId,
        { success: result.success, result: result.result, mutating: !resumedReadOnly, summary },
        transport.workspaceId,
      );
      noteReadBackToSession(qualitySession, resume.toolId, mutationCheck, cfg.isStaticWorkspace);
    }
    await maybeEnrichStaticSiteVisuals(
      transport,
      { toolId: resume.toolId, inputs: resume.inputs, success: result.success, readOnly: resumedReadOnly, result: result.result },
      qualitySession,
      cfg.isStaticWorkspace,
      localProgress,
      writtenHashes,
    );

    localProgress.emit({
      type: "tool_result",
      toolId: resume.toolId,
      success: result.success,
      summary,
      durationMs: Date.now() - startTime,
    });

    llmMessages.push(buildToolResultMessage(result));

    const toolDef = availableTools.find((t) => t.id === resume.toolId);
    // Ledger the approved execution EVEN WHEN IT FAILED: the resume
    // rebuilds executedMutations empty and seedToolCallRecordsFromHistory
    // only counts calls with a tool result in the paused history — the
    // gated call had none — so without this the approved execution is
    // invisible to the repeat count: a failing gated call leaves no
    // trace and re-enters the gate forever (§6.1/R3). Only a successful
    // mutation counts as executed work: a failed approved call must not
    // be cached in executedMutations or weaken loop detection. A
    // generated image that never saved (savedToProject: false) is a
    // failed mutation even when the handler reports success: true.
    if (toolDef && !toolDef.readOnly) {
      const approvedInputsHash = hashInputs(resume.inputs);
      const succeeded = mutationSucceeded(result);
      toolCallRecords.push({
        toolId: resume.toolId,
        inputsHash: approvedInputsHash,
        inputsEquivHash: hashEquivalentInputs(resume.inputs, resume.toolId),
        resultHash: hashResult(result.result),
        step: stepsUsed,
        success: succeeded,
        mutating: true,
      });
      if (succeeded) {
        hasInterveningMutation = true;
        executedMutations.set(`${resume.toolId}:${approvedInputsHash}`, {
          result,
          persisted: mutationCheck?.verified ?? undefined,
        });
      }
    }
  } else {
    // Rejected — inject rejection as tool result
    const rejectionMsg = resume.rejectionReason ?? "User rejected this operation. Choose a safer alternative or explain why you cannot continue.";
    const result: ToolCallResult = {
      toolCallId: resume.toolCallId,
      toolId: resume.toolId,
      result: null,
      success: false,
      error: `REJECTED: ${rejectionMsg}`,
    };

    toolCallLog.push({
      toolId: resume.toolId,
      success: false,
      summary: "rejected by user",
      mutating: !(availableTools.find((t) => t.id === resume.toolId)?.readOnly ?? false),
    });

    localProgress.emit({
      type: "tool_result",
      toolId: resume.toolId,
      success: false,
      summary: "rejected by user",
      durationMs: 0,
    });

    llmMessages.push(buildToolResultMessage(result));
  }

  // Resumed-build stall accounting: consecutive MODEL steps that complete
  // with no successful file write. Approval pauses and resume bookkeeping
  // are not model steps and never count; the counter persists across
  // approval cycles via pendingApproval.zeroWriteStepsAtPause.
  let resumeZeroWriteSteps = resume.zeroWriteStepsAtPause ?? 0;
  const approvalPauses = { count: resume.approvalPausesBeforePause ?? 0 };
  // P0 R2 (execution integrity, audit D5): the resumed loop gets the
  // SAME bounded model-switch escape as the initial loop's build
  // guard — a window of write-less steps rules out the serving model
  // and continues the SAME conversation on the next eligible build
  // model instead of failing the run outright. The bookkeeping mirrors
  // the initial loop exactly (window model set, exclusion set, tried
  // list, hint): the chain is bounded by the registry's finite
  // build-capable models, and exhaustion ends the run with
  // NO_BUILD_CAPABLE_MODEL. Like the initial loop's, this state is
  // per-segment — an approval pause carries only the zero-write
  // counter, so a nested segment re-derives its own window.
  let resumeBuildGuardModelHint: string | undefined;
  // CanonicalId of the current hint — the fallback exclusion target
  // when a write-less window's SERVING model cannot be mapped to the
  // registry (identical to the initial loop's mechanism).
  let resumeBuildGuardHintCanonicalId: string | undefined;
  const resumeGuardWindowModels = new Set<string>(); // canonicalIds ("" = unmapped)
  let resumeGuardWindowProvider = "";
  let resumeGuardWindowModel = "";
  const resumeGuardExcluded = new Set<string>();
  const resumeGuardTried: Array<{ canonicalId: string; reason: string }> = [];
  // P0 R4: this segment's model transitions (route failover + guard
  // switches), carried on the result into the persisted run record —
  // the same record the initial loop produces. lastServedModel is
  // segment-local, mirroring the initial loop's change semantics.
  const modelTransitions: ModelTransitionRecord[] = [];
  let lastServedModel: string | undefined;

  // Re-inject the deferred remainder of the batch that hit the approval
  // gate: these calls were never executed before the pause, and approving
  // the gated tool must not silently drop them. Deferred mutations that
  // themselves require approval pause AGAIN (nested gate with the rest
  // still attached) rather than running unapproved. On REJECT the model
  // re-plans from the rejection result, so there is nothing to re-inject.
  if (resume.decision === "approved" && resume.deferredToolCalls && resume.deferredToolCalls.length > 0) {
    const deferredState: DeferredToolBatchState = {
      hasInterveningMutation,
      cancelled,
      cancelReason,
      checkpoint,
      baselineCheckpoint,
      mutationBatchPending,
      batchHasMutation,
      completedDeployment,
      chatImages,
      readLoopNudges,
      writeRecoveryAttempts: patchRecoveryAttempts,
      writeRecoveryContentHashes: patchRecoveryContentHashes,
      writeRecoveryBudget,
      deniedWriteKeys,
      deniedEffectKeys,
      deniedReemissions,
      packRepairAttempts,
      pendingWriteRejection: null,
    };
    const deferredResult = await executeDeferredToolCalls(resume.deferredToolCalls, {
      availableTools: resumeOfferableTools,
      executionMode: cfg.executionMode,
      transport,
      llmMessages,
      toolCallLog,
      writtenFiles,
      writtenHashes,
      approvalPauses,
      toolCallRecords,
      executedMutations,
      localProgress,
      qualitySession,
      startTime,
      stepsUsed,
      maxOutputChars: cfg.maxOutputChars,
      outputBaselineIndex,
      signal: cfg.signal,
      state: deferredState,
      userId: cfg.userId,
      conversationId: cfg.conversationId,
      projectName: cfg.projectName,
      actionRunId: cfg.actionRunId,
      actionContext: actionContextFrom(cfg),
      isStaticWorkspace: cfg.isStaticWorkspace,
      buildScopeApproved: buildScopeAuthorized,
      buildGuardActive: cfg.buildCapabilityGuard != null,
      textOnlyEditRun: resumeTextOnlyEditRun,
    });
    hasInterveningMutation = deferredState.hasInterveningMutation;
    cancelled = deferredState.cancelled;
    cancelReason = deferredState.cancelReason;
    if (deferredState.cleanupPending) cleanupPending = true;
    checkpoint = deferredState.checkpoint;
    baselineCheckpoint = deferredState.baselineCheckpoint;
    mutationBatchPending = deferredState.mutationBatchPending;
    batchHasMutation = deferredState.batchHasMutation;
    completedDeployment = deferredState.completedDeployment;
    readLoopNudges = deferredState.readLoopNudges ?? readLoopNudges;
    // Evidence recovery inside the deferred batch carries into this
    // segment: skip the step loop and let finalize synthesize.
    if (deferredState.evidenceAnswerForced) {
      evidenceAnswerForced = true;
      evidenceToolId = deferredState.evidenceToolId ?? evidenceToolId;
    }
    // P0 F2: a files.write bounced inside the deferred batch leaves
    // its pending rejection for this segment's zero-tool-call branch.
    if (deferredState.pendingWriteRejection) {
      pendingWriteRejection = deferredState.pendingWriteRejection;
    }
    // P0 R1: a checkpoint failure inside the deferred batch is this
    // segment's failure too.
    if (!checkpointCreationError && deferredState.checkpointError) {
      checkpointCreationError = deferredState.checkpointError;
    }
    // The gated-repeat breaker (§6.1) may have tripped inside the
    // deferred batch: settle the run failed instead of entering the
    // main loop or creating another gate.
    if (deferredState.failedHonestly) {
      failedHonestly = deferredState.failedHonestly;
      finalText = deferredState.failedHonestly;
    }

    if (deferredResult.nestedApproval) {
      // A nested gate on a file-writing tool carries 0 — write intent is
      // in flight; any other pause carries the counter forward unchanged.
      deferredResult.nestedApproval.zeroWriteStepsAtPause =
        isFileWritingTool(deferredResult.nestedApproval.toolId) ? 0 : resumeZeroWriteSteps;
      deferredResult.nestedApproval.approvalPausesAtPause = approvalPauses.count;
      return {
        finalText: `I need your approval to run \`${deferredResult.nestedApproval.toolId}\`. ${deferredResult.nestedApproval.reason}`,
        stepsUsed,
        totalDurationMs: Date.now() - startTime,
        toolCalls: toolCallLog,
        cancelled: false,
        events,
        checkpoint: checkpoint ?? undefined,
        baselineCheckpoint: baselineCheckpoint ?? checkpoint ?? undefined,
        checkpointFailure: reportableCheckpointFailure(),
    modelTransitions: modelTransitions.length > 0 ? [...modelTransitions] : undefined,
    logicalRunId,
        pendingApproval: deferredResult.nestedApproval,
      };
    }
  }

  // Writes completed after approval — the gated call itself or a deferred
  // batch-mate executed during this resume's approval phase — are verified
  // progress and reset the stall counter.
  if (
    resumeZeroWriteSteps > 0 &&
    toolCallLog
      .slice(resume.priorToolCalls?.length ?? 0)
      .some((call) => call.success && isFileWritingTool(call.toolId))
  ) {
    resumeZeroWriteSteps = 0;
  }

  // ACC-01 F9 (Greptile, PR #1106): the approved mutation executed
  // ABOVE — before this loop starts — never passes a mutation batch
  // inside the loop, so when the model simply replies "done" the
  // mid-loop repair feedback below never fires and the tail check
  // would settle the run failed WITHOUT the one repair attempt the
  // design promises. Offer that attempt up front: when the requested
  // literal is missing from the files the approved/deferred calls
  // mutated, feed the mismatch into the conversation before the
  // first model step so the continuation can repair it. The tail
  // check remains the final word.
  if (
    resume.decision === "approved" &&
    !literalRepairFeedbackGiven &&
    !cancelled &&
    !failedHonestly
  ) {
    const literalCheck = await checkRequestedLiteral({
      instruction: resumeUserMessage,
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
    });
    if (literalCheck.applies && !literalCheck.found && literalCheck.literal) {
      literalRepairFeedbackGiven = true;
      llmMessages.push({
        role: "user",
        origin: "internal",
        content: requestedLiteralRepairPrompt(literalCheck.literal, literalCheck.checkedFiles),
      });
      localProgress.emit({
        type: "status",
        summary: "The requested text wasn't in the edited file — asking for a fix before this can be called done.",
      });
    }
  }

  // ACC-02 Defect A: the same up-front repair offer for invisible
  // text — the approved mutation executed above never passes a
  // mutation batch inside this loop, so without this the continuation
  // could settle failed at the tail without the one repair attempt.
  if (
    resume.decision === "approved" &&
    !contrastRepairFeedbackGiven &&
    !cancelled &&
    !failedHonestly
  ) {
    const contrastCheck = await checkTextContrast({
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
    });
    if (contrastCheck.applies && contrastCheck.violations.length > 0) {
      contrastRepairFeedbackGiven = true;
      llmMessages.push({
        role: "user",
        origin: "internal",
        content: textContrastRepairPrompt(contrastCheck.violations),
      });
      localProgress.emit({
        type: "status",
        summary: "Some text in the page would be invisible — asking for a fix before this can be called done.",
      });
    }
    // ACC-06a item 1: runtime-decided colors get NO repair offer —
    // the checker cannot judge them; the tail check records a
    // pass-with-note instead of pressuring a rewrite.
  }

  // ACC-08 Defect 2b: the same up-front repair offer for the
  // desktop-collapse shape — the approved mutation executed above
  // never passes a mutation batch inside this loop, so without this
  // the continuation could settle failed at the tail without the one
  // repair attempt.
  if (
    resume.decision === "approved" &&
    !layoutRepairFeedbackGiven &&
    !cancelled &&
    !failedHonestly
  ) {
    const layoutCheck = await checkRenderedLayout({
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
    });
    if (layoutCheck.applies && layoutCheck.violations.length > 0) {
      layoutRepairFeedbackGiven = true;
      llmMessages.push({
        role: "user",
        origin: "internal",
        content: renderedLayoutRepairPrompt(layoutCheck.violations),
      });
      localProgress.emit({
        type: "status",
        summary: "The page layout would collapse into a narrow column on desktop — asking for a fix before this can be called done.",
      });
    }
  }

  // Resumed-build continuation nudge: an approved build resume can leave
  // a small model re-gathering assets (image.stock / web.search) instead
  // of returning to the page, so the zero-write guard stops the run
  // mid-build (staging acceptance run 45930737200 iter 4 — four successful
  // image.stock calls, zero file writes, guard fired at step 6). When the
  // build capability guard is armed this resume IS a build, and while no
  // deployment has completed the remaining work is files + deploy — state
  // it once up front so the continuation drives there instead of
  // wandering. The guard itself is unchanged.
  if (
    resume.decision === "approved" &&
    cfg.buildCapabilityGuard != null &&
    !completedDeployment &&
    !cancelled &&
    !failedHonestly &&
    // pausedMessages carry loop-injected messages forward across
    // approval cycles — don't stack a second copy on the next resume.
    !llmMessages.some(
      (m) => m.role === "user" && typeof m.content === "string" && m.content.includes("has not deployed yet"),
    )
  ) {
    llmMessages.push({
      role: "user",
      // Round 16: loop-injected like every other nudge — this
      // site was missing the internal marker, so the text read
      // as the customer's own words downstream.
      origin: "internal",
      content:
        "The build is not finished — it has not deployed yet. Continue now: finish writing the project files, then run the deploy step. Do not end your turn having only fetched assets or searched.",
    });
  }

  // Route honesty: record the resumed run's first route plan too —
  // a resume is a fresh observability record for the continuation.
  const recordRoutePlan = makeRoutePlanRecorder(localProgress);

  // J3 repair (2026-11-27): the build-capability guard stands down
  // once a build write has landed — but only writes from the loop's
  // own model batches count (the slice from this index onward), plus
  // completed writes in the pre-pause history. The approval-phase
  // executions above (the gated call itself and deferred batch-mates)
  // are verified progress — they reset the stall counter at the
  // reset block above — but they were proposed by a PRIOR segment's
  // model, so they do not prove THIS segment's serving model can
  // write, and they must not disarm the guard that measures it (the
  // stall-guard approval-accounting contract).
  const resumeLoopLogStart = toolCallLog.length;

  const composeBuildComplete =
    approvedComposeTitle !== null &&
    !cancelled &&
    !failedHonestly &&
    !literalRepairFeedbackGiven &&
    !contrastRepairFeedbackGiven &&
    !layoutRepairFeedbackGiven &&
    !instructionRequestsDeploy(resumeUserMessage);
  if (composeBuildComplete) {
    finalText =
      `Done -- I built ${approvedComposeTitle} and the page is written in your project. ` +
      `Open Static View to see it. Publishing is a separate step: ask me to publish ` +
      `when you are ready and I will ask for that approval on its own.`;
    localProgress.emit({ type: "status", summary: "Build complete -- page written." });
  }

  // Continue the loop (skipped entirely when the deferred batch
  // already forced the evidence-answer settle).
  while (stepsUsed < cfg.maxSteps && !cancelled && !failedHonestly && !composeBuildComplete) {
    // Evidence-answer settle (2026-12-01): a cap or the duplicate
    // guard forced answer synthesis — stop stepping and let finalize
    // produce it. Checked at the top of the body so the loop-exit
    // condition above keeps its long-standing shape.
    if (evidenceAnswerForced) break;
    if (cfg.buildCapabilityGuard && !shellMutationVerified) {
      shellMutationVerified = await shellWriteLanded(
        toolCallLog.slice(shellProbeAt), transport, baselineCheckpoint ?? checkpoint ?? null,
      );
      shellProbeAt = toolCallLog.length;
    }
    const elapsed = Date.now() - startTime;
    if (elapsed > cfg.maxRuntimeMs) {
      cancelled = true;
      cancelReason = `Max runtime exceeded (${cfg.maxRuntimeMs}ms)`;
      break;
    }
    // Cancellation must interrupt recovery cycles too: a bounced
    // write `continue`s back to this loop top, so an aborted run is
    // observed here — before any further model call is spent on
    // recovery (the per-call aborted checks only guard execution).
    if (cfg.signal?.aborted) {
      cancelled = true;
      cancelReason = abortCancelReason(cfg.signal);
      break;
    }

    stepsUsed++;
    const stepStartTime = Date.now();
    localProgress.emit({ type: "phase", phase: "call_llm", step: stepsUsed });

    let llmResponse;
    // P0 R2: the build guard may have switched the serving model
    // mid-segment; its hint routes through planBasicRoutes on the
    // next step, exactly as in the initial loop.
    const requestedModel = resumeBuildGuardModelHint ?? cfg.model;
    // P0 R4: this step's failed route attempts (see the initial loop).
    const stepRouteAttempts: RouteAttemptFailure[] = [];
    try {
      llmResponse = await callLLMWithTools(
        cfg.systemPrompt,
        llmMessages,
        toolDefs,
        {
          model: requestedModel,
          temperature: 0.15,
          maxTokens: 4096,
          fileGenerationBudget: cfg.buildCapabilityGuard != null,
          toolChoice: (cfg.buildCapabilityGuard && !hasLandedBuildWrite(toolCallLog) && !shellMutationVerified) ||
            (cfg.requireToolCallOnFirstStep && !emittedToolCalls) ? "required" : "auto",
          evalMetadata: cfg.evalMetadata,
          deadlineMs: startTime + cfg.maxRuntimeMs,
          signal: cfg.signal,
          // Same preventive BUILD guard as the main loop: a resumed BUILD
          // run starts on a proven file writer.
          requireReliableFileWriting: cfg.buildCapabilityGuard != null,
          // Approval latency (Larry 2026-12-13): step one of a build
          // caps the local attempt at 30s — 163s to first approval
          // was a 150s local timeout stacked ahead of cloud fallback.
          fastFirstStep: cfg.buildCapabilityGuard != null && stepsUsed === 1,
          // Vision (parity with the main loop): the paused snapshot
          // preserves the user message and its images, so a resumed
          // run still needs a vision route while they are present.
          requireVision:
            llmMessages.some((m) => (m.images?.length ?? 0) > 0) || undefined,
          // P1: Server-derived paid-provider entitlement (never from client).
          allowLittPaidProviders: cfg.allowLittPaidProviders,
          allowTransientPlanRetry: true,
          onRoutePlan: recordRoutePlan,
          // P0 R4: collect the step's failed route attempts so the
          // transition (and its reason) can be persisted below.
          onRouteAttempts: (attempts) => {
            stepRouteAttempts.push(...attempts);
          },
          // D4 text channel (guarded): same treatment as the main
          // loop — resumed runs buffer step text through the guarded
          // text stream instead of emitting it raw.
          onText: (text) => {
            textStream.onText(text);
          },
        },
      );
      if (llmResponse.responseShape && llmResponse.provider) {
        localProgress.emit({ type: "model_response", provider: llmResponse.provider, model: llmResponse.model, ...llmResponse.responseShape, finishReason: llmResponse.finishReason });
      }
      // P0 R2/R4 parity: the resumed loop emits the same model_routing
      // event as the initial loop — before this, a provider fallback
      // inside a resumed segment left no routing trace at all, so the
      // Activity view could not show which model actually served the
      // continuation (the exact blind spot of the 2026-11-26 run).
      const routedRecord = findModelRecord(llmResponse.provider ?? "unknown", llmResponse.model);
      localProgress.emit({
        type: "model_routing",
        model: llmResponse.model,
        provider: llmResponse.provider ?? "unknown",
        fallbackFrom: requestedModel && llmResponse.model !== requestedModel ? requestedModel : undefined,
        latencyMs: Date.now() - stepStartTime,
        canonicalId: routedRecord?.canonicalId,
        configSource: routedRecord ? getModelConfigSource(routedRecord.canonicalId) : undefined,
        // P0 R4: the failover evidence rides the routing event too.
        ...(stepRouteAttempts.length > 0
          ? { failover: sanitizeRouteAttempts(stepRouteAttempts) }
          : {}),
      });
      // P0 R4: persist the transition WITH its reason, exactly as the
      // initial loop does — a resumed segment's provider history is
      // part of the same run record.
      if (
        stepRouteAttempts.length > 0 ||
        llmResponse.model !== (lastServedModel ?? requestedModel ?? llmResponse.model)
      ) {
        recordModelTransition(
          modelTransitions,
          localProgress,
          transitionFromAttempts(
            lastServedModel ?? requestedModel ?? cfg.model,
            llmResponse.model,
            llmResponse.provider ?? "unknown",
            stepRouteAttempts,
            stepsUsed,
          ),
        );
      }
      lastServedModel = llmResponse.model;
      textStream.noteStepSettled((llmResponse.toolCalls?.length ?? 0) > 0);
      // Canonical metering (P0): one usage+cost event per resumed step's
      // LLM call. provider/model are from the ACTUAL call; token counts
      // are chars/4 estimates — see emitLoopStepMetering.
      emitLoopStepMetering({
        cfg,
        stepIndex: stepsUsed,
        meteringRunId,
        provider: llmResponse.provider ?? "unknown",
        model: llmResponse.model,
        inputChars: loopInputChars(llmMessages),
        outputChars: llmResponse.text?.length ?? 0,
        status: "success",
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      // Canonical metering (P0): failed attempts billable=false, cost kept.
      emitLoopStepMetering({
        cfg,
        stepIndex: stepsUsed,
        meteringRunId,
        provider: "unknown",
        model: requestedModel ?? "unknown",
        inputChars: loopInputChars(llmMessages),
        outputChars: 0,
        status: "failed",
        error: errMsg.slice(0, 500),
      });
      // Cancellation during the in-flight model call — same
      // treatment as the initial loop: a user stop settles
      // cancelled, never as a model failure.
      if (cfg.signal?.aborted) {
        cancelled = true;
        cancelReason = abortCancelReason(cfg.signal);
        finalText = cancelReason === "Cancelled by user"
          ? "Stopped — you cancelled this run. Everything completed earlier in this run is preserved."
          : "Stopped — this run hit the turn time limit before finishing. Everything completed earlier in this run is preserved.";
        break;
      }
      localProgress.emit({
        type: "model_failed",
        model: "all-routes",
        category: "all_fallbacks_exhausted",
        // Exclusion visibility (2026-12-01): the all-routes message
        // ENDS with the exclusion list ("Excluded: provider(reason),
        // …") — the old 200-char slice cut it mid-word
        // ("cloudflare(credent…"), hiding exactly which provider was
        // out and why in every client view. The bound is now sized
        // to carry the full attempts + exclusions chain; the
        // structured route_plan event carries it separately as well.
        message: "LiTT hit a snag reaching its models. Your project is preserved — try again in a moment.",
      });
      modelFailed = "LiTT hit a snag reaching its models.";
      // P0 R4: a step that died on its routes still leaves its
      // transition record (same as the initial loop).
      if (stepRouteAttempts.length > 0) {
        const lastAttempt = stepRouteAttempts[stepRouteAttempts.length - 1];
        const rec = transitionFromAttempts(
          requestedModel ?? cfg.model,
          lastAttempt.model,
          lastAttempt.provider,
          stepRouteAttempts,
          stepsUsed,
        );
        recordModelTransition(modelTransitions, localProgress, {
          ...rec,
          reason: `${rec.reason} — all routes failed`,
        });
      }
      finalText = completedDeployment
        ? describeProviderFailureAfterDeployment(completedDeployment, errMsg)
        : err instanceof AllRoutesFailedError
          ? err.userMessage
          : err instanceof AgentBudgetExhaustedError
            ? "I ran out of time before finishing this request. Your project and any completed work are preserved — try again."
            : `I encountered an error while reasoning: ${errMsg}`;
      modelFailureText =
        err instanceof AllRoutesFailedError || err instanceof AgentBudgetExhaustedError
          ? finalText
          : undefined;
      break;
    }

    // A zero-tool-call reply is normally the model's final answer — unless
    // the text announces more work it never started. Accepting that as
    // final is the silent mid-build stall: the run reports finished/Idle
    // with half the build done, no error, and no recovery. Nudge the
    // model (bounded) to emit the promised tool calls; when the nudges
    // are exhausted, fail honestly instead of claiming completion.
    if (llmResponse.toolCalls.length === 0) {
      // Activity truth (2026-12-01): a tool-free reply IS the answer
      // being produced — name the phase so the client's live label
      // reads "Answering" instead of whatever the last tool left up.
      localProgress.emit({ type: "phase", phase: "answering", step: stepsUsed });
      if (
        await maybeInspectBeforeFinal(
          qualitySession,
          llmMessages,
          localProgress,
          llmResponse.text ?? "",
          stepsUsed,
          cfg.maxSteps,
          cancelled,
        )
      ) {
        continue;
      }
      const zeroCallText = llmResponse.text ?? "";
      // P0 F2: forced recovery after a bounced write — the resume
      // segment previously had NO recovery force at all, so a prose
      // reply after a rejection closed the run with the edit undone.
      // Mirrors the initial segment's patch/write forces exactly.
      if (
        pendingPatchRejection &&
        cfg.buildCapabilityGuard != null &&
        patchRecoveryForcesUsed < MAX_PATCH_RECOVERY_FORCES
      ) {
        patchRecoveryForcesUsed++;
        localProgress.emit({
          type: "status",
          summary:
            "The model's patch was rejected and its reply contained no recovery action — requiring a corrected patch or files.write...",
        });
        llmMessages.push({ role: "assistant", content: zeroCallText });
        llmMessages.push({ role: "user", origin: "internal", content: buildPatchRecoveryForceMessage(pendingPatchRejection) });
        continue;
      }
      if (
        pendingWriteRejection &&
        cfg.buildCapabilityGuard != null &&
        writeRecoveryForcesUsed < MAX_PATCH_RECOVERY_FORCES
      ) {
        writeRecoveryForcesUsed++;
        localProgress.emit({
          type: "status",
          summary:
            "The model's write was rejected and its reply contained no recovery action — requiring a corrected write or patch...",
        });
        llmMessages.push({ role: "assistant", content: zeroCallText });
        llmMessages.push({ role: "user", origin: "internal", content: buildWriteRecoveryForceMessage(pendingWriteRejection) });
        continue;
      }
      const resolution = resolveZeroToolCalls(zeroCallText, continuationNudges, {
        // Small lane exists to mutate files: until a mutation lands, a
        // prose-only reply can never be the final answer — bounded nudges
        // then an honest failure, never a silent fake-complete.
        requiredToolCallPending:
          !pendingPatchRejection && !pendingWriteRejection && (
            (cfg.buildCapabilityGuard != null && !hasLandedBuildWrite(toolCallLog) && !shellMutationVerified) ||
            ((cfg.requireToolCallOnFirstStep === true || isLocalSmallLane()) && !emittedToolCalls && !hasInterveningMutation)
          ),
        // Prose approval-asks can only stall a turn that was dispatched
        // to execute: on chat/plan turns the same wording is a valid
        // final answer, not a missing tool call. Execution intent rides
        // its own flag so it survives approval resumes — the first-call
        // requirement is inert once any call has been emitted.
        executionRequested: (cfg.executionRequested ?? cfg.requireToolCallOnFirstStep) === true && cfg.executionMode !== "plan",
      });
      if (resolution.action === "nudge") {
        continuationNudges++;
        localProgress.emit({
          type: "status",
          summary:
            "The model announced more work but emitted no tool calls — asking it to continue...",
        });
        llmMessages.push({ role: "assistant", content: zeroCallText });
        llmMessages.push({ role: "user", origin: "internal", content: resolution.nudgeMessage });
        continue;
      }
      if (resolution.action === "stall") {
        cancelled = true;
        cancelReason =
          "The model announced further work but produced no tool calls after retrying; stopping instead of claiming the build is complete.";
        finalText =
          "I stopped mid-build: I announced more work but could not produce the next actions. " +
          "Your project and everything completed so far are preserved — try again to continue.";
        localProgress.emit({
          type: "status",
          summary: "Stopping: the model announced more work but produced no tool calls.",
        });
        break;
      }
      if (resolution.action === "fail") {
        // Honest failure, not a cancellation: the model kept asking for
        // approval in prose (or claiming work was happening) instead of
        // emitting the gated tool call, so no approval card was ever
        // created and nothing was mutated. Report FAILED, never Complete.
        failedHonestly = resolution.failureMessage;
        finalText = resolution.failureMessage;
        localProgress.emit({
          type: "status",
          summary: "Stopping: the model asked for approval in prose instead of emitting the tool call — no approval card was created.",
        });
        break;
      }
      finalText = llmResponse.text;
      break;
    }

    llmMessages.push(buildAssistantToolCallMessage(llmResponse.toolCalls, llmResponse.text, llmResponse.rawParts));
    if (qualitySession) {
      harvestStageMarkers(qualitySession, [{ role: "assistant" as const, content: llmResponse.text ?? "" }]);
    }

    // P0 F2: a response carrying any file-writing call IS the model's
    // recovery attempt for a pending write rejection — clear the
    // pending state (mirrors the initial segment). If that attempt is
    // itself rejected, the validation below records the fresh one.
    if (pendingPatchRejection && llmResponse.toolCalls.some((c) => isFileWritingTool(c.toolId))) {
      pendingPatchRejection = null;
    }
    if (pendingWriteRejection && llmResponse.toolCalls.some((c) => isFileWritingTool(c.toolId))) {
      pendingWriteRejection = null;
    }

    let batchHasMutation = false;
    const logBeforeBatch = toolCallLog.length;

    for (const toolCall of llmResponse.toolCalls) {
      const toolDef = resumeOfferableTools.find((t) => t.id === toolCall.toolId);

      if (!toolDef) {
        const error = `Unknown tool: ${toolCall.toolId}`;
        const bounce = bounceRejectedToolCall(
          { toolCallRecords, llmMessages, toolCallLog, localProgress, stepsUsed, hasInterveningMutation, readLoopNudges },
          toolCall,
          undefined,
          error,
        );
        readLoopNudges = bounce.readLoopNudges;
        if (bounce.kind === "stop") {
          cancelled = true;
          cancelReason = bounce.cancelReason;
          finalText = bounce.finalText;
          break;
        }
        continue;
      }

      const validationError = toolRegistry.validateInputs(toolCall.toolId, toolCall.inputs);
      if (validationError) {
        const bounce = bounceRejectedToolCall(
          { toolCallRecords, llmMessages, toolCallLog, localProgress, stepsUsed, hasInterveningMutation, readLoopNudges },
          toolCall,
          toolDef,
          validationError,
        );
        readLoopNudges = bounce.readLoopNudges;
        if (bounce.kind === "stop") {
          cancelled = true;
          cancelReason = bounce.cancelReason;
          finalText = bounce.finalText;
          break;
        }
        continue;
      }

      const dedupeKey = `${toolCall.toolId}:${hashInputs(toolCall.inputs)}`;
      if (!toolDef.readOnly) {
        const prior = executedMutations.get(dedupeKey);
        if (prior) {
          llmMessages.push(buildToolResultMessage({
            toolCallId: toolCall.toolCallId,
            toolId: toolCall.toolId,
            result: prior.result.result,
            success: true,
          }));
          toolCallLog.push({ toolId: toolCall.toolId, success: true, summary: "skipped — already executed", mutating: true, paths: declaredMutationPaths(toolCall.inputs, prior.result.result), persisted: prior.persisted });
          noteWrittenFileContent(writtenFiles, toolCall.toolId, toolCall.inputs);
          noteWrittenHash(writtenHashes, toolCall.toolId, toolCall.inputs, prior.result.result);
          localProgress.emit({ type: "tool_result", toolId: toolCall.toolId, success: true, summary: "skipped — already executed", durationMs: 0 });
          continue;
        }
      }

      // P0 R8 — duplicate-publishing prevention in the resumed loop
      // too: replay the recorded deployment instead of a second
      // publish (see duplicateDeploymentReplay).
      if (toolCall.toolId === "project.deploy") {
        const replay = duplicateDeploymentReplay(completedDeployment, toolCallLog);
        if (replay) {
          llmMessages.push(buildToolResultMessage({
            toolCallId: toolCall.toolCallId,
            toolId: toolCall.toolId,
            result: replay,
            success: true,
          }));
          toolCallLog.push({ toolId: toolCall.toolId, success: true, summary: "skipped — publish already completed in this run", mutating: true });
          localProgress.emit({ type: "tool_result", toolId: toolCall.toolId, success: true, summary: "skipped — publish already completed in this run", durationMs: 0 });
          continue;
        }
      }

      // Gated-repeat breaker (§6.1): a gated mutation that keeps failing
      // to save must not re-enter its approval gate forever. This runs
      // AFTER the replay dedupe above (an identical successful call
      // replays and never gates) and BEFORE the permission pause (R1) —
      // and it does NOT consult hasInterveningMutation for same-tool
      // repeats (R2). On trip, the run settles failed with a truthful
      // error instead of creating another gate.
      if (!toolDef.readOnly && countGatedRepeatExecutions(toolCallRecords, toolCall.toolId, hashInputs(toolCall.inputs)) >= GATED_REPEAT_LIMIT) {
        failedHonestly = gatedRepeatLoopError(toolCall.toolId);
        finalText = failedHonestly;
        localProgress.emit({ type: "status", summary: failedHonestly });
        break;
      }

      // Denied-write memory: a write the user already rejected in
      // this run is refused HERE — before the recovery marking (no
      // re-escalation), before validation (no bounce-budget spend),
      // and before the approval gate (no re-asking). The first
      // re-emission gets refusal feedback; a second one stops the
      // run honestly. The denied write never executes.
      if (!toolDef.readOnly && (deniedWriteKeys.size > 0 || deniedEffectKeys.size > 0)) {
        const exactKey = deniedWriteKey(toolCall.toolId, toolCall.inputs);
        let deniedKey: string | null = deniedWriteKeys.has(exactKey) ? exactKey : null;
        if (!deniedKey && deniedEffectKeys.size > 0) {
          // Alternate-tool bypass check: the same effective change
          // (same target path, same resulting content) proposed
          // through a different write tool is the denied change,
          // whatever tool carries it.
          const effectKey = await deniedEffectKey(toolCall.toolId, toolCall.inputs, transport);
          if (effectKey && deniedEffectKeys.has(effectKey)) deniedKey = effectKey;
        }
        if (deniedKey) {
          const reemissions = (deniedReemissions.get(deniedKey) ?? 0) + 1;
          deniedReemissions.set(deniedKey, reemissions);
          if (reemissions >= 2) {
            failedHonestly = `The model kept proposing a ${toolCall.toolId} write the user already rejected in this run; stopped without executing it`;
            finalText = "I stopped: I kept proposing a change you already rejected in this run, so I will not ask again. That change was never made, and everything completed earlier in this run is preserved.";
            localProgress.emit({ type: "status", summary: failedHonestly });
            break;
          }
          const deniedResult: ToolCallResult = {
            toolCallId: toolCall.toolCallId,
            toolId: toolCall.toolId,
            result: null,
            success: false,
            error: "This exact write was already rejected by the user earlier in this run. It will not be executed and must not be proposed again in this run — choose a different approach, or explain to the user why you cannot continue without it.",
          };
          llmMessages.push(buildToolResultMessage(deniedResult));
          toolCallLog.push({ toolId: toolCall.toolId, success: false, summary: "Refused — this exact write was already rejected by the user in this run", mutating: false });
          toolCallRecords.push({
            toolId: toolCall.toolId,
            inputsHash: hashInputs(toolCall.inputs),
            resultHash: hashResult(null),
            step: stepsUsed,
            success: false,
            mutating: true,
          });
          localProgress.emit({ type: "tool_result", toolId: toolCall.toolId, success: false, summary: "Refused — already rejected by the user in this run", durationMs: 0 });
          continue;
        }
      }

      // P0 F2: patch-recovery fallback marking (see
      // markPatchRecoveryOverwrite) — before the permission check,
      // exactly as in the initial segment.
      markPatchRecoveryOverwrite(toolCall, patchRecoveryAttempts);

      const permInfo = toPermissionInfo(toolDef);
      const permResult = permissionEngine.check(permInfo, toolCall.inputs, cfg.executionMode, availableCapabilities);

      if (!permResult.allowed) {
        const result: ToolCallResult = {
          toolCallId: toolCall.toolCallId,
          toolId: toolCall.toolId,
          result: null,
          success: false,
          error: permResult.reason ?? "Permission denied",
        };
        llmMessages.push(buildToolResultMessage(result));
        localProgress.emit({ type: "approval_required", toolId: toolCall.toolId, reason: permResult.reason ?? "Permission denied" });
        continue;
      }

      // ACC-03 item 1 (resume half): a NEW mutation call in a
      // deploy-only run is refused before any checkpoint or approval
      // gate — same guarantee as the initial loop.
      if (resumeDeployOnlyRun && isBlockedInDeployOnlyRun(toolDef)) {
        const result: ToolCallResult = {
          toolCallId: toolCall.toolCallId,
          toolId: toolCall.toolId,
          result: null,
          success: false,
          error: deployOnlyRefusalError(toolCall.toolId),
        };
        llmMessages.push(buildToolResultMessage(result));
        toolCallLog.push({
          toolId: toolCall.toolId,
          success: false,
          summary: "Refused — a deploy-only run does not modify content",
          mutating: false,
        });
        localProgress.emit({
          type: "tool_result",
          toolId: toolCall.toolId,
          success: false,
          summary: "Refused — a deploy-only run does not modify content",
          durationMs: 0,
        });
        continue;
      }

      // ACC-10 Defect 2 (resume half): a deploy call in a run whose
      // original instruction never asked for one is refused outright —
      // never an approval card, never executed (mirror of the initial
      // loop's guarantee).
      if (resumeDeployNotRequested && isDeployTool(toolDef)) {
        const result: ToolCallResult = {
          toolCallId: toolCall.toolCallId,
          toolId: toolCall.toolId,
          result: null,
          success: false,
          error: noDeployRefusalError(toolCall.toolId),
        };
        llmMessages.push(buildToolResultMessage(result));
        toolCallLog.push({
          toolId: toolCall.toolId,
          success: false,
          summary: "Refused — this request did not ask to deploy or publish",
          mutating: false,
        });
        localProgress.emit({
          type: "tool_result",
          toolId: toolCall.toolId,
          success: false,
          summary: "Refused — this request did not ask to deploy or publish",
          durationMs: 0,
        });
        continue;
      }

      // Run 11 fix (resume half): a NEW image-placement call in a
      // text-only edit run is refused before any checkpoint or
      // approval gate — Run 11's insert_asset card came from exactly
      // this continuation, after the approved headline patch had
      // already landed.
      if (resumeTextOnlyEditRun && isBlockedInTextOnlyEditRun(toolDef)) {
        const result: ToolCallResult = {
          toolCallId: toolCall.toolCallId,
          toolId: toolCall.toolId,
          result: null,
          success: false,
          error: textOnlyEditRefusalError(toolCall.toolId),
        };
        llmMessages.push(buildToolResultMessage(result));
        toolCallLog.push({
          toolId: toolCall.toolId,
          success: false,
          summary: "Refused — a text-only edit does not place images",
          mutating: false,
        });
        localProgress.emit({
          type: "tool_result",
          toolId: toolCall.toolId,
          success: false,
          summary: "Refused — a text-only edit does not place images",
          durationMs: 0,
        });
        continue;
      }

      // Web browsing switch (resume half): same hard refusal as the
      // initial loop — a web tool is never executed while off.
      if (resumeWebBrowsingOff && isWebBrowsingTool(toolCall.toolId)) {
        const result: ToolCallResult = {
          toolCallId: toolCall.toolId,
          toolId: toolCall.toolId,
          result: null,
          success: false,
          error:
            "Web browsing is off for this turn (the user turned the Web browsing switch off in chat). Do not search or fetch; answer from your own knowledge and say plainly that browsing is off.",
        };
        llmMessages.push(buildToolResultMessage(result));
        toolCallLog.push({
          toolId: toolCall.toolId,
          success: false,
          summary: "Refused — web browsing is off",
          mutating: false,
        });
        localProgress.emit({
          type: "tool_result",
          toolId: toolCall.toolId,
          success: false,
          summary: "Refused — web browsing is off",
          durationMs: 0,
        });
        continue;
      }

      // P0 F2: pre-approval write validation (shared per-call path —
      // see runPreApprovalWriteValidation). This segment previously
      // had NONE: after an approval pause, a files.write that trips
      // the overwrite gate went straight to the handler and killed
      // the resumed run post-approval (production run 8efba402). Now
      // it bounces here with the same recovery feedback as before the
      // pause — before any checkpoint or nested approval card.
      if (permResult.allowed) {
        const writeOutcome = await runPreApprovalWriteValidation(
          {
            transport,
            llmMessages,
            toolCallLog,
            localProgress,
            writeRecoveryAttempts: patchRecoveryAttempts,
            writeRecoveryContentHashes: patchRecoveryContentHashes,
            writeRecoveryBudget,
            packRepairAttempts,
            topicPackCtx,
            editRecomposeGuard: {
              userRequest: resumeUserMessage,
              hadBuiltPage: runStartSnapshot?.hadBuiltPage ?? false,
            },
            notePendingRejection: (rejection) => {
              if (rejection.toolId === "apply_patch") {
                pendingPatchRejection = { path: rejection.path, error: rejection.error };
              } else if (rejection.toolId === "files.write") {
                pendingWriteRejection = rejection;
              }
            },
            boundGeneratedWrites: cfg.buildCapabilityGuard != null,
            recoveryOverwriteEscalation: true,
          },
          toolCall,
        );
        if (writeOutcome.kind === "bounced") continue;
        if (writeOutcome.kind === "stop") {
          cancelled = true;
          cancelReason = writeOutcome.cancelReason;
          finalText = writeOutcome.finalText;
          break;
        }
      }

      // Create the pre-mutation checkpoint BEFORE the approval gate, ahead of
      // EVERY mutating tool call (same per-mutation guarantee as the initial
      // loop): a nested approval pause carries the latest checkpoint so the
      // next resume diffs truthfully instead of "unknown". Read-only tools
      // never checkpoint.
      if (!toolDef.readOnly) {
        checkpoint = await transport.createCheckpointBeforeMutation(`Pre-mutation resume: ${toolCall.toolId} (step ${stepsUsed})`) ?? undefined;
        if (checkpoint) {
          baselineCheckpoint ??= checkpoint;
          localProgress.emit({ type: "checkpoint", label: checkpoint.label, gitSha: checkpoint.gitSha });
        } else if (!checkpointCreationError) {
          // P0 R1: record a failed creation instead of swallowing it.
          checkpointCreationError = checkpointAttemptFailure(checkpoint, transport);
          if (checkpointCreationError) {
            localProgress.emit({
              type: "status",
              summary: `Workspace checkpoint could not be created (${checkpointCreationError}). The failure is recorded on this run; if it pauses for approval, it cannot be resumed safely.`,
            });
          }
        }
      }

      // ACC-07: build scope carried into the resume covers in-scope
      // calls here exactly as in the initial loop.
      const requiresApproval =
        permResult.requiresApproval && !buildScopeCoversTool(buildScopeAuthorized, toolCall.toolId);

      if (requiresApproval) {
        // P0 R6 — destructive-action safety on the resumed-run gate
        // too (see prepareDestructiveGate): no approval for an
        // unidentified target, no re-asking past the streak limit.
        const destructivePrep = await prepareDestructiveGate({
          toolId: toolCall.toolId,
          inputs: toolCall.inputs,
          fallbackReason: permResult.reason ?? "Approval required",
          transport,
          recoveryAvailable: (baselineCheckpoint ?? checkpoint) != null,
          toolCallLog,
        });
        if (destructivePrep.refusalError) {
          const result: ToolCallResult = {
            toolCallId: toolCall.toolCallId,
            toolId: toolCall.toolId,
            result: null,
            success: false,
            error: destructivePrep.refusalError,
          };
          llmMessages.push(buildToolResultMessage(result));
          toolCallLog.push({
            toolId: toolCall.toolId,
            success: false,
            summary: "Refused — destructive action without an identified target",
            mutating: true,
          });
          toolCallRecords.push({
            toolId: toolCall.toolId,
            inputsHash: hashInputs(toolCall.inputs),
            resultHash: hashResult(null),
            step: stepsUsed,
            success: false,
            mutating: true,
          });
          localProgress.emit({
            type: "tool_result",
            toolId: toolCall.toolId,
            success: false,
            summary: "Refused — destructive action without an identified target",
            durationMs: 0,
          });
          continue;
        }
        if (destructivePrep.loopError) {
          failedHonestly = destructivePrep.loopError;
          finalText = destructivePrep.loopError;
          localProgress.emit({ type: "status", summary: destructivePrep.loopError });
          break;
        }
        if (approvalPauses.count >= MAX_APPROVAL_PAUSES_PER_RUN) {
          failedHonestly = approvalPauseCapError(approvalPauses.count);
          finalText = failedHonestly;
          localProgress.emit({ type: "status", summary: failedHonestly });
          break;
        }
        approvalPauses.count += 1;
        const grantsBuildScope = !buildScopeAuthorized && isBuildScopeTool(toolCall.toolId);
        // Phase 3: browser mutations get an action-and-target description
        // on the resumed-run gate too.
        const approvalReason = approvalReasonWithTarget(
          destructivePrep.reason ?? (grantsBuildScope
            ? buildScopeApprovalReason(toolCall.toolId)
            : await pauseReasonFor(
                toolCall.toolId,
                toolCall.inputs,
                permResult.reason ?? "Approval required",
              )),
          cfg.projectName,
          typeof toolCall.inputs.title === "string" ? toolCall.inputs.title : undefined,
        );
        localProgress.emit({ type: "approval_required", toolId: toolCall.toolId, reason: approvalReason });

        // Pause for approval in AUTO as well as ACT — the same contract as
        // the initial loop. A resumed run that reaches a second gated tool
        // must produce a resumable paused run; the previous AUTO branch
        // fed the model an "approval required" tool error instead, so the
        // run "completed" with text asking for an approval that had no
        // button — a dead end the user could never answer.
        // As in the initial loop, the calls after this one were never
        // executed — capture them as deferred calls so the next resume
        // re-injects them after the approved tool.
        return {
          finalText: `I need your approval to run \`${toolCall.toolId}\`. ${approvalReason}`,
          stepsUsed,
          totalDurationMs: Date.now() - startTime,
          toolCalls: toolCallLog,
          cancelled: false,
          events,
          checkpoint: checkpoint ?? undefined,
          baselineCheckpoint: baselineCheckpoint ?? checkpoint ?? undefined,
          checkpointFailure: reportableCheckpointFailure(),
    modelTransitions: modelTransitions.length > 0 ? [...modelTransitions] : undefined,
    logicalRunId,
          // Top-level snapshot, same as the initial loop's pause
          // return: the approvals route reads result.qualityLoopState
          // for the resumed run's settlement, and a nested pause must
          // not drop the session the run has been carrying.
          qualityLoopState: qualitySession ? snapshotQualityLoopSession(qualitySession) : undefined,
          pendingApproval: {
            toolId: toolCall.toolId,
            toolCallId: toolCall.toolCallId,
            inputs: toolCall.inputs,
            reason: approvalReason,
            pausedMessages: [...llmMessages],
            qualityLoopState: qualitySession ? snapshotQualityLoopSession(qualitySession) : undefined,
            deferredToolCalls: deferredCallsAfterBatchPause(llmResponse.toolCalls, toolCall.toolCallId),
            stepsUsedAtPause: stepsUsed,
            hadInterveningMutationAtPause: hasInterveningMutation,
            priorToolCalls: [...toolCallLog],
            // Pausing FOR a file write is write intent in flight — reset
            // the stall counter so the resumed segment starts clean.
            zeroWriteStepsAtPause: isFileWritingTool(toolCall.toolId) ? 0 : resumeZeroWriteSteps,
            grantsBuildScope,
            buildScopeApproved: buildScopeAuthorized,
            userConstraints: userConstraintsFromBrief(resumeUserMessage ?? ""),
            // P0 R6: the destructive-action card data rides the pause.
            destructiveAction: destructivePrep.assessment,
          },
        };
      }

      // Loop detection — same bounded read-loop nudge as the initial
      // loop; nudges spent in the deferred batch carry over here.
      // The same-tool streak breaker shares the site and budget,
      // exactly as in the initial loop (see there).
      // Total-call cap — same backstop as the initial loop (see
      // there): no call executes past TOTAL_TOOL_CALL_LIMIT.
      if (countExecutedToolCalls(toolCallRecords) >= TOTAL_TOOL_CALL_LIMIT) {
        const evidenceTool = lastSuccessfulReadToolId(toolCallRecords);
        if (!cfg.buildCapabilityGuard && evidenceTool !== null) {
          evidenceAnswerForced = true;
          evidenceToolId = evidenceTool;
          localProgress.emit({
            type: "status",
            summary: "Tool-call limit reached — answering from the work already gathered",
          });
          llmMessages.push(buildToolResultMessage(buildCallBudgetExhaustedResult(toolCall, totalCallLimitDescription())));
          break;
        }
        llmMessages.push(buildToolResultMessage(buildCallBudgetExhaustedResult(toolCall, totalCallLimitDescription())));
        continue;
      }

      // Research-round cap — same bound as the initial loop (see
      // there): evidence-gathering calls are capped per run
      // regardless of query variation.
      if (
        toolDef.readOnly &&
        isEvidenceGatheringTool(toolCall.toolId) &&
        !hasInterveningMutation &&
        countEvidenceRounds(toolCallRecords) >= EVIDENCE_ROUND_LIMIT
      ) {
        if (hasGatheredEvidence(toolCallRecords, toolCall.toolId)) {
          evidenceAnswerForced = true;
          evidenceToolId = toolCall.toolId;
          localProgress.emit({
            type: "status",
            summary: "Research limit reached — answering from the results already gathered",
          });
          llmMessages.push(buildToolResultMessage(buildEvidenceSufficientResult(toolCall, llmMessages)));
          break;
        }
        llmMessages.push(buildToolResultMessage(buildCallBudgetExhaustedResult(toolCall, researchLimitDescription())));
        continue;
      }

      const inputsHash = hashInputs(toolCall.inputs);
      const exactRepeat = toolDef.readOnly && !batchHasMutatingSibling(llmResponse.toolCalls, toolCall.toolCallId, resumeOfferableTools) && detectRepeatedCalls(toolCallRecords, toolCall.toolId, inputsHash, hasInterveningMutation);
      // Equivalence twin of the exact detector (see the initial loop).
      const equivalentRepeat = !exactRepeat && toolDef.readOnly && !batchHasMutatingSibling(llmResponse.toolCalls, toolCall.toolCallId, resumeOfferableTools) && detectEquivalentRepeats(toolCallRecords, toolCall.toolId, hashEquivalentInputs(toolCall.inputs, toolCall.toolId), hasInterveningMutation);
      const identicalRepeat = exactRepeat || equivalentRepeat;
      const sameToolStreak = identicalRepeat || toolDef.readOnly || cfg.buildCapabilityGuard
        ? 0
        : countSameToolNonWritingStreak(toolCallRecords, toolCall.toolId);
      if (identicalRepeat || sameToolStreak >= SAME_TOOL_STREAK_LIMIT) {
        if (readLoopNudges < READ_LOOP_NUDGE_MAX) {
          readLoopNudges += 1;
          localProgress.emit({
            type: "status",
            summary: identicalRepeat
              ? `Repeated ${toolCall.toolId} — nudging the model to apply the change instead of re-reading`
              : `Repeated ${toolCall.toolId} — nudging the model to use the results already in context instead of fetching more`,
          });
          llmMessages.push(buildToolResultMessage(
            identicalRepeat ? buildReadLoopNudgeResult(toolCall, lastUserRequestText(llmMessages)) : buildSameToolStreakNudgeResult(toolCall, sameToolStreak),
          ));
          continue;
        }
        // Evidence recovery — same contract as the initial loop (see
        // there): with proven results in context, an unguarded run
        // answers from its evidence instead of cancelling.
        if (
          identicalRepeat &&
          !cfg.buildCapabilityGuard &&
          isEvidenceGatheringTool(toolCall.toolId) &&
          hasGatheredEvidence(toolCallRecords, toolCall.toolId)
        ) {
          evidenceAnswerForced = true;
          evidenceToolId = toolCall.toolId;
          localProgress.emit({
            type: "status",
            summary: `Duplicate ${toolCall.toolId} blocked — answering from the results already gathered`,
          });
          llmMessages.push(buildToolResultMessage(buildEvidenceSufficientResult(toolCall, llmMessages)));
          break;
        }
        cancelled = true;
        cancelReason = identicalRepeat
          ? `Repeated tool call detected: ${toolCall.toolId} called 3+ times with ${equivalentRepeat && !exactRepeat ? "equivalent" : "same"} inputs and no intervening mutation`
          : sameToolStreakCancelReason(toolCall.toolId, sameToolStreak);
        break;
      }

      // Stop must also stop in-flight tool work: never start a tool call
      // once the caller has aborted.
      if (cfg.signal?.aborted) {
        cancelled = true;
        cancelReason = abortCancelReason(cfg.signal);
        break;
      }

      localProgress.emit({ type: "tool_start", toolId: toolCall.toolId, summary: `${toolCall.toolId}` });

      let result: ToolCallResult;
      try {
        const execResult = await toolRegistry.execute(toolCall.toolId, withUserScopeForBrowserTools(toolCall.toolId, toolCall.inputs, cfg.userId ?? actionContextFrom(cfg)?.userId, cfg.conversationId ?? actionContextFrom(cfg)?.conversationId), {
          hasApproval: !requiresApproval,
          availableCapabilities,
          transport,
          signal: cfg.signal,
          actionContext: actionContextFrom(cfg),
          userRequestText: lastUserRequestText(llmMessages),
        });

        if (execResult.ok) {
          // Same domain-failure normalization as the other execute sites:
          // a handler returning { success: false } is a failed mutation,
          // never a success.
          const handlerError = handlerFailureError(execResult.result);
          result = {
            toolCallId: toolCall.toolCallId,
            toolId: toolCall.toolId,
            result: execResult.result,
            success: handlerError === null,
            ...(handlerError !== null ? { error: handlerError } : {}),
          };
        } else {
          result = { toolCallId: toolCall.toolCallId, toolId: toolCall.toolId, result: null, success: false, error: execResult.error };
        }
      } catch (err) {
        result = { toolCallId: toolCall.toolCallId, toolId: toolCall.toolId, result: null, success: false, error: err instanceof Error ? err.message : String(err) };
      }

      // Cancellation honesty: same rule as the initial loop.
      if (!toolDef.readOnly && cfg.signal?.aborted && !result.success && isExecutionCutoffError(result.error)) {
        cleanupPending = true;
      }
      toolCallRecords.push({ toolId: toolCall.toolId, inputsHash, inputsEquivHash: hashEquivalentInputs(toolCall.inputs, toolCall.toolId), resultHash: hashResult(result.result), step: stepsUsed, success: mutationSucceeded(result), mutating: !toolDef.readOnly });

      if (!toolDef.readOnly) {
        if (mutationSucceeded(result)) hasInterveningMutation = true;
        batchHasMutation = true;
      }

      const summary = summarizeToolResult(toolCall.toolId, result.result);
      const mutationCheck = await verifyMutationReadBack(
        transport,
        toolCall.toolId,
        toolCall.inputs,
        result.success && !toolDef.readOnly,
        result.result,
      );
      if (result.success && !toolDef.readOnly) {
        executedMutations.set(dedupeKey, { result, persisted: mutationCheck?.verified ?? undefined });
      }
      toolCallLog.push({
        toolId: toolCall.toolId,
        success: result.success,
        summary,
        mutating: !toolDef.readOnly,
        paths: !toolDef.readOnly ? declaredMutationPaths(toolCall.inputs, result.result) : undefined,
        persisted: mutationCheck?.verified ?? undefined,
      });
      if (result.success) {
        noteWrittenFileContent(writtenFiles, toolCall.toolId, toolCall.inputs);
        noteWrittenHash(writtenHashes, toolCall.toolId, toolCall.inputs, result.result);
      }
      completedDeployment = readDeploymentOutcome(toolCall.toolId, result.result) ?? completedDeployment;
      const batchChatImage = readChatImageOutcome(toolCall.toolId, result.result);
      if (batchChatImage) chatImages.push(batchChatImage);
      if (qualitySession) {
        noteToolResult(
          qualitySession,
          toolCall.toolId,
          { success: result.success, result: result.result, mutating: !toolDef.readOnly, summary },
          transport.workspaceId,
        );
        noteReadBackToSession(qualitySession, toolCall.toolId, mutationCheck, cfg.isStaticWorkspace);
      }
      await maybeEnrichStaticSiteVisuals(
        transport,
        { toolId: toolCall.toolId, inputs: toolCall.inputs, success: result.success, readOnly: toolDef.readOnly, result: result.result },
        qualitySession,
        cfg.isStaticWorkspace,
        localProgress,
        writtenHashes,
      );

      localProgress.emit({ type: "tool_result", toolId: toolCall.toolId, success: result.success, summary, durationMs: 0 });

      llmMessages.push(buildToolResultMessage(result));

      // Output budget: model output produced in this resumed segment
      // only (see modelOutputCharsSince); the pre-pause history the
      // segment resumed from is input, not output.
      if (modelOutputCharsSince(llmMessages, outputBaselineIndex) > cfg.maxOutputChars) {
        cancelled = true;
        cancelReason = `Max output exceeded (${cfg.maxOutputChars} chars)`;
        break;
      }
    }

    if (cancelled) break;
    // Evidence recovery exits the step loop too — finalize owes the
    // user a synthesized answer from the gathered evidence.
    if (evidenceAnswerForced) break;
    // The gated-repeat breaker (§6.1) already settled the run failed —
    // exit before the build-capability guard below can overwrite the
    // loop error with a less specific one.
    if (failedHonestly) break;
    if (cfg.buildCapabilityGuard) {
      const wroteFile = toolCallLog.slice(logBeforeBatch).some((call) => call.success && isFileWritingTool(call.toolId));
      const resumeGuardMaxSteps = cfg.buildCapabilityGuard.maxStepsWithoutFileWrite ?? 3;
      // J3 repair (2026-11-27): the same stand-down as the initial
      // loop — once a build write has verifiably landed in the loop's
      // own model batches (the slice from resumeLoopLogStart, which
      // excludes the approval-phase executions) or in the pre-pause
      // history the tail verdict consults, the guard stops counting
      // and cannot trip: post-write polling must not walk the chain
      // to NO_BUILD_CAPABLE_MODEL. Pre-write behavior is unchanged.
      const resumeBuildWriteLanded =
        hasLandedBuildWrite(toolCallLog.slice(resumeLoopLogStart)) ||
        hasSuccessfulFileWriteInHistory(resume.pausedMessages);
      if (wroteFile) {
        resumeZeroWriteSteps = 0;
        resumeGuardWindowModels.clear();
      } else if (!resumeBuildWriteLanded) {
        resumeZeroWriteSteps++;
        const serving = findModelRecord(llmResponse.provider ?? "unknown", llmResponse.model);
        resumeGuardWindowModels.add(serving?.canonicalId ?? "");
        resumeGuardWindowProvider = llmResponse.provider ?? "unknown";
        resumeGuardWindowModel = llmResponse.model;
      }
      if (!resumeBuildWriteLanded && resumeGuardMaxSteps > 0 && resumeZeroWriteSteps >= resumeGuardMaxSteps) {
        // P0 R2 (audit D5): the initial loop ESCAPES this state by
        // ruling out the serving model and switching; the resumed loop
        // used to fail the run here — a resumed build served by a weak
        // fallback model had no way out (the 2026-11-26 bakery run).
        // The escape below mirrors the initial loop's mechanism
        // exactly: same exclusion/cooldown recording, same
        // entitlement-aware selection, same evidence event. The run
        // fails only when the build-model chain is exhausted.
        const distinctModels = [...resumeGuardWindowModels].filter((id) => id !== "");
        const reason = `${resumeZeroWriteSteps} consecutive steps with tool calls but zero file-writing calls`;
        let excludedCanonicalId: string | undefined;
        if (distinctModels.length === 1) {
          excludedCanonicalId = distinctModels[0];
          resumeGuardExcluded.add(excludedCanonicalId);
          recordHealthOutcome(excludedCanonicalId, false, "no_file_write_calls");
          recordModelFailure(resumeGuardWindowProvider, resumeGuardWindowModel);
          resumeGuardTried.push({ canonicalId: excludedCanonicalId, reason });
        } else if (
          distinctModels.length === 0 &&
          resumeBuildGuardHintCanonicalId &&
          !resumeGuardExcluded.has(resumeBuildGuardHintCanonicalId)
        ) {
          // Serving model unmapped — charge the window to the model
          // the guard itself requested for it (the active hint), so
          // the exclusion set grows every window and the chain still
          // exhausts in bounded steps. Run-local exclusion only, no
          // health recording (identical to the initial loop).
          excludedCanonicalId = resumeBuildGuardHintCanonicalId;
          resumeGuardExcluded.add(excludedCanonicalId);
          resumeGuardTried.push({
            canonicalId: excludedCanonicalId,
            reason: `${reason} (serving model unmapped; charged to the requested build model)`,
          });
        } else {
          resumeGuardTried.push({
            canonicalId: distinctModels.length === 0 ? "unmapped" : distinctModels.join("+"),
            reason: `${reason} (serving model changed mid-window)`,
          });
        }
        localProgress.emit({
          type: "build_model_incompatible",
          canonicalId: excludedCanonicalId ?? "unmapped",
          provider: resumeGuardWindowProvider,
          stepsObserved: resumeZeroWriteSteps,
          zeroWriteSteps: resumeZeroWriteSteps,
          reason: "no_file_write_calls_in_window",
        });

        // P1 parity: never switch an unentitled run onto a LITT_PAID
        // registry model the router would refuse (see initial loop).
        const next = selectBuildModel(resumeGuardExcluded, {
          allowLittPaidProviders: cfg.allowLittPaidProviders,
        });
        if (!next) {
          const listing = resumeGuardTried.map((t) => `- ${t.canonicalId}: ${t.reason}`).join("\n");
          modelFailed = NO_BUILD_CAPABLE_MODEL;
          // J3 repair, Rank 2 (truthfulness, defense in depth): as in
          // the initial loop, the stand-down above makes this assembly
          // unreachable once a write has landed — but if landed-write
          // evidence exists here anyway, the verdict must not claim
          // no model produced a file-writing call when the run's own
          // log proves one did.
          modelFailureText = resumeBuildWriteLanded
            ? `No build-capable model is available. Models tried:\n${listing}\n` +
              `Files were written during this run, but no model produced further file-writing calls within the bounded window, so the run stops instead of burning the budget.`
            : `No build-capable model is available. Models tried:\n${listing}\n` +
              `No model produced a file-writing tool call within the bounded window, so the run stops instead of burning the budget.`;
          finalText = resumeBuildWriteLanded
            ? "I couldn't finish this build: files were written, but the run stalled before completing. " +
              "Your project and everything completed so far are preserved — try again later or pick a different model."
            : "I couldn't complete this build: none of the available models produced file-writing tool calls. " +
              "Your project and everything completed so far are preserved — try again later or pick a different model.";
          localProgress.emit({
            type: "status",
            summary: resumeBuildWriteLanded
              ? "Stopping: the build stalled after files were written."
              : "Stopping: no build-capable model produced file-writing tool calls.",
          });
          break;
        }
        // Continue the SAME conversation on the next eligible build
        // model — context, completed work, and approved scope are
        // loop state and carry across the switch untouched.
        resumeBuildGuardModelHint = next.providerModelId;
        resumeBuildGuardHintCanonicalId = next.canonicalId;
        // P0 R4: the guard switch is a model transition — record it
        // with its reason (the excluded model produced no file writes).
        recordModelTransition(modelTransitions, localProgress, {
          from: excludedCanonicalId ?? requestedModel ?? "unknown",
          to: next.canonicalId,
          provider: next.provider,
          reason: "no_file_write_calls",
          step: stepsUsed,
        });
        localProgress.emit({
          type: "status",
          summary: `Switching build model to ${next.canonicalId} — the previous model produced no file writes in ${resumeZeroWriteSteps} steps.`,
        });
        resumeZeroWriteSteps = 0;
        resumeGuardWindowModels.clear();
      }
    }
    // ACC-01 F9: same requested-literal feedback as the initial loop —
    // after a mutation batch, if the exact text the user asked for is
    // not in the edited file, feed the mismatch back ONCE so the model
    // can repair its own near-miss before finishing. (The live F9 edit
    // was an approval-resumed run, so this loop needs the check as
    // much as the initial one.)
    if (
      batchHasMutation &&
      !literalRepairFeedbackGiven &&
      !cancelled &&
      !modelFailed &&
      !failedHonestly
    ) {
      const literalCheck = await checkRequestedLiteral({
        instruction: resumeUserMessage,
        candidatePaths: successfulMutationPaths(toolCallLog),
        readFile: (path) => readFileFresh(transport, path, writtenHashes),
      });
      if (literalCheck.applies && !literalCheck.found && literalCheck.literal) {
        literalRepairFeedbackGiven = true;
        llmMessages.push({
          role: "user",
          origin: "internal",
          content: requestedLiteralRepairPrompt(literalCheck.literal, literalCheck.checkedFiles),
        });
        localProgress.emit({
          type: "status",
          summary: "The requested text wasn't in the edited file — asking for a fix before this can be called done.",
        });
      }
    }
    // ACC-02 Defect A: same invisible-text feedback as the initial
    // loop — after a mutation batch, if a page the run wrote declares
    // text that would be invisible on its own declared background,
    // feed the mismatch back ONCE so the model can repair its CSS.
    if (
      batchHasMutation &&
      !contrastRepairFeedbackGiven &&
      !cancelled &&
      !modelFailed &&
      !failedHonestly
    ) {
      const contrastCheck = await checkTextContrast({
        candidatePaths: successfulMutationPaths(toolCallLog),
        readFile: (path) => readFileFresh(transport, path, writtenHashes),
      });
      if (contrastCheck.applies && contrastCheck.violations.length > 0) {
        contrastRepairFeedbackGiven = true;
        llmMessages.push({
          role: "user",
          origin: "internal",
          content: textContrastRepairPrompt(contrastCheck.violations),
        });
        localProgress.emit({
          type: "status",
          summary: "Some text in the page would be invisible — asking for a fix before this can be called done.",
        });
      }
      // ACC-06a item 1: runtime-decided colors get NO repair feedback
      // (see the initial loop) — pass-with-note at the tail check.
    }
    // ACC-08 Defect 2b: same desktop-collapse feedback as the initial
    // loop — after a mutation batch, a proven page-level narrow cap
    // earns ONE repair attempt before the tail check's final word.
    if (
      batchHasMutation &&
      !layoutRepairFeedbackGiven &&
      !cancelled &&
      !modelFailed &&
      !failedHonestly
    ) {
      const layoutCheck = await checkRenderedLayout({
        candidatePaths: successfulMutationPaths(toolCallLog),
        readFile: (path) => readFileFresh(transport, path, writtenHashes),
      });
      if (layoutCheck.applies && layoutCheck.violations.length > 0) {
        layoutRepairFeedbackGiven = true;
        llmMessages.push({
          role: "user",
          origin: "internal",
          content: renderedLayoutRepairPrompt(layoutCheck.violations),
        });
        localProgress.emit({
          type: "status",
          summary: "The page layout would collapse into a narrow column on desktop — asking for a fix before this can be called done.",
        });
      }
    }
    if (!batchHasMutation) mutationBatchPending = false;
  }

  // Same evidence rule as the initial loop's guard verdict: tool flags
  // cannot see writes that landed through a shell command or a handler
  // that failed after writing, so a checkpoint diff reporting changes
  // vetoes the no-write sentence before it is pronounced.
  let resumeGuardWorkspaceEvidence: Awaited<ReturnType<typeof computeWorkspaceChange>> | undefined;
  if (cfg.buildCapabilityGuard && !cancelled && !modelFailed && !failedHonestly &&
      !toolCallLog.some((call) => call.success && isFileWritingTool(call.toolId)) &&
      !hasSuccessfulFileWriteInHistory(resume.pausedMessages)) {
    const guardAttemptedMutation = toolCallLog.some((call) => call.mutating);
    if (baselineCheckpoint || checkpoint || guardAttemptedMutation) {
      resumeGuardWorkspaceEvidence = await computeWorkspaceChange(
        transport,
        baselineCheckpoint ?? checkpoint ?? null,
      );
    }
  }

  if (cfg.buildCapabilityGuard && !cancelled && !modelFailed && !failedHonestly &&
      resumeGuardWorkspaceEvidence?.status !== "changed" &&
      !toolCallLog.some((call) => call.success && isFileWritingTool(call.toolId)) &&
      !hasSuccessfulFileWriteInHistory(resume.pausedMessages)) {
    failedHonestly = "The build produced no successful file-writing operation, so it is not complete.";
    finalText = failedHonestly;
  }

  // ACC-01 F9 — the final word, identical to the initial loop: an
  // edit that named a literal target text only counts as done when
  // that text is actually in a file the run mutated (read back from
  // the workspace). Otherwise settle honestly as failed — never
  // report a corrupted edit as success.
  if (!cancelled && !failedHonestly) {
    const literalCheck = await checkRequestedLiteral({
      instruction: resumeUserMessage,
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
    });
    if (literalCheck.applies && !literalCheck.found && literalCheck.literal) {
      failedHonestly = requestedLiteralFailureMessage(literalCheck.literal);
      finalText = failedHonestly;
    }
  }

  // P0 R7 — content/instruction separation, identical to the initial
  // loop: the resumed segment's instruction text (the repair message
  // that resumed the run is exactly the shape that leaked in the
  // 2026-11-26 acceptance run) must never land in a generated page.
  if (!cancelled && !failedHonestly) {
    const leakCheck = await checkInstructionLeakage({
      instructions: [resumeUserMessage],
      // Coordination fix (c) — identical to the initial loop: the
      // logical run's internal messages (this segment's injections
      // plus any carried through the pause snapshot) are internal
      // content, checked with no quoted-content exemption.
      internalInstructions: llmMessages
        .filter((m) => m.origin === "internal")
        .map((m) => m.content),
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
    });
    if (leakCheck.applies && leakCheck.leaked.length > 0) {
      failedHonestly = instructionLeakageFailureMessage(leakCheck.leaked);
      finalText = failedHonestly;
    }
  }

  // ACC-02 Defect A — the final word, identical to the initial loop:
  // a page whose text is invisible under its own declared colors is
  // not a finished page, so the run settles honestly as failed —
  // never report an invisible page as success. ACC-06a item 1
  // (supersedes the ACC-03 settlement): runtime-decided colors are
  // not statically decidable evidence — the run passes with a note,
  // never failedHonestly.
  let contrastNote: string | undefined;
  if (!cancelled && !failedHonestly) {
    const contrastCheck = await checkTextContrast({
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
    });
    if (contrastCheck.applies && contrastCheck.violations.length > 0) {
      // FR-072: stream the verdict like its sibling read-back judges
      // so the raw judge detail rides the build_result event into the
      // durable run record while the customer message speaks plainly.
      localProgress.emit({
        type: "build_result",
        check: "Text contrast",
        passed: false,
        errorCount: contrastCheck.violations.length,
        diagnostics: textContrastDiagnostics(contrastCheck.violations),
      });
      failedHonestly = textContrastFailureMessage(contrastCheck.violations);
      finalText = failedHonestly;
    } else if (contrastCheck.applies && contrastCheck.unverifiableFiles.length > 0) {
      contrastNote = textContrastUnverifiableNote(contrastCheck.unverifiableFiles);
    }
  }

  // ACC-08 Defect 2b — the final word on desktop layout, identical
  // to the initial loop: a proven page-level narrow cap settles the
  // resumed run honestly failed; the verdict streams as a "Layout"
  // build_result so Jobs shows it.
  if (!cancelled && !failedHonestly) {
    const layoutCheck = await checkRenderedLayout({
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
    });
    if (layoutCheck.applies) {
      localProgress.emit({
        type: "build_result",
        check: "Layout",
        passed: layoutCheck.violations.length === 0,
        ...(layoutCheck.violations.length > 0 ? { errorCount: layoutCheck.violations.length, diagnostics: renderedLayoutDiagnostics(layoutCheck.violations) } : {}),
      });
      if (layoutCheck.violations.length > 0) {
        failedHonestly = renderedLayoutFailureMessage(layoutCheck.violations);
        finalText = failedHonestly;
      }
    }
  }

  // ACC-10 Defect 3 — the quality floor, identical to the initial
  // loop: a resumed build whose page is bare unstyled HTML or carries
  // raw markdown settles honestly failed, never a clean Complete.
  if (!cancelled && !failedHonestly) {
    const qualityCheck = await checkSiteQuality({
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
    });
    if (qualityCheck.applies) {
      localProgress.emit({
        type: "build_result",
        check: "Site quality",
        passed: qualityCheck.violations.length === 0,
        ...(qualityCheck.violations.length > 0 ? { errorCount: qualityCheck.violations.length, diagnostics: siteQualityDiagnostics(qualityCheck.violations) } : {}),
      });
      if (qualityCheck.violations.length > 0) {
        failedHonestly = siteQualityFailureMessage(qualityCheck.violations);
        finalText = failedHonestly;
      }
    }
  }

  // Design Intelligence Tranche 1 — header/nav, design-contract and
  // completeness judges, identical to the initial loop.
  let completenessNote: string | undefined;
  // Run-5: fact-gap placeholder flags from the fabrication settlement
  // below; rides the closing text when the build completes.
  let placeholderNote: string | undefined;
  if (!cancelled && !failedHonestly) {
    const specForChecks = await loadProjectDesignSpec(cfg.qualityLoop?.projectId, cfg.qualityLoop?.userId);
    const headerCheck = await checkHeaderNav({
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
      navPattern: specForChecks?.navPattern,
    });
    if (headerCheck.applies) {
      localProgress.emit({
        type: "build_result",
        check: "Header/nav",
        passed: headerCheck.violations.length === 0,
        ...(headerCheck.violations.length > 0 ? { errorCount: headerCheck.violations.length, diagnostics: headerNavDiagnostics(headerCheck.violations) } : {}),
      });
      if (headerCheck.violations.length > 0) {
        failedHonestly = headerNavFailureMessage(headerCheck.violations);
        finalText = failedHonestly;
      }
    }
  }
  if (!cancelled && !failedHonestly) {
    const contractCheck = await checkDesignContract({
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
    });
    if (contractCheck.applies) {
      localProgress.emit({
        type: "build_result",
        check: "Design contract",
        passed: contractCheck.violations.length === 0,
        ...(contractCheck.violations.length > 0 ? { errorCount: contractCheck.violations.length, diagnostics: designContractDiagnostics(contractCheck.violations) } : {}),
      });
      if (contractCheck.violations.length > 0) {
        failedHonestly = designContractFailureMessage(contractCheck.violations);
        finalText = failedHonestly;
      }
    }
  }

  // FR-007 (2026-12-05) — the image topic judge, beside the other
  // read-back judges: the final written page's image descriptors
  // (slot keywords + img alts) are judged against the topic pack the
  // project's design spec recorded, so a wrong-topic photo that
  // bypassed plan validation still settles the run honestly failed.
  if (!cancelled && !failedHonestly) {
    const specForTopics = await loadProjectDesignSpec(cfg.qualityLoop?.projectId, cfg.qualityLoop?.userId);
    const topicPack = specForTopics?.businessCategory
      ? (await import("./topic-packs")).getPack(specForTopics.businessCategory) ?? null
      : null;
    if (topicPack) {
      const topicCheck = await checkImageTopics({
        candidatePaths: successfulMutationPaths(toolCallLog),
        readFile: (path) => readFileFresh(transport, path, writtenHashes),
        pack: topicPack,
      });
      if (topicCheck.applies) {
        localProgress.emit({
          type: "build_result",
          check: "Image topics",
          passed: topicCheck.violations.length === 0,
          ...(topicCheck.violations.length > 0 ? { errorCount: topicCheck.violations.length, diagnostics: imageTopicDiagnostics(topicCheck.violations) } : {}),
        });
        if (topicCheck.violations.length > 0) {
          failedHonestly = imageTopicFailureMessage(topicCheck.violations);
          finalText = failedHonestly;
        }
      }
    }
  }
  // FR-074 (2026-12-05) — the fabrication guard, beside the other
  // read-back judges (identical to the initial loop): invented facts
  // in the resumed run's writes settle it honestly failed here, not
  // at the publish door.
  if (!cancelled && !failedHonestly) {
    const fabricationFacts = await providedFactsForFabricationCheck(cfg);
    const fabricationCheck = await checkFabricatedContent({
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
      providedFacts: fabricationFacts,
    });
    if (fabricationCheck.applies) {
      let fabricationViolations = fabricationCheck.violations;
      if (fabricationViolations.length > 0) {
        await diagLocalLog(`fabrication violations=${JSON.stringify(fabricationViolations.map((v) => `${v.section}: ${v.message} [matched: ${v.matched}]`)).slice(0, 900)}`);
        // Run-5 settlement (Larry ruling 2026-12-19): violations that
        // are ALL fact gaps (unverified price / hours / phone / email
        // / address) settle by placeholder substitution and the build
        // finishes with flags; anything else still fails honestly.
        const placeholderSettlement = await applyPlaceholderSettlement({
          candidatePaths: successfulMutationPaths(toolCallLog),
          transport,
          writtenHashes,
          providedFacts: fabricationFacts,
          violations: fabricationViolations,
        });
        if (placeholderSettlement.applied) {
          placeholderNote = placeholderFlagsNote(placeholderSettlement.substitutions);
          await diagLocalLog(`fabrication placeholder settlement: ${JSON.stringify(placeholderSettlement.substitutions.map((s) => `${s.kind}: ${s.original} -> ${s.placeholder}`)).slice(0, 900)}`);
          fabricationViolations = [];
        } else {
          fabricationViolations = placeholderSettlement.remainingViolations;
        }
      }
      localProgress.emit({
        type: "build_result",
        check: "Fabricated content",
        passed: fabricationViolations.length === 0,
        ...(fabricationViolations.length > 0 ? { errorCount: fabricationViolations.length } : {}),
      });
      if (fabricationViolations.length > 0) {
        failedHonestly = fabricationFailureMessage(fabricationViolations);
        finalText = failedHonestly;
      }
    }
  }
  if (!cancelled && !failedHonestly) {
    const completenessCheck = await checkSiteCompleteness({
      candidatePaths: successfulMutationPaths(toolCallLog),
      readFile: (path) => readFileFresh(transport, path, writtenHashes),
    });
    if (completenessCheck.applies) {
      localProgress.emit({
        type: "build_result",
        check: "Completeness",
        passed: completenessCheck.violations.length === 0,
        ...(completenessCheck.violations.length > 0 ? { errorCount: completenessCheck.violations.length } : {}),
      });
      if (completenessCheck.violations.length > 0) {
        completenessNote = siteCompletenessNote(completenessCheck.violations);
      }
    }
  }

  // Run-7 headline judge — identical to the initial loop: verified
  // on the persisted page's visible <h1>, title-only edits
  // completed on the visible headline, unconfirmable headlines
  // failed honestly.
  let headlineNote: string | undefined;
  if (!cancelled && !failedHonestly) {
    const headlineSettlement = await settleHeadlineEdit({
      userMessage: resumeUserMessage,
      transport,
      writtenHashes,
      candidatePaths: successfulMutationPaths(toolCallLog),
    });
    if (headlineSettlement.failure) {
      failedHonestly = headlineSettlement.failure;
      finalText = failedHonestly;
    } else if (headlineSettlement.note) {
      headlineNote = headlineSettlement.note;
    }
  }

  // Run-8 brief-services judge — identical to the initial loop:
  // persisted page vs the brief's own list, completion from the
  // brief's words, still-missing items named, additions named as
  // additions.
  let servicesNote: string | undefined;
  if (!cancelled && !failedHonestly) {
    const servicesSettlement = await settleBriefServices({
      userMessage: resumeUserMessage,
      transport,
      writtenHashes,
      candidatePaths: successfulMutationPaths(toolCallLog),
      runStart: runStartSnapshot,
    });
    if (servicesSettlement.passed !== undefined) {
      localProgress.emit({
        type: "build_result",
        check: "Brief services",
        passed: servicesSettlement.passed,
      });
    }
    if (servicesSettlement.note) servicesNote = servicesSettlement.note;
  }

  // Run-9 brief-sections judge — identical to the initial loop:
  // the brief's requested gallery against the persisted page,
  // the gap named in the build_result and the closing.
  let galleryNote: string | undefined;
  if (!cancelled && !failedHonestly) {
    const gallerySettlement = await settleBriefSections({
      userMessage: resumeUserMessage,
      transport,
      writtenHashes,
      candidatePaths: successfulMutationPaths(toolCallLog),
    });
    if (gallerySettlement.passed !== undefined) {
      localProgress.emit({
        type: "build_result",
        check: "Brief gallery",
        passed: gallerySettlement.passed,
      });
    }
    if (gallerySettlement.note) galleryNote = gallerySettlement.note;
  }

  // Run-scope diff — identical to the initial loop: build runs
  // report their full change set; targeted runs get unrelated
  // changes named in the closing.
  let scopeNote: string | undefined;
  let scopeConfinedElements: string[] | undefined;
  if (!cancelled && !failedHonestly && runStartSnapshot) {
    const scopeSettlement = await settleRunScopeDiff({
      snapshot: runStartSnapshot,
      transport,
      scope: enrichPlacementScopeForRequest(resumeUserMessage, {
        projectState: runStartSnapshot.hadBuiltPage ? "existing" : "fresh",
      }),
      mutationPaths: successfulMutationPaths(toolCallLog),
    });
    scopeConfinedElements = scopeSettlement.confinedElements;
    if (scopeSettlement.unrelated) {
      localProgress.emit({
        type: "build_result",
        check: "Change scope",
        passed: false,
      });
    }
    if (scopeSettlement.note) scopeNote = scopeSettlement.note;
  }

  // ACC-07 Item 2 — automatic checks, identical to the initial loop:
  // a resumed build that landed mutations runs all seven project
  // checks before it may settle; a failed check settles it honestly
  // failed. ACC-08: checks that could not run settle completed with
  // a LOUD note (Larry's ruling) — checksNote rides the closing text.
  let checksNote: string | undefined;
  if (
    !cancelled &&
    !failedHonestly &&
    hasInterveningMutation &&
    toolCallLog.some((t) => t.success && t.mutating)
  ) {
    const completionChecks = await runCompletionChecks({ cfg, localProgress, loop: "resume" });
    if (completionChecks.failureMessage) {
      failedHonestly = completionChecks.failureMessage;
      finalText = failedHonestly;
    }
    if (completionChecks.note) {
      checksNote = completionChecks.note;
    }
  }
  if (completenessNote) {
    checksNote = checksNote ? `${checksNote}\n\n${completenessNote}` : completenessNote;
  }

  // Run build-fix loop with autonomous repair
  let buildFixResult: BuildFixLoopResult | undefined;
  if (cfg.enableBuildFix && !cfg.isStaticWorkspace && hasInterveningMutation && !cancelled) {
    localProgress.emit({ type: "phase", phase: "build_fix", step: stepsUsed });
    buildFixResult = await runBuildFixLoop(transport, localProgress, {
      onRepair: createAutonomousRepairCallback(transport, cfg.systemPrompt, toolDefs, startTime + cfg.maxRuntimeMs, cfg.signal, cfg.executionMode, undefined, actionContextFrom(cfg), cfg.allowLittPaidProviders),
    });
  }

  // Evidence-answer recovery (2026-12-01): same contract as the
  // initial loop — a resumed run that exited through the duplicate /
  // research-cap path synthesizes its answer from the gathered
  // evidence instead of settling cancelled.
  if (evidenceAnswerForced && !finalText && !cancelled) {
    const evidenceAnswer = await attemptEvidenceAnswer({
      cfg,
      llmMessages,
      toolId: evidenceToolId ?? "web.search",
      model: lastServedModel ?? cfg.model,
      startTime,
      localProgress,
    });
    if (evidenceAnswer) finalText = evidenceAnswer;
  }

  if (stepsUsed >= cfg.maxSteps && !cancelled && !finalText) {
    cancelled = true;
    cancelReason = `Max steps reached (${cfg.maxSteps})`;
  }

  // Closing-summary repair: same contract as the initial loop — a
  // resumed run that landed real changes but produced no closing text
  // gets ONE forced summary completion before the factual placeholder
  // is allowed to stand.
  let forcedClosingSummary: string | null = null;
  if (
    !finalText &&
    !cancelled &&
    !(buildFixResult && !buildFixResult.allPassed && buildFixResult.finalState !== "skipped") &&
    toolCallLog.some((t) => t.success && t.mutating)
  ) {
    forcedClosingSummary = await attemptForcedClosingSummary({
      cfg,
      userMessage: resumeUserMessage,
      toolCallLog,
      model: lastServedModel ?? cfg.model,
      startTime,
      localProgress,
    });
  }
  const effectiveFinalText =
    finalText ||
    (buildFixResult && !buildFixResult.allPassed && buildFixResult.finalState !== "skipped"
      ? `The build checks did not all pass after ${buildFixResult.repairAttempts} repair attempts.`
      : forcedClosingSummary ?? describeSilentOutcome(toolCallLog, cancelled, cancelReason));

  // Artifact-verified BUILD evidence on resume: the live loop files this
  // inside launch-flow's preview prep, which a resumed run never passes
  // through. A full-scope build requires artifactVerified machine
  // evidence (mutation success alone is intentionally insufficient), so
  // without this re-derivation a completed build finalizes as
  // "build (pending)" — the stale refusal the approval-boundary recompute
  // then has to undo. Ground it in the real workspace listing; a run with
  // no runnable entry artifact still holds the gate.
  if (
    qualitySession &&
    toolCallLog.some((call) => call.success && call.mutating) &&
    !qualitySession.state.stages.build.evidence.some(
      (e) =>
        (e.detail as { artifactVerified?: boolean } | undefined)?.artifactVerified === true,
    )
  ) {
    try {
      const { verifyProjectArtifacts, isRunnableEntryPath } = await import("./launch-flow");
      // The marker gate skips only when an ENTRY file was touched — a run
      // whose sole mutations were asset inserts or unrelated files still
      // fails as "blank starter screen" instead of passing as built.
      // call.paths carries the declared+result mutation targets.
      // site.compose/site.patch write the site entry by construction —
      // their declared paths may not name index.html.
      const entryFileMutated = toolCallLog.some(
        (call) =>
          call.success &&
          call.mutating &&
          (call.toolId === "site.compose" ||
            call.toolId === "site.patch" ||
            (call.paths ?? []).some(isRunnableEntryPath)),
      );
      const artifacts = await verifyProjectArtifacts(transport, {
        hadSuccessfulMutation: true,
        entryFileMutated,
      });
      if (artifacts.ok) noteBuildArtifacts(qualitySession, artifacts.files);
    } catch {
      // Evidence gathering must never break the run.
    }
  }

  // P0 R3: same build-completion asset verification as the initial
  // loop — noted into the quality session before the verdict, and
  // carried into settlement as its asset condition. Same attribution
  // boundary as the initial loop: only when this segment produced or
  // shipped content.
  const missingAssetRefs = await verifyStaticSiteAssetReferences(
    transport,
    qualitySession,
    cfg.isStaticWorkspace,
    hasLandedBuildWrite(toolCallLog) ||
      toolCallLog.some((t) => t.toolId === "project.deploy"),
    await coverageScopeForRun({
      transport,
      baseline: baselineCheckpoint ?? checkpoint ?? null,
      toolCallLog,
    }),
  );

  // Quality gate: finalize the evidence ledger and compute the verdict.
  const qualityFinale = await finalizeQualityGatedRun(qualitySession, {
    buildFixResult,
    publicUrl: completedDeployment?.publicUrl ?? null,
    deployAttempted: toolCallLog.some((t) => t.toolId === "project.deploy"),
    finalText: effectiveFinalText,
    localProgress,
  });
  // User-visible copy (chat beauty, 2026-11-11): same contract as the
  // initial loop — declarations harvested above stay in the ledger,
  // never in the persisted message; a declarations-only reply falls
  // back to the factual silent-outcome description.
  const visibleFinalText = qualitySession
    ? stripQualityStageMarkers(effectiveFinalText)
    : effectiveFinalText;
  const rawUserFinalText =
    visibleFinalText ||
    (qualitySession
      ? describeSilentOutcome(toolCallLog, cancelled, cancelReason)
      : visibleFinalText);
  // Reply-content guard (2026-11-25): same contract as the initial
  // loop — a resumed run's closing reply must not paste a file this
  // run wrote (including the approved call and the deferred batch,
  // whose writes are recorded in the same map).
  const userFinalText = stripWrittenFileDumps(
    rawUserFinalText,
    writtenFileList(writtenFiles),
    { userAskedForContents: userAskedToSeeFileContents(resumeUserMessage) },
  );
  // Streaming: deliver the guarded closing text as the last streamed
  // segment (the raw final step text was withheld — see the main loop).
  textStream.flushFinal(userFinalText);
  const gatedFinalText = qualityFinale
    ? applyQualityVerdictToFinalText(userFinalText, qualityFinale)
    : userFinalText;

  // What did this run actually do to the files?
  //
  // Tool success flags cannot answer that: a tool can write bytes and then
  // fail, and a cancelled run can be stopped after a write has landed. The
  // checkpoint above is the baseline, so the workspace is compared against
  // it whenever a mutation was reached. A failure to compare yields
  // "unknown" — never a claim that nothing changed.
  // A checkpoint only exists once a mutation was reached. An attempted
  // mutation with NO checkpoint (checkpoint creation itself failed) still
  // needs evidence — it resolves to "unknown", which is the honest answer,
  // rather than being silently omitted.
  const attemptedMutation = toolCallLog.some((call) => call.mutating);
  const workspaceChange = baselineCheckpoint || checkpoint || attemptedMutation
    ? await settleWorkspaceChangeEvidence(transport, baselineCheckpoint ?? checkpoint ?? null, toolCallLog)
    : undefined;

  if (workspaceChange) {
    localProgress.emit({ type: "workspace_change", ...workspaceChange });
  }
  const modelFailureExplainsNoBuild =
    modelFailed !== undefined &&
    !toolCallLog.some((c) => c.success && isFileWritingTool(c.toolId));
  const unverifiedBuild = cfg.buildCapabilityGuard && !cancelled && !failedHonestly && !modelFailureExplainsNoBuild
    ? unverifiedBuildMessage(workspaceChange)
    : undefined;
  // ACC-06 resume parity: use the same explicit per-write read-back
  // evidence after approval resume.
  const buildVerificationFailure =
    unverifiedBuild && hasOnlyReadBackVerifiedBuildWrites(toolCallLog)
      ? undefined
      : unverifiedBuild;
  if (buildVerificationFailure) failedHonestly = buildVerificationFailure;
  // Round 11: settle from the run's evidence (run-settlement.ts) —
  // identical rule to the initial loop. The lion proof's failed run was
  // a resume: the deliverable (an approved, saved image generation)
  // landed and the gate passed, then the wrap-up model call exhausted
  // its routes and the old outcome expression failed the whole run.
  // Milestone-aware settlement — identical computation to the
  // initial loop: publish in scope (asked / deploy-only / deploy
  // attempted anywhere in this logical run's log, pauses included)
  // requires R8's verified deployment record to settle success.
  const deploymentRequired =
    resumeDeployOnlyRun ||
    instructionRequestsDeploy(resumeUserMessage) ||
    toolCallLog.some((call) => DEPLOY_TOOL_IDS.has(call.toolId));
  const buildOutputRequired =
    Boolean(cfg.buildCapabilityGuard) && cfg.isStaticWorkspace === true && !resumeDeployOnlyRun && !cancelled;
  const buildOutput = buildOutputRequired
    ? await verifyBuildOutputArtifact(transport, toolCallLog, resumeUserMessage)
    : undefined;
  // Same failedHonestly stamp as the initial loop's tail: without
  // it the approvals boundary settled this segment completed beside
  // the honest failure text. Same precedence too: an earlier honest
  // failure (or a model outage explaining the missing build) keeps
  // its own verdict — the missing preview never replaces it as the
  // closing text.
  const buildOutputFailure =
    buildOutputRequired && buildOutput && !buildOutput.verified &&
    !failedHonestly && !modelFailureExplainsNoBuild
      ? buildOutput.failure
      : undefined;
  if (buildOutputFailure) {
    failedHonestly = buildOutputFailure;
  }
  const settlement = settleRunOutcome({
    cancelled,
    modelFailed,
    failedHonestly,
    toolCalls: toolCallLog,
    qualityVerdictOk: qualityFinale ? qualityFinale.verdict.ok : null,
    workspaceChange,
    // P0 R3: surviving broken asset references — success is
    // impossible while any remain (see run-settlement.ts).
    missingAssetRefs,
    deploymentRequired,
    deploymentVerified: completedDeployment != null,
    buildOutputRequired,
    buildOutputVerified: buildOutput?.verified,
    buildOutputFailure: buildOutput?.failure,
  });
  if (settlement.completedWithWarning) {
    localProgress.emit({ type: "status", summary: settlement.completedWithWarning });
  }
  // A completed deployment already produced its own honest closing
  // text (live URL + what failed after it) — keep it over the generic
  // warning.
  const settledFinalText =
    buildVerificationFailure ??
    buildOutputFailure ??
    (settlement.completedWithWarning && !completedDeployment
      ? settlement.completedWithWarning
      : gatedFinalText);
  // Run 9 (edit prose vs scope check) — identical to the initial
  // loop: a proven-confined change corrects any file-wide claim
  // in the closing prose to the verified fact.
  const claimCheckedFinalText = scopeConfinedElements?.length
    ? confineFileWideClaims(settledFinalText, scopeConfinedElements)
    : settledFinalText;
  // Round 14: generated images render inline in the settled text —
  // appended here, by the loop, only on a completed settlement.
  // ACC-05 item 3: the same guarantee for a completed deployment's
  // stable public URL.
  const finalTextWithChatImages =
    settlement.outcome === "completed"
      ? ensureStableUrlInFinalText(appendChatImagesToFinalText(claimCheckedFinalText, chatImages), completedDeployment)
      : claimCheckedFinalText;
  // ACC-06a item 1: same pass-with-note composition as the initial
  // loop — a completed resumed run carries the unverifiable note.
  const finalTextWithContrastNote =
    settlement.outcome === "completed" && contrastNote
      ? `${finalTextWithChatImages}\n\n${contrastNote}`
      : finalTextWithChatImages;
  // ACC-08: same loud-note composition as the initial loop — a
  // completed resumed run whose checks could not run carries the
  // checks note in its closing text (Larry's ruling).
  const finalTextWithChecksNote =
    settlement.outcome === "completed" && checksNote
      ? `${finalTextWithContrastNote}\n\n${checksNote}`
      : finalTextWithContrastNote;
  // Cancellation honesty: a cancelled run whose in-flight mutation
  // could not be confirmed stopped says so in its closing text —
  // never a clean-stop claim the execution layer cannot prove.
  // Run-5 honest completion (Larry ruling 2026-12-19): a completed
  // build's closing text carries the loop's OWN verified facts —
  // the written-file count from workspace evidence (never the
  // model's claim) and any fact-gap placeholder flags — appended
  // like the other settlement notes.
  // Run-6 (defect 4), resume scope: the coverage flag joins the
  // completed-run facts note here, but the failed-run extension
  // stays initial-loop-only. A resume segment's toolCallLog spans
  // the whole logical run, so its verified paths can name a file an
  // EARLIER segment wrote — appending "file verified" under a
  // segment whose honest failure text says "no files were changed"
  // would contradict the segment's own truth. The initial loop's
  // log is exactly its own writes, so the extension is sound there.
  let buildFactsNote: string | undefined;
  if (settlement.outcome === "completed" && toolCallLog.some((t) => t.success && t.mutating)) {
    const verifiedPaths = await verifiedWrittenFilePaths(transport, successfulMutationPaths(toolCallLog));
    const coverageNote = qualityFinale
      ? coverageFlagsNote(qualityFinale.coverageWarnings)
      : "";
    const factParts = [verifiedFilesNote(verifiedPaths), placeholderNote, coverageNote, headlineNote, servicesNote, galleryNote, scopeNote].filter(
      (part): part is string => typeof part === "string" && part.length > 0,
    );
    if (factParts.length > 0) buildFactsNote = factParts.join("\n\n");
  }
  const finalTextWithFactsNote =
    settlement.outcome === "completed" && buildFactsNote
      ? `${finalTextWithChecksNote}\n\n${buildFactsNote}`
      : finalTextWithChecksNote;
  const finalTextWithCleanupNote =
    cancelled && cleanupPending
      ? `${finalTextWithFactsNote}\n\n${CLEANUP_PENDING_NOTE}`
      : finalTextWithFactsNote;
  // Round 14: "finished" before the bounded after-run checkpoint —
  // identical to the initial loop's tail (see there).
  localProgress.emit({
    type: cancelled ? "cancelled" : "finished",
    ...(cancelled
      ? { reason: cancelReason ?? "Unknown" }
      : {
          totalSteps: stepsUsed,
          totalDurationMs: Date.now() - startTime,
          // Reconciled with the persisted outcome below: "finished"
          // success means the run settled completed AND the quality
          // gate passed — the two channels can no longer disagree
          // silently (round-11 diagnosis Q3).
          success:
            settlement.outcome === "completed" &&
            (qualityFinale ? qualityFinale.verdict.ok : true),
          // Rerun #4 defect: same truthful-classification fields as
          // the initial loop's tail (see there).
          outcome: settlement.outcome === "completed" ? "completed" : "failed",
          ...(qualityFinale
            ? {
                qualityPassed: qualityFinale.verdict.ok,
                ...(qualityFinale.verdict.ok
                  ? {}
                  : { qualityReason: qualityFinale.verdict.reason }),
              }
            : {}),
          ...(settlement.outcome === "failed"
            ? {
                failureReason:
                  primaryFailureReason({
                    failureContributors: settlement.failureContributors,
                    modelFailed,
                    failedHonestly,
                  }) ?? undefined,
              }
            : {}),
        }),
  } as ProgressEvent);
  const afterCheckpoint = await createAfterRunCheckpointBounded(
    transport,
    workspaceChange,
    cfg.qualityLoop?.userRequest ?? null,
    localProgress,
  );

  const runSources = collectRunSources(llmMessages);
  return {
    finalText: finalTextWithCleanupNote,
    stepsUsed,
    totalDurationMs: Date.now() - startTime,
    toolCalls: toolCallLog,
    buildFixResult,
    checkpoint,
    afterCheckpoint,
    workspaceChange,
    cancelled,
    cancelReason,
    cleanupPending: cleanupPending || undefined,
    events,
    modelFailed,
    modelFailureText,
    failedHonestly,
    contrastNote,
    checksNote,
    completedWithWarning: settlement.completedWithWarning,
    failureContributors: settlement.failureContributors,
    baselineCheckpoint,
    checkpointFailure: reportableCheckpointFailure(),
    modelTransitions: modelTransitions.length > 0 ? [...modelTransitions] : undefined,
    logicalRunId,
    // P0 R8: the completed deployment's recorded outcome rides the
    // result beside the logical run ID (publishing ↔ billing
    // correlation on the persisted run record).
    deployment: completedDeployment,
    qualityLoop: qualityFinale
      ? {
          verdict: qualityFinale.verdict,
          stages: qualityFinale.stages,
          designPasses: qualityFinale.designPasses,
        }
      : undefined,
    qualityLoopState: qualitySession ? snapshotQualityLoopSession(qualitySession) : undefined,
    sources: runSources.length > 0 ? runSources : undefined,
    finalMessages: [...llmMessages],
    // Observability (Part J): the resumed segment's run record.
    runObservability: finishRunObservability(resumeRunObs, settlement.outcome),
  };
}

// ─── Autonomous repair callback ───────────────────────────────────

/**
 * Creates a repair callback for the build-fix loop that feeds errors
 * back to the LLM, lets it inspect and fix the code, then re-runs checks.
 * Max 3 repair cycles.
 */
export function createAutonomousRepairCallback(
  transport: WorkspaceTransport,
  systemPrompt: string,
  toolDefs: ToolDefinition[],
  deadlineMs?: number,
  signal?: AbortSignal,
  executionMode: ExecutionMode = "act",
  // Capability set for repair-loop tool execution. Defaults to the resolved
  // deployment set so repair tools (files.patch, checkpoint.*) cannot fail
  // closed as "incapable" — the same unified-gate guarantee as the main loop.
  availableCapabilities: string[] = resolveAvailableCapabilities({ transport }),
  actionContext?: ActionExecutionContext,
  // P1: Server-derived paid-provider entitlement (never from client).
  allowLittPaidProviders?: boolean,
): (attempt: number, errors: string) => Promise<boolean> {
  const permissionEngine = new PermissionEngine();
  return async (attempt: number, errors: string) => {
    // Feed the error output to the LLM and let it repair
    const repairMessages: LLMMessage[] = [
      {
        role: "user",
        origin: "internal",
        content: `The build/check failed with the following output. Please inspect the relevant code, fix the issue, and verify your fix.\n\n--- Error output ---\n${errors}\n--- End error output ---\n\nRepair attempt ${attempt}/3. Use the available tools to read the failing files, identify the issue, and write the fix.`,
      },
    ];

    try {
      // Give the LLM up to 5 tool-call rounds to fix the issue
      for (let round = 0; round < 5; round++) {
        const response = await callLLMWithTools(systemPrompt, repairMessages, toolDefs, {
          temperature: 0.1,
          maxTokens: 4096,
          deadlineMs,
          signal,
          // P1: Server-derived paid-provider entitlement (never from client).
          allowLittPaidProviders,
          allowTransientPlanRetry: true,
        });

        if (response.toolCalls.length === 0) {
          // LLM finished without more tool calls
          return true;
        }

        repairMessages.push(buildAssistantToolCallMessage(response.toolCalls, response.text, response.rawParts));

        // Execute each tool call — routed through the same permission
        // check the main loop uses. Repair is autonomous: there is no
        // user to approve a gated call, so a denied or
        // approval-requiring call fails closed (the model sees the gate
        // and must work around it) instead of executing silently with
        // hasApproval: true.
        for (const toolCall of response.toolCalls) {
          // Stop must also stop repair work: never start a tool call once
          // the caller has aborted.
          if (signal?.aborted) {
            return false;
          }

          const toolDef = toolRegistry.get(toolCall.toolId);
          if (!toolDef) continue;

          const repairPermResult = permissionEngine.check(
            toPermissionInfo(toolDef),
            toolCall.inputs,
            executionMode,
          );
          if (!repairPermResult.allowed || repairPermResult.requiresApproval) {
            repairMessages.push(buildToolResultMessage({
              toolCallId: toolCall.toolCallId,
              toolId: toolCall.toolId,
              result: null,
              success: false,
              error: repairPermResult.requiresApproval
                ? `Permission gate: ${repairPermResult.reason ?? "this operation requires explicit approval"} — approval cannot be granted during autonomous repair, so the call was not executed.`
                : `${repairPermResult.reason ?? "Permission denied"} — the call was not executed.`,
            }));
            continue;
          }

          try {
            const execResult = await toolRegistry.execute(
              toolCall.toolId,
              withUserScopeForBrowserTools(
                toolCall.toolId,
                toolCall.inputs,
                actionContext?.userId,
                actionContext?.conversationId,
              ),
              {
                hasApproval: true,
                availableCapabilities,
                transport,
                signal,
                actionContext,
              },
            );

            // Same domain-failure normalization as the main loop: a
            // handler returning { success: false } is a failed repair
            // step, never a success.
            const handlerError = execResult.ok ? handlerFailureError(execResult.result) : null;
            const result: ToolCallResult = execResult.ok
              ? {
                  toolCallId: toolCall.toolCallId,
                  toolId: toolCall.toolId,
                  result: execResult.result,
                  success: handlerError === null,
                  ...(handlerError !== null ? { error: handlerError } : {}),
                }
              : { toolCallId: toolCall.toolCallId, toolId: toolCall.toolId, result: null, success: false, error: execResult.error };

            repairMessages.push(buildToolResultMessage(result));
          } catch (err) {
            const result: ToolCallResult = {
              toolCallId: toolCall.toolCallId,
              toolId: toolCall.toolId,
              result: null,
              success: false,
              error: err instanceof Error ? err.message : String(err),
            };
            repairMessages.push(buildToolResultMessage(result));
          }
        }
      }

      // Ran out of repair rounds but made changes
      return true;
    } catch {
      return false;
    }
  };
}

