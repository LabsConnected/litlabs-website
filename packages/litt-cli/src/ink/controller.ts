/**
 * CockpitController — routes user input to ExecutionGateway.
 *
 * The controller is the bridge between the CommandDock and the
 * ExecutionGateway. It translates user intent (natural language or
 * slash commands) into gateway requests.
 *
 * CRITICAL: The controller NEVER executes anything directly.
 * No exec(), spawn(), child_process, shelljs, or execa().
 * Everything goes through ExecutionGateway.
 *
 * Approval flow:
 *   gateway.execute() → require_approval → onApprovalRequired callback
 *   → ApprovalBridge.request() → Promise<boolean> pending
 *   → UI shows ApprovalUX → user presses A/D
 *   → ApprovalBridge.decide() → Promise resolves
 *   → gateway verifyApproval() → VerifiedApproval → SAME execution continues
 *
 * The controller NEVER reissues the command after approval.
 * The same runId, toolCallId, and operation digest flow through.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, basename } from "node:path";
import {
  runAgentLoop,
  planMission,
  ToolRegistry,
  normalizeSemanticPlan,
  resolveStepForTool,
  attachToolToStep,
  updateToolResultOnStep,
  progressMissionStepAfterTool,
  toolToEvidenceType,
  detectMutationRequest,
  MissionPlanningError,
  formatEvidenceBackedCompletion,
  type RuntimeEvent,
  type StreamChunk,
  type VerificationResult,
  type ChatMessage as AgentCoreChatMessage,
  type ToolDefinition,
} from "@litt/agent-core";
import type { RuntimeSession } from "../lib/runtime-session.js";
import { missionTimeoutFromEnv } from "../lib/runtime-session.js";
import type { RuntimeClient } from "../lib/runtime-client.js";
import { RemoteModelProvider, RemoteExecutionError } from "../lib/remote-model-provider.js";
import { RemoteConnectionTimeoutError } from "../lib/runtime-client.js";
import type { CockpitStore, ActivitySemantic, RoutingMode, ChatMessage, ExecutionTarget } from "./cockpit-store.js";
import type { ApprovalBridge } from "./approval-bridge.js";
import type { SessionEventBridge } from "./session-event-bridge.js";
import { createEscalationHook, createEscalationTracker, createModelResolver } from "../lib/escalation-adapter.js";
import { classifyUtilityWithContext, executeUtilityLookup } from "../lib/utility-lane.js";
import { parseVisionRequest, runVisionLane, VISION_LANE_ID } from "../lib/vision-lane.js";
import {
  ATTACHABLE_EXTENSIONS,
  attachmentKindOf,
  describeAttachment,
  pathCandidateOf,
  prepareAttachments,
  tokenizePaths,
} from "../lib/documents.js";
import { isCapabilityQuestion, formatCapabilities } from "../lib/capability-answer.js";
import {
  hasOpenRouterKey,
  hasAnyNativeProviderKey,
  resolveProviderAdapter,
  type ResolvedModelProvider,
} from "../lib/model-provider.js";
import { ModelRuntime, routingReason, routingModeLabel, type RoutedModel } from "../lib/model-runtime.js";
import { modelSelectionResolutionIssue } from "../lib/model-default.js";
import { TelemetryStore, loadModelPrefs, getDefaultPrefsPath } from "../lib/provider-registry.js";
import { classifyIntent } from "../lib/intent.js";
import {
  determineRoutingClass,
  profilePreference,
  recordLatency,
  type RoutingClass,
} from "../lib/latency-routing.js";
import { matchLocalFastPath } from "../lib/local-fast-lane.js";
import { formatPriorConversationContext } from "../lib/conversation-continuity.js";
import { isConversationalPrompt, needsWorkspaceAccess, chatSystemPrompt } from "../lib/conversational.js";
import {
  matchMachineLane,
  classifyMachineCommand,
  refusalReason,
  formatMachineResult,
  commandFromInputs,
  isProvablyReadOnly,
  type MachineCommandResult,
} from "../lib/machine-lane.js";
import { shouldBlockModelPath, CAPABILITY_GATE_MESSAGE, LOCAL_ONLY_GATE_MESSAGE } from "../lib/capability-gate.js";
import { probeLocalLane, resetLocalLaneCache, warmLocalModel, type LocalLaneStatus } from "../lib/local-lane.js";
import {
  localRoutePolicy,
  resolveLocalModel,
  resolveRequestedLocalModel,
  resolveMissionLocalModelRequest,
  resolveModelArg,
  preferredFastLocalModel,
  remoteSelectionOf,
  pendingLocalBrainLabel,
  type LocalRoutePolicy,
} from "../lib/local-model-resolution.js";
import {
  matchReadTools,
  executeReadTools,
  formatReadResultsForSynthesis,
  formatDeterministicReadAnswer,
  formatDeterministicReadAnswers,
  buildFullInspectionMatch,
  formatInspectionForSynthesis,
  readCompletionActivityType,
} from "../lib/read-lane.js";
import { matchLocalToolMission, matchFilesystemSearch, formatLocalToolSummary, type LocalToolResult } from "../lib/local-tool-mission.js";
import { shouldSkipPlanning } from "../lib/mission-complexity.js";
import { PerfTrace } from "../lib/perf-trace.js";
import { applyBranchRefresh } from "../lib/project-state.js";
import { createToolCallStreamFilter } from "../lib/tool-call-stream.js";
import { porcelainPaths, computeMissionDelta } from "../lib/mission-delta.js";
import { parsePorcelainEntries } from "../lib/git-state.js";
import {
  MissionVerificationGate,
  createMissionEvidenceTracker,
  requiresProjectHealth,
  isShipCommitAllowed,
  uncoveredMissionSteps,
  deriveGoalEvidenceContracts,
  goalConfinedToScratch,
} from "../lib/mission-verification.js";
import { finalizeMissionRun } from "../lib/mission-finalize.js";
import {
  settleTurn,
  settleTurnFor,
  type SettleTurnOptions,
  type TurnOutcome,
  type TurnToken,
} from "./turn-settlement.js";
import { buildPromptWithContext } from "../lib/context-resolver.js";
import { getGitState } from "../lib/git-state.js";
import {
  shipWorkflow as safeShipWorkflow,
  createOrSwitchBranch as safeCreateOrSwitchBranch,
  createDraftPR as safeCreateDraftPR,
  isProtectedBranch,
} from "../lib/git-workflow.js";
import { saveSession, saveSessionIfFree, summarize, markInterrupted, consumeUnlockedWrite, newSessionId, type SessionSnapshot } from "../lib/session-store.js";
import { sessionPersistenceFailure } from "./session-persistence-status.js";
import type { WorkspaceEntry } from "../lib/workspace-store.js";
import { loadDeviceRegistry, getDevice as getRegisteredDevice } from "../lib/device-registry.js";
import {
  matchDevicePlan,
  formatDeviceResult,
  formatExecutionFooter,
  formatModelAnswer,
  formatDeviceHealth,
  type DevicePlan,
} from "../lib/cross-device-lane.js";
import { executeOnDevice, probeConnection, probeInference, probeDevice } from "../lib/device-bridge.js";

/**
 * Zero-tool registry for conversational CHAT turns — the runtime
 * enforcement behind "no tools are available" (same contract as
 * `litt ask` chat/code lanes). Shared instance: registries are
 * immutable in practice for this use.
 */
const EMPTY_CHAT_TOOL_REGISTRY = new ToolRegistry({}, { includeDefaults: false });

/**
 * Resolve the ModelProvider for a routed model, honoring executionTarget.
 *
 * This is the ONE place CHAT/MISSION/READ pick a model adapter. It
 * enforces the production contract:
 *   - "local"  → resolveProviderAdapter() (unchanged local dev/BYOK path)
 *   - "remote" → RemoteModelProvider, and ONLY RemoteModelProvider. If
 *     the remote transport isn't connected, or the routed model has no
 *     OpenRouter id to serve it remotely, this THROWS — it never falls
 *     back to constructing a local adapter. The throw propagates into
 *     the caller's existing try/catch (CHAT/MISSION/READ all already
 *     finalize the streaming assistant message as an error on any
 *     thrown error), so the user sees an explicit remote-execution
 *     error, never a silent switch to a local provider key.
 */
function resolveModelProvider(
  target: ExecutionTarget,
  client: RuntimeClient | null,
  routed: RoutedModel,
  opts: { tools?: ToolDefinition[]; maxTokens?: number } = {},
): ResolvedModelProvider | RemoteModelProvider {
  if (target === "local") {
    return resolveProviderAdapter(routed, opts);
  }
  if (!client || !client.is_connected()) {
    throw new RemoteExecutionError(
      "Remote execution is unavailable — not connected to the LiTT server. " +
      "Check your network connection, or run `litt login` if your session expired.",
    );
  }
  if (!routed.openRouterModelId && !routed.providerModelId) {
    throw new RemoteExecutionError(
      `Remote execution cannot serve ${routed.label} — no model id is available for it.`,
    );
  }
  return new RemoteModelProvider({
    client,
    // Send the provider-native model id if available (for direct OpenAI
    // transport), otherwise the OpenRouter slug. The server decides
    // the actual transport based on which managed credentials are set.
    model: routed.providerModelId ?? routed.openRouterModelId!,
    // For remote execution, send the model's NATIVE provider (from the
    // catalog) as the hint — NOT the local credential resolver's
    // servedBy. The server has managed keys and decides the transport;
    // the CLI's local env (which may have OPENROUTER_API_KEY for BYOK
    // but no OPENAI_API_KEY) must not override the server's managed
    // direct-OpenAI transport. Without this, an OpenAI model served
    // locally via OpenRouter (BYOK) would force the server to use
    // OpenRouter too, even though the server has a direct OpenAI key.
    providerHint: routed.provider,
    openRouterModelId: routed.openRouterModelId,
    tools: opts.tools,
    maxTokens: opts.maxTokens,
  });
}

/**
 * The model the operator named explicitly for this session.
 *
 * Delegates to the canonical resolveRequestedLocalModel() so the TUI,
 * `litt ask`, and `litt doctor` all use identical precedence:
 * LITT_MODEL env → persisted ollama: selection → null (preference order).
 */
function requestedLocalModel(selectedModel: string | null): string | null {
  return resolveRequestedLocalModel(selectedModel).model;
}

/**
 * Route a request, honouring executionTarget.
 *
 * ModelRuntime.route() resolves against the cloud catalog and has no
 * notion of where execution happens; calling it unconditionally is what
 * kept a persisted remote model authoritative in LOCAL mode. This
 * wrapper asks the policy first, and sends LOCAL-required requests down
 * the local-daemon path, where an unavailable or missing model is a
 * clear throw rather than a quiet cloud fallback.
 */
function routeForTarget(
  store: CockpitStore,
  modelRuntime: ModelRuntime,
  signedIn: boolean | null | undefined,
  lane: LocalLaneStatus | null,
  input: string,
  requestedOverride?: string | null,
  profileHint?: "fast" | "smart" | "long" | null,
): RoutedModel {
  const policy = resolveRoutePolicy(store, signedIn);
  if (policy.kind === "local-required") {
    const selectionIssue = store.state.selectedModel
      ? modelSelectionResolutionIssue({
          routingMode: store.state.routingMode,
          selectedModel: store.state.selectedModel,
          source: store.state.modelDefaultSource,
          sourceDetail: "cockpit state",
        }, "local")
      : null;
    if (selectionIssue) throw new Error(selectionIssue);
    if (!lane) {
      throw new Error(
        "LOCAL execution requires the local model daemon, but its status was not probed for this request.",
      );
    }
    // Casual turns (CHAT_FAST / READ_FAST synthesis) on the built-in
    // default model route to the smallest installed fast build — the
    // 3.5 GB builder cannot fully fit a 3 GB GPU and a cold load plus
    // tool-schema eval measured ~33s for a bare greeting. Any explicit
    // operator choice (prefs/account/env pin, /model, per-call override)
    // is honoured untouched; mission/deep turns never reach this branch
    // with profileHint "fast".
    if (
      !requestedOverride &&
      profileHint === "fast" &&
      store.state.modelDefaultSource === "built-in"
    ) {
      const fastTag = preferredFastLocalModel(lane);
      if (fastTag) return modelRuntime.routeLocal(lane, fastTag);
    }
    return modelRuntime.routeLocal(
      lane,
      requestedOverride ?? requestedLocalModel(store.state.selectedModel),
    );
  }
  return modelRuntime.route(store.state.routingMode, store.state.selectedModel, input, profileHint);
}

/**
 * The brain label to show for THIS session.
 *
 * In LOCAL mode a persisted REMOTE selection (e.g. "gpt-5.6-sol" left over
 * from an earlier /remote session) is not what will serve the request —
 * routeForTarget picks an installed local model. Rendering the catalog
 * name anyway is how a local session reported "GPT-5.6 Sol" as its model.
 * pendingLocalBrainLabel() returns the neutral "Local model" placeholder
 * for exactly that window; anything else falls through to the real label.
 */
function requestedBrainLabel(
  store: CockpitStore,
  modelRuntime: ModelRuntime,
  signedIn: boolean | null | undefined,
): string {
  return pendingLocalBrainLabel(resolveRoutePolicy(store, signedIn), store.state.selectedModel)
    ?? modelRuntime.brainLabel(store.state.routingMode, store.state.selectedModel);
}

/** The local-vs-catalog policy for the cockpit's current state. */
function resolveRoutePolicy(
  store: CockpitStore,
  signedIn: boolean | null | undefined,
): LocalRoutePolicy {
  return localRoutePolicy({
    executionTarget: store.state.executionTarget,
    localOnly: store.state.localOnly,
    signedIn,
    requestedLocalModel: requestedLocalModel(store.state.selectedModel),
    hasCloudCredential: hasOpenRouterKey() || hasAnyNativeProviderKey(),
  });
}

/**
 * Is a model provider possibly usable for this session? This is a
 * cheap up-front gate (skip the model path entirely, show a heuristic
 * fallback) — NOT the authority on whether a remote call will actually
 * succeed. In "remote" mode this is always true: the cockpit already
 * requires a signed-in session to launch, and REMOTE never needs a
 * local key — unavailability (disconnected transport) is surfaced as
 * an explicit error at call time via resolveModelProvider, not by
 * gating here. In "local" mode a credentialless local daemon counts as
 * a real provider: requiring a KEY here is what made a signed-out
 * cockpit with Ollama running report "no model available".
 */
function modelExecutionAvailable(target: ExecutionTarget, localLaneAvailable = false): boolean {
  // In LOCAL mode, the local daemon is the ONLY provider lane.
  // Cloud/BYOK keys do NOT make the model path available — LOCAL must
  // never call OpenRouter or any other remote provider. If the local
  // daemon is down, the model path is unavailable and the caller
  // surfaces a clear LOCAL failure.
  if (target === "local") return localLaneAvailable;
  // REMOTE mode: the cockpit already requires a signed-in session to
  // launch, and REMOTE never needs a local key.
  return true;
}

/**
 * Ensure the remote runtime is connected before proceeding with a model
 * call. When executionTarget === "remote", the submit flow MUST NOT
 * attempt a model call until the Socket.IO transport is established.
 *
 * This closes the readiness race: previously, the non-blocking
 * client.connect() in cockpit.ts let the user submit before the
 * connection was ready, producing "Remote execution is unavailable"
 * errors on the very first prompt after launch.
 *
 * Behavior:
 *   - If already connected, returns immediately (no UI flicker).
 *   - If connecting/reconnecting, shows a "Connecting to LiTT server…"
 *     activity and waits up to `timeoutMs` (default 15s) for the
 *     connection to establish.
 *   - If the wait times out or the connection enters "error" state,
 *     throws a RemoteConnectionTimeoutError — which the caller surfaces
 *     as an explicit remote-runtime error. NEVER falls back to a local
 *     provider or free-model routing.
 *   - In "local" mode, this is a no-op — local execution doesn't need
 *     the remote transport.
 *
 * @param store     Cockpit store (for surfacing the connecting activity)
 * @param client    RuntimeClient (may be null — treated as not connected)
 * @param target    Execution target ("remote" or "local")
 * @param timeoutMs Max wait before rejecting (default 15s)
 */
async function awaitRemoteReady(
  store: CockpitStore,
  client: RuntimeClient | null,
  target: ExecutionTarget,
  timeoutMs = 15_000,
): Promise<void> {
  if (target !== "remote") return; // no-op for local execution
  if (client && client.is_connected()) return; // already ready

  // Surface the connecting state so the user knows why there's a pause.
  const connectActivityId = `act_${Date.now()}_conn`;
  store.actions.addActivity({
    id: connectActivityId,
    ts: Date.now(),
    type: "info",
    tag: "CONNECT",
    text: "Connecting to LiTT server…",
  });

  try {
    if (!client) {
      throw new RemoteConnectionTimeoutError(
        "Remote execution is unavailable — no connection to the LiTT server. " +
        "Run `litt login` if your session expired, then relaunch.",
      );
    }
    await client.waitForConnection(timeoutMs);
    // Connection established — update the activity to confirm.
    store.actions.addActivity({
      id: `act_${Date.now()}_conn_ok`,
      ts: Date.now(),
      type: "info",
      tag: "CONNECT",
      text: "Connected to LiTT server.",
    });
  } catch (err) {
    // Surface the explicit remote-runtime failure. NEVER fall back.
    const msg = err instanceof Error ? err.message : String(err);
    store.actions.addActivity({
      id: `act_${Date.now()}_conn_fail`,
      ts: Date.now(),
      type: "error",
      tag: "CONNECT",
      text: `Remote connection failed: ${msg}`,
      fullText: msg,
    });
    throw err;
  }
}

/**
 * Build the prior-turn history to hand runAgentLoop for THIS submission.
 *
 * Each call to runAgentLoop is otherwise a fresh, context-free
 * conversation (see agent-loop.ts's `priorMessages` doc) — without this,
 * a follow-up like "49456" answering "what city/ZIP?" loses the original
 * question entirely and gets sent to the model in isolation, which can
 * misroute a bare ZIP to a weather tool instead of continuing the actual
 * pending request.
 *
 * Only `status === "complete"` messages are included — a still-streaming
 * or errored message is not a settled turn and must not be replayed into
 * a new request. Only user/assistant content is passed; runAgentLoop
 * itself rejects any other role.
 *
 * Call this with store.actions.getChatTranscript() (the canonical store)
 * and BEFORE the current turn's own user message is appended — the
 * result is then exactly the settled conversation that preceded now.
 */
export function buildPriorMessages(chatTranscript: ChatMessage[]): AgentCoreChatMessage[] {
  return chatTranscript
    .filter((m) => m.status === "complete")
    .map((m) => ({ role: m.role, content: m.content }));
}

const CLI_IDENTITY = {
  tenantId: "cli-tenant",
  userId: "cli-user",
  actorId: "cli-user",
  trusted: false,
  interaction: "interactive",
} as const;

/**
 * UI-side activity helper — one line, one semantic class.
 * id includes a random suffix so rapid events never collide.
 */
function act(store: CockpitStore, text: string, type = "info", semantic?: ActivitySemantic, tag?: string): void {
  store.actions.addActivity({
    id: `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    ts: Date.now(),
    type,
    text,
    ...(semantic ? { semantic } : {}),
    ...(tag ? { tag } : {}),
  });
}

/**
 * Run a set of explicit local commands through the MACHINE lane.
 *
 * This is the P0 local-execution path: it executes commands through the
 * local ExecutionGateway → `project.run` → `runCommand` with NO contact
 * to the remote model server. Works when Railway/terminal-server is down.
 *
 * Each command's execution locus (LOCAL) is surfaced in the activity
 * feed and the final assistant message. Destructive commands are refused
 * up front (the machine lane is a read-only local inspection path);
 * everything else goes through the gateway, which enforces PLAN/ACT
 * mode, approval, path safety, env filtering, and secret redaction.
 *
 * No model call, no synthesis, no remote transport — pure deterministic
 * local execution with real exit codes and real stdout/stderr.
 */
async function runMachineLane(
  commands: import("../lib/machine-lane.js").MachineCommand[],
  deps: {
    store: CockpitStore;
    session: RuntimeSession;
    perf: PerfTrace | null;
    userMessage: string;
    settle: (outcome: TurnOutcome, opts: SettleTurnOptions) => void;
    /** The request declared read-only intent — enforce the strict allowlist. */
    readOnly?: boolean;
  },
): Promise<void> {
  const { store, session, perf, userMessage, settle } = deps;
  const readOnly = deps.readOnly === true;
  // Name the machine that will run the commands. "LOCAL" alone is
  // ambiguous once a phone can also drive the PC: the same word described
  // two different filesystems.
  const localDeviceLabel =
    loadDeviceRegistry().devices.find((d) => d.transport.kind === "local")?.label ?? "this device";

  // Persist the user message to the transcript.
  store.actions.addChatMessage({
    role: "user",
    content: userMessage,
    ts: Date.now(),
    status: "complete",
  });
  store.actions.setHoloState("RUNNING");
  store.actions.setIsProcessing(true);
  store.actions.startBusy();
  // ACTIVE MODEL TRUTH: this lane is deterministic local execution — no
  // model is involved. Without this the header/footer kept displaying the
  // previously active cloud model while a local command ran.
  store.actions.setActiveModel("local-machine-lane");
  store.actions.setActiveProvider("local");

  // Open the assistant message BEFORE the first command so each result can
  // stream into the transcript as it happens. A multi-command run used to
  // stay blank until every command finished — on a slow command the cockpit
  // looked stalled even though earlier results were already known.
  const laneStartedAt = Date.now();
  const streamMsgId = store.actions.addChatMessage({
    role: "assistant",
    content: "",
    ts: Date.now(),
    status: "streaming",
    servedModel: "local-machine-lane",
  });

  const results: MachineCommandResult[] = [];
  let allOk = true;

  try {
    const cwd = session.getCwd();
    const mode = session.getMode();

    // ─── Read-only diagnostics execute without a human round-trip ────
    // A request that declared read-only intent only reaches this point
    // after the lane refused every command that is not provably
    // side-effect free, so "check my PC health" parked on a five-minute
    // approval card for `systeminfo` — a diagnostic the lane had already
    // proven cannot modify anything. For THAT narrow class the lane may
    // answer its own approval; every other command (any mutation, an
    // unknown executable, `sc`, `npm install`, `git checkout`) delegates
    // to the human surface unchanged, and delegates to a DENY when the
    // session has no interactive surface at all.
    //
    // Nothing in the gateway is bypassed: classification, PLAN/ACT
    // enforcement and the execution capsule all still run. Only the
    // consent prompt for work that provably changes nothing is elided.
    const humanApproval = session.getApprovalHandler();
    const gateway = readOnly
      ? session.createGateway(session.getDefaultTools(), async (request, risk) => {
          if (request.toolId === "project.run") {
            const requested = commandFromInputs(request.inputs);
            if (requested && isProvablyReadOnly(requested)) return true;
          }
          return humanApproval ? humanApproval(request, risk) : false;
        })
      : session.getGateway();

    for (const cmd of commands) {
      // ─── Up-front refusal ────────────────────────────────────────
      // The machine lane is a read-only local inspection path. Destructive
      // operations (rm, format, fastboot flash, etc.) require the full
      // mission + approval flow, not a deterministic lane. When the request
      // itself declared read-only intent, the strict allowlist applies: any
      // command that could modify state is refused, never approval-gated.
      const refusal = refusalReason(cmd, { readOnly });
      if (refusal) {
        const risk = classifyMachineCommand(cmd);
        store.actions.addActivity({
          id: `act_${Date.now()}_refused_${Math.random().toString(36).slice(2, 6)}`,
          ts: Date.now(),
          type: "error",
          tag: "MACHINE",
          semantic: "failed",
          text: `LOCAL · ${cmd.raw} — REFUSED (${refusal}). Use the mission path instead.`,
          fullText: `Command: ${cmd.raw}\nReason: ${refusal}\nRisk class: ${risk.level}/${risk.capability}`,
        });
        results.push({
          command: cmd,
          result: {
            status: "failed",
            success: false,
            message: `Refused: ${refusal}`,
            data: {
              code: readOnly ? "READ_ONLY_REFUSED" : "DESTRUCTIVE_REFUSED",
              capability: risk.capability,
            },
          },
          ms: 0,
          locus: "local",
          device: localDeviceLabel,
        });
        allOk = false;
        continue;
      }

      // ─── Pre-classify for the activity feed (locus + risk class) ──
      const risk = classifyMachineCommand(cmd);
      perf?.mark(`machine_cmd_start:${cmd.command}`);      act(
        store,
        `LOCAL · ${cmd.raw} — risk: ${risk.level}/${risk.capability}`,
        "info",
        "decision",
        "MACHINE",
      );

      // ─── Execute through the local gateway (no remote contact) ────
      // gateway.execute() → project.run → runCommand handles:
      //   capability classification, PLAN/ACT mode, approval gate,
      //   path safety, env filtering, secret redaction.
      const t0 = Date.now();
      let result;
      try {
        const gr = await gateway.execute({
          toolId: "project.run",
          inputs: { command: cmd.command, args: cmd.args },
          cwd,
          mode,
          identity: CLI_IDENTITY,
        });
        result = gr.result;
      } catch (err) {
        // Gateway threw (e.g. approval denied, plan-mode reject) — report honestly
        const msg = err instanceof Error ? err.message : String(err);
        result = {
          status: "failed" as const,
          success: false,
          message: msg,
          data: { error: msg },
        };
      }
      const ms = Date.now() - t0;
      perf?.mark(`machine_cmd_end:${cmd.command}`);

      const res: MachineCommandResult = { command: cmd, result, ms, locus: "local", device: localDeviceLabel };
      results.push(res);

      // ─── Surface the result with locus ───────────────────────────
      // The conversation gets the CLIPPED form (long listings such as
      // systeminfo/tasklist must not flood the turn); the activity entry
      // keeps the complete stdout/stderr so Ctrl+O expands the real
      // diagnostic instead of a truncated one-liner.
      const formatted = formatMachineResult(res);
      const formattedFull = formatMachineResult(res, { inline: false });
      store.actions.appendAssistantDelta(
        streamMsgId,
        results.length > 1 ? `\n\n${formatted}` : formatted,
      );
      store.actions.addActivity({
        id: `act_${Date.now()}_mres_${Math.random().toString(36).slice(2, 6)}`,
        ts: Date.now(),
        type: result.success ? "info" : "error",
        tag: "MACHINE",
        semantic: result.success ? "success" : "failed",
        text: truncateActivity(formatted, 120),
        fullText: formattedFull,
      });
      if (!result.success) allOk = false;
    }

    // ─── Deterministic final message (no model synthesis) ───────────
    // The machine lane never calls the model. The output is pure
    // formatting of the real tool results, each tagged with its locus.
    // The streamed deltas already contain every result; finalizing with
    // the same canonical text guarantees the persisted turn is complete.
    const output = results.map((r) => formatMachineResult(r)).join("\n\n");
    store.actions.finalizeAssistantMessage(streamMsgId, {
      content: output,
      status: "complete",
      servedModel: "local-machine-lane",
      durationMs: Date.now() - laneStartedAt,
    });

    const elapsedTotal = ((Date.now() - laneStartedAt) / 1000).toFixed(1);
    if (allOk) {
      store.actions.addActivity({
        id: `act_${Date.now()}_machine_done`,
        ts: Date.now(),
        type: "agent.complete",
        tag: "MACHINE",
        text: `LOCAL · ${results.length} command(s) complete · ${elapsedTotal}s — no remote contact`,
        fullText: output,
      });
      settle("complete", { holoState: "COMPLETE", idleDelayMs: 1500 });
    } else {
      store.actions.addActivity({
        id: `act_${Date.now()}_machine_done`,
        ts: Date.now(),
        type: "agent.complete",
        tag: "MACHINE",
        text: `LOCAL · ${results.length} command(s) done · ${elapsedTotal}s — some failed (no remote contact)`,
        fullText: output,
      });
      settle("failed", { holoState: "FAILED", idleDelayMs: 2000 });
    }

    perf?.mark("finalize");
    perf?.end("machine");
  } catch (err) {
    // A throw mid-lane must still settle the shell — without this the
    // cockpit stayed RUNNING forever (holoState never left RUNNING).
    const errText = err instanceof Error ? err.message : String(err);
    // Never leave the streamed assistant message stuck in "streaming".
    store.actions.finalizeAssistantMessage(streamMsgId, {
      content: results.length > 0
        ? `${results.map((r) => formatMachineResult(r)).join("\n\n")}\n\nMachine lane error: ${errText}`
        : `Machine lane error: ${errText}`,
      status: "error",
      servedModel: "local-machine-lane",
      durationMs: Date.now() - laneStartedAt,
    });
    store.actions.addActivity({
      id: `act_${Date.now()}_machine_err`,
      ts: Date.now(),
      type: "error",
      tag: "MACHINE",
      text: `LOCAL · machine lane error: ${errText}`,
    });
    settle("failed", { holoState: "FAILED", idleDelayMs: 2000 });
    perf?.end("machine");
  } finally {
    // Turn-scoped backstop: settles only if this turn is still live and
    // no terminal branch ran — a superseded turn's finally must never
    // unlock the NEW turn's composer or stop its busy clock.
    settle("failed", { holoState: "FAILED", idleDelayMs: 2000 });
  }
}

/**
 * Run a CROSS-DEVICE plan — a read-only request that names a device
 * ("check my PC health", "inspect my Android workspace", "which model is
 * the PC running") answered BY that device.
 *
 * This is deliberately NOT the mission planner: a diagnostic needs no
 * project root, no model and no synthesis, and it must work from the phone
 * while the phone has no repository checked out.
 *
 * Truthfulness guarantees enforced here:
 *   - the plan's device is the ONLY device the commands run on;
 *   - an unreachable bridge produces an error naming that device, never a
 *     silent local rerun;
 *   - the closing line names the execution device and workspace;
 *   - a model-identity plan probes HTTP and states that no files were read.
 */
async function runDevicePlan(
  plan: DevicePlan,
  deps: {
    store: CockpitStore;
    userMessage: string;
    settle: (outcome: TurnOutcome, opts: SettleTurnOptions) => void;
  },
): Promise<void> {
  const { store, userMessage, settle } = deps;
  const started = Date.now();
  const registry = loadDeviceRegistry();
  const device = getRegisteredDevice(registry, plan.device);
  const tag = plan.device === "pc" ? "PC" : "PHONE";

  store.actions.addChatMessage({
    role: "user",
    content: userMessage,
    ts: Date.now(),
    status: "complete",
  });
  store.actions.setHoloState("RUNNING");
  store.actions.setIsProcessing(true);
  store.actions.startBusy();
  // Deterministic device lane: no model serves this turn.
  store.actions.setActiveModel("device-lane");
  store.actions.setActiveProvider("device");

  act(store, plan.summary, "info", "decision", tag);

  const msgId = store.actions.addChatMessage({
    role: "assistant",
    content: "",
    ts: Date.now(),
    status: "streaming",
    servedModel: "device-lane",
  });

  const finish = (content: string, ok: boolean): void => {
    store.actions.finalizeAssistantMessage(msgId, {
      content,
      status: ok ? "complete" : "error",
      servedModel: "device-lane",
      durationMs: Date.now() - started,
    });
    store.actions.addActivity({
      id: `act_${Date.now()}_device_done`,
      ts: Date.now(),
      type: ok ? "agent.complete" : "error",
      tag,
      semantic: ok ? "success" : "failed",
      text: `${tag} · ${device.label} — ${ok ? "complete" : "failed"} · ${((Date.now() - started) / 1000).toFixed(1)}s`,
      fullText: content,
    });
    settle(ok ? "complete" : "failed", { holoState: ok ? "COMPLETE" : "FAILED", idleDelayMs: 1500 });
  };

  try {
    // ─── Model identity: INFERENCE only ──────────────────────────
    if (plan.purpose === "model") {
      const inference = await probeInference(device);
      finish(`${formatModelAnswer(device, inference)}\n\n${formatExecutionFooter(device)}`, true);
      return;
    }

    // ─── Workspace requested but not registered ──────────────────
    if (plan.missingWorkspace) {
      finish(
        `${device.label} has no canonical workspace registered, so nothing was inspected.\n` +
        `Register it (LITT_${tag}_WORKSPACE or ~/.litt/devices.json) — nothing ran on this device or any other.`,
        false,
      );
      return;
    }

    if (plan.commands.length === 0) {
      finish(`${tag} · ${device.label} — no read-only command matched this request.`, false);
      return;
    }

    // ─── Reachability FIRST, so an offline device is one clear answer ──
    // Without this the turn paid a full command timeout per command and
    // the failure looked like the DIAGNOSTIC was broken instead of the
    // bridge. A failed probe never falls back to the local machine.
    if (device.transport.kind === "ssh") {
      const conn = await probeConnection(device);
      if (!conn.ok) {
        finish(
          `${device.label} is not reachable over the bridge — nothing was inspected.\n` +
          `bridge: ${device.transport.user}@${device.transport.host}:${device.transport.port}\n` +
          `reason: ${conn.detail}\n\n` +
          `This LiTT process did NOT run the commands on the phone instead.`,
          false,
        );
        return;
      }
    }

    const parts: string[] = [];
    let allOk = true;
    for (const cmd of plan.commands) {
      act(store, `${tag} · ${cmd.raw} — running on ${device.label}`, "info", "decision", tag);
      const res = await executeOnDevice(device, cmd);
      const formatted = formatDeviceResult(res);
      parts.push(formatted);
      store.actions.appendAssistantDelta(msgId, parts.length > 1 ? `\n\n${formatted}` : formatted);
      store.actions.addActivity({
        id: `act_${Date.now()}_dev_${Math.random().toString(36).slice(2, 6)}`,
        ts: Date.now(),
        type: res.success ? "info" : "error",
        tag,
        semantic: res.success ? "success" : "failed",
        text: truncateActivity(formatted, 120),
        fullText: formatDeviceResult(res, { inline: false }),
      });
      if (!res.success) allOk = false;
    }

    const footer =
      `\n\n${formatExecutionFooter(device)}\n` +
      `inference: not used (deterministic read-only lane) · every line above ran on ${device.label}`;
    finish(`${parts.join("\n\n")}${footer}`, allOk);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    finish(`${tag} · device lane error: ${detail}`, false);
  }
}

/**
 * Run a local-tool mission — deterministic tool execution with NO model
 * inference. Used when the user is signed out + LOCAL and the prompt can
 * be satisfied entirely with local tools (git status, typecheck, build,
 * project inspection) + an evidence-grounded summary.
 *
 * This path:
 *   - creates a real mission in the cockpit store + RuntimeStore
 *   - executes tools through the local gateway (same as READ lane)
 *   - populates toolProgress (observability blocks render)
 *   - produces a canonical mission projection (MissionProgressBlock renders)
 *   - formats a deterministic summary from actual tool results
 *   - sets terminal mission state (SummaryBlock renders)
 *
 * It does NOT:
 *   - call any model (no planning, no synthesis, no reasoning)
 *   - contact any remote server
 *   - fake any status — every line derives from real tool evidence
 */
/**
 * Run session.verify() bounded by the remaining mission budget.
 *
 * The agent loop's deadline covers model rounds and tool calls, but the
 * post-loop verification gate runs OUTSIDE it — a full check suite that
 * stalls would otherwise leave the mission in "verifying" forever
 * (observed: 14+ min, deadline long expired, no child processes).
 * On budget exhaustion or timeout this kills the shell's active checks
 * and returns an honest FAILED verification — never a pass.
 */
async function verifyWithinMissionBudget(
  session: RuntimeSession,
  missionDeadlineTs: number,
  missionBudgetMs: number,
): Promise<VerificationResult> {
  const remainingMs = missionDeadlineTs - Date.now();
  const exhausted = (message: string): VerificationResult => ({
    proven: false,
    status: "failed",
    checks: [],
    totalDurationMs: 0,
    message,
    runId: "verify_budget_exhausted",
    ranChecks: [],
    skippedChecks: [],
  });
  if (missionBudgetMs > 0 && remainingMs <= 0) {
    return exhausted(
      `Mission deadline exceeded — the ${missionBudgetMs}ms budget was consumed before verification could run.`,
    );
  }
  if (missionBudgetMs <= 0) {
    // Unbounded budget (explicit opt-out): preserve previous behavior.
    return session.verify();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      session.verify(),
      new Promise<VerificationResult>((resolve) => {
        timer = setTimeout(() => {
          // Kill any in-flight check processes, then resolve failed.
          void session.getShell().cancel().catch(() => {});
          resolve(exhausted(
            `Verification did not complete within the mission deadline (${missionBudgetMs}ms total). The mission FAILED — a timeout is never a pass.`,
          ));
        }, remainingMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runLocalToolMission(
  input: string,
  match: import("../lib/local-tool-mission.js").LocalToolMissionMatch,
  session: RuntimeSession,
  store: CockpitStore,
  projectRoot: string,
  perf: PerfTrace | null,
  settle: (outcome: TurnOutcome, opts: SettleTurnOptions) => void,
  isLive: () => boolean,
): Promise<void> {
  perf?.mark("local_tool_mission_start");

  // ─── Mission lifecycle: start ─────────────────────────────────────
  store.actions.startMission(input);
  store.actions.startBusy();
  store.actions.startToolProgressMission();
  store.actions.setHoloState("UNDERSTANDING");
  store.actions.addChatMessage({
    role: "user",
    content: input,
    ts: Date.now(),
    status: "complete",
  });
  act(store, "Understanding request", "agent.request", "working", "THINK");
  // Mark as read-only so the SummaryBlock says "inspection verified"
  // (not "verification passed. typecheck clean.") — avoiding redundancy
  // with the deterministic summary in the chat message.
  store.actions.setMissionReadOnly(true);
  perf?.mark("mission_initialized");

  // ─── Create a REAL Mission in the canonical RuntimeStore ──────────
  const agentStore = session.getStore();
  await agentStore.createMission({
    goal: input,
    mode: session.getMode(),
    projectRoot,
    sessionId: null,
    workspaceId: null,
    metadata: { source: "local-tool-mission", branch: store.state.branch },
  });
  perf?.mark("mission_created");

  // Add steps to the canonical mission (for the MissionProgressBlock).
  // Capture each step ID so we can advance + complete them.
  const stepIds: string[] = [];
  for (const call of match.calls) {
    const step = await agentStore.addMissionStep({
      title: call.stepTitle,
      description: call.label,
      allowedActionScope: ["act"],
    });
    if (step) stepIds.push(step.id);
  }

  store.actions.setHoloState("RUNNING");
  store.actions.addActivity({
    id: `act_${Date.now()}_local_mission`,
    ts: Date.now(),
    type: "info",
    tag: "MISSION",
    text: `Local-tool mission: ${match.summary}`,
  });

  // ─── Execute tools through the local gateway ──────────────────────
  const gateway = session.getGateway();
  const cwd = session.getCwd();
  const mode = session.getMode();
  const results: LocalToolResult[] = [];
  let allOk = true;

  try {
    for (let i = 0; i < match.calls.length; i++) {
      const call = match.calls[i];
      const stepId = stepIds[i];
      const toolCallId = `ltc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

      // Advance the canonical mission step to "working".
      if (stepId) await agentStore.setCurrentStep(stepId);

      // ─── Tool progress (deduplicated via toolCallId) ──────────────
      // We manually start/complete tool progress with a friendly label
      // (e.g. "Typecheck") BEFORE gateway.execute(). The gateway emits
      // lifecycle events (tool_call/tool_result for project.run, or
      // litt_event/gateway_execute for other tools) that the
      // SessionEventBridge → EventBridge also maps to startToolProgress/
      // completeToolProgress. We pass the SAME toolCallId to gateway.execute
      // so the ToolProgressStore's idempotent startTool/completeTool
      // deduplicates: our manual call wins (fired first), the event
      // bridge's call is a no-op (entry already exists / already terminal).
      //
      // Without passing the toolCallId, the gateway generates a different
      // ID, creating a DUPLICATE ToolProgressEntry — the "two typecheck
      // blocks for one execution" bug.
      store.actions.startToolProgress(toolCallId, call.toolId, call.label);
      perf?.mark(`tool_start:${call.toolId}`);

      const t0 = Date.now();
      let result;
      try {
        const gr = await gateway.execute({
          toolId: call.toolId,
          inputs: call.args,
          cwd,
          mode,
          identity: CLI_IDENTITY,
          toolCallId,
        });
        result = gr.result;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        result = {
          status: "failed" as const,
          success: false,
          message: msg,
          data: { error: msg },
        };
      }
      const ms = Date.now() - t0;

      // Complete tool progress (idempotent — event bridge's call is a no-op).
      store.actions.completeToolProgress(toolCallId, result.success, result.message, ms);
      perf?.mark(`tool_end:${call.toolId}`);

      // Mark the canonical mission step as passed/failed.
      if (stepId) {
        await agentStore.updateMissionStepStatus(stepId, result.success ? "passed" : "failed");
      }

      // Track tools used in cockpit mission state.
      store.actions.addMissionTool(call.toolId);
      if (call.toolId === "project.run") {
        const cmd = (call.args as { command?: string }).command ?? "unknown";
        store.actions.addMissionCommand(cmd);
      }

      results.push({
        toolId: call.toolId,
        label: call.label,
        stepTitle: call.stepTitle,
        success: result.success,
        message: result.message,
        data: result.data,
        durationMs: ms,
      });

      act(
        store,
        `LOCAL · ${call.label}: ${result.success ? "passed" : "failed"}`,
        result.success ? "info" : "error",
        result.success ? "success" : "failed",
        "MISSION",
      );

      if (!result.success) allOk = false;
    }

    // ─── Deterministic summary from actual tool evidence ────────────
    store.actions.setHoloState("VERIFYING");
    const summary = formatLocalToolSummary(input, results);
    perf?.mark("summary_formatted");

    store.actions.addChatMessage({
      role: "assistant",
      content: summary,
      ts: Date.now(),
      status: "complete",
      servedModel: "local-tool-mission",
    });

    // ─── Update cockpit mission evidence from real tool results ────
    const typecheckResult = results.find((r) => r.toolId === "project.run" && /typecheck/i.test(r.label));
    if (typecheckResult) store.actions.setMissionTypecheck(typecheckResult.success);
    const buildResult = results.find((r) => r.toolId === "project.run" && /build/i.test(r.label));
    if (buildResult) store.actions.setMissionBuild(buildResult.success);

    // ─── Terminal mission state ─────────────────────────────────────
    // Turn-scoped: a superseded turn must not write the shared
    // RuntimeStore mission or cockpit mission state — they may already
    // belong to the newer turn. Transcript/activity entries above stay
    // (honest record); settle() self-guards on liveness.
    const live = isLive();
    const firstFailure = allOk ? null : results.find((r) => !r.success);
    const localFailureReason = firstFailure
      ? `${firstFailure.label}: failed — ${firstFailure.message.slice(0, 200)}`
      : "Some tools failed";
    if (allOk) {
      if (live) await agentStore.completeMission("Local-tool mission complete — all tools passed");
      if (live) {
        store.actions.updateMissionState("COMPLETE");
        store.actions.setMissionRuntimeProven(true);
        store.actions.completeToolProgressMission();
      }
      store.actions.addActivity({
        id: `act_${Date.now()}_local_mission_done`,
        ts: Date.now(),
        type: "agent.complete",
        tag: "MISSION",
        text: `Local-tool mission complete — ${match.summary}`,
      });
      settle("complete", { holoState: "COMPLETE", idleDelayMs: 1500 });
    } else {
      if (live) await agentStore.failMission("Local-tool mission failed — some tools failed");
      if (live) {
        store.actions.updateMissionState("FAILED", localFailureReason);
        store.actions.setMissionRuntimeProven(false);
        store.actions.failToolProgressMission();
      }
      store.actions.addActivity({
        id: `act_${Date.now()}_local_mission_done`,
        ts: Date.now(),
        type: "agent.complete",
        tag: "MISSION",
        text: `Local-tool mission done — some tools failed`,
      });
      settle("failed", { holoState: "FAILED", idleDelayMs: 2000 });
    }

    perf?.mark("finalize");
    perf?.end("local");
  } catch (err) {
    const errText = err instanceof Error ? err.message : String(err);
    perf?.mark("finalize");
    store.actions.addChatMessage({
      role: "assistant",
      content: `Local-tool mission failed: ${errText}`,
      ts: Date.now(),
      status: "complete",
      servedModel: "local-tool-mission",
    });
    const live = isLive();
    if (live) {
      await agentStore.failMission(`Local-tool mission error: ${errText}`);
      store.actions.updateMissionState("FAILED", errText);
      store.actions.setMissionRuntimeProven(false);
      store.actions.failToolProgressMission();
    }
    store.actions.addActivity({
      id: `act_${Date.now()}_local_mission_err`,
      ts: Date.now(),
      type: "error",
      tag: "MISSION",
      text: `Local-tool mission error: ${errText}`,
    });
    settle("failed", { holoState: "FAILED", idleDelayMs: 2000 });
    perf?.end("local");
  } finally {
    // Turn-scoped backstop — see runMachineLane.
    settle("failed", { holoState: "FAILED", idleDelayMs: 2000 });
  }
}

/** Open a file in the user's editor (UI action only — never agent execution). */
function openInEditor(absPath: string): void {
  try {
    const child = spawn("code", [absPath], { detached: true, stdio: "ignore", shell: true, windowsHide: true });
    child.unref();
  } catch {
    try {
      const child = spawn("cmd", ["/c", "start", "", absPath], { detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
    } catch {
      // No editor available — ignore.
    }
  }
}

const SLASH_MAP: Record<string, { toolId: string; args: (input: string[]) => { command: string; args: string[] } }> = {
  "/build": { toolId: "project.build", args: () => ({ command: "pnpm", args: ["build"] }) },
  "/check": { toolId: "project.check", args: () => ({ command: "npx", args: ["tsc", "--noEmit"] }) },
  "/test": { toolId: "project.test", args: () => ({ command: "pnpm", args: ["test"] }) },
  "/status": { toolId: "project.status", args: () => ({ command: "git", args: ["status"] }) },
  "/run": { toolId: "project.run", args: (input) => ({ command: input[0] ?? "", args: input.slice(1) }) },
};

// classifyIntent is imported from ../lib/intent.js (extracted for testability)
// Raw tool-call protocol is suppressed by createToolCallStreamFilter()
// (lib/tool-call-stream.js) — a stateful fence-aware filter that works
// across stream deltas, unlike a per-delta prefix check.

/**
 * Refresh the git branch from the same cwd the tools use.
 * Delegates to lib/project-state.ts — the single canonical branch helper.
 * The controller never calls child_process directly (spec §4/§58).
 */
function refreshBranch(cwd: string, previousBranch: string, setBranch: (b: string) => void): string {
  return applyBranchRefresh(cwd, setBranch, previousBranch);
}

/**
 * Truncate text for activity feed conciseness.
 */
/**
 * Make a model transition visible in-session (§1 of the stabilization
 * brief). A configured selection is not the served model when the runtime
 * reroutes — context budget, availability, or a mid-run escalation. The
 * footer already shows the SERVED tag; this activity says the two differ,
 * names both, and gives the reason class. Announced once per distinct pair
 * so a long session does not fill the feed with the same line.
 */
let lastServedModelKey: string | null = null;
function noteServedModel(
  addActivity: (entry: {
    id: string; ts: number; type: "info"; tag: string; text: string;
  }) => void,
  requested: string | null | undefined,
  served: string | null | undefined,
): void {
  if (!served) return;
  const norm = (m: string): string => m.replace(/^[a-z-]+:/i, "").toLowerCase().trim();
  const req = requested ? norm(requested) : "";
  const srv = norm(served);
  if (!req || !srv || req === srv || req === "auto") return;
  const key = `${req}->${srv}`;
  if (lastServedModelKey === key) return;
  lastServedModelKey = key;
  addActivity({
    id: `act_${Date.now()}_reroute`,
    ts: Date.now(),
    type: "info",
    tag: "MODEL",
    text:
      `Model rerouted: requested ${requested}, served ${served} — ` +
      `the runtime served a different model for this request ` +
      `(context budget, availability, or escalation).`,
  });
}

function truncateActivity(text: string, max = 80): string {
  const single = text.replace(/\n/g, " ").replace(/\s+/g, " ").trim();
  if (single.length <= max) return single;
  return single.slice(0, max - 1) + "…";
}

/**
 * /verify — run the VerificationGate (the runtime truth boundary).
 * COMPLETE = runtime proved it passed, not the model claiming done.
 * Runs typecheck/test/build (auto-detected from package.json) and
 * reports whether the project is honestly proven.
 */
async function runVerify(
  session: RuntimeSession,
  store: CockpitStore,
  settle: (outcome: TurnOutcome, opts: SettleTurnOptions) => void,
): Promise<void> {
  store.actions.setHoloState("VERIFYING");
  store.actions.addActivity({
    id: `act_${Date.now()}`,
    ts: Date.now(),
    type: "info",
    text: "Running verification gate — runtime truth, not model claims.",
  });

  try {
    const result = await session.verify();
    for (const check of result.checks) {
      const label = check.id.charAt(0).toUpperCase() + check.id.slice(1);
      store.actions.addActivity({
        id: `act_${Date.now()}_${check.id}`,
        ts: Date.now(),
        type: check.status === "success" ? "info" : check.status === "skipped" ? "info" : "error",
        text: `${label}: ${check.status.toUpperCase()} — ${check.message}`,
      });
    }
    store.actions.addActivity({
      id: `act_${Date.now()}_summary`,
      ts: Date.now(),
      type: result.proven ? "info" : "error",
      text: result.message,
    });

    settle(result.proven ? "complete" : "failed", {
      holoState: result.proven ? "COMPLETE" : "FAILED",
      idleDelayMs: result.proven ? 1500 : 2500,
    });
  } catch (err) {
    store.actions.addActivity({
      id: `act_${Date.now()}`,
      ts: Date.now(),
      type: "error",
      text: `Verification error: ${err instanceof Error ? err.message : String(err)}`,
    });
    settle("failed", { holoState: "FAILED", idleDelayMs: 2000 });
  }
}

export interface CockpitControllerOptions {
  session: RuntimeSession;
  store: CockpitStore;
  approvalBridge: ApprovalBridge;
  /** Local runtime event bridge — used to capture terminal/error logs
   *  for @terminal:last / @error:last mentions. */
  sessionBridge: SessionEventBridge;
  onExit?: () => void;
  /** Canonical project name (from the same detectProject() call as branch) */
  projectName?: string;
  /** Canonical git branch (from the same detectProject() call as the header) */
  branch?: string;
  /**
   * Canonical ModelRuntime — the SINGLE shared instance for the whole app.
   * Owned by CockpitApp and shared with Model Center, Model Picker, and the
   * header. The controller must NOT create its own.
   */
  modelRuntime: ModelRuntime;
  /**
   * The RuntimeClient (Socket.IO connection to terminal-server), or null
   * if it failed to connect. REQUIRED for executionTarget "remote" — the
   * controller never falls back to a local provider when this is null;
   * it surfaces an explicit remote-unavailable error instead (see
   * resolveModelProvider below).
   */
  client: RuntimeClient | null;
  /**
   * Whether the user is authenticated (signed in via Clerk). When false
   * AND executionTarget is "local" (LITT_LOCAL_MODE=1), the cockpit is
   * in signed-out local-only mode: local tools work, but model/remote
   * paths are capability-blocked before any provider call.
   */
  signedIn?: boolean;
}

export function useCockpitController({ session, store, approvalBridge, sessionBridge, onExit, projectName, branch, modelRuntime, client, signedIn }: CockpitControllerOptions) {
  // Telemetry store is controller-local (not model truth).
  // useState lazy initializer keeps a single stable instance for the
  // hook's lifetime without touching refs during render.
  const [telemetryStore] = useState(() => new TelemetryStore());

  // The currently in-flight RemoteModelProvider (if any) — set right
  // after resolveModelProvider() returns one, cleared when the turn
  // ends. Lets Escape (app.tsx) cancel the remote model stream, not
  // just the local tool executor (session.cancel()).
  const currentRemoteModelRef = useRef<RemoteModelProvider | null>(null);
  // In-flight LOCAL model run (Ollama/LM Studio). runAgentLoop accepts
  // an abortSignal; Esc aborts this so a streaming local request
  // actually stops instead of generating unheard behind an IDLE UI
  // (and blocking the next turn on a busy daemon).
  const currentLocalAbortRef = useRef<AbortController | null>(null);
  // Set when Esc/watchdog requests a cancel. The lanes check this when
  // they create the turn's AbortController — without it, an Esc landing
  // between submit-accept and controller registration aborts NOTHING
  // (the ref is still null), the UI resets, and the turn keeps running
  // invisibly (~48s observed live: cancelled mission continued to COMPLETE).
  const cancelRequestedRef = useRef(false);
  // ─── Turn identity ──────────────────────────────────────────────
  // Every accepted submission mints one TurnToken; activeTurnRef
  // always names the turn that currently owns the shell. Lanes settle
  // through settleTurnFor() which applies the terminal transition ONLY
  // for the live, unsettled token — a superseded turn's late callbacks
  // (aborted loop resolving after Esc + resubmit) cannot modify the
  // completed/cancelled turn or the new one.
  const turnSeqRef = useRef(0);
  const activeTurnRef = useRef<TurnToken | null>(null);
  const cancelRemoteModel = useCallback(() => {
    cancelRequestedRef.current = true;
    currentRemoteModelRef.current?.cancel();
  }, []);

  // Per-turn abort — Esc/Ctrl+C reaches inside runAgentLoop, not just
  // the shell executor. Without this a local-model loop kept running
  // after cancel and later finalized the mission complete/failed.
  const activeRunAbortRef = useRef<AbortController | null>(null);
  const cancelActiveRun = useCallback(() => {
    activeRunAbortRef.current?.abort();
  }, []);
  const beginAbort = useCallback((): AbortSignal => {
    activeRunAbortRef.current?.abort();
    const ctrl = new AbortController();
    activeRunAbortRef.current = ctrl;
    return ctrl.signal;
  }, []);

  // ─── @mention context logs ──────────────────────────────────────
  // Captured from the runtime event stream so @terminal:last and
  // @error:last resolve to real observed output. Bounded.
  const terminalLog = useRef<string[]>([]);
  const errorLog = useRef<string[]>([]);

  // /ship verification gate — the runtime's own truth boundary. The
  // last gate result is recorded here (by runShipVerify) so
  // runShipCommit() can refuse on defense-in-depth even if the UI is
  // bypassed: a commit is only allowed after a PROVEN verification.
  const shipVerificationRef = useRef<VerificationResult | null>(null);

  // Capture terminal stdout/stderr + error events for @mentions.
  useEffect(() => {
    return sessionBridge.subscribe((event) => {
      if (event.type === "tool.stdout" || event.type === "tool.stderr") {
        const chunk = String(event.data?.chunk ?? "");
        if (chunk.trim()) {
          terminalLog.current = [...terminalLog.current.slice(-30), chunk.trim().slice(0, 400)];
        }
      } else if (event.type === "tool.failed"
        || event.type === "mission.failed"
        || (event.type === "run.completed" && (event.data?.status as string) === "failed")) {
        const msg = String(event.data?.error ?? event.data?.message ?? event.data?.failureReason ?? "").trim();
        if (msg) {
          errorLog.current = [...errorLog.current.slice(-10), msg.slice(0, 800)];
        }
      }
    });
  }, [sessionBridge]);

  // ─── Session persistence (/resume) ──────────────────────────────
  /** Persist the current shell session (transcript + context). */
  const lastPersistWarnRef = useRef(0);
  const conversationId = useRef<string | null>(null);
  const persistSession = useCallback((opts: { incremental?: boolean } = {}) => {
    // Live transcript from the pure store — store.state.chatTranscript is a
    // render-time snapshot that misses messages appended this turn (this
    // closure's defining render predates them), which silently skipped the
    // save. getChatTranscript() is the canonical accessor for async paths.
    const messages = store.actions.getChatTranscript();
    if (messages.length === 0) return;
    const firstUser = messages.find((m) => m.role === "user");
    try {
      const payload: Parameters<typeof saveSession>[0] = {
      id: conversationId.current ??= newSessionId(),
      project: store.state.project || projectName || "unnamed",
      cwd: session.getCwd(),
      branch: store.state.branch,
      mode: session.getMode() === "plan" ? "plan" : "act",
      routingMode: store.state.routingMode,
      selectedModel: store.state.selectedModel,
      summary: summarize(firstUser?.content ?? "untitled"),
      messages: messages.map((m) => ({
        role: m.role,
        content: m.content,
        status: m.status,
        ts: m.ts,
      })),
      };
      // The streaming path must never busy-wait on another process's lock
      // (that froze the timer and composer for up to 2s). An incremental
      // snapshot is disposable; the final save retries under the full lock.
      if (opts.incremental) {
        saveSessionIfFree(payload);
        return;
      }
      saveSession(payload);
      if (consumeUnlockedWrite() && Date.now() - lastPersistWarnRef.current > 60_000) {
        lastPersistWarnRef.current = Date.now();
        act(store, "Session save ran without the cross-process lock (contention >2s) — a concurrent save may be lost.", "system", "warning");
      }
    } catch (err) {
      if (Date.now() - lastPersistWarnRef.current > 60_000) {
        lastPersistWarnRef.current = Date.now();
        store.actions.addActivity({
          id: `act_${Date.now()}_save`,
          ts: Date.now(),
          ...sessionPersistenceFailure(err),
        });
      }
    }
  }, [store, session, projectName]);

  // ─── Incremental persistence ─────────────────────────────────────
  // A forced kill (closed terminal, SIGTERM, task-killed process) never
  // runs any cleanup code — on Windows this is not a hypothetical: a
  // real child process sending itself SIGTERM/SIGHUP is terminated
  // immediately with no handler invoked at all (confirmed empirically;
  // Windows has no POSIX signal delivery). The only way conversation
  // history survives that is for it to already be on disk before the
  // kill, not written in response to it. This throttled effect persists
  // the transcript as it changes — new user messages, streaming deltas,
  // and finalized assistant replies — independent of any exit path.
  // Repeated writes target the same conversation ID, including after /resume.
  const PERSIST_THROTTLE_MS = Number(process.env.LITT_PERSIST_THROTTLE_MS ?? "") || 1000;
  const lastIncrementalPersistRef = useRef(0);
  useEffect(() => {
    if (store.state.chatTranscript.length === 0) return;
    const elapsed = Date.now() - lastIncrementalPersistRef.current;
    if (elapsed >= PERSIST_THROTTLE_MS) {
      lastIncrementalPersistRef.current = Date.now();
      persistSession({ incremental: true });
      return;
    }
    const timer = setTimeout(() => {
      lastIncrementalPersistRef.current = Date.now();
      persistSession({ incremental: true });
    }, PERSIST_THROTTLE_MS - elapsed);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store.state.chatTranscript, persistSession]);

  // Trigger background discovery on mount — populates model availability
  // from real OpenRouter /models endpoint. Non-blocking. The shared
  // ModelRuntime is owned by CockpitApp; we only kick off discovery here.
  useEffect(() => {
    modelRuntime.refreshAsync();
  }, [modelRuntime]);

  /**
   * Make the SELECTED model agree with the lane that will actually serve.
   *
   * The persisted selection in ~/.litt/model-prefs.json is a cloud model
   * for most operators. In LOCAL mode that selection is not merely
   * cosmetic — brainLabel() renders it as the footer's model badge, so
   * the cockpit read "MiniMax M3 (Free)" while the only lane it could
   * use was a local Ollama daemon. Reconciling the selection is what
   * makes the badge, the Model Center, and the actual route one answer
   * instead of three.
   *
   * Returns the resolved local model tag, or null when the local lane
   * is not the required one (or cannot serve).
   */
  const reconcileLocalModel = useCallback(async (
    opts: { force?: boolean; quiet?: boolean } = {},
  ): Promise<string | null> => {
    if (resolveRoutePolicy(store, signedIn).kind !== "local-required") return null;
    const selectionIssue = store.state.selectedModel
      ? modelSelectionResolutionIssue({
          routingMode: store.state.routingMode,
          selectedModel: store.state.selectedModel,
          source: store.state.modelDefaultSource,
          sourceDetail: "cockpit state",
        }, "local")
      : null;
    if (selectionIssue) {
      if (!opts.quiet) {
        act(store, selectionIssue, "error", "decision", "MODEL");
        store.actions.setOverlay("model-picker");
      }
      return null;
    }
    if (opts.force) resetLocalLaneCache();
    const lane = await probeLocalLane();
    const outcome = resolveLocalModel(lane, requestedLocalModel(store.state.selectedModel));
    if (!outcome.ok) {
      // Background retries stay quiet: each error activity is a state
      // update, and a retry loop that repaints on every miss is the idle
      // render storm this effect was already fixed for.
      if (!opts.quiet) act(store, outcome.error, "error", undefined, "LOCAL");
      return null;
    }
    const { resolution } = outcome;
    modelRuntime.registerLocalModel(resolution);
    // Warm the resolved model in the background — keeps it resident so the
    // first real request skips the ~30s cold load. Fire-and-forget.
    void warmLocalModel(lane.endpoint, resolution.tag);
    // Ephemeral only — auto-resolution must NOT write model-prefs.json.
    // A persisted REMOTE (cloud) selection stays on disk so /remote can
    // restore it later; the in-memory pick keeps the badge honest and
    // FIXED so cliModeToRouteOptions honours it — in "auto" mode the
    // selected id is ignored entirely and the badge would drift back.
    if (store.state.selectedModel !== resolution.canonicalId) {
      store.actions.applyAutoSelectedModel(resolution.canonicalId);
    }
    if (store.state.routingMode !== "fixed") store.actions.applyAutoRoutingMode("fixed");
    store.actions.setActiveModel(resolution.tag);
    store.actions.setActiveProvider("ollama");
    return resolution.tag;
  }, [store, signedIn, modelRuntime]);

  // Reconcile at startup so the footer is truthful BEFORE the first
  // message, not only after a run has confirmed a served model.
  //
  // This must NOT key on reconcileLocalModel's identity: it closes over
  // `store`, which useCockpitStore() rebuilds every render. When the
  // requested model is not installed, reconcile logs an error activity
  // (a state update), the re-render mints a new callback, the effect
  // re-fires, and the cockpit repaints ~25x/s forever while idle.
  // Re-run only when an input of the decision actually changes.
  const reconcileRef = useRef(reconcileLocalModel);
  useEffect(() => {
    reconcileRef.current = reconcileLocalModel;
  });
  useEffect(() => {
    void reconcileRef.current();
  }, [
    store.state.executionTarget,
    store.state.localOnly,
    store.state.selectedModel,
    signedIn,
    modelRuntime,
  ]);

  // Ollama may come up AFTER LiTT starts (daemon launched late, phone
  // hopped networks). While the local lane is required but has no served
  // model, re-probe quietly with backoff (10s -> 60s, max 8 tries) and
  // announce once on success. Bounded on purpose: no infinite retries,
  // and a miss writes nothing to the screen. `/refresh` re-arms it.
  const [lanePollEpoch, setLanePollEpoch] = useState(0);
  const lanePollRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    const tick = async () => {
      if (cancelled || lanePollRef.current) return;
      lanePollRef.current = true;
      let tag: string | null = null;
      try {
        if (resolveRoutePolicy(store, signedIn).kind !== "local-required") return;
        if (store.state.activeModel) return; // already served; nothing to refresh
        tag = await reconcileRef.current({ force: true, quiet: true });
      } finally {
        lanePollRef.current = false;
      }
      if (cancelled) return;
      if (tag) {
        act(store, `Ollama is available - using ${tag}`, "info", undefined, "LOCAL");
        return;
      }
      attempt += 1;
      if (attempt >= 8) return;
      timer = setTimeout(tick, Math.min(10_000 * 2 ** (attempt - 1), 60_000));
    };
    timer = setTimeout(tick, 10_000);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store.state.executionTarget, store.state.localOnly, signedIn, lanePollEpoch]);

  // Subscribe to approval bridge — when the gateway requests approval,
  // the bridge sets a pending approval and notifies us. Any open overlay
  // closes so the ApprovalUX can take the screen (approvals are never
  // hidden behind an overlay).
  useEffect(() => {
    return approvalBridge.subscribe((pending) => {
      if (pending) {
        store.actions.setApprovalPrompt({
          runId: pending.runId,
          toolCallId: pending.toolCallId,
          toolId: pending.toolId,
          action: pending.action,
          risk: pending.risk,
          scope: pending.scope,
          since: pending.createdAt,
          depth: pending.depth,
          preview: pending.preview,
          readOnly: pending.readOnly,
        });
        store.actions.setHoloState("APPROVAL");
        store.actions.setOverlay("none");
      } else {
        // Queue drained without a UI decision reaching handleApproval
        // (bridge.cancel(), or any resolve path that bypassed the prompt).
        // Never leave a dead approval prompt owning the keyboard.
        store.actions.clearApproval();
        if (store.state.holoState === "APPROVAL") {
          store.actions.setHoloState(store.state.isProcessing ? "RUNNING" : "IDLE");
        }
      }
    });
  }, [approvalBridge, store]);

  // ─── Mode toggle (Tab) — live Plan/Act switch ───────────────────
  // PLAN is enforced at the ExecutionGateway: mutations are DENIED,
  // never silently allowed. We only flip the session + store flag.
  const toggleMode = useCallback(() => {
    const next = store.state.mode === "act" ? "plan" : "act";
    store.actions.setMode(next);
    session.setMode(next);
    act(
      store,
      `Mode: ${next.toUpperCase()}${next === "plan" ? " — read-only, mutations blocked" : " — full execution"}`,
      "mode",
      "decision",
      "MODE",
    );
    persistSession();
  }, [store, session, persistSession]);

  // ─── Overlay handlers ───────────────────────────────────────────
  const openPalette = useCallback((query: string) => {
    store.actions.setOverlay("command-palette");
    store.actions.setOverlayQuery(query);
  }, [store]);

  const openFailureView = useCallback(() => {
    // The persisted failure record is the authority — it covers chat,
    // provider, tool, mission, timeout, and cancellation failures, not
    // just turns that produced a MissionState.
    if (store.state.lastFailure) {
      store.actions.setOverlay("failure-view");
      return;
    }
    const mission = store.state.missionState ?? store.state.lastCompletedMission;
    const terminal = mission?.state;
    if (terminal === "FAILED" || terminal === "CANCELLED" || terminal === "TIMEOUT") {
      store.actions.setOverlay("failure-view");
    }
  }, [store]);

  const openContext = useCallback((query: string) => {
    store.actions.setOverlay("context-picker");
    store.actions.setOverlayQuery(query);
  }, [store]);

  /** Append a @token selected from the context picker to the draft. */
  const attachToken = useCallback((token: string) => {
    const current = store.state.composerValue;
    // Strip any partial @... already being typed, then append the token.
    const base = current.replace(/@[\w./\\:@-]*$/, "").trimEnd();
    store.actions.setComposerValue(`${base ? `${base} ` : ""}${token} `);
    store.actions.setOverlay("none");
    store.actions.setOverlayQuery("");
  }, [store]);

  // ─── /diff handlers ─────────────────────────────────────────────
  const [diffRefreshKey, setDiffRefreshKey] = useState(0);
  const openDiffViewer = useCallback(() => {
    setDiffRefreshKey((k) => k + 1);
    store.actions.setOverlay("diff-viewer");
  }, [store]);

  /** Revert a file (git checkout -- <path>) through the canonical gateway. */
  const revertFile = useCallback(async (path: string) => {
    const gateway = session.getGateway();
    try {
      const result = await gateway.execute({
        toolId: "project.run",
        inputs: { command: "git", args: ["checkout", "--", path] },
        cwd: session.getCwd(),
        mode: session.getMode(),
        identity: CLI_IDENTITY,
      });
      act(
        store,
        result.result.success ? `Reverted ${path}` : `Revert failed: ${result.result.message}`,
        result.result.success ? "info" : "error",
        result.result.success ? "success" : "failed",
        "DIFF",
      );
      const gs = getGitState(session.getCwd());
      store.actions.setWorkspace({ gitModified: gs.changed, gitUntracked: gs.untracked });
      setDiffRefreshKey((k) => k + 1);
      persistSession();
    } catch (err) {
      act(store, `Revert error: ${err instanceof Error ? err.message : String(err)}`, "error", "failed", "DIFF");
    }
  }, [session, store, persistSession]);

  const openFileInEditor = useCallback((path: string) => {
    openInEditor(join(session.getCwd(), path));
    act(store, `Opened ${path}`, "info", "decision", "OPEN");
  }, [session, store]);

  const acceptDiff = useCallback(() => {
    act(store, "Diff reviewed and accepted", "info", "success", "DIFF");
    store.actions.setOverlay("none");
  }, [store]);

  // ─── /workspace ─────────────────────────────────────────────────
  const switchWorkspace = useCallback((entry: WorkspaceEntry) => {
    session.setCwd(entry.root);
    const gs = getGitState(entry.root);
    store.actions.setWorkspace({
      project: entry.name,
      cwd: entry.root,
      branch: gs.branch ?? "unknown",
      gitModified: gs.changed,
      gitUntracked: gs.untracked,
    });
    store.actions.setOverlay("none");
    act(store, `Workspace → ${entry.name}`, "info", "decision", "WS");
    persistSession();
  }, [session, store, persistSession]);

  // ─── /resume + /new ─────────────────────────────────────────────
  const restoreSession = useCallback((snapshot: SessionSnapshot) => {
    if (conversationId.current && conversationId.current !== snapshot.id) persistSession();
    conversationId.current = snapshot.id;
    // Transcript — restore the saved conversation exactly once.
    // markInterrupted() turns any message still "streaming" (the
    // process ended before it was finalized) into an explicit error
    // note — otherwise it would silently restore as a normal completed
    // turn that the user never actually saw finish.
    store.actions.clearChatTranscript();
    for (const m of markInterrupted(snapshot.messages)) {
      if (m.role !== "user" && m.role !== "assistant") continue;
      store.actions.addChatMessage({
        role: m.role,
        content: m.content,
        ts: m.ts,
        status: m.status === "error" ? "error" : "complete",
      });
    }
    // Mode + model route.
    if (snapshot.mode === "plan" || snapshot.mode === "act") {
      store.actions.setMode(snapshot.mode);
      session.setMode(snapshot.mode);
    }
    if (snapshot.routingMode) store.actions.updateRoutingMode(snapshot.routingMode as RoutingMode);
    if (snapshot.selectedModel) store.actions.updateSelectedModel(snapshot.selectedModel);
    // Workspace (when the dir still exists).
    try {
      if (existsSync(snapshot.cwd)) {
        session.setCwd(snapshot.cwd);
        const gs = getGitState(snapshot.cwd);
        store.actions.setWorkspace({
          project: snapshot.project,
          cwd: snapshot.cwd,
          branch: gs.branch ?? snapshot.branch,
          gitModified: gs.changed,
          gitUntracked: gs.untracked,
        });
      }
    } catch {
      // Rest of the session restores even if the workspace is gone.
    }
    store.actions.setOverlay("none");
    store.actions.setComposerValue("");
    act(store, `Session restored: ${snapshot.summary}`, "info", "decision", "RESUME");
  }, [session, store, persistSession]);

  const newSession = useCallback(() => {
    persistSession();
    conversationId.current = null;
    store.actions.clearChatTranscript();
    store.actions.clearMission();
    store.actions.clearToolProgress();
    store.actions.setHoloState("IDLE");
    store.actions.setIsProcessing(false);
    store.actions.setOverlay("none");
    store.actions.setComposerValue("");
    act(store, "New session", "info", "decision", "NEW");
  }, [store, persistSession]);

  /**
   * /clear and Ctrl+L — clear the VISIBLE conversation and transient
   * execution state, then rotate the conversation id so the next save
   * writes a NEW session record. The pre-clear transcript stays on disk
   * untouched and remains resumable via /resume (owner acceptance
   * 2026-12-04). Active operations are unreachable here — submit() and
   * the app shortcut layer both reject/ignore clears while processing.
   */
  const clearConversation = useCallback(() => {
    persistSession();
    conversationId.current = null;
    store.actions.setHoloState("IDLE");
    store.actions.clearMission();
    store.actions.clearChatTranscript();
    store.actions.clearToolProgress();
    store.actions.stopBusy();
  }, [store, persistSession]);

  // ─── /ship ──────────────────────────────────────────────────────
  const runShipVerify = useCallback(async (): Promise<VerificationResult> => {
    const result = await session.verify();
    // Record the gate outcome — the commit gate below reads this ref.
    shipVerificationRef.current = result;
    return result;
  }, [session]);

  /** Commit (optionally push) through the canonical gateway. */
  const runShipCommit = useCallback(async (message: string, push: boolean): Promise<{ ok: boolean; message: string }> => {
    // Runtime gate (defense-in-depth): a commit is ONLY allowed after a
    // verification that PROVEN the work. Missing or failed verification
    // is rejected here regardless of how this function is called — the
    // UI gate in ShipFlow is a first layer, this is the second.
    if (!isShipCommitAllowed(shipVerificationRef.current)) {
      act(store, "Ship blocked: verification gate has not proven the work.", "error", "failed", "SHIP");
      return { ok: false, message: "Verification gate not proven — fix failures, then re-open /ship to re-verify before committing." };
    }
    const cwd = session.getCwd();
    const gs = getGitState(cwd);
    if (!gs.isGitRepo) {
      act(store, "Ship blocked: not a git repository.", "error", "failed", "SHIP");
      return { ok: false, message: "Not a git repository" };
    }

    // SAFE STAGE: Collect only the changed files from the porcelain output.
    // NEVER uses `git add -A`, `git add .`, or `git add --all`.
    // Unrelated dirty/untracked files are preserved.
    const changedFiles: string[] = [];
    for (const entry of parsePorcelainEntries(gs.porcelain)) {
      // Skip pure untracked files (??) — only stage tracked changes
      // unless the user explicitly includes them via the ship overlay.
      // Shared parser handles quoted paths and `old -> new` renames.
      if (entry.untracked || entry.ignored) continue;
      if (entry.path) changedFiles.push(entry.path);
    }

    if (changedFiles.length === 0) {
      act(store, "Ship blocked: no tracked changes to commit.", "error", "failed", "SHIP");
      return { ok: false, message: "No tracked changes to commit" };
    }

    try {
      // Use the safe ship workflow — never commits to main, never uses git add -A
      const result = await safeShipWorkflow({
        cwd,
        files: changedFiles,
        message,
        push,
        createPR: false, // V1: PR creation is a separate explicit step
      });

      const updatedGs = getGitState(cwd);
      store.actions.setWorkspace({
        gitModified: updatedGs.changed,
        gitUntracked: updatedGs.untracked,
        branch: updatedGs.branch ?? store.state.branch,
      });

      if (result.ok) {
        act(store, push ? `Shipped: committed + pushed (${result.branch})` : `Shipped: committed (${result.branch})`, "info", "success", "SHIP");
        persistSession();
        return { ok: true, message: push ? `Committed + pushed — ${message} (${result.branch})` : `Committed — ${message} (${result.branch})` };
      } else {
        act(store, `Ship failed: ${result.message}`, "error", "failed", "SHIP");
        return { ok: false, message: result.message };
      }
    } catch (err) {
      act(store, `Ship failed: ${err instanceof Error ? err.message : String(err)}`, "error", "failed", "SHIP");
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }, [session, store, persistSession]);

  // Self-reference for nested submissions (/inspect /fix → mission goal).
  // Kept in a ref so recursion always calls the LATEST submit.
  const submitRef = useRef<(input: string, opts?: { forceMission?: boolean; forceRead?: boolean; promptOverride?: string }) => void>(() => {});
  // /inspect pre-builds a comprehensive read match so tools execute
  // directly without relying on the model to call them.
  const inspectMatchRef = useRef<{ match: import("../lib/read-lane.js").ReadMatch; focus: string } | null>(null);
  const submit = useCallback(async (input: string, opts?: { forceMission?: boolean; forceRead?: boolean; promptOverride?: string }) => {
    // ─── Re-entrancy guard (defense in depth) ──────────────────────
    // The composer UI disables input while isProcessing is true, but
    // that's a UI-layer debounce, not a hard guarantee — a fast double
    // submit (or any other caller of submit()) could otherwise start a
    // SECOND turn while the first is still streaming. ChatTranscriptStore
    // now rejects a superseded turn's stray deltas (see invariant 7 in
    // chat-transcript-store.ts), but the two turns' TOOL executions and
    // mission state would still collide. Block a genuinely overlapping
    // submission here; internal recursive calls (submitRef.current from
    // /inspect, /fix) are unaffected — they fire before isProcessing is
    // ever set for their own call chain.
    if (store.state.isProcessing) {
      store.actions.addActivity({
        id: `act_${Date.now()}_submit_busy`,
        ts: Date.now(),
        type: "info",
        tag: "SUBMIT",
        text: "Submit ignored: LiTT is still processing the previous request.",
      });
      return;
    }

    // A cancel pending from a PREVIOUS turn dies here — it targeted the
    // turn that was running, not this new submission.
    cancelRequestedRef.current = false;
    // Mint this submission's turn identity. Every lane below settles
    // through `settle`, which is turn-scoped: it applies the canonical
    // terminal transition only while THIS token is live and unsettled.
    const turn: TurnToken = { id: ++turnSeqRef.current, settled: false };
    activeTurnRef.current = turn;
    const isLiveTurn = (t: TurnToken) => activeTurnRef.current === t && !t.settled;
    const settle = (outcome: TurnOutcome, opts: SettleTurnOptions) =>
      settleTurnFor(store.actions, isLiveTurn, turn, outcome, opts);
    // Clear the composer only AFTER this submission is accepted.
    // A rejected/re-entrant submit must never eat the user's draft.
    store.actions.setComposerValue("");
    store.actions.addCommand(input);
    // A new turn returns the transcript to LIVE mode (auto-follow).
    store.actions.resetTranscriptScroll();
    // A new turn owns a FRESH workstream. overallStatus is sticky-terminal
    // in WorkstreamStore (complete/failed never revert on their own), so
    // without this reset the dock kept rendering the PREVIOUS turn's
    // "✓ COMPLETE" card while the new turn was still running — the
    // Android RC false-COMPLETE + hidden-work feed. workstreamClear was
    // previously unwired; this is its canonical call site.
    store.actions.workstreamClear();
    // Mode is authoritative on the session — /plan /act Tab all converge.
    session.setMode(store.state.mode);

    // Handle special commands
    if (input === "/clear") {
      clearConversation();
      return;
    }
    if (input === "/help") {
      // Open the help surface itself. The old behaviour appended one line to
      // the activity feed, which the dock collapses behind Ctrl+O — on a
      // phone that read as "/help does nothing", and the command index is
      // exactly what a keyboard-less operator needs. `?` already opens this
      // overlay, so both entry points now agree.
      store.actions.setOverlay("help");
      return;
    }
    // ─── Mode commands — real Plan/Act policy ─────────────────────
    if (input === "/plan") {
      store.actions.setMode("plan");
      session.setMode("plan");
      act(store, "Mode: PLAN — read-only. LiTT can read, inspect, search, reason, propose. Mutations are blocked.", "mode", "decision", "MODE");
      persistSession();
      return;
    }
    if (input === "/act") {
      store.actions.setMode("act");
      session.setMode("act");
      act(store, "Mode: ACT — full execution: edit files, run commands, manipulate git.", "mode", "decision", "MODE");
      persistSession();
      return;
    }
    if (input === "/mode") {
      act(store, `Mode: ${store.state.mode.toUpperCase()}${store.state.mode === "plan" ? " — read-only, mutations blocked" : " — full execution"}`, "mode", "decision", "MODE");
      return;
    }
    if (input.startsWith("/mode ")) {
      const mode = input.slice(6).trim();
      if (mode === "plan" || mode === "act") {
        store.actions.setMode(mode);
        session.setMode(mode);
        act(store, `Mode: ${mode.toUpperCase()}${mode === "plan" ? " — read-only, mutations blocked" : " — full execution"}`, "mode", "decision", "MODE");
        persistSession();
      } else {
        act(store, `Mode: ${mode} (unknown — use /plan or /act)`, "info", "warning", "MODE");
      }
      return;
    }
    if (input === "/exit" || input === "/quit") {
      persistSession();
      onExit?.();
      return;
    }
    if (input === "/verify") {
      await runVerify(session, store, settle);
      return;
    }
    // ─── Session commands ─────────────────────────────────────────
    if (input === "/new") {
      newSession();
      return;
    }
    if (input === "/resume") {
      store.actions.setOverlay("resume-picker");
      return;
    }
    // ─── Workspace commands ───────────────────────────────────────
    if (input === "/workspace") {
      store.actions.setOverlay("workspace-picker");
      return;
    }
    if (input === "/files") {
      store.actions.setOverlay("file-picker");
      store.actions.setOverlayQuery("");
      return;
    }
    if (input === "/branch") {
      // List branches + current branch.
      const gateway = session.getGateway();
      try {
        const result = await gateway.execute({
          toolId: "project.run",
          inputs: { command: "git", args: ["branch", "--all", "--format=%(refname:short)"] },
          cwd: session.getCwd(),
          mode: session.getMode(),
          identity: CLI_IDENTITY,
        });
        const stdout = (result.result.data as { stdout?: string } | undefined)?.stdout ?? result.result.message;
        act(store, `Branch: ${store.state.branch}`, "info", "decision", "BRANCH");
        for (const line of stdout.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 12)) {
          act(store, `  ${line}`, "info", undefined, "BRANCH");
        }
      } catch (err) {
        act(store, `Branch error: ${err instanceof Error ? err.message : String(err)}`, "error", "failed", "BRANCH");
      }
      return;
    }
    if (input.startsWith("/branch ")) {
      const name = input.slice(8).trim();
      // Use the safe branch creation — blocks protected branch names
      const branchResult = safeCreateOrSwitchBranch(session.getCwd(), name);
      act(store, branchResult.ok ? `Branch ${branchResult.created ? "created" : "switched"}: ${branchResult.branch}` : `Branch failed: ${branchResult.message}`, branchResult.ok ? "info" : "error", branchResult.ok ? "decision" : "failed", "BRANCH");
      if (branchResult.ok) {
        const gs = getGitState(session.getCwd());
        store.actions.setWorkspace({ branch: gs.branch ?? name });
      }
      return;
    }
    // ─── Diff viewer ──────────────────────────────────────────────
    if (input === "/diff") {
      openDiffViewer();
      return;
    }
    // ─── Ship flow ────────────────────────────────────────────────
    if (input === "/ship") {
      store.actions.setOverlay("ship");
      return;
    }
    // ─── Draft PR creation ────────────────────────────────────────
    if (input === "/pr" || input.startsWith("/pr ")) {
      const title = input.startsWith("/pr ") ? input.slice(4).trim() : "";
      const cwd = session.getCwd();
      const gs = getGitState(cwd);
      if (!gs.isGitRepo) {
        act(store, "PR failed: not a git repository", "error", "failed", "PR");
        return;
      }
      if (!gs.branch || isProtectedBranch(gs.branch)) {
        act(store, `PR failed: on protected branch '${gs.branch}'. Switch to a feature branch first.`, "error", "failed", "PR");
        return;
      }
      const prTitle = title || `Changes from ${gs.branch}`;
      act(store, `Creating draft PR for ${gs.branch}...`, "info", undefined, "PR");
      const prResult = safeCreateDraftPR(cwd, {
        branch: gs.branch,
        title: prTitle,
        body: `## Summary\n\n${prTitle}\n\nGenerated with [LiTT](https://litlabs.net)`,
      });
      if (prResult.ok) {
        act(store, `PR ${prResult.created ? "created" : "reused"}: ${prResult.prUrl}`, "info", "success", "PR");
      } else {
        act(store, `PR failed: ${prResult.message}`, "error", "failed", "PR");
      }
      return;
    }
    // ─── Runtime details ──────────────────────────────────────────
    if (input === "/status") {
      act(store, `Project: ${store.state.project}`, "info", undefined, "STATUS");
      act(store, `Branch: ${store.state.branch}`, "info", undefined, "STATUS");
      act(store, `Mode: ${store.state.mode.toUpperCase()}`, "info", undefined, "STATUS");
      act(store, `Routing: ${store.state.routingMode.toUpperCase()}`, "info", "decision", "STATUS");
      act(store, `Selected: ${store.state.selectedModel ?? "auto (no pinned model)"}`, "info", "decision", "STATUS");
      act(store, `Active: ${store.state.activeModel ?? "none yet — confirmed after first run"}${store.state.activeProvider ? ` · ${store.state.activeProvider}` : ""}`, "info", "decision", "STATUS");
      act(store, `Brain: ${modelRuntime.brainLabel(store.state.routingMode, store.state.selectedModel)}`, "info", "decision", "STATUS");
      act(store, `Execution: ${store.state.executionTarget.toUpperCase()} (model) · Tools: local · Transport: ${store.state.remoteRuntime}`, "info", undefined, "STATUS");
      return;
    }
    if (input === "/doctor") {
      act(store, `LiTT runtime: executionTarget=${store.state.executionTarget} local(tools)=${store.state.localRuntime} remote(transport)=${store.state.remoteRuntime}`, "info", undefined, "DOCTOR");
      act(store, `Git: ${store.state.branch} · +${store.state.gitModified + store.state.gitUntracked} changes`, "info", undefined, "DOCTOR");
      act(
        store,
        store.state.executionTarget === "remote"
          ? "Provider: REMOTE — server-executed via your LiTT account (no local key required)"
          : "Provider: LOCAL — local daemon (Ollama/LM Studio) is the only provider lane",
        "info",
        undefined,
        "DOCTOR",
      );
      for (const status of modelRuntime.getProviderStatuses()) {
        act(store, `  ${status.label}: ${status.tier}${status.hasCredential ? " ✓" : " ✗ no key"}${status.latencyMs !== null ? ` ${status.latencyMs}ms` : ""}`, "info", undefined, "DOCTOR");
      }
      return;
    }
    // ─── NEXUS resource manager (read-only in the cockpit) ─────────
    // Probing is safe here; stop/restart deliberately stay in the CLI so
    // every action keeps its confirmation and identity revalidation.
    if (input === "/nexus" || input.startsWith("/nexus ")) {
      const sub = input.slice(6).trim().toLowerCase();
      if (sub && sub !== "now") {
        act(store, `NEXUS: actions run in a terminal — litt nexus ${sub}`, "info", undefined, "NEXUS");
        act(store, "Stop/restart require confirmation and an identity check, so they are never executed from inside the cockpit.", "info", undefined, "NEXUS");
        return;
      }
      act(store, "NEXUS: sampling process table (live)…", "info", undefined, "NEXUS");
      void (async () => {
        try {
          const [{ probeNexus }, { classifyProcesses, ensureSelf, sortForDisplay }] = await Promise.all([
            import("../lib/nexus-probe.js"),
            import("../lib/nexus-classify.js"),
          ]);
          const snap = await probeNexus();
          if (!snap) {
            act(store, "NEXUS: process tables are Windows-only — no sample on this platform.", "info", undefined, "NEXUS");
            return;
          }
          const procs = ensureSelf(snap.procs, {
            pid: process.pid,
            ppid: process.ppid,
            name: basename(process.execPath),
            wsMb: 0,
            cpuSec: 0,
            cmd: null,
            startedAt: null,
          });
          const report = classifyProcesses(procs, snap.listeners, process.pid);
          const gb = (mb: number) => (mb / 1024).toFixed(1);
          const t = report.totals;
          act(store, `NEXUS: CPU ${snap.cpuPct ?? "?"}% · RAM ${gb(snap.ramUsedMb)}/${gb(snap.ramTotalMb)} GB · disk ${snap.diskPct ?? "?"}% busy`, "info", undefined, "NEXUS");
          act(store, `Verdicts: STOP ${t.byDecision.STOP} · ON-DEMAND ${t.byDecision["ON-DEMAND"]} · KEEP ${t.byDecision.KEEP}`, "info", undefined, "NEXUS");
          const rows = sortForDisplay(report.entries).filter((e) => e.decision !== "KEEP").slice(0, 5);
          if (rows.length === 0) {
            act(store, "No stoppable or restorable process is running.", "info", undefined, "NEXUS");
          }
          for (const e of rows) {
            const tree = e.tree.procs > 1 ? ` · tree ${e.tree.procs} procs / ${gb(e.tree.wsMb)} GB` : "";
            act(store, `${e.decision} ${e.name} pid ${e.pid} · ${e.wsMb} MB${tree} · ${e.reason}`, "info", undefined, "NEXUS");
          }
          act(store, "Actions (terminal, confirmed): litt nexus manage · litt nexus stop <pid> · litt nexus restart <pid>", "info", undefined, "NEXUS");
        } catch (err) {
          act(store, `NEXUS probe failed: ${err instanceof Error ? err.message : String(err)}`, "error", "failed", "NEXUS");
        }
      })();
      return;
    }
    if (input === "/settings") {
      act(store, "Settings: ~/.litt/config.json", "info", undefined, "SETTINGS");
      act(store, "Workspaces: ~/.litt/workspaces.json ({\"dirs\": [...]})", "info", undefined, "SETTINGS");
      act(store, "Sessions: ~/.litt/sessions.json", "info", undefined, "SETTINGS");
      act(store, `Mode: ${store.state.mode.toUpperCase()} (Tab toggles)`, "info", undefined, "SETTINGS");
      return;
    }
    // ─── Inspect — DIRECT tool execution (guaranteed evidence) ────
    // /inspect runs ALL key read-only tools directly through the
    // ExecutionGateway BEFORE any model call. This guarantees real
    // evidence is gathered even when a weak/free model would otherwise
    // say "I'll check..." without actually calling tools. The model
    // only synthesizes the already-gathered results.
    if (input === "/inspect" || input.startsWith("/inspect ")) {
      const rest = input.slice(9).trim();
      const inspectMatch = buildFullInspectionMatch(rest || undefined);
      // Defer to the READ lane path by setting a flag the submit handler checks.
      // We reuse the READ intent infrastructure but with our comprehensive match.
      inspectMatchRef.current = { match: inspectMatch, focus: rest };
      submitRef.current(
        rest
          ? `Inspect the repository and report: ${rest}`
          : "Inspect this repository and report its structure, stack, and current state.",
        { forceRead: true },
      );
      return;
    }
    if (input === "/fix" || input.startsWith("/fix ")) {
      const rest = input.slice(5).trim();
      const goal = rest ? `Diagnose and fix the current problem: ${rest}` : "Diagnose the current problem, fix it, and verify the fix.";
      submitRef.current(goal, { forceMission: true });
      return;
    }
    if (input === "/model" || input.startsWith("/model ")) {
      const arg = input.slice("/model".length).trim();
      if (!arg) {
        store.actions.setOverlay("model-picker");
        return;
      }
      // Direct selection: resolve against the catalog, then installed
      // local tags. An explicit pick persists (fixed mode honours it);
      // a miss is a clear error, never a silent fallback.
      void (async () => {
        const lane = await probeLocalLane();
        const resolved = resolveModelArg(arg, modelRuntime.getAllModels(), lane);
        if (!resolved.ok) {
          act(store, resolved.error, "error", undefined, "MODEL");
          return;
        }
        store.actions.updateSelectedModel(resolved.canonicalId);
        store.actions.updateRoutingMode("fixed");
        act(store, `Model set: ${resolved.label} (${resolved.canonicalId})`, "info", undefined, "MODEL");
      })();
      return;
    }
    if (input === "/models") {
      // Alias for /model — open the picker directly on the model list.
      store.actions.setOverlay("model-picker");
      return;
    }
    if (input === "/routing") {
      // Routing settings (policy + provider truth) — direct, no picker first.
      store.actions.setOverlay("model-center");
      return;
    }
    if (input === "/refresh") {
      // Manual model refresh: re-probe Ollama now, re-arm background retry.
      void reconcileLocalModel({ force: true }).then((tag) => {
        store.actions.addActivity({
          id: `act_${Date.now()}`,
          ts: Date.now(),
          type: "info",
          text: tag ? `Models refreshed - local model: ${tag}` : "Models refreshed - no local model available.",
        });
        setLanePollEpoch((n) => n + 1);
      });
      return;
    }
    if (input === "/litt") {
      // Return to main LiTT conversation mode — just clear state
      store.actions.setHoloState("IDLE");
      store.actions.addActivity({
        id: `act_${Date.now()}`,
        ts: Date.now(),
        type: "info",
        text: "LiTT conversation mode — type anything to talk to LiTT.",
      });
      return;
    }
    if (input === "/palette") {
      store.actions.setOverlay("command-palette");
      return;
    }
    // "menu" and "/menu" open the command menu deterministically —
    // zero model inference (owner acceptance 2026-12-04: typing "menu"
    // used to fall through to the AI lane).
    if (input === "/menu" || input.toLowerCase() === "menu") {
      openPalette("");
      return;
    }
    if (input === "/activity") {
      // Scrollable activity history — the full retained feed with
      // expandable details (PgUp/PgDn, d, Esc). Works during missions.
      store.actions.setOverlay("activity");
      return;
    }
    if (input === "/activity dump") {
      // Legacy debug dump: full (untruncated) activity log inline.
      // Filters out tool-call markup that was intentionally excluded
      // from the normal feed — /activity dump is for human-readable
      // debug, not raw model protocol internals.
      const log = store.state.activityLog;
      if (log.length === 0) {
        store.actions.addActivity({ id: `act_${Date.now()}`, ts: Date.now(), type: "info", text: "No activity recorded yet." });
      } else {
        const recent = log.slice(-20);
        for (const entry of recent) {
          // Skip stream entries (stdout/stderr/delta) — they're noisy
          // and their fullText may contain raw protocol chunks.
          if (entry.type === "tool.stdout" || entry.type === "tool.stderr" || entry.type === "agent.delta") continue;
          const time = new Date(entry.ts).toLocaleTimeString();
          const tag = entry.tag ?? entry.type;
          const full = entry.fullText ?? entry.text;
          store.actions.addActivity({
            id: `act_${Date.now()}_act_${entry.id}`,
            ts: Date.now(),
            type: "info",
            tag: "DEBUG",
            text: `${time} ${tag}: ${truncateActivity(full, 80)}`,
            fullText: `${time} [${tag}] (${entry.type})\n${full}`,
          });
        }
      }
      return;
    }

    // ─── Owner/dev mode: /route ─────────────────────────────
    if (input === "/route explain") {
      const last = telemetryStore.getLast();
      if (!last) {
        store.actions.addActivity({
          id: `act_${Date.now()}`,
          ts: Date.now(),
          type: "info",
          text: "No routing decisions yet. Run a mission first.",
        });
      } else {
        store.actions.addActivity({ id: `act_${Date.now()}_0`, ts: Date.now(), type: "info", text: `TASK        ${last.taskType}` });
        store.actions.addActivity({ id: `act_${Date.now()}_1`, ts: Date.now(), type: "info", text: `BRAIN       ${last.routingMode.toUpperCase()}` });
        store.actions.addActivity({ id: `act_${Date.now()}_2`, ts: Date.now(), type: "info", text: `CONTEXT     ~${Math.round(last.estimatedContextTokens / 1000)}K tokens` });
        store.actions.addActivity({ id: `act_${Date.now()}_3`, ts: Date.now(), type: "info", text: `REQUIRES    ${last.requiredCapabilities.join(", ") || "none"}` });
        if (last.rejected.length > 0) {
          store.actions.addActivity({ id: `act_${Date.now()}_4`, ts: Date.now(), type: "info", text: "REJECTED" });
          for (const r of last.rejected) {
            store.actions.addActivity({ id: `act_${Date.now()}_r_${r.modelId}`, ts: Date.now(), type: "info", text: `  ${r.modelId.padEnd(20)} ${r.reason}` });
          }
        }
        store.actions.addActivity({ id: `act_${Date.now()}_5`, ts: Date.now(), type: "info", text: "SELECTED" });
        store.actions.addActivity({ id: `act_${Date.now()}_6`, ts: Date.now(), type: "info", text: `  ${last.selectedModel}` });
        store.actions.addActivity({ id: `act_${Date.now()}_7`, ts: Date.now(), type: "info", text: `  via ${last.servedBy} · ${last.credentialSource}` });
        store.actions.addActivity({ id: `act_${Date.now()}_8`, ts: Date.now(), type: "info", text: `  Est. cost: $${last.estimatedCost.toFixed(4)}` });
      }
      return;
    }
    if (input.startsWith("/route force ")) {
      const modelId = input.slice(13).trim();
      store.actions.updateSelectedModel(modelId);
      store.actions.updateRoutingMode("fixed");
      store.actions.addActivity({
        id: `act_${Date.now()}`,
        ts: Date.now(),
        type: "info",
        text: `Route forced: ${modelId} (fixed mode)`,
      });
      return;
    }
    if (input === "/route candidates") {
      const last = telemetryStore.getLast();
      if (!last) {
        store.actions.addActivity({ id: `act_${Date.now()}`, ts: Date.now(), type: "info", text: "No routing decisions yet." });
      } else {
        store.actions.addActivity({ id: `act_${Date.now()}_0`, ts: Date.now(), type: "info", text: `Candidates (${last.candidates.length}):` });
        for (const c of last.candidates) {
          const rejected = last.rejected.find(r => r.modelId === c);
          store.actions.addActivity({
            id: `act_${Date.now()}_c_${c}`,
            ts: Date.now(),
            type: "info",
            text: `  ${c.padEnd(28)}${rejected ? " ✗ " + rejected.reason : " ✓"}`,
          });
        }
      }
      return;
    }
    if (input === "/route") {
      // Show current routing configuration using canonical @litt/models routing
      const mode = store.state.routingMode;
      const selected = store.state.selectedModel;
      let routed: RoutedModel;
      try {
        routed = modelRuntime.route(mode, selected, "general task");
      } catch (err) {
        store.actions.addActivity({
          id: `act_${Date.now()}_route_err`,
          ts: Date.now(),
          type: "error",
          tag: "ROUTE",
          text: `Routing error: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }
      const reason = routingReason(routed, "general task");
      const servedBy = routed.servedBy;
      const fallback = modelRuntime.getFallbackChain(routed.id, "coding");
      const fallbackLabel = fallback.length > 1 ? modelRuntime.getLabel(fallback[1].canonicalId) : "none";

      store.actions.addActivity({ id: `act_${Date.now()}_r0`, ts: Date.now(), type: "info", tag: "ROUTE", text: `BRAIN        ${routingModeLabel(mode)}` });
      store.actions.addActivity({ id: `act_${Date.now()}_r1`, ts: Date.now() + 1, type: "info", tag: "ROUTE", text: `ACTIVE       ${routed.label}` });
      store.actions.addActivity({ id: `act_${Date.now()}_r2`, ts: Date.now() + 2, type: "info", tag: "ROUTE", text: `PROVIDER     ${servedBy}` });
      store.actions.addActivity({ id: `act_${Date.now()}_r3`, ts: Date.now() + 3, type: "info", tag: "ROUTE", text: `REASON       ${reason}` });
      store.actions.addActivity({ id: `act_${Date.now()}_r4`, ts: Date.now() + 4, type: "info", tag: "ROUTE", text: `FALLBACK     ${fallbackLabel}` });
      if (routed.fallbackReason) {
        store.actions.addActivity({ id: `act_${Date.now()}_r4b`, ts: Date.now() + 5, type: "info", tag: "ROUTE", text: `FALLBACK WHY ${routed.fallbackReason}` });
      }
      store.actions.addActivity({ id: `act_${Date.now()}_r5`, ts: Date.now() + 6, type: "info", tag: "INFO", text: "Also: /route explain · /route force <model> · /route candidates" });
      return;
    }

    // ─── Owner/dev mode: /providers ─────────────────────────
    if (input === "/providers health") {
      store.actions.addActivity({ id: `act_${Date.now()}_0`, ts: Date.now(), type: "info", text: "Provider Health:" });
      for (const status of modelRuntime.getProviderStatuses()) {
        const healthLabel = status.tier.toUpperCase();
        const credLabel = status.hasCredential ? "✓" : "✗";
        const latency = status.latencyMs !== null ? ` ${status.latencyMs}ms` : "";
        const servedVia = status.servedBy !== status.providerId ? ` (via ${status.servedBy})` : "";
        const models = status.discoveredCount > 0 ? ` ${status.discoveredCount} models` : "";
        store.actions.addActivity({
          id: `act_${Date.now()}_p_${status.providerId}`,
          ts: Date.now(),
          type: "info",
          text: `  ${status.label.padEnd(12)} ${healthLabel.padEnd(16)} cred:${credLabel}${latency}${servedVia}${models}`,
        });
      }
      return;
    }
    if (input === "/providers") {
      store.actions.addActivity({
        id: `act_${Date.now()}`,
        ts: Date.now(),
        type: "info",
        text: "Provider commands: /providers health",
      });
      return;
    }

    // ─── /devices — registry + FOUR independent capability probes ───
    // Connection, execution, filesystem and inference are reported
    // separately: a reachable Ollama endpoint must never be read as
    // "the PC's repository is accessible".
    if (input === "/devices") {
      const registry = loadDeviceRegistry();
      act(store, "Probing registered devices (read-only)…", "info", "decision", "DEVICE");
      const healths = await Promise.all(registry.devices.map((d) => probeDevice(d)));
      const body = [
        ...healths.map(formatDeviceHealth),
        "",
        "inference and filesystem are probed independently — an unreachable endpoint never implies an unreachable repository.",
        `this process runs on: ${registry.localId === "pc" ? "Windows PC" : "Android phone"}`,
      ].join("\n\n");
      store.actions.addChatMessage({
        role: "assistant",
        content: body,
        ts: Date.now(),
        status: "complete",
        servedModel: "device-lane",
      });
      store.actions.addActivity({
        id: `act_${Date.now()}_devices`,
        ts: Date.now(),
        type: "info",
        tag: "DEVICE",
        text: healths.map((h) => `${h.deviceId}:${h.connection.ok ? "up" : "down"}`).join(" · "),
        fullText: body,
      });
      settle("complete", { holoState: "IDLE", idleDelayMs: 800 });
      persistSession();
      return;
    }

    // ─── CROSS-DEVICE lane — a request that NAMES a device ──────────
    // MUST run before the local machine lane: that lane inspects THIS
    // machine, so "check my PC health" on a phone used to answer with the
    // phone's own `uname`/`ps` while the model came from the PC.
    {
      const plan = matchDevicePlan(input, loadDeviceRegistry());
      if (plan) {
        await runDevicePlan(plan, { store, userMessage: input, settle });
        persistSession();
        return;
      }
    }

    // ─── /local slash command ──────────────────────────────────────
    // Two forms:
    //   /local              → switch execution target to LOCAL (session)
    //   /local <command>    → execute command through MACHINE lane (local)
    //
    // The no-args form switches the cockpit's execution target to LOCAL.
    // The with-args form runs commands through the local ExecutionGateway
    // WITHOUT contacting the remote model server. Works when Railway is
    // down. Each command's execution locus (LOCAL) is shown in the feed.
    if (input.startsWith("/local ") || input === "/local") {
      // No-args form: switch execution target to LOCAL
      if (input === "/local") {
        store.actions.setExecutionTarget("local");
        store.actions.addActivity({
          id: `act_${Date.now()}_local`,
          ts: Date.now(),
          type: "info",
          tag: "SWITCH",
          text: "Execution target switched to LOCAL",
        });
        // Reconcile BEFORE reporting, so the message names the model that
        // will actually serve. Switching the target without this left a
        // persisted remote selection authoritative — the cockpit said
        // LOCAL and the footer still said MiniMax.
        //
        // setExecutionTarget is a React state update, so store.state is
        // still the pre-switch snapshot inside this closure; the policy
        // is evaluated against an explicitly-local view instead.
        const localTargetView = {
          ...store,
          state: { ...store.state, executionTarget: "local" as const },
        };
        const reconciled = resolveRoutePolicy(localTargetView, signedIn).kind === "local-required"
          ? await reconcileLocalModel({ force: true })
          : null;
        store.actions.addChatMessage({
          role: "assistant",
          content: reconciled
            ? `Execution target switched to LOCAL.\nProvider: Ollama | Model: ${reconciled}`
            : "Execution target switched to LOCAL.",
          ts: Date.now(),
          status: "complete",
          servedModel: "system",
        });
        persistSession();
        return;
      }

      // With-args form: MACHINE lane execution
      const machineMatch = matchMachineLane(input);
      if (!machineMatch || machineMatch.commands.length === 0) {
        store.actions.addActivity({
          id: `act_${Date.now()}`,
          ts: Date.now(),
          type: "error",
          text: "Usage: /local <command> [args...]  (one command per line for multiple)",
        });
        return;
      }
      await runMachineLane(machineMatch.commands, {
        store,
        session,
        perf: null,
        userMessage: input,
        settle,
        readOnly: machineMatch.readOnly === true,
      });
      return;
    }

    // ─── /remote slash command → switch execution target to REMOTE ──
    // Validates auth + remote capability BEFORE switching. Does not
    // switch on failure. Does not disconnect remote when switching to LOCAL.
    if (input === "/remote") {
      // Check local-only emergency mode first
      if (store.state.localOnly) {
        store.actions.addActivity({
          id: `act_${Date.now()}_remote`,
          ts: Date.now(),
          type: "error",
          tag: "GATE",
          text: "Remote mode blocked: local-only mode is active (LITT_LOCAL_ONLY=1)",
        });
        store.actions.addChatMessage({
          role: "assistant",
          content: LOCAL_ONLY_GATE_MESSAGE,
          ts: Date.now(),
          status: "complete",
          servedModel: "system",
        });
        persistSession();
        return;
      }

      // Check authentication
      if (signedIn === false) {
        store.actions.addActivity({
          id: `act_${Date.now()}_remote`,
          ts: Date.now(),
          type: "error",
          tag: "GATE",
          text: "Remote mode requires sign-in",
        });
        store.actions.addChatMessage({
          role: "assistant",
          content: "Remote mode requires sign-in.\nRun: litt login",
          ts: Date.now(),
          status: "complete",
          servedModel: "system",
        });
        persistSession();
        return;
      }

      // Check remote transport availability
      if (store.state.remoteRuntime === "offline" || store.state.remoteRuntime === "error") {
        store.actions.addActivity({
          id: `act_${Date.now()}_remote`,
          ts: Date.now(),
          type: "error",
          tag: "GATE",
          text: "REMOTE unavailable — local mode remains active",
        });
        store.actions.addChatMessage({
          role: "assistant",
          content: "REMOTE unavailable — local mode remains active.",
          ts: Date.now(),
          status: "complete",
          servedModel: "system",
        });
        persistSession();
        return;
      }

      // Validation passed: re-resolve the selection for REMOTE before
      // switching. The in-memory selection may be an ephemeral local
      // (ollama:) pick the remote catalog can never serve — restore the
      // persisted selection. When the only stored choice is itself
      // local-only, drop to AUTO (state only — the disk pin is the
      // operator's explicit local pick and stays for future /local use).
      const persistedPrefs = loadModelPrefs(getDefaultPrefsPath());
      const remoteSelection = remoteSelectionOf(persistedPrefs.selectedModel);
      if (store.state.selectedModel !== remoteSelection) {
        store.actions.applyAutoSelectedModel(remoteSelection);
      }
      if (!remoteSelection && store.state.routingMode === "fixed") {
        store.actions.applyAutoRoutingMode("auto");
      }
      store.actions.setExecutionTarget("remote");
      store.actions.addActivity({
        id: `act_${Date.now()}_remote`,
        ts: Date.now(),
        type: "info",
        tag: "SWITCH",
        text: "Execution target switched to REMOTE",
      });
      store.actions.addChatMessage({
        role: "assistant",
        content: "Execution target switched to REMOTE.",
        ts: Date.now(),
        status: "complete",
        servedModel: "system",
      });
      persistSession();
      return;
    }

    // ─── /attach, /attach (list), /detach — the attachment tray ────
    // Handled before the generic slash→gateway map because these are
    // cockpit state, not project commands. Nothing is READ here: only
    // metadata is stored, so attaching a 200-page PDF is instant. The
    // content is extracted once, when the message is submitted.
    if (/^\/(attach|attachments|detach)\b/i.test(input) || input === "/attach") {
      const cwd = session.getCwd();
      const body = input.replace(/^\/\S+\s*/, "").trim();
      const pending = store.actions.listAttachments();

      if (/^\/detach\b/i.test(input)) {
        if (body === "all" || body === "*") {
          const count = pending.length;
          store.actions.clearAttachments();
          store.actions.addChatMessage({
            role: "assistant",
            content: count === 0 ? "No attachments to remove." : `Removed ${count} attachment${count === 1 ? "" : "s"}.`,
            ts: Date.now(),
            status: "complete",
            servedModel: "attachments",
          });
        } else if (/^\d+$/.test(body)) {
          const removed = store.actions.removeAttachment(Number(body));
          store.actions.addChatMessage({
            role: "assistant",
            content: removed
              ? `Removed ${removed.name}.`
              : `No attachment at position ${body}. ${pending.length === 0 ? "Nothing is attached." : "Try /attach to list them."}`,
            ts: Date.now(),
            status: removed ? "complete" : "error",
            servedModel: "attachments",
          });
        } else if (body) {
          const removed = store.actions.removeAttachment(body);
          store.actions.addChatMessage({
            role: "assistant",
            content: removed ? `Removed ${removed.name}.` : `No attachment named "${body}".`,
            ts: Date.now(),
            status: removed ? "complete" : "error",
            servedModel: "attachments",
          });
        } else {
          store.actions.addChatMessage({
            role: "assistant",
            content: "Usage: /detach <number|filename|all>",
            ts: Date.now(),
            status: "complete",
            servedModel: "attachments",
          });
        }
        settle("complete", { holoState: "IDLE" });
        persistSession();
        return;
      }

      // Listing (bare /attach or /attachments).
      if (!body || /^\/attachments\b/i.test(input)) {
        const lines = pending.length === 0
          ? [
              "No attachments yet.",
              "",
              "Usage: /attach <path> [path…]  — quoted paths may contain spaces",
              "  images → vision lane · PDF/DOCX/TXT/MD/JSON/CSV → document context",
            ]
          : [
              `${pending.length} attachment${pending.length === 1 ? "" : "s"} (sent with your next message):`,
              ...pending.map((a, i) => `  ${i + 1}. [${a.kind}] ${a.path}  ${a.detail}`),
              "",
              "/detach <n|all> to remove",
            ];
        store.actions.addChatMessage({
          role: "assistant",
          content: lines.join("\n"),
          ts: Date.now(),
          status: "complete",
          servedModel: "attachments",
        });
        settle("complete", { holoState: "IDLE" });
        persistSession();
        return;
      }

      // Attaching one or more paths.
      const added: string[] = [];
      const problems: string[] = [];
      for (const token of tokenizePaths(body)) {
        const resolved = pathCandidateOf(token.text, cwd);
        if (!resolved) continue;
        if (!ATTACHABLE_EXTENSIONS.test(resolved)) {
          problems.push(`${token.text} — unsupported format (images, PDF, DOCX, TXT, MD, JSON, CSV)`);
          continue;
        }
        if (!existsSync(resolved)) {
          problems.push(`${token.text} — file not found`);
          continue;
        }
        const described = describeAttachment(resolved);
        const ok = store.actions.addAttachment({
          path: described.path,
          name: described.name,
          kind: described.kind,
          detail: described.detail,
        });
        if (ok) added.push(`${described.name} (${described.kind}, ${described.detail})`);
        else problems.push(`${described.name} — already attached`);
      }

      if (added.length > 0) {
        store.actions.addActivity({
          id: `act_${Date.now()}_attach`,
          ts: Date.now(),
          type: "info",
          tag: "ATTACH",
          semantic: "success",
          text: `Attached ${added.length} file${added.length === 1 ? "" : "s"}: ${added.join(", ")}`,
        });
      }
      for (const problem of problems) {
        store.actions.addActivity({
          id: `act_${Date.now()}_attach_err_${Math.random().toString(36).slice(2, 6)}`,
          ts: Date.now(),
          type: "error",
          tag: "ATTACH",
          semantic: "failed",
          text: problem,
        });
      }
      const summary = [
        added.length > 0 ? `Attached ${added.length}:\n${added.map((a) => `  · ${a}`).join("\n")}` : null,
        problems.length > 0 ? `Not attached:\n${problems.map((p) => `  · ${p}`).join("\n")}` : null,
        store.actions.listAttachments().length > 0 ? "Send a message to use them, or /detach to remove." : null,
      ].filter(Boolean).join("\n\n");
      store.actions.addChatMessage({
        role: "assistant",
        content: summary || "Nothing to attach.",
        ts: Date.now(),
        status: problems.length > 0 && added.length === 0 ? "error" : "complete",
        servedModel: "attachments",
      });
      settle("complete", { holoState: "IDLE" });
      persistSession();
      return;
    }

    // Slash command → gateway
    if (input.startsWith("/")) {
      const parts = input.split(/\s+/);
      const cmd = parts[0];
      const rest = parts.slice(1);
      const mapping = SLASH_MAP[cmd];

      if (!mapping) {
        store.actions.addActivity({
          id: `act_${Date.now()}`,
          ts: Date.now(),
          type: "error",
          text: `Unknown command: ${cmd}`,
        });
        return;
      }

      const { command, args } = mapping.args(rest);
      store.actions.setHoloState("RUNNING");

      try {
        const gateway = session.getGateway();
        // gateway.execute() will block on approval if needed.
        // The ApprovalBridge handles the human decision asynchronously.
        // The same runId/toolCallId/operation continues after approval.
        const result = await gateway.execute({
          toolId: mapping.toolId,
          inputs: { command, args },
          cwd: session.getCwd(),
          mode: session.getMode(),
          identity: {
            tenantId: "cli-tenant",
            userId: "cli-user",
            actorId: "cli-user",
            trusted: false,
            interaction: "interactive",
          },
        });

        // At this point, approval (if needed) has already been resolved
        // through the bridge. The result reflects the actual outcome.
        if (result.result.success) {
          // Refresh branch after git-changing commands (e.g. /run git switch)
          if (command === "git" || cmd === "/status" || cmd === "/diff") {
            refreshBranch(session.getCwd(), store.state.branch, store.actions.setBranch);
          }
          settle("complete", { holoState: "COMPLETE", idleDelayMs: 1500 });
        } else if (result.result.status === "cancelled") {
          settle("cancelled", { holoState: "CANCELLED", idleDelayMs: 2000 });
        } else if (result.result.status === "timeout") {
          settle("failed", { holoState: "TIMEOUT", idleDelayMs: 2000 });
        } else {
          settle("failed", { holoState: "FAILED", idleDelayMs: 2000 });
        }
      } catch (err) {
        store.actions.addActivity({
          id: `act_${Date.now()}`,
          ts: Date.now(),
          type: "error",
          text: `Error: ${err instanceof Error ? err.message : String(err)}`,
        });
        settle("failed", { holoState: "FAILED", idleDelayMs: 2000 });
      }
      return;
    }

    // Natural language → LiTT agent loop
    // Bare text (non-slash) goes directly to the agent runtime.
    // No /ask required — the cockpit IS LiTT.
    //
    // Intent boundary (three types):
    //   chat     — casual conversation, questions, greetings.
    //              Does NOT start a mission or progress bar.
    //   mission  — tasks that require tools/execution.
    //              Starts the full agent lifecycle with progress + steps.
    //   command  — slash commands (handled above)
    const projectRoot = session.getCwd();

    // ─── Fresh turn: reset the PREVIOUS turn's terminal truth ────────────
    // Every lane below (local fast lane, machine, utility, read, chat,
    // mission) owns its own result. Only the chat lane used to call
    // beginTurn(), so a calculator answered by the utility lane left the
    // PREVIOUS mission's terminal state on screen — the reported "correct
    // answer 6000, but the interface still says FAILED / inspection not
    // verified". Verification state is per turn: a new request starts with
    // no inherited failure, no inherited mission verdict.
    store.actions.beginTurn();

    // ─── Local Fast Lane — deterministic local queries (no model) ───────
    // A NARROW, explicit fast-path that answers a fixed set of canonical
    // phrasings from local runtime state BEFORE model routing. No model
    // request, no provider adapter, no mission, no VerificationGate.
    // Ambiguous wording falls through to the normal chat/mission path.
    // See lib/local-fast-lane.ts for the phrase set + truthfulness rules.
    const local = matchLocalFastPath(input, {
      cwd: projectRoot,
      projectName,
      repoName: basename(projectRoot),
      mode: store.state.mode,
      // Sync the header with the freshly resolved HEAD state so the
      // cockpit stays truthful after external branch switches AND
      // detached-HEAD checkouts. The SAME resolved state feeds both
      // the response and the header — they can never disagree.
      onHeadResolved: (state) => {
        if (state.kind === "branch") {
          if (state.branch !== store.state.branch) {
            store.actions.setBranch(state.branch);
          }
        } else if (state.kind === "detached") {
          // Use the same "DETACHED · shortSha" display form as
          // refreshProjectBranch so the header is consistent.
          const display = `DETACHED · ${state.commit}`;
          if (display !== store.state.branch) {
            store.actions.setBranch(display);
          }
        } else if (state.kind === "not-git") {
          // The old branch must NOT remain displayed — it is no longer
          // truthful. Clear it so the status bar doesn't show a stale
          // branch from a previous repository context.
          if (store.state.branch !== "unknown" && store.state.branch !== "(not a git repo)") {
            store.actions.setBranch("(not a git repo)");
          }
        }
      },
    });
    if (local) {
      // Local perf trace — truthful labels only. The Local Fast Lane runs
      // BEFORE classifyIntent(), so the trace MUST NOT claim
      // "intent_classified" — that classifier is intentionally bypassed.
      // The truthful local boundaries are:
      //   submit → local_match → finalize
      // No provider/model marks are emitted because no provider or model
      // is involved.
      const localPerf = PerfTrace.start("local");
      localPerf.mark("local_match");

      // Bare exit/quit — exit locally without calling the model.
      if (local.kind === "exit") {
        localPerf.mark("finalize");
        localPerf.end("local");
        // Render the farewell into the transcript before exiting so the
        // turn is not a missing-content gap.
        store.actions.addChatMessage({
          role: "user",
          content: input,
          ts: Date.now(),
          status: "complete",
        });
        store.actions.addChatMessage({
          role: "assistant",
          content: local.text,
          ts: Date.now(),
          status: "complete",
          servedModel: "local",
        });
        store.actions.addActivity({
          id: `act_${Date.now()}_local`,
          ts: Date.now(),
          type: "info",
          tag: "LOCAL",
          text: truncateActivity(local.text, 60),
        });
        // Persist AFTER the farewell pair is added — otherwise it's
        // rendered but never reaches sessions.json before exit.
        persistSession();
        onExit?.();
        return;
      }

      // Persist the user message to the chat transcript (rendered once).
      store.actions.addChatMessage({
        role: "user",
        content: input,
        ts: Date.now(),
        status: "complete",
      });
      // Surface the local query in the operator feed.
      store.actions.addActivity({
        id: `act_${Date.now()}_chat`,
        ts: Date.now(),
        type: "agent.chat",
        tag: "LOCAL",
        text: truncateActivity(input, 40),
        fullText: input,
      });
      // Assistant answer — finalized immediately as complete. servedModel
      // is "local" so the routing footer truthfully shows no provider.
      store.actions.setActiveModel("local");
      store.actions.setActiveProvider("local");
      store.actions.addChatMessage({
        role: "assistant",
        content: local.text,
        ts: Date.now(),
        status: "complete",
        servedModel: "local",
      });
      store.actions.addActivity({
        id: `act_${Date.now()}_done`,
        ts: Date.now(),
        type: "agent.complete",
        tag: "LOCAL",
        text: truncateActivity(local.text, 60),
      });
      localPerf.mark("finalize");
      localPerf.end("local");
      // Canonical settle — this early return never started busy state,
      // but settleTurn guarantees no stale RUNNING/isProcessing from a
      // previous turn can survive into this answer (shared lifecycle:
      // EVERY lane ends through settleTurn).
      settle("complete", { holoState: "IDLE" });
      persistSession();
      return;
    }

    // ─── MACHINE lane — explicit local command execution (no model) ───
    // Handles requests that explicitly ask to execute LOCAL commands
    // ("execute locally", "do not use REMOTE") with a concrete command
    // list, OR a /local slash command (handled earlier). Runs through
    // the local ExecutionGateway → project.run → runCommand with NO
    // contact to the remote model server — so read-only local machine
    // inspection works even when Railway/terminal-server is down.
    //
    // This is the P0 routing fix: a LOCAL-capable read-only request
    // must NOT die because the REMOTE model server is unreachable.
    // Remote-only requests (e.g. "show Railway production filesystem")
    // do NOT match this lane — they fall through to the normal path,
    // which fails correctly when remote is down (no fake fallback).
    const machineMatch = matchMachineLane(input);
    if (machineMatch && machineMatch.commands.length > 0) {
      const machinePerf = PerfTrace.start("machine");
      machinePerf.mark("machine_match");
      await runMachineLane(machineMatch.commands, {
        store,
        session,
        perf: machinePerf,
        userMessage: input,
        settle,
        readOnly: machineMatch.readOnly === true,
      });
      return;
    }

    // ─── CAPABILITY GATE — signed-out local-only mode ──────────────
    // When signed out + LOCAL (or local-only emergency mode), the
    // cockpit blocks model/remote paths. But we must classify the intent
    // FIRST so that local-tool-only requests (read-only inspection,
    // typecheck, build, test) can still execute — they need no model
    // inference.
    //
    // The gate now runs AFTER classifyIntent() so we can distinguish:
    //   - read intent → always allowed (READ lane handles no-model)
    //   - local-tool mission → allowed (deterministic tool execution)
    //   - model-required mission → blocked (needs model inference)
    //   - chat intent → blocked (needs model inference)
    //
    // This is NOT a keyword matcher — it's a capability gate based on
    // session/auth/local-mode state + intent classification. The rule:
    //   signed out + local = no model/network path, BUT local tools work.
    //
    // Authenticated users are completely unaffected — signedIn=true or
    // executionTarget="remote" means this gate never engages.
    const intent = classifyIntent(input);
    const isMission = opts?.forceMission === true || intent === "mission";
    // Latency-aware routing class — determined once per turn, steers
    // AUTO catalog selection via profileHint → taskKind, and labels the
    // turn's latency telemetry. Explicit FIXED pins still win inside
    // route(); LOCAL lanes never consult the catalog.
    const routingClass: RoutingClass = determineRoutingClass(
      isMission ? "mission" : intent === "read" || opts?.forceRead === true ? "read" : "chat",
      input,
    );
    const profileHint = profilePreference(routingClass);

    // ─── Deterministic local-tool missions — ALL users ──────────────
    // A mission that decomposes into canonical local tools (git status,
    // package inspect, file listing, typecheck/lint/build/test,
    // filesystem search) produces an evidence-grounded summary with NO
    // model inference. This runs for signed-in and model-available
    // sessions too, not only when the capability gate blocks the model
    // path: deterministic routing is the required behavior for
    // tool-answerable requests — a weak local model can skip tool calls
    // entirely and still report COMPLETE with no visible evidence (the
    // observed P0 fake-evidence failure).
    if (isMission) {
      // ─── Filesystem search dispatch ────────────────────────────
      // "find/search <name> in <place>" is decided deterministically
      // BEFORE the generic local-tool match and long before the model:
      // execute (real filesystem.search), clarify (broad or untargeted
      // scope — ask instead of guessing), or refuse (denied location).
      // A tool-less model must never see these — it only fabricates a
      // refusal ("can't access the filesystem") or invents paths.
      const fsMatch = matchFilesystemSearch(input);
      if (fsMatch) {
        if (fsMatch.action === "execute") {
          const fsMissionMatch: import("../lib/local-tool-mission.js").LocalToolMissionMatch = {
            calls: [fsMatch.call],
            summary: fsMatch.call.label,
            goal: input,
          };
          const fsPerf = PerfTrace.start("local");
          await runLocalToolMission(input, fsMissionMatch, session, store, projectRoot, fsPerf, settle, () => isLiveTurn(turn));
          persistSession();
          return;
        }
        // clarify / refuse — a deterministic answer, no model, no mission.
        store.actions.addChatMessage({
          role: "user",
          content: input,
          ts: Date.now(),
          status: "complete",
        });
        store.actions.addChatMessage({
          role: "assistant",
          content: fsMatch.action === "clarify" ? fsMatch.question : fsMatch.reason,
          ts: Date.now(),
          status: "complete",
          servedModel: "filesystem-router",
        });
        store.actions.addActivity({
          id: `act_${Date.now()}_fs_route`,
          ts: Date.now(),
          type: "info",
          tag: "FS-ROUTE",
          text: fsMatch.action === "clarify"
            ? "Filesystem search: clarification required (scope/target)"
            : "Filesystem search: denied location",
        });
        settle("complete", { holoState: "IDLE" });
        persistSession();
        return;
      }
      const localToolMatch = matchLocalToolMission(input);
      if (localToolMatch) {
        const localPerf = PerfTrace.start("local");
        await runLocalToolMission(input, localToolMatch, session, store, projectRoot, localPerf, settle, () => isLiveTurn(turn));
        persistSession();
        return;
      }
    }

    // ─── ATTACHMENTS — extract once, route by kind ──────────────────
    // Images go to the VISION lane; documents become bounded, page-
    // referenced prompt context (the transcript keeps the operator's own
    // words). The tray is cleared here so the next message never
    // inherits this turn's files.
    const pendingAttachments = store.actions.listAttachments();
    let attachmentPrep: Awaited<ReturnType<typeof prepareAttachments>> | null = null;
    if (pendingAttachments.length > 0) {
      attachmentPrep = await prepareAttachments(pendingAttachments.map((a) => a.path));
      store.actions.clearAttachments();
      const receipt = attachmentPrep.notes.join(" · ");
      if (receipt) {
        store.actions.addActivity({
          id: `act_${Date.now()}_attach_prep`,
          ts: Date.now(),
          type: "info",
          tag: "ATTACH",
          semantic: "working",
          text: truncateActivity(receipt, 160),
          fullText: receipt,
        });
      }
      for (const failure of attachmentPrep.failures) {
        store.actions.addActivity({
          id: `act_${Date.now()}_attach_fail_${Math.random().toString(36).slice(2, 6)}`,
          ts: Date.now(),
          type: "error",
          tag: "ATTACH",
          semantic: "failed",
          text: `${basename(failure.path)} — ${failure.reason}`,
          fullText: `${failure.path}\n${failure.reason}`,
        });
      }
      // Nothing usable: answer honestly instead of sending an empty
      // request to a model that never saw the file.
      if (!attachmentPrep.context && attachmentPrep.imagePaths.length === 0) {
        const why = attachmentPrep.failures.length > 0
          ? attachmentPrep.failures.map((f) => `  · ${basename(f.path)} — ${f.reason}`).join("\n")
          : "  · nothing readable in the attached file(s)";
        store.actions.addChatMessage({ role: "user", content: input, ts: Date.now(), status: "complete" });
        store.actions.addChatMessage({
          role: "assistant",
          content: `I could not read the attached file(s):\n${why}\n\nNothing was sent to a model.`,
          ts: Date.now(),
          status: "error",
          servedModel: "attachments",
        });
        settle("failed", { holoState: "FAILED", idleDelayMs: 2000 });
        persistSession();
        return;
      }
    }
    const documentContext = attachmentPrep?.context ?? "";
    const attachedVisionPaths = attachmentPrep?.imagePaths ?? [];

    // ─── VISION lane — attached images go to the local vision model ──
    // Every other lane is text-only. Scoping lives in lib/vision-lane.ts
    // (shared with `litt ask`), so an implementation request that merely
    // names an image keeps its normal route. Connected to the same store
    // actions as every other lane: streaming deltas, activity, settle,
    // persistence and cancellation all behave identically here.
    if (attachedVisionPaths.length > 0 || parseVisionRequest(input, { cwd: projectRoot })) {
      if (store.state.executionTarget !== "local") {
        store.actions.addChatMessage({ role: "user", content: input, ts: Date.now(), status: "complete" });
        store.actions.addChatMessage({
          role: "assistant",
          content:
            "Image analysis runs on the local vision model only — LiTT has no cloud fallback for images.\n" +
            "Switch the execution target to LOCAL (press the execution-target key, or run /local), then send the image again.",
          ts: Date.now(),
          status: "complete",
          servedModel: "vision-lane",
        });
        store.actions.addActivity({
          id: `act_${Date.now()}_vision_remote`,
          ts: Date.now(),
          type: "info",
          tag: "VISION",
          semantic: "decision",
          text: "Vision request refused in REMOTE mode — local vision lane only, no cloud fallback",
        });
        settle("complete", { holoState: "IDLE" });
        persistSession();
        return;
      }

      const visionPerf = PerfTrace.start("vision");
      const visionStartMs = Date.now();
      store.actions.addChatMessage({ role: "user", content: input, ts: Date.now(), status: "complete" });
      store.actions.setHoloState("RUNNING");
      store.actions.setIsProcessing(true);
      store.actions.startBusy();
      // Honest header state: the vision model is what is serving.
      store.actions.setActiveModel(VISION_LANE_ID);
      store.actions.setActiveProvider("local");
      const visionMsgId = store.actions.addChatMessage({
        role: "assistant",
        content: "",
        ts: Date.now(),
        status: "streaming",
        servedModel: VISION_LANE_ID,
      });
      store.actions.addActivity({
        id: `act_${Date.now()}_vision`,
        ts: Date.now(),
        type: "info",
        tag: "VISION",
        semantic: "working",
        text: `Vision lane — analysing image attachment(s)`,
      });

      let streamed = "";
      const outcome = await runVisionLane(
        documentContext ? `${input}\n\n${documentContext}` : input,
        {
        cwd: projectRoot,
        explicitPaths: attachedVisionPaths,
        onDelta: (text) => {
          streamed += text;
          store.actions.appendAssistantDelta(visionMsgId, text);
        },
        onStatus: (text) => {
          store.actions.addActivity({
            id: `act_${Date.now()}_vision_status_${Math.random().toString(36).slice(2, 6)}`,
            ts: Date.now(),
            type: "info",
            tag: "VISION",
            text,
          });
        },
        },
      );

      const durationMs = Date.now() - visionStartMs;
      if (outcome.kind === "completed") {
        store.actions.finalizeAssistantMessage(visionMsgId, {
          content: outcome.result.text,
          status: "complete",
          servedModel: outcome.target.laneId,
          durationMs,
        });
        const speed = outcome.result.usage.tokensPerSecond;
        store.actions.addActivity({
          id: `act_${Date.now()}_vision_done`,
          ts: Date.now(),
          type: "info",
          tag: "VISION",
          semantic: "success",
          text:
            `${outcome.target.laneId} · ${outcome.target.locus} · ${outcome.target.contextWindow} ctx` +
            ` · ${outcome.loaded.images.length} image(s) · ${(durationMs / 1000).toFixed(1)}s` +
            (speed !== null ? ` · ${speed.toFixed(1)} tok/s` : ""),
        });
        for (const note of outcome.notes) {
          store.actions.addActivity({
            id: `act_${Date.now()}_vision_note_${Math.random().toString(36).slice(2, 6)}`,
            ts: Date.now(),
            type: note.startsWith("Skipped") ? "error" : "info",
            tag: "VISION",
            semantic: note.startsWith("Skipped") ? "warning" : undefined,
            text: note,
          });
        }
      } else if (outcome.kind === "failed") {
        const content = streamed ? `${streamed}\n\n${outcome.message}` : outcome.message;
        if (streamed) store.actions.appendAssistantDelta(visionMsgId, `\n\n${outcome.message}`);
        store.actions.finalizeAssistantMessage(visionMsgId, {
          content,
          status: "error",
          servedModel: VISION_LANE_ID,
          durationMs,
        });
        store.actions.addActivity({
          id: `act_${Date.now()}_vision_failed`,
          ts: Date.now(),
          type: "error",
          tag: "VISION",
          semantic: "failed",
          text: outcome.message.split("\n")[0] ?? "Vision lane failed",
          fullText: outcome.message,
        });
      }
      visionPerf.end("vision");
      settle(outcome.kind === "completed" ? "complete" : "failed", {
        holoState: outcome.kind === "completed" ? "IDLE" : "FAILED",
        idleDelayMs: outcome.kind === "completed" ? undefined : 2000,
      });
      persistSession();
      return;
    }

    // A local model counts as available only after the real Ollama
    // endpoint responds and reports at least one installed model.
    //
    // The FULL status is kept, not just the boolean: routeForTarget()
    // needs the installed model list to pick (and to hard-fail on) the
    // model that will actually serve, and re-probing per call site would
    // be three round trips for one answer.
    const localLane: LocalLaneStatus | null = store.state.executionTarget === "local"
      ? await probeLocalLane()
      : null;
    const localModelAvailable = localLane?.available ?? false;

    if (shouldBlockModelPath(
      signedIn,
      store.state.executionTarget,
      store.state.localOnly,
      localModelAvailable,
    )) {
      // ─── READ intent: always allowed (tools are local, synthesis optional) ───
      if (intent === "read" || opts?.forceRead === true) {
        // Fall through to the READ lane below — it handles no-model
        // gracefully by formatting raw tool results.
      } else if (isMission) {
        // ─── Local-tool mission: check if it can run without a model ───
        // A local-tool mission executes deterministic tools locally and
        // produces an evidence-grounded summary with NO model inference.
        // If the prompt can be decomposed into local tool calls, execute
        // them. If not, block (the mission needs model reasoning).
        const localToolMatch = matchLocalToolMission(input);
        if (localToolMatch) {
          // Execute the local-tool mission and return.
          const localPerf = PerfTrace.start("local");
          await runLocalToolMission(input, localToolMatch, session, store, projectRoot, localPerf, settle, () => isLiveTurn(turn));
          persistSession();
          return;
        }
        // Mission needs model reasoning — block.
        store.actions.addChatMessage({
          role: "user",
          content: input,
          ts: Date.now(),
          status: "complete",
        });
        const gateMessage = store.state.localOnly ? LOCAL_ONLY_GATE_MESSAGE : CAPABILITY_GATE_MESSAGE;
        const gateReason = store.state.localOnly
          ? "Capability gate: model/remote path blocked (local-only emergency mode)"
          : "Capability gate: model/remote path blocked (signed out + local mode)";
        store.actions.addChatMessage({
          role: "assistant",
          content: gateMessage,
          ts: Date.now(),
          status: "complete",
          servedModel: "capability-gate",
        });
        store.actions.addActivity({
          id: `act_${Date.now()}_gate`,
          ts: Date.now(),
          type: "info",
          tag: "GATE",
          text: gateReason,
        });
        settle("complete", { holoState: "IDLE" });
        persistSession();
        return;
      } else {
        // ─── Chat/utility intent: blocked (needs model inference) ───
        store.actions.addChatMessage({
          role: "user",
          content: input,
          ts: Date.now(),
          status: "complete",
        });
        const gateMessage = store.state.localOnly ? LOCAL_ONLY_GATE_MESSAGE : CAPABILITY_GATE_MESSAGE;
        const gateReason = store.state.localOnly
          ? "Capability gate: model/remote path blocked (local-only emergency mode)"
          : "Capability gate: model/remote path blocked (signed out + local mode)";
        store.actions.addChatMessage({
          role: "assistant",
          content: gateMessage,
          ts: Date.now(),
          status: "complete",
          servedModel: "capability-gate",
        });
        store.actions.addActivity({
          id: `act_${Date.now()}_gate`,
          ts: Date.now(),
          type: "info",
          tag: "GATE",
          text: gateReason,
        });
        settle("complete", { holoState: "IDLE" });
        persistSession();
        return;
      }
    }

    // P0 perf instrumentation — no-op unless LITT_PERF=1.
    const perf = PerfTrace.start(intent);
    perf.mark("intent_classified");

    // Conversation history for THIS turn, captured BEFORE any of this
    // turn's own messages are appended — so it is exactly what was said
    // before now, and the current turn is never sent twice. Read from
    // the canonical store (see getChatTranscript) rather than
    // store.state, which is a render-time snapshot inside this closure.
    const priorMessages = buildPriorMessages(store.actions.getChatTranscript());

    // ─── UTILITY lane — trivial factual/utility lookups bypass the
    // full model+tool agent loop entirely (weather/time/calculator/
    // business-hours/local-place). Checked ONLY for "chat"-classified,
    // non-mission input — read and mission intents (coding, tool-heavy,
    // build, deploy) are completely untouched. Deliberately placed
    // BEFORE @mention context resolution so a hit skips that work too.
    // See lib/utility-lane.ts for why this exists and how it's scoped.
    let utilityDeclineContext: string | null = null;
    if (intent === "chat" && !isMission) {
      // Capability questions ("what can you do") are fully deterministic:
      // the CHAT lane gives the model NO tool list, so it would invent
      // capabilities. Answer from the live registry instead — every
      // advertised item is an actually-registered, executable tool.
      if (isCapabilityQuestion(input.toLowerCase())) {
        perf.mark("capability_route");
        store.actions.addChatMessage({ role: "user", content: input, ts: Date.now(), status: "complete" });
        store.actions.addChatMessage({
          role: "assistant",
          content: formatCapabilities(session.getMode()),
          ts: Date.now(),
          status: "complete",
          servedModel: "capability-registry",
        });
        store.actions.addActivity({
          id: `act_${Date.now()}_caps`,
          ts: Date.now(),
          type: "info",
          tag: "LOCAL",
          text: "Capability answer — generated from the registered tool list, no model call",
        });
        settle("complete", { holoState: "IDLE" });
        perf.mark("finalize");
        perf.end("chat");
        persistSession();
        return;
      }
      // Follow-ups ("and tomorrow?", "what about in 90210?") resolve against
      // the previous turn the utility lane itself answered — no model, no
      // re-asking the user for a ZIP they already gave.
      const utilityMatch = classifyUtilityWithContext(
        input,
        priorMessages.filter((m) => m.role === "user").map((m) => m.content),
      );
      if (utilityMatch) {
        perf.mark("utility_route");
        const gateway = session.getGateway();
        const cwd = session.getCwd();
        perf.mark("utility_lookup_start");
        const utilityStartMs = Date.now();
        let lookup: Awaited<ReturnType<typeof executeUtilityLookup>>;
        try {
          lookup = await executeUtilityLookup(utilityMatch, async (toolId, args) => {
            const r = await gateway.execute({
              toolId,
              inputs: args,
              cwd,
              mode: session.getMode(),
              identity: CLI_IDENTITY,
            });
            return r.result;
          });
        } catch (err) {
          // A thrown lookup must still settle the turn — gateway events
          // may already have flipped holoState RUNNING / started busy.
          // Without this the composer stayed locked (same defect class
          // as the satisfied-path fix above).
          const errText = err instanceof Error ? err.message : String(err);
          store.actions.addChatMessage({
            role: "assistant",
            content: `Lookup failed: ${errText}`,
            ts: Date.now(),
            status: "error",
            servedModel: "utility-lane",
          });
          store.actions.addActivity({
            id: `act_${Date.now()}_utility_err`,
            ts: Date.now(),
            type: "error",
            tag: "UTILITY",
            text: `Direct lookup failed — ${errText}`,
          });
          settle("failed", { holoState: "FAILED", idleDelayMs: 2000 });
          perf.mark("finalize");
          perf.end("utility");
          persistSession();
          return;
        }
        perf.mark("utility_lookup_end");
        if (lookup.satisfied) {
          recordLatency("utility-lane", routingClass, Date.now() - utilityStartMs, true);
          // Deterministic lookup — no model served this answer.
          store.actions.setActiveModel("utility-lane");
          store.actions.setActiveProvider("local");
          store.actions.addChatMessage({ role: "user", content: input, ts: Date.now(), status: "complete" });
          store.actions.addChatMessage({ role: "assistant", content: lookup.text, ts: Date.now(), status: "complete", servedModel: "utility-lane" });
          store.actions.addActivity({
            id: `act_${Date.now()}_utility`,
            ts: Date.now(),
            type: "info",
            tag: "UTILITY",
            text: `Direct lookup (${utilityMatch.kind}) — no model call`,
          });
          // Terminal truth: a tool-backed lookup (weather/search) emits
          // gateway lifecycle events that flip holoState to RUNNING and
          // start the busy timer. This early return skips the normal
          // chat path's finally-block cleanup — settleTurn is the shared
          // canonical transition every lane ends through (observed live:
          // weather lookup PASS + UTILITY activity, stuck RUNNING spinner).
          settle("complete", { holoState: "IDLE" });
          perf.mark("finalize");
          perf.end("utility");
          persistSession();
          return;
        }
        // Direct path could not satisfy the request (e.g. empty search,
        // unparseable expression) — nothing was rendered; fall through
        // to the normal chat path below. When a real tool already ran,
        // tell the model WHAT was attempted and how it ended — otherwise
        // the chat model starts context-free, cannot see that a search
        // already happened, and may repeat the identical dead end (or
        // claim it never searched). The note is runtime truth, not a
        // fabricated result.
        if (lookup.toolsUsed.length > 0) {
          utilityDeclineContext =
            `[Runtime note: a direct ${utilityMatch.kind} lookup already ran ` +
            `${lookup.toolsUsed.join(", ")} for this request and returned: ` +
            `${lookup.reason ?? "no usable result"}. You may retry web.search with a ` +
            `different query, use web.fetch on a specific URL, or answer honestly ` +
            `that the information could not be found — do not claim a lookup ` +
            `succeeded when it did not.]`;
        }
      }
    }

    // ─── @mention context resolution ──────────────────────────────
    // The transcript shows the original input (@tokens intact); the
    // MODEL receives the resolved context prompt. Unresolvable tokens
    // (emails, stray @s) stay in the prompt untouched.
    const contextResult = buildPromptWithContext(input, projectRoot, {
      terminalLog: terminalLog.current,
      errorLog: errorLog.current,
    });
    const baseModelInput = opts?.promptOverride ?? (documentContext
      ? `${contextResult.prompt}\n\n${documentContext}`
      : contextResult.prompt);
    const modelInput = utilityDeclineContext
      ? `${baseModelInput}\n\n${utilityDeclineContext}`
      : baseModelInput;
    // Context (@mentions, terminal/error log) resolved into the model
    // prompt. Shared by CHAT and MISSION — emitted before the path split
    // so neither path's `intent_classified → route` span silently bundles
    // context resolution into routing latency.
    perf.mark("context_resolved");

    // ─── READ lane — bounded read-only project inspection ───────────
    // Sits between LOCAL (deterministic fast lane) and MISSION (full
    // agent lifecycle). Executes canonical read-only tools through the
    // gateway, then optionally makes one synthesis model call to format
    // results. Does NOT create a Mission, invoke the planner, or run
    // VerificationGate.
    //
    // forceRead (/inspect) bypasses intent classification and uses a
    // pre-built comprehensive match — ALL key tools run directly,
    // guaranteeing real evidence even when a weak model would otherwise
    // skip tool calls.
    if (intent === "read" || opts?.forceRead === true) {
      const readMatch = opts?.forceRead === true && inspectMatchRef.current
        ? inspectMatchRef.current.match
        : matchReadTools(input);
      // Clear the inspect match ref so it doesn't leak into later turns.
      if (inspectMatchRef.current) inspectMatchRef.current = null;
      if (readMatch) {
        perf.mark("read_match");

        // Refresh branch (same as CHAT path — keeps header truthful).
        // Skip if the read match already includes project.branch — the tool
        // will read the branch itself, so a separate refreshBranch call is
        // redundant (eliminates one duplicate git read).
        const hasBranchTool = readMatch.calls.some((c) => c.toolId === "project.branch");
        if (!hasBranchTool) {
          refreshBranch(projectRoot, store.state.branch, store.actions.setBranch);
        }

        // Surface the read query in the operator feed.
        store.actions.addActivity({
          id: `act_${Date.now()}_read`,
          ts: Date.now(),
          type: "agent.chat",
          tag: "READ",
          text: truncateActivity(input, 40),
          fullText: input,
        });
        // Persist user message to the chat transcript.
        store.actions.addChatMessage({
          role: "user",
          content: input,
          ts: Date.now(),
          status: "complete",
        });
        store.actions.setIsProcessing(true);
        store.actions.startBusy();
        // Captured once the READ synthesis assistant message is opened
        // below — every appendAssistantDelta/finalizeAssistantMessage
        // call in this turn (including the catch block) must target
        // THIS id specifically (see ChatTranscriptStore invariant 7).
        let readAssistantMsgId: string | null = null;
        // Latency telemetry — model id + call start are only populated
        // once the optional synthesis model call actually fires, so a
        // tool-only error is never recorded as a model failure.
        let synthModelId: string | null = null;
        let synthStartMs = 0;
        try {
          const gateway = session.getGateway();
          const cwd = session.getCwd();

          // Execute read tools in parallel through the canonical gateway.
          for (const call of readMatch.calls) {
            perf.mark(`tool_start:${call.toolId}`);
          }
          const readResults = await executeReadTools(
            readMatch.calls,
            async (toolId, args) => {
              const r = await gateway.execute({
                toolId,
                inputs: args,
                cwd,
                mode: session.getMode(),
                identity: CLI_IDENTITY,
              });
              return r.result;
            },
          );
          perf.addCount("tool_calls", readResults.length);
          for (const r of readResults) {
            perf.mark(`tool_end:${r.toolId}`);
            // Surface truthful tool activity. fullText keeps the complete
            // tool message so the expand action shows the real diagnostic.
            store.actions.addActivity({
              id: `act_${Date.now()}_rtool_${Math.random().toString(36).slice(2, 6)}`,
              ts: Date.now(),
              type: r.result.success ? "info" : "error",
              tag: "READ",
              semantic: r.result.success ? "success" : "failed",
              text: truncateActivity(`${r.label}: ${r.result.message}`, 120),
              fullText: `${r.label} (${r.toolId})\n${r.result.message}`,
            });
          }

          // ─── Optional synthesis ───
          if (readMatch.needsSynthesis && modelExecutionAvailable(store.state.executionTarget, localModelAvailable)) {
            perf.mark("synthesis_start");
            // /inspect uses the comprehensive inspection synthesis prompt;
            // regular READ queries use the standard read-results format.
            const inspectFocus = opts?.forceRead === true ? undefined : undefined;
            // Continuity: the read synthesis sees the settled conversation
            // that preceded this query, so a follow-up ("and the other
            // one?") is resolvable instead of context-free.
            const synthesisPrompt =
              formatPriorConversationContext(priorMessages) +
              (opts?.forceRead === true
                ? formatInspectionForSynthesis(readResults, inspectFocus)
                : formatReadResultsForSynthesis(input, readResults));
            const routed = routeForTarget(store, modelRuntime, signedIn, localLane, synthesisPrompt, undefined, profileHint);
            store.actions.setActiveModel(routed.label);
            await awaitRemoteReady(store, client, store.state.executionTarget);
            const adapter = resolveModelProvider(store.state.executionTarget, client, routed);
            if (adapter instanceof RemoteModelProvider) {
              currentRemoteModelRef.current = adapter;
              if (cancelRequestedRef.current) adapter.cancel();
            }
            store.actions.setActiveProvider(adapter.providerId);
            // Start the assistant message for streaming synthesis.
            readAssistantMsgId = store.actions.addChatMessage({
              role: "assistant",
              content: "",
              ts: Date.now(),
              status: "streaming",
              servedModel: routed.label,
            });
            let synthesized = "";
            synthModelId = routed.id;
            synthStartMs = Date.now();
            perf.addCount("model_calls", 1);
            const modelResult = await adapter.stream(
              [{ role: "user", content: synthesisPrompt }],
              (event) => {
                if (event.type === "delta") {
                  synthesized += event.text;
                  perf.mark("first_token");
                  if (readAssistantMsgId) store.actions.appendAssistantDelta(readAssistantMsgId, event.text);
                }
              },
            );
            perf.mark("finalize");
            recordLatency(routed.id, routingClass, Date.now() - synthStartMs, true);
            // The ACTIVE model is whatever the adapter actually served —
            // routed.label is only the routing decision.
            store.actions.setActiveModel(adapter.activeModel ?? routed.label);
            noteServedModel(store.actions.addActivity, store.state.selectedModel, adapter.activeModel ?? routed.label);
            store.actions.finalizeAssistantMessage(readAssistantMsgId!, {
              content: synthesized || modelResult.content || "No synthesis produced.",
              status: "complete",
              servedModel: adapter.activeModel ?? routed.label,
            });
          } else {
            // No model synthesis — prefer a precise deterministic formatter.
            // Generic structured output remains only as a defensive fallback
            // for read tools without a specialized presentation.
            const deterministicAnswer =
              formatDeterministicReadAnswers(readResults) ?? formatDeterministicReadAnswer(readResults);
            const fallbackAnswer = deterministicAnswer ?? readResults.map((r) => {
              const d = r.result.data;
              const lines = [`${r.label}:`];
              if (!r.result.success) {
                // A failed read must state the tool's real message. This
                // fallback used to print the label followed by nothing when
                // `data` was `{}` — a blank block that looked like a
                // successful read of an empty file.
                lines.push(`  FAILED — ${r.result.message || "the tool returned no detail"}`);
              } else if (d && typeof d === "object" && Object.keys(d).length > 0) {
                for (const [k, v] of Object.entries(d)) {
                  lines.push(`  ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
                }
              } else {
                lines.push(`  ${r.result.message}`);
              }
              return lines.join("\n");
            }).join("\n\n");
            perf.mark("finalize");
            // Tool-only read — no model produced this answer. Without
            // this the footer kept naming the previous cloud model.
            store.actions.setActiveModel("read-tools");
            store.actions.setActiveProvider("local");
            store.actions.addChatMessage({
              role: "assistant",
              content: fallbackAnswer,
              ts: Date.now(),
              // A failed read is never presented as a completed answer.
              status: readResults.every((r) => r.result.success) ? "complete" : "error",
              servedModel: "read-tools",
            });
          }

          store.actions.addActivity({
            id: `act_${Date.now()}_done`,
            ts: Date.now(),
            type: readCompletionActivityType(readResults),
            tag: "READ",
            text: `Read complete — ${readMatch.summary}`,
          });
          // Terminal holo truth — same convention as slash commands and
          // CHAT: a finished read must not leave the status bar pinned
          // on RUNNING forever. settleTurn is the shared transition —
          // it also settles the workstream dock, which this lane used
          // to leave at overallStatus "running" forever.
          const allOk = readResults.every((r) => r.result.success);
          settle(allOk ? "complete" : "failed", {
            holoState: allOk ? "COMPLETE" : "FAILED",
            idleDelayMs: allOk ? 1500 : 2000,
          });
        } catch (err) {
          const errText = err instanceof Error ? err.message : String(err);
          if (synthModelId) {
            recordLatency(synthModelId, routingClass, Date.now() - synthStartMs, false);
          }
          perf.mark("finalize");
          if (readAssistantMsgId) {
            store.actions.finalizeAssistantMessage(readAssistantMsgId, {
              content: `Read failed: ${errText}`,
              status: "error",
            });
          }
          store.actions.addActivity({
            id: `act_${Date.now()}_err`,
            ts: Date.now(),
            type: "error",
            tag: "READ",
            text: `Read error: ${errText}`,
          });
          settle("failed", { holoState: "FAILED", idleDelayMs: 2000 });
        } finally {
          // Stale-turn guard: a superseded turn must not clear the
          // newer turn's remote-model ref or flip its processing/busy
          // flags — persistSession is safe (it snapshots current state).
          if (isLiveTurn(turn)) {
            currentRemoteModelRef.current = null;
            store.actions.setIsProcessing(false);
            store.actions.stopBusy();
          }
          perf.end("read");
          persistSession();
        }
        return;
      }
      // If readMatch is null, fall through to CHAT (shouldn't happen
      // if intent classification is correct, but defensive).
    }

    if (modelExecutionAvailable(store.state.executionTarget, localModelAvailable)) {
      // CHAT intent — casual response, no mission lifecycle.
      // CHAT uses isProcessing (not holoState) to block the composer.
      // holoState stays IDLE throughout — CHAT never enters mission
      // states like UNDERSTANDING/PLANNING/etc.
      if (!isMission) {
        // A new turn resets terminal UI truth (stale COMPLETE/FAILED
        // from a previous mission/chat) before this turn's state is set.
        store.actions.beginTurn();
        // Refresh branch from the same cwd the tools use — ensures
        // the header branch matches what project.status reports.
        const freshBranch = refreshBranch(projectRoot, store.state.branch, store.actions.setBranch);

        // Surface attached context as a decision event (visible but quiet).
        if (contextResult.resolved.length > 0) {
          act(store, `Attached: ${contextResult.resolved.map((c) => c.label).join(", ")}`, "info", "decision", "CTX");
        }

        store.actions.addActivity({
          id: `act_${Date.now()}`,
          ts: Date.now(),
          type: "agent.chat",
          tag: "CHAT",
          text: truncateActivity(input, 40),
          fullText: input,
        });
        // Persist the user message to the chat transcript (rendered once).
        store.actions.addChatMessage({
          role: "user",
          content: input,
          ts: Date.now(),
          status: "complete",
        });
        // CHAT sets isProcessing, NOT holoState=UNDERSTANDING.
        // holoState stays IDLE — CHAT is not a mission.
        store.actions.setIsProcessing(true);
        store.actions.startBusy();
        // Captured once the CHAT assistant message is opened below —
        // every appendAssistantDelta/finalizeAssistantMessage call for
        // this turn (including the catch block) must target THIS id
        // specifically (see ChatTranscriptStore invariant 7).
        let chatAssistantMsgId: string | null = null;
        // Latency telemetry — populated at the agent-loop boundary so a
        // routing/planning failure never records a fake model failure.
        let chatModelId: string | null = null;
        let chatStartMs = 0;
        // Register the turn's AbortController IMMEDIATELY — Esc during
        // routing/planning must still land: runAgentLoop's round-0
        // aborted-guard then exits instantly once reached.
        const turnAbort = new AbortController();
        currentLocalAbortRef.current = turnAbort;
        // Esc may already have fired during classification/routing —
        // honor the pending cancel rather than launching a dead turn.
        if (cancelRequestedRef.current) turnAbort.abort();
        try {
          // ─── CANONICAL PATH — one brain, one RuntimeStore ───
          // Reuse the session's canonical ExecutionGateway + RuntimeStore.
          // No ephemeral second store/gateway. Events flow through:
          //   RuntimeStore → SessionEventBridge → EventBridge → CockpitStore
          const gateway = session.getGateway();
          const tools = gateway.getTools();
          const agentStore = session.getStore();
          const routed = routeForTarget(store, modelRuntime, signedIn, localLane, modelInput, undefined, profileHint);
        perf.mark("route");
          // Routing trace — requested (brain/policy) vs resolved (route()).
          // The brain label is the configured policy identity; the resolved
          // label is what route() actually picked for this input. If they
          // differ, fallbackReason explains why (AUTO selection, escalation,
          // availability fallback, etc.). The routing class suffix shows
          // which latency-aware lane steered AUTO selection.
          const requestedModel = requestedBrainLabel(store, modelRuntime, signedIn);
          store.actions.addActivity({
            id: `act_${Date.now()}_route`,
            ts: Date.now(),
            type: "info",
            tag: "ROUTE",
            text: `${routed.label} · ${routingClass}`,
          });
          // Set the CONFIGURED model label — the actual ACTIVE model is
          // confirmed after streaming sees the runtime response model.
          store.actions.setActiveModel(routed.label);
          // Resolve the provider adapter from the routing decision.
          // Configured direct (BYOK) keys take precedence over the
          // OpenRouter fallback — when servedBy === "openai" and
          // OPENAI_API_KEY is set, the native OpenAI adapter is used and
          // the request goes to api.openai.com, never openrouter.ai.
          // OpenRouter is only used when explicitly selected or when the
          // native provider cannot service the model (no direct key / no
          // native adapter). The model id is NEVER rewritten. max_tokens
          // is NEVER lowered by the resolver — the only place it steps
          // down is the OpenRouter adapter's insufficient-credits retry
          // (a confirmed credit rejection, surfaced via [litt-diag]), so
          // a low balance never kills a run with an ugly "Model error".
          // ─── DIAGNOSTIC (CHAT path) — gated by LITT_DIAG=1 ─────────
          if (process.env.LITT_DIAG === "1") {
            process.stderr.write(
              `[litt-diag][CHAT] selectedModelId=${store.state.selectedModel ?? "(null)"} ` +
              `routed.id=${routed.id} routed.servedBy=${routed.servedBy} ` +
              `routed.providerModelId=${routed.providerModelId ?? "(none)"} ` +
              `routed.openRouterModelId=${routed.openRouterModelId ?? "(none)"} ` +
              `hasOpenAIKey=${!!process.env.OPENAI_API_KEY} ` +
              `hasOpenRouterKey=${!!process.env.OPENROUTER_API_KEY}\n`,
            );
          }
          await awaitRemoteReady(store, client, store.state.executionTarget);
          const model = resolveModelProvider(store.state.executionTarget, client, routed, {
            tools: tools.list(),
          });
          if (model instanceof RemoteModelProvider) {
            currentRemoteModelRef.current = model;
            if (cancelRequestedRef.current) model.cancel();
          }
          // Truthful label: this marks the provider adapter being READY,
          // not an outbound request. The actual request fires inside
          // runAgentLoop below; we do not claim provider latency here.
          perf.mark("provider_ready");
          if (process.env.LITT_DIAG === "1") {
            process.stderr.write(
              `[litt-diag][CHAT] adapter.providerId=${model.providerId} ` +
              `adapter.configuredModel=${model.configuredModel}\n`,
            );
          }
          // Set the ACTUAL served provider from the resolved adapter
          // BEFORE the request starts. `routed.servedBy` is routing
          // intent; `model.providerId` is execution truth — the adapter
          // that will actually carry the request. Setting it here (not
          // from servedBy) means the header never lies even if the
          // adapter fell back to OpenRouter or streaming throws early.
          store.actions.setActiveProvider(model.providerId);

          // Persist a streaming assistant message — the live preview.
          // Finalized ONCE with result.content when the loop completes.
          chatAssistantMsgId = store.actions.addChatMessage({
            role: "assistant",
            content: "",
            ts: Date.now(),
            status: "streaming",
            requestedModel,
            resolvedModel: routed.label,
            servedModel: null,
            fallbackReason: routed.fallbackReason,
          });

          // Track tool calls for structured activity events.
          // CHAT can call tools (e.g. project.status) but does NOT
          // progress through mission lifecycle states.
          let chatToolCallCount = 0;

          // Stateful fence-aware filter: raw tool_call protocol must
          // never leak into the live chat preview, even when the fence
          // is split across many stream deltas.
          const toolCallFilter = createToolCallStreamFilter();

          const chatAbort = beginAbort();
          chatModelId = routed.id;
          chatStartMs = Date.now();
          // Conversational turns (greetings-adjacent questions, direct
          // answers, translations — anything isConversationalPrompt
          // accepts) run LEAN: zero tool schemas in the prompt, the
          // short chat system prompt, directAnswer semantics. On a
          // partially-CPU-offloaded local model the full tool surface
          // plus default system prompt is the dominant prompt-eval cost;
          // stripping it is what takes a casual question from tens of
          // seconds to ~1-3s. Anything that could need repository
          // evidence keeps the full registry + gates untouched.
          //
          // We only reach this line when classifyIntent() already said
          // "chat" (see the `intent === "chat" && !isMission` guard this
          // block lives inside) — by that classifier's own contract, chat
          // intent never needs tools (mission/read already branch away
          // earlier for anything that might). isConversationalPrompt's
          // narrower, word-list-based screen is kept as a belt-and-suspenders
          // fallback, but must not be allowed to VETO the primary
          // classifier: it falsely treats ordinary CS vocabulary
          // ("function", "code", "class", ...) as repository evidence, which
          // was leaving plain coding questions ("Write a TypeScript function
          // that validates an email address...") on the full tool surface
          // and default system prompt even after classifyIntent correctly
          // called them chat — a P0 regression (model would call a tool it
          // didn't need, or stall on the heavy default prompt).
          // ...but a request that NAMES a file, the README, or a
          // file/directory/repo noun must keep its tools. The previous
          // `intent === "chat" ||` made this unconditionally true inside
          // the chat branch, so "read and summarize README.md" reached the
          // model with a zero-tool registry and the model answered that it
          // could not access the filesystem (observed live).
          const conversationalChat =
            !needsWorkspaceAccess(modelInput) &&
            (intent === "chat" || isConversationalPrompt(modelInput));
          const result = await runAgentLoop(modelInput, {
            model, tools: conversationalChat ? EMPTY_CHAT_TOOL_REGISTRY : tools, shell: session.getShell(),
            gateway,
            cwd: projectRoot, userId: "cli-user",
            mode: session.getMode(), maxRounds: 4,
            abortSignal: chatAbort,
            directAnswer: conversationalChat,
            systemPrompt: conversationalChat ? chatSystemPrompt() : undefined,
            // Whole-loop deadline — same bound the MISSION lane gets.
            // Without it a stalled stream/tool between rounds could
            // leave the cockpit RUNNING indefinitely (the adapter's
            // per-stream idle watchdog only covers silence WITHIN one
            // stream, not time burned across rounds).
            totalTimeoutMs: missionTimeoutFromEnv(),
            projectContext: { name: projectName ?? "chat", root: projectRoot, branch: freshBranch ?? branch ?? "unknown" },
            store: agentStore,
            // Prior completed turns from THIS cockpit session — without
            // this, every chat message is a fresh, context-free request
            // (see buildPriorMessages doc).
            priorMessages,
            onModelStream: (event) => {
              if (event.type === "delta") {
                // Suppress tool_call/json protocol markup — never dump
                // model protocol internals to the chat transcript.
                const visible = toolCallFilter.next(event.text);
                if (!visible) return;
                // First VISIBLE model prose (after tool-call filtering),
                // matching MISSION behavior. De-duplicated by PerfTrace so
                // the first occurrence wins — truthful time-to-first-token.
                perf.mark("first_token");
                // Live streaming preview — append to the pending
                // assistant message. Finalized once on completion.
                if (chatAssistantMsgId) store.actions.appendAssistantDelta(chatAssistantMsgId, visible);
              }
            },
            onToolStream: (chunk: StreamChunk) => {
              // Tool stdout/stderr — route through the canonical event bus
              // so SessionEventBridge → EventBridge → CockpitStore handles it.
              session.emitAgentEvent({
                type: "tool_stream",
                ts: chunk.ts,
                data: { stream: chunk.stream, text: chunk.text },
              });
            },
            emitter: (event: RuntimeEvent) => {
              // Route agent events through the canonical event bus.
              // SessionEventBridge maps agent_tool_call/agent_tool_result
              // to LifecycleEvents → EventBridge → CockpitStore.
              // No toolId.includes() inference — holo state comes from
              // canonical command_start/command_end events.
              session.emitAgentEvent(event);
              if (event.subtype === "agent_tool_call") {
                chatToolCallCount++;
              }
            },
          });
          // Canonical latency record — the same durationMs the transcript
          // shows; model.activeModel reflects any mid-run escalation swap.
          perf.addCount("model_rounds", result.rounds);
          perf.addCount("tool_calls", result.toolCalls.length);
          recordLatency(
            model.activeModel ?? routed.id,
            routingClass,
            result.durationMs,
            result.termination === "complete",
          );
          const chatTail = toolCallFilter.flush();
          if (chatTail && chatAssistantMsgId) {
            store.actions.appendAssistantDelta(chatAssistantMsgId, chatTail);
          }
          if (model.activeModel) {
            store.actions.setActiveModel(model.activeModel);
            // Visible in-session transition: the configured selection is not
            // what answered. The footer shows the served tag; this line says
            // the two differ and why, once per distinct pair.
            noteServedModel(store.actions.addActivity, store.state.selectedModel, model.activeModel);
          }
          // Re-affirm the served provider post-completion. The value was
          // already set pre-stream from model.providerId (execution truth,
          // not routed.servedBy intent); this is an idempotent no-op that
          // guards against any mid-stream state reset.
          store.actions.setActiveProvider(model.providerId);
          // ─── Finalize the assistant message ONCE ───
          // result.content is the canonical final response (tool_call
          // blocks stripped by the agent loop). Persist it exactly once.
          // An empty result.content is rendered as an explicit error —
          // never a blank completed turn.
          const finalContent = result.content.trim()
            ? result.content
            : "LiTT returned an empty response. The turn was not completed.";
          const finalStatus: "complete" | "error" =
            result.termination === "complete" ? "complete" : "error";
          perf.mark("finalize");
          if (chatAssistantMsgId) {
            store.actions.finalizeAssistantMessage(chatAssistantMsgId, {
              content: finalContent,
              status: finalStatus,
              servedModel: model.activeModel,
              durationMs: result.durationMs,
            });
          }
          const seconds = (result.durationMs / 1000).toFixed(1);
          const chatCompleted = result.termination === "complete";
          // Single concise terminal event — not raw response body. DONE is
          // claimed ONLY when the loop actually completed; every other
          // termination reports its real outcome (never DONE-on-failure).
          // For a failed termination, carry the loop's own reason (first
          // paragraph — e.g. the execution-evidence gate message) as
          // fullText so the `v View` failure report shows WHY it failed,
          // not just "did not complete".
          const chatFailureReason = result.termination === "failed" && result.content.trim()
            ? result.content.trim().split(/\n\s*\n/, 1)[0].slice(0, 500)
            : null;
          store.actions.addActivity({
            id: `act_${Date.now()}_done`,
            ts: Date.now(),
            type: chatCompleted ? "agent.complete" : "agent.stopped",
            tag: chatCompleted ? "DONE" : "FAIL",
            text: `${chatCompleted ? "LiTT responded" : `LiTT ${result.termination === "cancelled" ? "cancelled" : "did not complete"}`} · ${seconds}s${chatToolCallCount > 0 ? ` · ${chatToolCallCount} tools` : ""}`,
            ...(chatFailureReason ? { fullText: chatFailureReason } : {}),
          });
          // CHAT terminal truth: a non-complete termination is a real
          // failure/cancellation, never IDLE-over-a-stale-mission. The
          // next turn's beginTurn() resets a terminal state to IDLE; no
          // idle timer is scheduled here so the outcome stays visible.
          // settleTurn is the shared transition — it also settles the
          // workstream dock (replacing the manual workstreamPush that
          // used to live here).
          const chatOutcome =
            result.termination === "complete" ? "complete"
            : result.termination === "cancelled" ? "cancelled"
            : "failed";
          settle(chatOutcome, {
            holoState:
              chatOutcome === "complete" ? "IDLE"
              : chatOutcome === "cancelled" ? "CANCELLED"
              : "FAILED",
          });
        } catch (err) {
          const errText = `Agent error: ${err instanceof Error ? err.message : String(err)}`;
          if (chatModelId && chatStartMs) {
            recordLatency(chatModelId, routingClass, Date.now() - chatStartMs, false);
          }
          store.actions.addActivity({
            id: `act_${Date.now()}_err`,
            ts: Date.now(), type: "error", tag: "ERROR",
            text: truncateActivity(errText, 60),
            fullText: err instanceof Error ? `${errText}\nStack: ${err.stack ?? "(no stack)"}` : errText,
          });
          // Finalize the streaming assistant message as an ERROR —
          // never leave it blank or partially streamed.
          perf.mark("finalize");
          if (chatAssistantMsgId) {
            store.actions.finalizeAssistantMessage(chatAssistantMsgId, {
              content: errText,
              status: "error",
            });
          }
          settle("failed", { holoState: "FAILED", idleDelayMs: 2000 });
        } finally {
          // Stale-turn guard: a superseded turn must not clear the
          // newer turn's remote-model ref or flip its processing/busy
          // flags — persistSession is safe (it snapshots current state).
          if (isLiveTurn(turn)) {
            currentRemoteModelRef.current = null;
            // ONE canonical transition out of a run: every terminal
            // outcome (success, failed, provider error, tool error, stall)
            // re-enables the composer and stops the busy timer. The shell
            // can never stay visually Working after the run settles.
            store.actions.setIsProcessing(false);
            store.actions.stopBusy();
          }
          // Persist on every terminal outcome — success, error, and cancel
          // all leave a resumable transcript for /resume.
          persistSession();
        }
        perf.end("chat");
        return;
      }

      // MISSION intent — full agent lifecycle with real Mission state
      // A new turn resets terminal UI truth (stale COMPLETE/FAILED from
      // a previous mission/chat) before this turn's state is set.
      store.actions.beginTurn();
      // Refresh branch from the same cwd the tools use
      const freshBranch = refreshBranch(projectRoot, store.state.branch, store.actions.setBranch);
      perf.mark("branch_refreshed");

      // Surface attached context as a decision event (visible but quiet).
      if (contextResult.resolved.length > 0) {
        act(store, `Attached: ${contextResult.resolved.map((c) => c.label).join(", ")}`, "info", "decision", "CTX");
      }

      store.actions.startMission(input);
      store.actions.startBusy();
      store.actions.startToolProgressMission();
      store.actions.setHoloState("UNDERSTANDING");
      // ─── Git BASELINE at mission start (dogfood P0) ──────────────
      // The repo's pre-existing dirty files are recorded BEFORE any
      // tool runs so the DONE summary can distinguish "repository
      // state" from "mission delta". Pre-existing dirt is NEVER
      // attributed to this mission.
      // Held in a LOCAL binding, not read back from store.state at
      // completion: store.state is a render-time snapshot captured when
      // this closure was created — before setMissionBaseline ran — so
      // reading it later yielded [] and attributed every already-dirty
      // file in the repo to this mission. Same hazard the chat
      // transcript avoids via getChatTranscript().
      const missionBaselineFiles = porcelainPaths(getGitState(projectRoot).porcelain);
      store.actions.setMissionBaseline(missionBaselineFiles);
      act(store, "Understanding request", "agent.request", "working", "THINK");
      // Persist the user message to the chat transcript (rendered once).
      store.actions.addChatMessage({
        role: "user",
        content: input,
        ts: Date.now(),
        status: "complete",
      });
      // Cockpit-side mission state initialized (holoState, baseline, user
      // message) — distinct from the canonical RuntimeStore mission below.
      perf.mark("mission_initialized");

      // Every terminal outcome must reconcile the shell out of Working
      // state. `settled` tracks whether a branch already handled the
      // terminal state; the finally is the guarantee for anything that
      // escapes (e.g. a cleanup call itself throwing).
      let settled = false;
      // The canonical RuntimeStore mission THIS turn created — captured
      // so catch/finally can tell "our mission" apart from a newer
      // turn's mission in the shared store (stale-callback guard).
      let missionId: string | null = null;
      // Per-turn abort — covers planning AND the agent loop.
      const missionAbort = beginAbort();
      // Captured once the MISSION assistant message is opened below —
      // every appendAssistantDelta/finalizeAssistantMessage call for
      // this turn (including the catch block) must target THIS id
      // specifically (see ChatTranscriptStore invariant 7).
      let missionAssistantMsgId: string | null = null;
      // Latency telemetry — populated at the agent-loop boundary so a
      // routing/planning failure never records a fake model failure.
      let missionModelId: string | null = null;
      let missionModelStartMs = 0;
      const turnAbort = new AbortController();
      currentLocalAbortRef.current = turnAbort;
      // Esc may already have fired during classification/routing —
      // honor the pending cancel rather than launching a dead turn.
      if (cancelRequestedRef.current) turnAbort.abort();
      try {
        // ─── CANONICAL PATH — one brain, one RuntimeStore ───
        const gateway = session.getGateway();
        const tools = gateway.getTools();
        const agentStore = session.getStore();

        // ─── Track mission total duration ───
        // The mission lifecycle spans: creation → planning → execution →
        // verification. The agent loop's result.durationMs only covers
        // execution (model + tool calls). The displayed duration must
        // reflect the FULL mission lifecycle, not just the agent loop.
        const missionStartTime = Date.now();

        // ─── Create a REAL Mission in the canonical RuntimeStore ───
        const mission = await agentStore.createMission({
          goal: input,
          mode: session.getMode(),
          projectRoot,
          sessionId: null,
          workspaceId: null,
          metadata: { source: "nl-mission", branch: freshBranch ?? branch ?? "unknown" },
        });
        missionId = mission.id;
        // Canonical RuntimeStore mission now exists — the durable record
        // tools/evidence attach to. Distinct from cockpit mission_initialized.
        perf.mark("mission_created");

        store.actions.addActivity({
          id: `act_${Date.now()}_mission`,
          ts: Date.now(),
          type: "info",
          tag: "MISSION",
          text: "Mission created",
        });

        // Mission lane model default: tool-execution missions prefer
        // litt-tools:4k (litt-coder:8k cannot sustain multi-round tool
        // use — verified in dogfood). Explicit env overrides win;
        // remote/catalog routing is untouched.
        const routed = routeForTarget(
          store, modelRuntime, signedIn, localLane, modelInput,
          // Complex missions (repository analysis, multi-file reasoning)
          // need the strongest installed model; simple single-tool missions
          // keep the tool-tuned default. See MISSION_STRONG_LOCAL_PREFERENCE.
          resolveMissionLocalModelRequest(localLane, store.state.selectedModel, {
            complex: !shouldSkipPlanning(input),
          }),
          profileHint,
        );
        perf.mark("route");
        // Routing trace — requested (brain/policy) vs resolved (route()).
        // The routing class suffix shows which latency-aware lane
        // steered AUTO selection (same convention as the CHAT path).
        const requestedModel = requestedBrainLabel(store, modelRuntime, signedIn);
        store.actions.addActivity({
          id: `act_${Date.now()}_route`,
          ts: Date.now(),
          type: "info",
          tag: "ROUTE",
          text: `${routed.label} · ${routingClass}`,
        });
        // Set the CONFIGURED model label — the actual ACTIVE model is
        // confirmed after streaming sees the runtime response model.
        store.actions.setActiveModel(routed.label);
        // Resolve the provider adapter from the routing decision.
        // Configured direct (BYOK) keys take precedence over the
        // OpenRouter fallback. See the CHAT path above for the full
        // contract — the same resolver serves both paths so routing
        // truth is identical across CHAT and MISSION.
        // ─── DIAGNOSTIC (MISSION path) — gated by LITT_DIAG=1 ───────
        if (process.env.LITT_DIAG === "1") {
          process.stderr.write(
            `[litt-diag][MISSION] selectedModelId=${store.state.selectedModel ?? "(null)"} ` +
            `routed.id=${routed.id} routed.servedBy=${routed.servedBy} ` +
            `routed.providerModelId=${routed.providerModelId ?? "(none)"} ` +
            `routed.openRouterModelId=${routed.openRouterModelId ?? "(none)"} ` +
            `hasOpenAIKey=${!!process.env.OPENAI_API_KEY} ` +
            `hasOpenRouterKey=${!!process.env.OPENROUTER_API_KEY}\n`,
          );
        }
        await awaitRemoteReady(store, client, store.state.executionTarget);
        const model = resolveModelProvider(store.state.executionTarget, client, routed, {
          tools: tools.list(),
        });
        if (model instanceof RemoteModelProvider) {
          currentRemoteModelRef.current = model;
          if (cancelRequestedRef.current) model.cancel();
        }
        // Truthful label: provider adapter READY, not an outbound request.
        // The actual request fires inside runAgentLoop below.
        perf.mark("provider_ready");
        if (process.env.LITT_DIAG === "1") {
          process.stderr.write(
            `[litt-diag][MISSION] adapter.providerId=${model.providerId} ` +
            `adapter.configuredModel=${model.configuredModel}\n`,
          );
        }
        // Set the ACTUAL served provider from the resolved adapter
        // BEFORE the request starts. `routed.servedBy` is routing
        // intent; `model.providerId` is execution truth. Setting it
        // here (not from servedBy) means the header never lies even if
        // the adapter fell back to OpenRouter or streaming throws early.
        store.actions.setActiveProvider(model.providerId);

        // Persist a streaming assistant message — live preview during
        // the mission. Finalized ONCE with result.content when the loop
        // completes. The mission body is the same canonical response
        // the user sees in CHAT — one brain, one rendering.
        missionAssistantMsgId = store.actions.addChatMessage({
          role: "assistant",
          content: "",
          ts: Date.now(),
          status: "streaming",
          requestedModel,
          resolvedModel: routed.label,
          servedModel: null,
          fallbackReason: routed.fallbackReason,
        });

        // ─── SEMANTIC PLANNING — plan BEFORE execution ───
        // The model generates a semantic execution plan. planMission()
        // persists it as MissionStep[] on the canonical RuntimeStore
        // BEFORE any tool runs. Tools then execute UNDER an existing
        // semantic step — they do NOT define the step. One step may
        // cover many tool calls; one tool may serve many steps.
        //
        // ─── Smart planning — skip for simple missions ───
        // Simple missions (single-action, bounded scope) skip the
        // ~2.1s planning round and go directly to execution with a
        // default single step. Complex missions use the full planner.
        let plan: { source: string; fallbackDomain?: string };
        let plannedSteps: Array<{ id: string; title: string; allowedActionScope: string[] }>;

        // Scratch-confined goals (every mentioned path under .litt/) mutate
        // only LiTT's gitignored workspace — repo health checks are not
        // proportional and must not be planned or auto-acquired.
        const scratchGoal = goalConfinedToScratch(input);
        const checksRequired =
          !scratchGoal &&
          (requiresProjectHealth(input) || detectMutationRequest(input));

        if (shouldSkipPlanning(input)) {
          // Simple mission — skip planning, create a default step.
          perf.mark("plan_skipped");
          store.actions.setHoloState("UNDERSTANDING");
          store.actions.addActivity({
            id: `act_${Date.now()}_plan`,
            ts: Date.now(),
            type: "info",
            tag: "PLAN",
            text: `Direct execution (simple mission) — skipping planning round`,
          });

          // Create a single default step on the mission. The step spec
          // still runs through normalizeSemanticPlan so a check-oriented
          // request ("run the typecheck") gets its evidence contract —
          // without it the gate cannot name the missing evidence and the
          // full health gate would run instead of the required check.
          const [defaultStepSpec] = normalizeSemanticPlan(
            [{ title: input.slice(0, 80), description: input, scope: "act" }],
            { checksRequired },
          );
          const missionNow = agentStore.getMission();
          if (missionNow && defaultStepSpec) {
            await agentStore.addMissionStep({
              title: defaultStepSpec.title,
              description: defaultStepSpec.description,
              requiredEvidence: defaultStepSpec.requiredEvidence,
              allowedActionScope: defaultStepSpec.scope ? [defaultStepSpec.scope] : ["act"],
            });
          }
          plan = { source: "skip", fallbackDomain: undefined };
          const m = agentStore.getMission();
          plannedSteps = (m?.steps ?? []).map((s) => ({
            id: s.id,
            title: s.title,
            allowedActionScope: s.allowedActionScope,
          }));
        } else {
          // Complex mission — use full semantic planning.
          store.actions.setHoloState("UNDERSTANDING");
          store.actions.addActivity({
            id: `act_${Date.now()}_plan`,
            ts: Date.now(),
            type: "info",
            tag: "PLAN",
            text: "Planning mission steps",
          });
          // Semantic planning boundary — planMission may call the model to
          // produce steps. Without this mark the planning round is hidden
          // inside the provider_ready → tool_start span. (plan_first_token
          // is not emitted: planMission does not stream deltas to the
          // controller, so a per-token mark would require architecture
          // changes — out of scope for this instrumentation pass.)
          perf.mark("plan_start");

          // Track when planning started so each live step line carries the
          // elapsed time from plan start (the planner's model round can be
          // slow on a local model — silence reads as a stall).
          const planStartedAt = Date.now();
          const planResult = await planMission({
            model,
            store: agentStore,
            goal: input,
            checksRequired,
            // Live planning summary — one PLAN line per persisted step as
            // soon as it exists, instead of waiting for the whole plan.
            onPlanStep: (step, index, total) => {
              const elapsed = ((Date.now() - planStartedAt) / 1000).toFixed(1);
              store.actions.addActivity({
                id: `act_${Date.now()}_pstep_${index}`,
                ts: Date.now(),
                type: "info",
                tag: "PLAN",
                text: `Step ${index + 1}/${total} · ${step.title} · ${elapsed}s`,
                ...(step.description ? { fullText: step.description } : {}),
              });
            },
            // Read-only goals get read-only plans: mutation-dependent
            // steps can never earn evidence and would guarantee a
            // verification failure (observed: "scan" failed on
            // "Apply approved repairs" having no possible evidence).
            mutationRequested: detectMutationRequest(input),
            abortSignal: turnAbort.signal,
            projectContext: {
              name: projectName ?? "unnamed",
              root: projectRoot,
              branch: freshBranch ?? branch ?? "unknown",
            },
          });
          plan = planResult.plan;
          plannedSteps = planResult.steps as Array<{ id: string; title: string; allowedActionScope: string[] }>;
          perf.mark("plan_end");
          // planMission makes 1–2 model.stream calls (one bounded retry
          // on an unparseable plan). planAttempts is recorded on the
          // mission metadata — count the REAL attempts, not an estimate.
          const planAttempts = (planResult.mission?.metadata?.plan as { attempts?: number } | undefined)?.attempts;
          perf.addCount("model_calls", typeof planAttempts === "number" ? planAttempts : 1);

          store.actions.addActivity({
            id: `act_${Date.now()}_plansteps`,
            ts: Date.now(),
            type: "info",
            tag: "PLAN",
            text: `Plan (${plan.source}${plan.fallbackDomain ? ` · ${plan.fallbackDomain}` : ""}): ${plannedSteps.length} steps — ${plannedSteps.map((s) => s.title).join(" → ")}`,
          });

          // Fallback plans are unproven (the model failed to plan) — make
          // the safety posture explicit in the activity feed.
          if (plan.source === "fallback") {
            const MUTATION_SCOPES = new Set(["repair", "implement", "act"]);
            const hasMutationStep = plannedSteps.some((s) =>
              s.allowedActionScope.some((scope) => MUTATION_SCOPES.has(scope)),
            );
            store.actions.addActivity({
              id: `act_${Date.now()}_planfallback`,
              ts: Date.now(),
              type: "info",
              tag: "PLAN",
              text: hasMutationStep
                ? "Fallback plan — mutation steps are approval-gated"
                : "Fallback plan is read-only — no automatic mutations",
            });
          }
        }

        // The semantic steps now exist on the canonical mission BEFORE
        // the first tool call. Execution begins; tools attach to steps.
        let currentStepId: string | null = null;

        // The model that actually served the LAST escalated step, if any.
        // `model.activeModel` only reflects the ORIGINAL provider client
        // resolved above — escalation hands subsequent calls to a brand
        // new provider instance (see createModelResolver in
        // escalation-adapter.ts) that controller.ts never holds a
        // reference to. Without this, the post-loop code below re-reads
        // the stale original client's activeModel and snaps the header
        // (and the final message's servedModel) back to the PRE-escalation
        // model even though the activity log already recorded — and the
        // run actually used — the escalated one.
        let escalatedModelId: string | null = null;

        // ─── Escalation wiring ───
        // Repeated model failures (tool/reasoning) automatically escalate
        // to a stronger verified model and the loop continues. This is the
        // Autopilot reliability path: a weak model that keeps failing gets
        // replaced mid-mission, preserving the same conversation/context.
        const escalationTracker = createEscalationTracker();
        const escalationHook = createEscalationHook(escalationTracker, modelRuntime, "coding");
        // Escalation-swapped models get the SAME native tool schemas —
        // a stronger model must never lose the project tools mid-mission.
        const modelResolver = createModelResolver(modelRuntime, tools.list());

        // ─── Evidence tracker + read-only verification ──────────
        // Read-only inspection missions (no mutation tools called) are
        // verified by their EVIDENCE — a successful project tool result —
        // not by running the full typecheck/test/build gate. Running the
        // full gate for an inspection would hold the mission in RUNNING
        // for minutes and proves nothing about the inspection. Mutating
        // missions keep the full gate.
        //
        // `project.run` is NOT a blanket mutation: it is the generic
        // command tool, and a read-only `git status` through it must
        // not flip the mission to "mutating" (which is what sent a
        // one-second Git inspection to the full test suite). The
        // tracker classifies each project.run call by its real command.
        //
        // Mutations also invalidate cached verification evidence, so a
        // check is never reused across a change.
        const verificationEvidenceCache = session.getVerificationEvidenceCache();
        // Fresh generation per mission — never inherit another
        // mission's check results.
        verificationEvidenceCache.invalidate();
        const evidenceTracker = createMissionEvidenceTracker(
          new Set(["project.write_file", "project.run"]),
          {
            cwd: projectRoot,
            onMutation: () => verificationEvidenceCache.invalidate(),
          },
        );
        // Pending mutation calls, keyed by toolCallId — filesTouched is
        // committed ONLY when the tool result reports success, so a
        // denied approval or failed write never inflates "N files
        // changed" (owner acceptance 2026-12-04).
        const pendingMutations = new Map<string, { toolId: string; file: string | null }>();
        // Did the user actually ask about project health? Only then may
        // a read-only mission be gated on the full suite.
        const healthRequested = requiresProjectHealth(input);
        // Goal-scoped evidence contracts: write/execute/verify/delete
        // operations the user explicitly asked for must each be proven
        // by their own tool evidence before the mission can report
        // success — a passed step on unrelated evidence is not enough.
        const goalContracts = deriveGoalEvidenceContracts(input);
        // Stateful fence-aware filter: raw tool_call protocol must never
        // leak into the live chat preview, even split across deltas.
        const toolCallFilter = createToolCallStreamFilter();

        // Agent execution loop boundary — the first outbound provider
        // request and all tool rounds happen inside runAgentLoop. This
        // separates planning (plan_start → plan_end) from execution.
        perf.mark("agent_loop_start");
        missionModelId = routed.id;
        missionModelStartMs = Date.now();

        // Cancel during planning must not roll into execution.
        if (missionAbort.aborted) {
          // Stale-turn guard: only cancel OUR mission in the shared
          // RuntimeStore — a superseded turn's abort must not kill the
          // newer turn's mission, and its cockpit writes are skipped.
          if (isLiveTurn(turn)) {
            if (agentStore.getMission()?.id === missionId) {
              await agentStore.cancelMission("Cancelled by user").catch(() => {});
            }
            store.actions.updateMissionState("CANCELLED", "Cancelled by user");
            store.actions.setMissionRuntimeProven(false);
            store.actions.failToolProgressMission();
            settled = true;
            settle("cancelled", { holoState: "CANCELLED", idleDelayMs: 2000 });
          }
          return;
        }

        // One mission budget covers the agent loop AND the post-loop
        // verification — a gate that outlives the deadline must fail,
        // not hang the mission in "verifying" forever.
        const missionBudgetMs = missionTimeoutFromEnv();
        const missionDeadlineTs = Date.now() + missionBudgetMs;
        const result = await runAgentLoop(modelInput, {
          model, tools, shell: session.getShell(),
          gateway,
          cwd: projectRoot, userId: "cli-user",
          mode: session.getMode(), maxRounds: 10,
          abortSignal: missionAbort,
          // LITT_MISSION_TIMEOUT_MS bounds the WHOLE loop — without it a
          // hung tool call or stalled stream spins "verifying" forever
          // (observed in dogfood). 0 = unbounded, previous behavior.
          totalTimeoutMs: missionBudgetMs,
          projectContext: {
            name: projectName ?? "unnamed",
            root: projectRoot,
            branch: freshBranch ?? branch ?? "unknown",
          },
          store: agentStore,
          // Prior completed chat turns from THIS cockpit session — a
          // mission trigger ("build it") often depends on context from
          // the conversation that preceded it (see buildPriorMessages doc).
          priorMessages,
          // ─── Wire the VerificationGate into the agent loop ───
          // This is the REAL repair/revalidation path: when the model
          // says "done", the loop runs the gate. If the gate fails,
          // the failures are fed back to the model as a repair request
          // and the loop continues. The model must actually fix the
          // failures and reach a state the runtime can prove.
          // Without this, the loop terminates on model "done" and the
          // controller runs the gate separately — no repair loop.
          // For read-only missions the gate proves EVIDENCE (fast);
          // for mutating missions it delegates to the full gate.
          verificationGate: new MissionVerificationGate({
            fullGate: session.getVerificationGate(),
            store: agentStore,
            emitter: (event) => session.emitAgentEvent(event),
            isReadOnly: evidenceTracker.isReadOnly,
            hasSuccessfulEvidence: evidenceTracker.hasSuccessfulEvidence,
        hasSuccessfulEvidenceType: evidenceTracker.hasSuccessfulEvidenceType,
            hasFailedEvidence: evidenceTracker.hasFailedEvidence,
            evidenceTypeState: evidenceTracker.evidenceTypeState,
            uncoveredStepTitles: () => uncoveredMissionSteps(agentStore.getMission()),
            evidenceSummary: evidenceTracker.summary,
            failedSummary: evidenceTracker.failedSummary,
            healthRequested: () => healthRequested,
            hasFailedHealthCheck: evidenceTracker.hasFailedHealthCheck,
            healthSummary: evidenceTracker.healthSummary,
            goalContracts: () => evidenceTracker.goalContractStates(goalContracts),
            scratchScoped: () => scratchGoal,
          }),
          // ─── Wire the EscalationHook into the agent loop ───
          // The mission id + model id + resolver let the loop track
          // per-mission failures and swap to a stronger model when
          // the threshold is reached. The loop continues with the
          // new model — no mission restart, no context loss.
          escalation: escalationHook,
          missionId: mission.id,
          modelId: routed.id,
          modelResolver,
          taskKind: "coding",
          onModelStream: (event) => {
            // Model prose (deltas) do NOT go into the activity feed,
            // but DO stream into the chat transcript as a live preview.
            // Suppress tool_call/json protocol markup — never dump
            // model protocol internals to the transcript.
            if (event.type === "delta") {
              const visible = toolCallFilter.next(event.text);
              if (!visible) return;
              perf.mark("first_token");
              if (missionAssistantMsgId) store.actions.appendAssistantDelta(missionAssistantMsgId, visible);
            }
          },
          onToolStream: (chunk: StreamChunk) => {
            session.emitAgentEvent({
              type: "tool_stream",
              ts: chunk.ts,
              data: { stream: chunk.stream, text: chunk.text },
            });
          },
          emitter: (event: RuntimeEvent) => {
            // Route agent events through the canonical event bus.
            session.emitAgentEvent(event);

            if (event.subtype === "agent_tool_call") {
              const toolId = (event.data as { toolId?: string }).toolId ?? "unknown";
              perf.mark(`tool_start:${toolId}`);
              // The loop emits toolCallId at the event's top level.
              const toolCallId = (event as { toolCallId?: string }).toolCallId
                ?? (event.data as { toolCallId?: string }).toolCallId
                ?? "";
              // Record the tool invocation for honest summaries
              // (e.g. "2 tools used" for read-only missions).
              store.actions.addMissionTool(toolId);

              // Track mutation/evidence state synchronously — the
              // verification gate reads it when the loop calls verify().
              evidenceTracker.recordToolCall(
                toolId,
                (event.data as { inputs?: Record<string, unknown> }).inputs ?? null,
              );

              // Mutation accounting defers to the RESULT: a call that is
              // denied or fails changed nothing. Stash the real file
              // path (never the tool id — filesTouched is a file list)
              // keyed by toolCallId for the paired agent_tool_result.
              const MUTATION_TOOLS = new Set(["project.write_file", "project.run"]);
              const EXECUTION_TOOLS = new Set(["project.build", "project.test", "project.typecheck", "project.check", "project.run"]);
              if (MUTATION_TOOLS.has(toolId)) {
                const inputs = (event.data as { inputs?: Record<string, unknown> }).inputs ?? {};
                const file = typeof inputs.file === "string" ? inputs.file
                  : typeof inputs.path === "string" ? inputs.path
                    : null;
                if (toolCallId) {
                  pendingMutations.set(toolCallId, { toolId, file });
                } else if (file) {
                  // No correlation id — keep the legacy immediate record
                  // rather than dropping the mutation entirely.
                  store.actions.addMissionFile(file);
                }
              } else if (EXECUTION_TOOLS.has(toolId)) {
                store.actions.addMissionCommand(toolId);
              }

              // Attach this tool call to an existing semantic step.
              // resolveStepForTool picks the current working step, or
              // the first pending step whose scope matches the tool,
              // or the first pending step (sequential progression).
              const missionNow = agentStore.getMission();
              if (missionNow) {
                const stepId = resolveStepForTool(missionNow.steps, toolId, currentStepId);
                if (stepId && stepId !== currentStepId) {
                  currentStepId = stepId;
                  agentStore.setCurrentStep(stepId).catch(() => {});
                }
                // Record the tool call against the step's toolHistory.
                // Status is "pending" — the result arrives in
                // agent_tool_result and updates the record truthfully.
                if (stepId && toolCallId) {
                  attachToolToStep(agentStore, stepId, {
                    toolId,
                    toolName: (event.data as { tool?: string }).tool ?? toolId,
                    toolCallId,
                    toolRunId: `agent_${toolCallId}`,
                  }).catch(() => {});
                }
              }

            } else if (event.subtype === "agent_tool_result") {
              const success = (event.data as { success?: boolean }).success ?? true;
              const toolName = (event.data as { tool?: string }).tool ?? "unknown";
              const toolId = (event.data as { toolId?: string }).toolId ?? "";
              perf.mark(`tool_end:${toolId}`);
              const message = (event.data as { message?: string }).message ?? "";
              const durationMs = (event.data as { durationMs?: number }).durationMs;

              // Commit deferred mutation accounting — ONLY on success.
              // A denied approval or failed write changed no files, so
              // it must not appear in "N files changed".
              const resultCallId = (event as { toolCallId?: string }).toolCallId
                ?? (event.data as { toolCallId?: string }).toolCallId
                ?? "";
              const pendingMutation = resultCallId ? pendingMutations.get(resultCallId) : undefined;
              if (resultCallId) pendingMutations.delete(resultCallId);
              if (pendingMutation) {
                if (success && pendingMutation.file) {
                  store.actions.addMissionFile(pendingMutation.file);
                } else if (success && pendingMutation.toolId === "project.run") {
                  store.actions.addMissionCommand(pendingMutation.toolId);
                }
              }

              // Record the truthful outcome for the evidence gate.
              evidenceTracker.recordToolResult(toolId, success, message, currentStepId);

              // Record evidence on the current step — tools contribute
              // evidence to the step, they do NOT define the step.
              // Use the canonical evidence type for this tool so step
              // requiredEvidence can be checked.
              if (currentStepId) {
                const evidenceType = toolToEvidenceType(toolId);
                const evidenceRecorded = agentStore.addMissionEvidence({
                  stepId: currentStepId,
                  type: evidenceType,
                  source: toolName,
                  summary: message.slice(0, 200),
                  success,
                  metadata: { durationMs, toolName, toolId },
                });

                // Update the action record with the truthful result.
                // This transitions the record from "pending" to
                // "success" or "failed". A failed record stays failed.
                const toolCallIdFromCall = (event as { toolCallId?: string }).toolCallId
                  ?? (event.data as { toolCallId?: string }).toolCallId
                  ?? "";
                if (toolCallIdFromCall) {
                  updateToolResultOnStep(agentStore, currentStepId, toolCallIdFromCall, {
                    success,
                    message,
                    durationMs,
                  }).catch(() => {});
                }

                // A failed tool does NOT fail the step here — the
                // failure is recorded on the action record + evidence,
                // and finalizeMissionRun owns terminal step truth. A
                // step can recover through the state machine when a
                // later call succeeds.
                if (!success) {
                  evidenceRecorded.catch(() => {});
                } else {
                  // Successful tool — check if the current step's
                  // requiredEvidence is now satisfied. If so, advance
                  // the step (working → passed, open next step).
                  // This is the REAL semantic progression: steps
                  // advance when their evidence contract is met, not
                  // on every tool success.
                  // Evidence must be durably recorded before semantic
                  // progression checks the step's evidence contract.
                  evidenceRecorded
                    .then(() =>
                      progressMissionStepAfterTool(agentStore, {
                        success: true,
                        toolId,
                      }),
                    )
                    .then((advanced) => {
                      if (advanced?.openedStepId) {
                        currentStepId = advanced.openedStepId;
                        // MISSION PROGRESS — a real semantic step advanced
                        // because its evidence contract was met. Show which
                        // step is now open and how long the mission has run.
                        const nowMission = agentStore.getMission();
                        const idx = nowMission
                          ? nowMission.steps.findIndex((s) => s.id === advanced.openedStepId)
                          : -1;
                        if (nowMission && idx >= 0) {
                          const elapsed = ((Date.now() - missionStartTime) / 1000).toFixed(1);
                          act(
                            store,
                            `Progress ${idx + 1}/${nowMission.steps.length} · ${nowMission.steps[idx].title} · ${elapsed}s`,
                            "info",
                            "working",
                            "PROGRESS",
                          );
                        }
                      }
                    })
                    .catch(() => {});
                }
              }
            } else if (event.subtype === "model_escalated") {
              // Escalation event — surface it in the activity feed and
              // update the active model label to the new (stronger) model.
              const fromModelId = (event.data as { fromModelId?: string }).fromModelId ?? "unknown";
              const toModelId = (event.data as { toModelId?: string }).toModelId ?? "unknown";
              const reason = (event.data as { reason?: string }).reason ?? "";
              store.actions.addActivity({
                id: `act_${Date.now()}_escalate`,
                ts: Date.now(),
                type: "info",
                tag: "ESCALATE",
                text: `${fromModelId} → ${toModelId}`,
              });
              store.actions.setActiveModel(toModelId);
              escalatedModelId = toModelId;
              // Log the full reason for audit.
              store.actions.addActivity({
                id: `act_${Date.now()}_escalate_reason`,
                ts: Date.now(),
                type: "info",
                tag: "ESCALATE",
                text: reason.slice(0, 120),
              });
            }
          },
        });
        // Stale-turn guard: if this turn was superseded while the agent
        // loop ran, ALL post-loop writes below (transcript finalize,
        // latency, mission state, verification) must be skipped — the
        // newer turn owns the cockpit. The finally still reconciles
        // settle bookkeeping for THIS token only.
        if (!isLiveTurn(turn)) return;
        // Canonical latency record — the same durationMs the transcript
        // shows. Prefer escalatedModelId: model.activeModel only reflects
        // the original (pre-escalation) provider client's own last call.
        const lastServedModelId = escalatedModelId ?? model.activeModel;
        perf.addCount("model_rounds", result.rounds);
        perf.addCount("tool_calls", result.toolCalls.length);
        recordLatency(
          lastServedModelId ?? routed.id,
          routingClass,
          result.durationMs,
          result.termination === "complete",
        );
        const missionTail = toolCallFilter.flush();
        if (missionTail && missionAssistantMsgId) {
          store.actions.appendAssistantDelta(missionAssistantMsgId, missionTail);
        }

        // The loop finishing must NEVER pass a step — only real tool
        // evidence (progressMissionStepAfterTool) or the proven
        // verification path may advance a step.
        if (lastServedModelId) store.actions.setActiveModel(lastServedModelId);
        // Re-affirm the served provider post-completion (idempotent —
        // already set pre-stream from model.providerId execution truth).
        store.actions.setActiveProvider(model.providerId);

        // ─── Finalize the assistant message ONCE ───
        // result.content is the canonical final response (tool_call
        // blocks stripped by the agent loop). Persist it exactly once.
        // An empty result.content is rendered as an explicit error —
        // never a blank completed turn.
        {
          const finalContent = result.content.trim()
            ? result.content
            : "LiTT returned an empty response. The mission turn was not completed.";
          const finalStatus: "complete" | "error" =
            result.termination === "complete" ? "complete" : "error";
          perf.mark("finalize");
          if (missionAssistantMsgId) {
            store.actions.finalizeAssistantMessage(missionAssistantMsgId, {
              content: finalContent,
              status: finalStatus,
              servedModel: lastServedModelId,
              durationMs: result.durationMs,
            });
          }
        }

        // ─── Cancelled runs settle CANCELLED — never re-verified ───
        // The operator stopped this run (Esc). It did not complete and
        // is NOT a failure: the VERIFYING phase and the session.verify()
        // fallback below must be skipped — otherwise a cancelled mission
        // still runs the full check suite (observed: a 3s cancel became
        // ~46s of gate work) and reports a dishonest FAILED instead of
        // CANCELLED.
        const userCancelled = result.termination === "cancelled";

        // ─── VerificationGate owns completion ───
        // The agent loop already ran the gate (if configured). Use the
        // loop's verification result if available — it contains the
        // repair/revalidation outcome. Only run the gate separately if
        // the loop didn't (e.g. no gate was configured).
        if (!userCancelled) {
          store.actions.setHoloState("VERIFYING");
          store.actions.updateMissionState("VERIFYING");
          store.actions.addActivity({
            id: `act_${Date.now()}_verify`,
            ts: Date.now(),
            type: "info",
            tag: "VERIFY",
            text: "Running verification gate",
          });

          await agentStore.setMissionVerifying();
        }

        let verificationSummary = "Verification not run";
        let verification: VerificationResult | null = null;

        if (!userCancelled) try {
          // Use the loop's verification result if it ran the gate.
          // When the loop terminated WITHOUT running the gate (honest
          // failure report, max rounds) a read-only inspection mission
          // must fail honestly — never fall back to the full build/test
          // gate, which would spend minutes and could "prove" the
          // mission complete via an unrelated passing build.
          // Surface WHY the loop ended — "(error)" alone hides whether it
          // was unknown-tool retries, an empty response, or a deadline.
          // result.content carries the loop's own honest explanation.
          const loopDetail =
            result.termination !== "complete" && result.content.trim()
              ? ` Loop ended (${result.termination}): ${result.content.trim().slice(0, 400)}`
              : "";
          verification = result.verification
            ? { ...result.verification, message: result.verification.message }
            : evidenceTracker.isReadOnly()
              ? {
                  proven: false,
                  status: "failed",
                  checks: [],
                  totalDurationMs: 0,
                  // The loop ended without producing a verification
                  // verdict. Say exactly that — the old wording asserted
                  // "no successful tool evidence was collected" even when
                  // evidence HAD been collected and only the verdict was
                  // missing (measured 2026-12-10).
                  message: `Repository inspection ended without a verification verdict (${result.termination}) — no success is being claimed.${loopDetail}`,
                  runId: "verify_not_run",
                  ranChecks: [],
                  skippedChecks: [],
                }
              : await verifyWithinMissionBudget(session, missionDeadlineTs, missionBudgetMs);
          verificationSummary = verification.message;

          await agentStore.addMissionEvidence({
            stepId: null,
            type: "verification_result",
            source: "VerificationGate",
            summary: verification.message,
            success: verification.proven,
            metadata: {
              proven: verification.proven,
              ranChecks: verification.ranChecks,
              skippedChecks: verification.skippedChecks,
              totalDurationMs: verification.totalDurationMs,
              checks: verification.checks.map((c) => ({
                id: c.id,
                status: c.status,
                exitCode: c.exitCode,
                message: c.message,
              })),
            },
          });

          store.actions.addActivity({
            id: `act_${Date.now()}_vresult`,
            ts: Date.now(),
            type: verification.proven ? "verification.passed" : "verification.failed",
            tag: verification.proven ? "PASS" : "FAIL",
            text: verification.proven
              ? `Verification PROVEN — ${verification.ranChecks.join(", ")}`
              : `Verification FAILED — ${verification.checks.filter((c) => c.status !== "skipped" && c.status !== "success").map((c) => c.id).join(", ")}`,
            fullText: verification.message,
          });
        } catch (verifyErr) {
          verificationSummary = `Verification error: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`;
          store.actions.addActivity({
            id: `act_${Date.now()}_verr`,
            ts: Date.now(),
            type: "error",
            tag: "ERROR",
            text: "Verification gate error",
            fullText: verificationSummary,
          });
        }

        // ─── Mission delta + read-only classification (dogfood P0) ──
        // Compare the terminal git snapshot against the baseline captured
        // at mission start. Pre-existing dirty files are NEVER attributed
        // to this mission. Read-only missions never claim a verification
        // gate ran on code changes.
        {
          const gs = getGitState(projectRoot);
          const delta = computeMissionDelta(
            missionBaselineFiles,
            porcelainPaths(gs.porcelain),
          );
          store.actions.setMissionDelta(delta.changed);
          store.actions.setMissionReadOnly(evidenceTracker.isReadOnly());
        }

        // ─── Mission completion — driven by VerificationGate, not model ───
        // Display the FULL mission duration (creation → verification),
        // not just the agent loop duration. The agent loop's
        // result.durationMs only covers model+tool execution; the
        // mission total includes planning, mission creation, and
        // verification gate time.
        const missionTotalMs = Date.now() - missionStartTime;
        const agentLoopMs = result.durationMs;
        const seconds = (missionTotalMs / 1000).toFixed(1);
        const agentSeconds = (agentLoopMs / 1000).toFixed(1);
        const finalized = await finalizeMissionRun({
          store: agentStore,
          termination: result.termination,
          verification,
          readOnly: evidenceTracker.isReadOnly(),
        });
        // Re-check liveness after the awaited finalize — a newer turn
        // may have superseded this one during verification.
        if (!isLiveTurn(turn)) return;
        if (finalized.outcome === "complete") {
          store.actions.updateMissionState("COMPLETE");
          store.actions.setMissionRuntimeProven(true);
          store.actions.completeToolProgressMission();
          settled = true;
          store.actions.addActivity({
            id: `act_${Date.now()}_done`,
            ts: Date.now(),
            type: "agent.complete",
            tag: "DONE",
            text: `Mission verified · ${seconds}s${agentSeconds !== seconds ? ` (agent ${agentSeconds}s)` : ""}`,
            fullText:
              `Mission ${mission.id} completed with runtime verification.\n${verificationSummary}\n\n` +
              formatEvidenceBackedCompletion({
                verified: true,
                termination: result.termination,
                toolCalls: result.toolCalls,
                mission: agentStore.getMission(),
                durationMs: missionTotalMs,
              }),
          });
          settle("complete", { holoState: "COMPLETE", idleDelayMs: 2000 });
        } else if (finalized.outcome === "cancelled") {
          store.actions.updateMissionState("CANCELLED", finalized.summary);
          store.actions.setMissionRuntimeProven(false);
          store.actions.failToolProgressMission();
          settled = true;
          store.actions.addActivity({
            id: `act_${Date.now()}_done`,
            ts: Date.now(),
            type: "agent.stopped",
            tag: "CANCEL",
            text: `Mission cancelled · ${seconds}s`,
            fullText: `Mission ${mission.id} cancelled by user.`,
          });
          settle("cancelled", { holoState: "CANCELLED", idleDelayMs: 2000 });
        } else {
          store.actions.updateMissionState("FAILED", verificationSummary);
          store.actions.setMissionRuntimeProven(false);
          store.actions.failToolProgressMission();
          settled = true;
          store.actions.addActivity({
            id: `act_${Date.now()}_done`,
            ts: Date.now(),
            type: "agent.stopped",
            tag: "FAIL",
            text: `Mission not verified · ${seconds}s${agentSeconds !== seconds ? ` (agent ${agentSeconds}s)` : ""}`,
            fullText:
              `Mission ${mission.id} could not be verified.\nAgent termination: ${result.termination}\n${verificationSummary}\n\n` +
              formatEvidenceBackedCompletion({
                verified: false,
                termination: result.termination,
                toolCalls: result.toolCalls,
                mission: agentStore.getMission(),
                durationMs: missionTotalMs,
              }),
          });
          settle("failed", { holoState: "FAILED", idleDelayMs: 2000 });
        }
        persistSession();
      } catch (err) {
        // Fail-closed planning (MissionPlanningError) is already an
        // honest, user-facing message — surface it verbatim so the
        // planning failure is unmistakable instead of a blank SERVED.
        const errText = err instanceof MissionPlanningError
          ? err.message
          : `Agent error: ${err instanceof Error ? err.message : String(err)}`;
        if (missionModelId && missionModelStartMs) {
          recordLatency(missionModelId, routingClass, Date.now() - missionModelStartMs, false);
        }
        if (!isLiveTurn(turn)) {
          // Superseded turn — a late failure must not write cockpit
          // state or touch the canonical mission owned by the newer turn.
          return;
        }
        store.actions.addActivity({
          id: `act_${Date.now()}_err`,
          ts: Date.now(), type: "error", tag: "ERROR",
          text: truncateActivity(errText, 60),
          fullText: err instanceof Error ? `${errText}\nStack: ${err.stack ?? "(no stack)"}` : errText,
        });
        // Finalize the streaming assistant message as an ERROR —
        // never leave it blank or partially streamed.
        perf.mark("finalize");
        if (missionAssistantMsgId) {
          store.actions.finalizeAssistantMessage(missionAssistantMsgId, {
            content: errText,
            status: "error",
          });
        }
        store.actions.updateMissionState("FAILED", errText);
        store.actions.failToolProgressMission();
        settled = true;
        settle("failed", { holoState: "FAILED", idleDelayMs: 2000 });
        // Fail the canonical mission if THIS turn created it and it is
        // still the store's active mission — never a newer turn's mission.
        const agentStore = session.getStore();
        const m = agentStore.getMission();
        if (m && m.id === missionId) {
          await agentStore.failMission(errText).catch(() => {});
        }
      } finally {
        if (isLiveTurn(turn)) currentRemoteModelRef.current = null;
        // The canonical transition out of a run — no terminal outcome
        // (success, failed, cancelled, timeout, provider/tool/planning
        // error, transport stall) may leave the shell visually Working.
        // Scoped to THIS turn: a stale turn's finally must not write
        // mission state belonging to a newer live turn.
        if (isLiveTurn(turn) && !settled) {
          store.actions.updateMissionState("FAILED", "Mission ended without a terminal outcome");
          store.actions.failToolProgressMission();
          settle("failed", { holoState: "FAILED", idleDelayMs: 2000 });
          settled = true;
        }
      }
      perf.end("mission");
      return;
    }

    // Reached only in LOCAL mode when the local daemon is unavailable —
    // "remote" is always modelExecutionAvailable (see above), so this
    // branch never fires for a normal signed-in customer session.
    store.actions.addActivity({
      id: `act_${Date.now()}`,
      ts: Date.now(),
      type: "info",
      text: "LOCAL mode: the local model daemon (Ollama/LM Studio) is not available. Start Ollama with a model installed, or use /remote for cloud execution.",
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, store, onExit, approvalBridge, persistSession, openDiffViewer, newSession, runShipCommit, toggleMode]);

  // Keep submitRef pointing at the latest submit (self-recursion).
  useEffect(() => {
    submitRef.current = submit;
  }, [submit]);

  const handleApproval = useCallback(async (approved: boolean, scope: "once" | "session" = "once") => {
    const prompt = store.state.approvalPrompt;
    if (!prompt) return;

    store.actions.clearApproval();

    if (approved) {
      store.actions.addActivity({
        id: `act_${Date.now()}`,
        ts: Date.now(),
        type: "approval.granted",
        runId: prompt.runId,
        toolCallId: prompt.toolCallId,
        text: `approved: ${prompt.action}`,
      });
    } else {
      store.actions.addActivity({
        id: `act_${Date.now()}`,
        ts: Date.now(),
        type: "approval.denied",
        runId: prompt.runId,
        toolCallId: prompt.toolCallId,
        text: `denied: ${prompt.action}`,
      });
    }

    // Resolve the gateway's pending approval promise.
    // The gateway will then verifyApproval() → VerifiedApproval → continue.
    // The UI only provides the boolean — never the VerifiedApproval itself.
    // "session" scope records a command-class grant so identical safe-class
    // requests stop re-prompting (Approve similar / [⇧a]).
    approvalBridge.decide(approved, scope);

    // Don't set IDLE here — the gateway execution is still in flight.
    // The submit() callback will set the final holo state when
    // gateway.execute() returns with the actual result.
  }, [store, approvalBridge]);

  return {
    submit,
    handleApproval,
    persistSession,
    toggleMode,
    openPalette,
    openFailureView,
    openContext,
    attachToken,
    openDiffViewer,
    diffRefreshKey,
    revertFile,
    openFileInEditor,
    acceptDiff,
    switchWorkspace,
    restoreSession,
    newSession,
    clearConversation,
    runShipVerify,
    runShipCommit,
    cancelRemoteModel,
    cancelActiveRun,
  };
}
