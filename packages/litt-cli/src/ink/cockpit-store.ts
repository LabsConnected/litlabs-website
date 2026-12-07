/**
 * CockpitStore — UI state only.
 *
 * This store holds ONLY presentation state: active run, selected panel,
 * command history, connection state, and the current approval prompt.
 *
 * It NEVER duplicates canonical runtime state. Runtime truth (phase,
 * runId, toolCallId, results) comes from RuntimeClient events and is
 * rendered directly. This store only tracks what the UI needs to know
 * about itself (which panel is selected, what the user typed, etc).
 */

import { useState, useCallback, useEffect, useRef } from "react";
import { ChatTranscriptStore } from "./chat-transcript-store.js";
import { ToolProgressStore, type ToolProgressSnapshot } from "./tool-progress-store.js";
import { WorkstreamStore, type WorkstreamSnapshot } from "./workstream-store.js";
import { FocusEpochTracker } from "./focus-state.js";
import { resolveExecutionTarget, resolveLocalOnly } from "../lib/execution-target.js";
import {
  loadModelPrefs,
  saveModelPrefs,
  getDefaultPrefsPath,
  type ModelPrefs,
} from "../lib/provider-registry.js";
import { reconcileActivity } from "./activity-reconciler.js";
import {
  buildRunFence,
  isExecutionFenced as isFencedRun,
  isRetiredRun,
  retireRunIds,
  shouldApplyHoloState,
  type RunFence,
} from "./run-fence.js";
import { resolveModelDefault, type ModelDefaultSource } from "../lib/model-default.js";
import { pullAccountModelDefault } from "../lib/account-model-sync.js";
import { getAuthSession } from "../lib/auth/auth-session.js";
import type { ApprovalPreview } from "../lib/approval-preview.js";

export type CockpitPanel = "runtime" | "terminal" | "memory" | "agent" | "model" | "gateway" | "credentials";

/**
 * Full agent lifecycle states.
 * These map to the real runtime phases, not generic IDLE/READY.
 */
export type HoloState =
  | "IDLE"
  | "UNDERSTANDING"
  | "PLANNING"
  | "READING"
  | "EDITING"
  | "RUNNING"
  | "TESTING"
  | "VERIFYING"
  | "APPROVAL"
  | "COMPLETE"
  | "FAILED"
  | "CANCELLED"
  | "TIMEOUT";

// Backward-compat aliases (old code may reference these)
export type { HoloState as HoloStateLegacy };

export interface ApprovalPrompt {
  runId: string;
  toolCallId: string;
  toolId: string;
  action: string;
  risk: string;
  scope: string;
  /** Epoch ms when this approval was requested — drives the wait timer. */
  since: number;
  /** Total approvals pending (this one + queued behind it). */
  depth: number;
  /** What a project.write_file approval would do — new file or a diff
   *  against what's on disk now. Absent for non-write actions, or when
   *  there was nothing safe/readable to preview. */
  preview?: ApprovalPreview;
  /** The runtime proved this command cannot modify state — the badge must
   *  read READ, not WRITE. The human is still asked. */
  readOnly?: boolean;
}

/**
 * Chat transcript message — the canonical assistant/user conversation.
 *
 * This is the PERSISTED response body. The activity feed is a truncated
 * operator log; the transcript is the full, rendered assistant content.
 *
 * Lifecycle:
 *   - On submit: a "user" message is appended.
 *   - During streaming: an "assistant" message with status "streaming"
 *     is appended and its body grows as deltas arrive (live preview).
 *   - On completion: the streaming message is finalized to status
 *     "complete" with result.content (the canonical final response,
 *     persisted ONCE — never duplicated).
 *   - On error: the streaming message is finalized to status "error"
 *     with the error text (never blank).
 *
 * Routing trace (assistant messages only):
 *   - requestedModel: the brain/policy label (what the user configured)
 *   - resolvedModel:  the routed model label (what route() picked)
 *   - servedModel:    the model the provider actually served (after
 *     streaming confirms it; null until then)
 *   - fallbackReason: why the resolved model differs from the requested
 *     policy, if applicable (null when the policy was honored exactly)
 */
export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  ts: number;
  status: "streaming" | "complete" | "error" | "cancelled";
  /** Routing trace — assistant messages only. */
  requestedModel?: string;
  resolvedModel?: string;
  servedModel?: string | null;
  fallbackReason?: string | null;
  /** Turn duration (ms) — stamped once at finalize; drives the
   *  collapsed "Model · 9.0s" routing footer. */
  durationMs?: number | null;
}

/**
 * Activity vocabulary — the tiny semantic set the shell renders.
 * The whole runtime surface maps onto these five glyphs:
 *   → working   ✓ success   ! warning   × failed   ◆ decision
 */
export type ActivitySemantic = "working" | "success" | "warning" | "failed" | "decision";

/**
 * Activity entry — operator feed format.
 * tag is the short verb (THINK, ROUTE, READ, EDIT, RUN, PASS, VERIFY, etc.)
 * semantic is the tiny-vocabulary classification used by the shell feed.
 */
export interface ActivityEntry {
  id: string;
  ts: number;
  type: string;
  tag?: string;
  semantic?: ActivitySemantic;
  runId?: string;
  toolCallId?: string;
  /** Display text — truncated for the feed. */
  text: string;
  /** Full untruncated text — preserved for /activity, /run <id>, debugging. */
  fullText?: string;
  stream?: "stdout" | "stderr";
}

/**
 * Mission tracking — the real runtime lifecycle of a task.
 */
export interface MissionState {
  /** The mission text (what the user asked) */
  text: string;
  /** Short run ID */
  runId: string | null;
  /** Current lifecycle state */
  state: HoloState;
  /** Mission start timestamp */
  startedAt: number | null;
  /** Mission end timestamp */
  endedAt: number | null;
  /** Files touched during this mission */
  filesTouched: string[];
  /** Commands executed during this mission */
  commandsExecuted: string[];
  /** Test results (if any) */
  testResults: { passed: number; failed: number; total: number } | null;
  /** Typecheck status */
  typecheckPassed: boolean | null;
  /** Build status */
  buildPassed: boolean | null;
  /** Runtime verification proven */
  runtimeProven: boolean | null;
  /** Git porcelain file paths captured at mission start — the baseline
   *  pre-existing repo state. NEVER attributed to this mission. */
  baselineGitFiles: string[];
  /** Files changed BY this mission (baseline vs terminal git snapshot).
   *  null until the mission reaches a terminal state. */
  missionDeltaFiles: string[] | null;
  /** True when the mission only read (no mutation tools succeeded).
   *  Read-only missions NEVER claim "verification passed" for code
   *  changes — they were not executing a verification gate. */
  readOnly: boolean | null;
  /** Every tool id invoked during the mission (for honest summaries). */
  toolsUsed: string[];
  /** The failure reason when the mission reaches FAILED/CANCELLED/TIMEOUT.
   *  null for successful or still-running missions. */
  failureReason?: string | null;
}

/**
 * Terminal failure record — the persisted "what failed last" truth for
 * the `v View` failure overlay. holoState returns to IDLE after the
 * display delay, and chat-lane failures never create a MissionState at
 * all, so neither the footer nor the overlay can rely on those alone.
 * This record survives the idle transition and is cleared when the next
 * turn begins (beginTurn) or the session view is reset (clearMission).
 */
export interface TerminalFailure {
  /** The terminal holo state that produced this record. */
  state: "FAILED" | "CANCELLED" | "TIMEOUT";
  /** Epoch ms when the terminal state was recorded. */
  failedAt: number;
  /** The request text of the turn that produced this record. The failure
   *  overlay renders THIS — never "the newest user message" — so a cancel
   *  followed by a successful request cannot re-label the cancellation
   *  with the newer request (Android U3 physical-qualification defect). */
  task?: string | null;
  /** Canonical run id at failure time — scopes the diagnostic log to the
   *  run that actually failed. */
  runId?: string | null;
}

/**
 * Canonical mission projection — a lightweight projection of
 * RuntimeStore.mission that the UI renders directly. This is NOT
 * a competing authority — it's a render cache of canonical truth.
 *
 * RuntimeStore.mission remains the single source of truth.
 * The useRuntimeMissionProjection hook updates this from canonical
 * mission:* events.
 */
export interface CanonicalMissionProjection {
  /** Mission ID from RuntimeStore.mission.id */
  id: string;
  /** Mission goal from RuntimeStore.mission.goal */
  goal: string;
  /** Mission status from RuntimeStore.mission.status */
  status: string;
  /** Current step ID from RuntimeStore.mission.currentStepId */
  currentStepId: string | null;
  /** Steps projected from RuntimeStore.mission.steps */
  steps: Array<{
    id: string;
    title: string;
    status: string;
    sequence: number;
  }>;
  /** Verification proven — from mission evidence */
  verificationProven: boolean | null;
  /** Mission was restored from disk on startup */
  restored: boolean;
  /** Completion reason (if complete) */
  completionReason: string | null;
  /** Failure reason (if failed) */
  failureReason: string | null;
}

/**
 * Intent classification — how LiTT treats user input.
 *   chat     — casual conversation, questions, greetings
 *   command  — slash commands
 *   mission  — tasks that require tools/execution
 */
export type Intent = "chat" | "command" | "mission";

/**
 * Runtime connectivity — each layer is independent truth.
 * Local runtime being ready does NOT imply remote is connected.
 */
export type LocalRuntimeState = "starting" | "ready" | "error";
export type RemoteRuntimeState = "offline" | "connecting" | "connected" | "reconnecting" | "error";
/** Where the MODEL provider executes — see lib/execution-target.ts.
 *  Independent of localRuntime (local TOOL execution, always ready) and
 *  remoteRuntime (Socket.IO transport connectivity). */
export type ExecutionTarget = "local" | "remote";

export interface CockpitUIState {
  selectedPanel: CockpitPanel;
  holoState: HoloState;
  commandHistory: string[];
  historyIndex: number;
  approvalPrompt: ApprovalPrompt | null;
  activityLog: ActivityEntry[];
  /** @deprecated Use localRuntime + remoteRuntime for granular truth */
  connected: boolean;
  /** Local RuntimeSession readiness — always available (TOOL execution) */
  localRuntime: LocalRuntimeState;
  /** Remote terminal-server connection state — independent of local */
  remoteRuntime: RemoteRuntimeState;
  /** Where the MODEL provider executes for this session — switchable
   *  at runtime via /local and /remote commands. NOT the same thing as
   *  remoteRuntime (transport) or localRuntime (tool execution). */
  executionTarget: ExecutionTarget;
  /** Whether emergency/offline mode is active (LITT_LOCAL_ONLY=1).
   *  When true, model/remote/cloud paths are hard-blocked. Fixed for
   *  the session — changing requires a restart. */
  localOnly: boolean;
  currentRunId: string | null;
  selectedModel: string | null;
  routingMode: RoutingMode;
  modelDefaultSource: ModelDefaultSource;
  activeModel: string | null;
  activeProvider: string | null;
  /** Mission tracking — null when no mission is active */
  missionState: MissionState | null;
  /** Last completed mission (retained for display) */
  lastCompletedMission: MissionState | null;
  /** Last terminal failure (chat, tool, mission, timeout, cancel) —
   *  persists after holoState returns to IDLE so `v View` stays truthful. */
  lastFailure: TerminalFailure | null;
  /** Canonical mission projection from RuntimeStore.mission.
   *  This is a render cache — RuntimeStore.mission is the authority. */
  canonicalMission: CanonicalMissionProjection | null;
  /** CHAT processing flag — independent of mission holoState.
   *  CHAT does NOT use UNDERSTANDING/PLANNING/etc. It sets isProcessing
   *  to block the composer while keeping holoState = IDLE. */
  isProcessing: boolean;
  /** Live git branch — refreshed before each submit to match tool truth. */
  branch: string;
  /** Chat transcript — persisted assistant/user conversation body.
   *  Survives rerender and overlay open/close. Bounded to last 50 messages. */
  chatTranscript: ChatMessage[];
  /** Tool progress — structured per-tool execution state for the current
   *  mission. Fills the main content area during tool execution so the
   *  shell shows live progress instead of an empty streaming placeholder.
   *  Mirrored from the pure ToolProgressStore (testable without React). */
  toolProgress: ToolProgressSnapshot;
  /** Per-activity expansion — entry ids toggled individually (Ctrl+G latest). */
  expandedActivityIds: ReadonlySet<string>;
  /** Execution mode — PLAN (read-only) or ACT (full). Tab toggles. */
  mode: "plan" | "act";
  /** Workspace context — display truth for the shell. Updated by
   *  /workspace switches and branch refreshes. */
  project: string;
  cwd: string;
  gitModified: number;
  gitUntracked: number;
  /** Composer draft — lifted into the store so / and @ overlays can
   *  read/append to the in-progress input. */
  composerValue: string;
  /** Query seeded into the next opened overlay (palette/picker). */
  overlayQuery: string;
  /** When the shell entered a busy state (chat/mission) — for the
   *  status bar's "◉ Working · Ns" timer. Null when idle. */
  busySince: number | null;
  /** Transcript scroll anchor — index of the top visible message.
   *  null = LIVE (auto-follow the newest). The logical transcript is
   *  NEVER mutated by the viewport; this is pure scroll position. */
  transcriptAnchor: number | null;
  /** Page size (messages per PgUp/PgDn) — set by the shell from the
   *  live-mode visible count. */
  transcriptPage: number;
  /** Index of the top visible message in LIVE mode — reported by the
   *  shell so mouse-wheel scrolls reveal older content one notch at a
   *  time instead of jumping a full page. */
  transcriptLiveStart: number;
  /** Focus epoch — bumped EXACTLY ONCE per composer-restoration
   *  transition (overlay close, run settle, explicit return-to-live).
   *  The composer restarts its steady caret on change. Never bumped by
   *  renders, stream chunks, or timer ticks (focus-state.ts). */
  focusEpoch: number;
}

/** Overlay type — which modal/picker is open */
export type Overlay =
  | "none"
  | "model-picker"
  | "command-palette"
  | "model-center"
  | "activity"
  | "help"
  | "context-picker"
  | "file-picker"
  | "diff-viewer"
  | "workspace-picker"
  | "resume-picker"
  | "ship"
  | "failure-view";

/**
 * Routing mode — how LiTT chooses models.
 *   auto   — LiTT chooses the best model per task
 *   fixed  — always use the selected model
 *   budget — prefer cheapest capable model
 *   max    — prefer strongest available model
 */
export type RoutingMode = "auto" | "fixed" | "budget" | "max";

/**
 * Pure decision function for the race-safe terminal → IDLE transition.
 *
 * A stale idle timer (scheduled by a previous run's terminal state)
 * must NOT override a new run that started during the delay window.
 * The timer's functional updater calls this with the CURRENT holoState:
 *   - terminal state (COMPLETE/FAILED/CANCELLED/TIMEOUT) → IDLE
 *   - anything else (a new run's UNDERSTANDING/RUNNING/etc.) → unchanged
 *
 * Exported so the regression test can pin the contract without a React
 * testing environment (the repo's established pure-logic test pattern).
 */
export function idleTransitionFromTerminal(prev: HoloState): HoloState {
  if (
    prev === "COMPLETE" || prev === "FAILED" ||
    prev === "CANCELLED" || prev === "TIMEOUT"
  ) {
    return "IDLE";
  }
  return prev;
}

export function useCockpitStore() {
  const [selectedPanel, setSelectedPanel] = useState<CockpitPanel>("runtime");
  const [holoStateRaw, setHoloStateRaw] = useState<HoloState>("IDLE");
  // Synchronous mirror of holoState. React functional updaters are
  // evaluated against the last RENDERED state — dispatch-time queued
  // updates are invisible to them (observed: an event-bridge updater
  // dispatched 3ms after setHoloState("COMPLETE") still saw prev=RUNNING
  // via React's eager-state path, and its stale result overwrote
  // COMPLETE). Event handlers must read this ref, never store.state.
  const holoStateRef = useRef<HoloState>("IDLE");
  // Persisted terminal-failure record — see TerminalFailure. Written
  // synchronously inside setHoloState so EVERY terminal failure path
  // (chat lane, mission lane, tool lane, verify, watchdog-adjacent
  // failures) is captured without per-call-site plumbing.
  const [lastFailure, setLastFailure] = useState<TerminalFailure | null>(null);
  // Open cancellation fence — a cancelled run's late callbacks/events must
  // not move the shell back into a live phase or leak into the next
  // request. Closed only by beginTurn(). See run-fence.ts.
  const runFenceRef = useRef<RunFence | null>(null);
  // Run ids retired by an earlier cancellation. Unlike the open fence,
  // this survives beginTurn(): a delayed event from a cancelled run must
  // not attach to the NEXT run even after the new turn authorized the
  // shell again. Bounded by retireRunIds().
  const retiredRunIdsRef = useRef<Set<string>>(new Set());
  // Request text of the live turn, captured at submission. Written by
  // beginTurn(task); read when a terminal failure record is written so
  // `v View` is always bound to the request that failed.
  const activeTurnTaskRef = useRef<string | null>(null);
  // Synchronous mirror of currentRunId — the failure record needs the run
  // id at the instant the terminal state lands, not a render snapshot.
  const currentRunIdRef = useRef<string | null>(null);
  const setHoloState = useCallback((v: HoloState | ((prev: HoloState) => HoloState)) => {
    const next = typeof v === "function" ? v(holoStateRef.current) : v;
    // ONE gate for every producer (controller lanes, event bridge, timers):
    // a fenced/settled run cannot reopen the lifecycle.
    if (!shouldApplyHoloState(holoStateRef.current, next, runFenceRef.current)) return;
    holoStateRef.current = next;
    if (next === "FAILED" || next === "CANCELLED" || next === "TIMEOUT") {
      setLastFailure({
        state: next,
        failedAt: Date.now(),
        task: activeTurnTaskRef.current,
        runId: currentRunIdRef.current ?? runFenceRef.current?.runIds[0] ?? null,
      });
    } else if (next === "COMPLETE") {
      // A proven success supersedes any earlier failure record — lanes
      // that bypass beginTurn (machine/verify) must not inherit a stale
      // `v View` target.
      setLastFailure(null);
    }
    setHoloStateRaw(next);
  }, []);
  const [commandHistory, setCommandHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [approvalPrompt, setApprovalPrompt] = useState<ApprovalPrompt | null>(null);
  const [activityLog, setActivityLog] = useState<ActivityEntry[]>([]);
  const [connected, setConnected] = useState(false);
  const [localRuntime, setLocalRuntime] = useState<LocalRuntimeState>("starting");
  const [remoteRuntime, setRemoteRuntime] = useState<RemoteRuntimeState>("offline");
  // executionTarget is switchable at runtime via /local and /remote.
  // Initial value comes from resolveExecutionTarget (which checks
  // --local/--remote flags, LITT_LOCAL_ONLY, LITT_LOCAL_MODE, then
  // defaults to LOCAL).
  const [executionTarget, setExecutionTarget] = useState<ExecutionTarget>(() => resolveExecutionTarget());
  // localOnly is fixed for the session — emergency/offline mode.
  // Changing it requires a restart with different env vars.
  const [localOnly] = useState<boolean>(() => resolveLocalOnly());
  const [currentRunId, setCurrentRunIdState] = useState<string | null>(null);
  // Mission generation counter. scheduleIdle captures the value at scheduling
  // and aborts if a newer logical mission has started since then.
  // startMission increments it exactly once per new mission; setCurrentRunId
  // does NOT touch it (backend runId assignment is not a new mission).
  const missionEpochRef = useRef(0);
  // Synchronous mirror of "the current mission reached a terminal state".
  // store.state is a render-time snapshot — event callbacks can observe a
  // stale missionState for a tick after finalize, letting a straggler
  // tool/run event resurrect RUNNING over a completed mission (observed
  // dogfood hang: footer "✓ Complete" + holo RUNNING forever). This ref is
  // written inside the same state transitions, so it is never stale.
  const terminalMissionStateRef = useRef<HoloState | null>(null);
  const setCurrentRunId = useCallback((runId: string | null) => {
    currentRunIdRef.current = runId;
    setCurrentRunIdState(runId);
  }, []);
  // Model prefs — loaded once from ~/.litt/model-prefs.json so the chosen
  // model + routing mode survive closing and reopening litt.
  const [resolvedDefault] = useState(() => resolveModelDefault());
  const [selectedModel, setSelectedModel] = useState<string | null>(resolvedDefault.selectedModel);
  const [routingMode, setRoutingMode] = useState<RoutingMode>(resolvedDefault.routingMode);
  const [modelDefaultSource, setModelDefaultSource] = useState<ModelDefaultSource>(resolvedDefault.source);
  // True once the user has explicitly chosen a model/routing mode THIS
  // session (via /model or similar) — distinct from modelDefaultSource,
  // which the initial boot-time value also sets to "prefs"/"account".
  // The post-auth account hydration effect below checks this so a quick
  // explicit choice made before auth resolves is never clobbered by a
  // slower account pull landing afterward.
  const explicitModelSelectionRef = useRef(false);
  // Post-auth account hydration: resolveModelDefault() at mount (above)
  // runs synchronously, before sign-in state is known, so it can never
  // see an account-synced default on first render. Once signed in, pull
  // the account's synced choice into the local cache and re-resolve —
  // skipped entirely if the user already made an explicit choice, and
  // never overriding a one-run LITT_MODEL/OPENROUTER_MODEL override
  // (resolveModelDefault always keeps returning "environment" for that).
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (explicitModelSelectionRef.current) return;
      const authState = await getAuthSession().getAuthState();
      if (cancelled || explicitModelSelectionRef.current || !authState.signedIn) return;
      const pulled = await pullAccountModelDefault();
      if (cancelled || explicitModelSelectionRef.current || !pulled.ok) return;
      const refreshed = resolveModelDefault();
      if (refreshed.source === "environment") return;
      if (cancelled || explicitModelSelectionRef.current) return;
      setSelectedModel(refreshed.selectedModel);
      setRoutingMode(refreshed.routingMode);
      setModelDefaultSource(refreshed.source);
    })();
    return () => { cancelled = true; };
  }, []);
  const [activeModel, setActiveModel] = useState<string | null>(null);
  // The provider that ACTUALLY served the most recent request (source
  // truth). Set optimistically from routed.servedBy before streaming,
  // then confirmed from the adapter's providerId after streaming. null
  // until the first run. Displayed in the status bar as
  // "GPT-5.6 Luna · OpenAI" — the real served provider, not just the
  // friendly model name.
  const [activeProvider, setActiveProvider] = useState<string | null>(null);
  const [overlay, setOverlayState] = useState<Overlay>("none");
  const [mission, setMission] = useState<string | null>(null);
  const [missionState, setMissionState] = useState<MissionState | null>(null);
  const [lastCompletedMission, setLastCompletedMission] = useState<MissionState | null>(null);
  const [canonicalMission, setCanonicalMission] = useState<CanonicalMissionProjection | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [branch, setBranch] = useState<string>("unknown");
  const [mode, setMode] = useState<"plan" | "act">("act");
  const [project, setProject] = useState<string>("");
  const [cwd, setCwd] = useState<string>("");
  const [gitModified, setGitModified] = useState<number>(0);
  const [gitUntracked, setGitUntracked] = useState<number>(0);
  const [composerValue, setComposerValueState] = useState("");
  // Live mirror of the composer draft: the app keyboard handler can run
  // from a handler ref that lags a commit (overlay-manager refreshes it
  // in a passive effect), so the freshest draft must be reachable without
  // a render. Written inside the action — event time, never render time.
  const composerValueRef = useRef("");
  const setComposerValue = useCallback((v: string) => {
    composerValueRef.current = v;
    setComposerValueState(v);
  }, []);
  const [overlayQuery, setOverlayQuery] = useState("");
  const [busySince, setBusySince] = useState<number | null>(null);
  // ─── Approval-wait clock — blocked-on-human time is NOT work time ──
  // approvalSince: when the CURRENT approval window opened (null = none).
  // approvalAccumMs: total ms already spent waiting on RESOLVED approvals
  // during this run. The footer's "Working · Ns" subtracts both, so a
  // 3-minute approval never inflates agent execution time.
  const [approvalSince, setApprovalSince] = useState<number | null>(null);
  const [approvalAccumMs, setApprovalAccumMs] = useState(0);
  const approvalSinceRef = useRef<number | null>(null);
  const [transcriptAnchor, setTranscriptAnchor] = useState<number | null>(null);
  // ─── Focus epoch — the single event-based focus authority ────────
  // The tracker decides exactly-once restoration transitions; the React
  // state is only a mirror so renders stay reactive. Epoch 1 = focused
  // at launch (the allowed initial focus moment).
  const [focusTracker] = useState<FocusEpochTracker>(() => new FocusEpochTracker({ overlay: "none" }));
  const focusTrackerRef = useRef<FocusEpochTracker>(focusTracker);
  const [focusEpoch, setFocusEpoch] = useState<number>(() => focusTracker.epoch);
  const [transcriptPage, setTranscriptPage] = useState(5);
  const [transcriptLiveStart, setTranscriptLiveStart] = useState(0);
  // The transcript is owned by a pure ChatTranscriptStore (testable in
  // node env without a React renderer). The hook mirrors its snapshot
  // into React state so renders stay reactive. useState with a lazy
  // initializer creates the store once and never re-creates it.
  const [transcriptStore] = useState(() => new ChatTranscriptStore());
  const [chatTranscript, setChatTranscript] = useState<ChatMessage[]>(() => transcriptStore.snapshot());
  // Tool progress is owned by a pure ToolProgressStore (testable in node
  // env without a React renderer). The hook mirrors its snapshot into
  // React state so renders stay reactive. Same pattern as ChatTranscriptStore.
  const [toolProgressStore] = useState(() => new ToolProgressStore());
  const [toolProgress, setToolProgress] = useState<ToolProgressSnapshot>(() => toolProgressStore.snapshot());
  // Ctrl+O — execution-details toggle. Collapsed successful runs expand
  // to show their result summaries; failed/active runs are always expanded.
  const [toolDetails, setToolDetails] = useState(false);
  const toggleToolDetails = useCallback(() => setToolDetails((v) => !v), []);
  const [expandedActivityIds, setExpandedActivityIds] = useState<Set<string>>(() => new Set());
  const toggleActivityExpanded = useCallback((id: string) => {
    setExpandedActivityIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  // ─── Live workstream — "watch LiTT work" ───────────────────────────
  // Owned by a pure WorkstreamStore (testable in node env without React).
  // The hook mirrors its snapshot into React state; the EventBridge and
  // controller push structured activities (inspect/reason/edit/tool/test/
  // verify/failure/retry/success). NO chain-of-thought is ever stored.
  const [workstreamStore] = useState(() => new WorkstreamStore());
  const [workstream, setWorkstream] = useState<WorkstreamSnapshot>(() => workstreamStore.snapshot());
    /** Push an activity via a mutation callback on the WorkstreamStore. */
  const workstreamPush = useCallback((mutate: (s: WorkstreamStore) => void) => {
    mutate(workstreamStore);
    setWorkstream(workstreamStore.snapshot());
  }, [workstreamStore]);
  const workstreamToggleExpand = useCallback((id: string) => {
    workstreamStore.toggleExpand(id);
    setWorkstream(workstreamStore.snapshot());
  }, [workstreamStore]);
  const workstreamClear = useCallback(() => {
    workstreamStore.clear();
    setWorkstream(workstreamStore.snapshot());
  }, [workstreamStore]);

  // ─── P1: coalesced transcript UI flush (~30fps) ──────────────────
  // The canonical ChatTranscriptStore receives EVERY streamed delta
  // (so finalize/last see the full content), but the React state mirror
  // is flushed at most every FLUSH_INTERVAL_MS. Without this, every
  // model token triggered setChatTranscript → a full CockpitApp rerender
  // (useCockpitStore lives at the composition root), causing sluggish
  // streaming, caret jank, and high CPU. Tunable via LITT_FLUSH_MS.
  const FLUSH_INTERVAL_MS = (() => {
    const env = process.env.LITT_FLUSH_MS;
    if (env) {
      const n = Number.parseInt(env, 10);
      if (Number.isFinite(n) && n >= 0) return n;
    }
    return 33; // ~30fps — the sweet spot (not 200-500ms, which feels dead)
  })();
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const terminalIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Track the id of the currently-streaming assistant message so
  // appendAssistantDelta/finalizeAssistantMessage can auto-pass it
  // to the store without every caller needing to thread the id through.
  const streamingIdRef = useRef<string | null>(null);

  /** Immediate flush — cancels any pending coalesced flush first. */
  const syncTranscript = useCallback(() => {
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    setChatTranscript(transcriptStore.snapshot());
  }, [transcriptStore]);

  /** Coalesced flush — schedules at most one setChatTranscript per
   *  FLUSH_INTERVAL_MS. Used by the streaming hot path. */
  const flushTranscriptSoon = useCallback(() => {
    if (flushTimerRef.current !== null) return; // already scheduled
    flushTimerRef.current = setTimeout(() => {
      flushTimerRef.current = null;
      setChatTranscript(transcriptStore.snapshot());
    }, FLUSH_INTERVAL_MS);
  }, [transcriptStore, FLUSH_INTERVAL_MS]);

  // Flush any pending coalesced update on unmount so the last batch of a
  // stream is never lost when the component tears down mid-stream.
  useEffect(() => {
    return () => {
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      if (terminalIdleTimerRef.current !== null) {
        clearTimeout(terminalIdleTimerRef.current);
        terminalIdleTimerRef.current = null;
      }
    };
  }, []);

  const addActivity = useCallback((entry: ActivityEntry) => {
    // Bound the store: keep last 200 entries, and cap fullText at 4KB
    // to prevent giant stdout streams from growing memory forever.
    const MAX_FULLTEXT = 4096;
    const bounded: ActivityEntry = entry.fullText && entry.fullText.length > MAX_FULLTEXT
      ? { ...entry, fullText: entry.fullText.slice(0, MAX_FULLTEXT) + "\n…[truncated]" }
      : entry;
    // P0-3: Reconcile by logical key (runId+stepId / runId+toolCallId)
    // so one logical activity = one row. Updates mutate the existing
    // row instead of appending duplicates. This fixes the observed
    // duplicate "Inspecting / Inspecting" feed.
    setActivityLog((prev) => reconcileActivity(prev.slice(-200), bounded));
  }, []);

  // ─── Persisted model prefs ───────────────────────────────────────
  // setSelectedModel/setRoutingMode also write ~/.litt/model-prefs.json
  // so the choice sticks across sessions (saveModelPrefs is non-fatal).
  const savePrefs = useCallback((patch: Partial<ModelPrefs>) => {
    const path = getDefaultPrefsPath();
    saveModelPrefs({ ...loadModelPrefs(path), ...patch }, path);
  }, []);

  const updateSelectedModel = useCallback((modelId: string | null) => {
    explicitModelSelectionRef.current = true;
    setSelectedModel(modelId);
    setModelDefaultSource("prefs");
    savePrefs(modelId
      ? { selectedModel: modelId, lastUsedModel: modelId }
      : { selectedModel: modelId });
  }, [savePrefs]);

  const updateRoutingMode = useCallback((mode: RoutingMode) => {
    explicitModelSelectionRef.current = true;
    setRoutingMode(mode);
    setModelDefaultSource("prefs");
    savePrefs({ routingMode: mode });
  }, [savePrefs]);

  // Auto-derived selections (local-lane reconcile, target switches)
  // update state ONLY — they must not write model-prefs.json: the
  // operator's persisted choice stays on disk for /remote and restart
  // instead of being overwritten by whatever the local daemon served.
  const applyAutoSelectedModel = useCallback((modelId: string | null) => {
    setSelectedModel(modelId);
  }, []);

  const applyAutoRoutingMode = useCallback((mode: RoutingMode) => {
    setRoutingMode(mode);
  }, []);

  // ─── Chat transcript actions ─────────────────────────────────────
  // The transcript is the PERSISTED assistant response body. All
  // mutations go through the pure ChatTranscriptStore (testable without
  // a React renderer) and the result is mirrored into React state.
  // add/finalize/clear use the IMMEDIATE syncTranscript (rare, need to
  // show right away). appendAssistantDelta uses the COALESCED flush so
  // streaming doesn't rerender the whole shell on every token.
  /** Append a new user or assistant message. Returns the message id. */
  const addChatMessage = useCallback((msg: Omit<ChatMessage, "id">): string => {
    const id = transcriptStore.add(msg);
    if (msg.role === "assistant" && msg.status === "streaming") {
      streamingIdRef.current = id;
    }
    syncTranscript();
    return id;
  }, [transcriptStore, syncTranscript]);

  /**
   * Append a delta to the assistant message identified by `id` (streaming
   * live preview). `id` MUST be the value addChatMessage() returned when
   * this caller opened ITS OWN streaming assistant message — passing a
   * stale id (from a superseded/cancelled turn) is a no-op, which is
   * what stops a late-arriving background stream from corrupting a
   * newer message (see ChatTranscriptStore invariant 7).
   *
   * P1: Uses the coalesced flush — the canonical store gets every delta,
   * but the React snapshot is refreshed at most every FLUSH_INTERVAL_MS
   * (~30fps). This is the streaming hot path; the immediate syncTranscript
   * would rerender the entire CockpitApp on every token.
   */
  const appendAssistantDelta = useCallback((id: string, text: string) => {
    const effectiveId = id || streamingIdRef.current;
    if (effectiveId) transcriptStore.appendDelta(effectiveId, text);
    flushTranscriptSoon();
  }, [transcriptStore, flushTranscriptSoon]);

  /**
   * Finalize the assistant message identified by `id` with canonical
   * content + status. `id` MUST be the value addChatMessage() returned
   * when this caller opened ITS OWN streaming assistant message — a
   * stale id is a no-op (see ChatTranscriptStore invariant 7). Called
   * ONCE when the agent loop completes (success) or errors. Replaces the
   * streaming body with the authoritative result.content so the
   * persisted message is exactly what the runtime produced — never a
   * partial stream, never duplicated. Also stamps the served model.
   */
  const finalizeAssistantMessage = useCallback((id: string, options: {
    content: string;
    status: "complete" | "error" | "cancelled";
    servedModel?: string | null;
    durationMs?: number | null;
  }) => {
    const effectiveId = id || streamingIdRef.current;
    if (effectiveId) transcriptStore.finalize(effectiveId, options);
    streamingIdRef.current = null;
    syncTranscript();
  }, [transcriptStore, syncTranscript]);

  /**
   * Settle the CURRENT streaming assistant message as cancelled.
   *
   * Called synchronously from the cancel path so the conversation stops
   * rendering a live Thinking clock the instant Esc lands — independent of
   * whether the aborted lane ever reaches its own finalize. Targets the
   * caller's id when given, otherwise the message this store opened for
   * streaming. Only a still-streaming message transitions; a turn that
   * already produced a real answer is left untouched.
   */
  const cancelAssistantMessage = useCallback((id?: string | null, options: {
    content?: string;
    durationMs?: number;
  } = {}): boolean => {
    const effectiveId = id || streamingIdRef.current;
    if (!effectiveId) return false;
    const applied = transcriptStore.cancel(effectiveId, options);
    if (applied) {
      streamingIdRef.current = null;
      syncTranscript();
    }
    return applied;
  }, [transcriptStore, syncTranscript]);

  /**
   * The canonical transcript, read straight from the pure store.
   *
   * Prefer this over `state.chatTranscript` whenever a caller needs the
   * transcript AS OF NOW inside an async handler. `state.chatTranscript`
   * is a render-time snapshot: a handler created by useCallback closes
   * over the transcript from its defining render, so a message appended
   * during the same turn is invisible there. It also lags by up to one
   * coalesced flush (~30fps) while streaming. The pure store has neither
   * property — it is updated synchronously on every mutation.
   */
  const getChatTranscript = useCallback((): ChatMessage[] => {
    return transcriptStore.snapshot();
  }, [transcriptStore]);

  /** Clear the chat transcript (e.g. /clear). */
  const clearChatTranscript = useCallback(() => {
    transcriptStore.clear();
    syncTranscript();
  }, [transcriptStore, syncTranscript]);

  // ─── Tool progress actions ───────────────────────────────────────
  // All mutations go through the pure ToolProgressStore and the result
  // is mirrored into React state. These use the IMMEDIATE sync (not the
  // coalesced flush) because tool lifecycle events are infrequent
  // relative to model token streaming — one start/complete per tool.
  const syncToolProgress = useCallback(() => {
    setToolProgress(toolProgressStore.snapshot());
  }, [toolProgressStore]);

  const startToolProgressMission = useCallback(() => {
    toolProgressStore.startMission();
    syncToolProgress();
  }, [toolProgressStore, syncToolProgress]);

  const completeToolProgressMission = useCallback(() => {
    toolProgressStore.completeMission();
    syncToolProgress();
  }, [toolProgressStore, syncToolProgress]);

  const failToolProgressMission = useCallback(() => {
    toolProgressStore.failMission();
    syncToolProgress();
  }, [toolProgressStore, syncToolProgress]);

  const startToolProgress = useCallback((toolCallId: string, toolId: string, toolName: string) => {
    toolProgressStore.startTool(toolCallId, toolId, toolName);
    syncToolProgress();
  }, [toolProgressStore, syncToolProgress]);

  const completeToolProgress = useCallback((toolCallId: string, success: boolean, message: string, durationMs?: number) => {
    toolProgressStore.completeTool(toolCallId, success, message, durationMs);
    syncToolProgress();
  }, [toolProgressStore, syncToolProgress]);

  const failToolProgress = useCallback((toolCallId: string, message: string, durationMs?: number) => {
    toolProgressStore.failTool(toolCallId, message, durationMs);
    syncToolProgress();
  }, [toolProgressStore, syncToolProgress]);

  const terminalToolProgress = useCallback((toolCallId: string, status: "cancelled" | "timeout", message: string, durationMs?: number) => {
    toolProgressStore.terminalTool(toolCallId, status, message, durationMs);
    syncToolProgress();
  }, [toolProgressStore, syncToolProgress]);

  const appendToolProgressChunk = useCallback((toolCallId: string, chunk: string) => {
    toolProgressStore.appendChunk(toolCallId, chunk);
    // Coalesced flush for stdout chunks — they can be high-frequency.
    // Use a microtask batch so multiple chunks in one tick don't spam renders.
    setToolProgress(toolProgressStore.snapshot());
  }, [toolProgressStore]);

  const clearToolProgress = useCallback(() => {
    toolProgressStore.clear();
    syncToolProgress();
  }, [toolProgressStore, syncToolProgress]);

  /** Start a new mission */
  const startMission = useCallback((text: string, runId: string | null = null) => {
    // New logical mission: advance the generation counter exactly once.
    // setCurrentRunId does NOT advance this counter; a backend runId learned
    // later belongs to the same logical mission.
    missionEpochRef.current += 1;
    terminalMissionStateRef.current = null;
    setMission(text);
    setMissionState({
      text,
      runId,
      state: "UNDERSTANDING",
      startedAt: Date.now(),
      endedAt: null,
      filesTouched: [],
      commandsExecuted: [],
      testResults: null,
      typecheckPassed: null,
      buildPassed: null,
      runtimeProven: null,
      baselineGitFiles: [],
      missionDeltaFiles: null,
      readOnly: null,
      toolsUsed: [],
      failureReason: null,
    });
  }, []);

  /** Record the git baseline captured at mission start. */
  const setMissionBaseline = useCallback((files: string[]) => {
    setMissionState((prev) => prev ? { ...prev, baselineGitFiles: files } : prev);
  }, []);

  /** Record the mission delta computed at completion (baseline vs now). */
  const setMissionDelta = useCallback((files: string[]) => {
    setMissionState((prev) => prev ? { ...prev, missionDeltaFiles: files } : prev);
  }, []);

  /** Record whether the mission was read-only (no mutation tools). */
  const setMissionReadOnly = useCallback((readOnly: boolean) => {
    setMissionState((prev) => prev ? { ...prev, readOnly } : prev);
  }, []);

  /** Record a tool invocation (for honest read-only summaries). */
  const addMissionTool = useCallback((toolId: string) => {
    setMissionState((prev) => {
      if (!prev) return prev;
      if (prev.toolsUsed.includes(toolId)) return prev;
      return { ...prev, toolsUsed: [...prev.toolsUsed, toolId] };
    });
  }, []);

  /** Update the mission state (lifecycle phase). Optional reason is
   *  persisted for terminal FAILED/CANCELLED/TIMEOUT states so the
   *  failure view can show an honest, actionable report. */
  const updateMissionState = useCallback((state: HoloState, reason?: string) => {
    // Record terminal synchronously — React may defer updater evaluation,
    // and event handlers must never observe a stale "mission still live".
    // Callers only reach this with a live mission (startMission ran);
    // beginTurn/clearMission/startMission reset the ref for the next turn.
    if (state === "COMPLETE" || state === "FAILED" || state === "CANCELLED" || state === "TIMEOUT") {
      terminalMissionStateRef.current = state;
    }
    setMissionState((prev) => {
      if (!prev) return prev;
      if (state === "COMPLETE" || state === "FAILED" || state === "CANCELLED" || state === "TIMEOUT") {
        const completed = {
          ...prev,
          state,
          endedAt: Date.now(),
          ...(state !== "COMPLETE" ? { failureReason: reason ?? prev.failureReason ?? null } : {}),
        };
        setLastCompletedMission(completed);
        return completed;
      }
      return { ...prev, state };
    });
  }, []);

  /** Add a touched file to the mission */
  const addMissionFile = useCallback((file: string) => {
    setMissionState((prev) => {
      if (!prev) return prev;
      if (prev.filesTouched.includes(file)) return prev;
      return { ...prev, filesTouched: [...prev.filesTouched, file] };
    });
  }, []);

  /** Add an executed command to the mission */
  const addMissionCommand = useCallback((command: string) => {
    setMissionState((prev) => {
      if (!prev) return prev;
      return { ...prev, commandsExecuted: [...prev.commandsExecuted, command] };
    });
  }, []);

  /** Update mission test results */
  const setMissionTestResults = useCallback((results: { passed: number; failed: number; total: number }) => {
    setMissionState((prev) => prev ? { ...prev, testResults: results } : prev);
  }, []);

  /** Update mission typecheck status */
  const setMissionTypecheck = useCallback((passed: boolean) => {
    setMissionState((prev) => prev ? { ...prev, typecheckPassed: passed } : prev);
  }, []);

  /** Update mission build status */
  const setMissionBuild = useCallback((passed: boolean) => {
    setMissionState((prev) => prev ? { ...prev, buildPassed: passed } : prev);
  }, []);

  /** Update mission runtime proven status */
  const setMissionRuntimeProven = useCallback((proven: boolean) => {
    setMissionState((prev) => prev ? { ...prev, runtimeProven: proven } : prev);
  }, []);

  /** Clear the mission (after completion display) */
  const clearMission = useCallback(() => {
    terminalMissionStateRef.current = null;
    setLastFailure(null);
    setMission(null);
    setMissionState(null);
  }, []);

  /** Synchronous read of the current mission's terminal holo state (or
   *  null while the mission is live / no mission exists). Event handlers
   *  must use this instead of store.state.missionState — the render
   *  snapshot can lag a tick behind the transition that set it. */
  const getTerminalMissionState = useCallback((): HoloState | null => {
    return terminalMissionStateRef.current;
  }, []);

  /** Synchronous read of the live holo state — same staleness contract
   *  as getTerminalMissionState: event handlers must not read
   *  store.state.holoState (render snapshot). */
  const getHoloState = useCallback((): HoloState => {
    return holoStateRef.current;
  }, []);

  const addCommand = useCallback((cmd: string) => {
    if (cmd.trim()) {
      setCommandHistory((prev) => [...prev.slice(-100), cmd]);
    }
    setHistoryIndex(-1);
  }, []);

  const navigateHistory = useCallback((direction: "up" | "down"): string | null => {
    if (commandHistory.length === 0) return null;
    if (direction === "up") {
      const newIdx = historyIndex === -1 ? commandHistory.length - 1 : Math.max(0, historyIndex - 1);
      setHistoryIndex(newIdx);
      return commandHistory[newIdx] ?? null;
    } else {
      if (historyIndex === -1) return null;
      const newIdx = historyIndex + 1;
      if (newIdx >= commandHistory.length) {
        setHistoryIndex(-1);
        return "";
      }
      setHistoryIndex(newIdx);
      return commandHistory[newIdx] ?? null;
    }
  }, [commandHistory, historyIndex]);

  const clearApproval = useCallback(() => setApprovalPrompt(null), []);

  /** Toggle execution mode (Tab). PLAN = read-only, ACT = full. */
  const toggleMode = useCallback(() => {
    setMode((prev) => prev === "act" ? "plan" : "act");
  }, []);

  /** Set workspace context (project name / root / git counts). */
  const setWorkspace = useCallback((p: { project?: string; cwd?: string; branch?: string; gitModified?: number; gitUntracked?: number }) => {
    if (p.project !== undefined) setProject(p.project);
    if (p.cwd !== undefined) setCwd(p.cwd);
    if (p.branch !== undefined) setBranch(p.branch);
    if (p.gitModified !== undefined) setGitModified(p.gitModified);
    if (p.gitUntracked !== undefined) setGitUntracked(p.gitUntracked);
  }, []);

  // ─── Overlay + busy transitions drive the focus epoch ────────────
  // Exactly-once restoration: opening an overlay does NOT bump; closing
  // one DOES. Starting a run does NOT bump; the run settling (busy →
  // idle) DOES. The tracker is transition-based, so repeated no-op
  // calls (stale closures, double stopBusy) never double-bump.
  const setOverlay = useCallback((next: Overlay) => {
    const tracker = focusTrackerRef.current!;
    tracker.setOverlay(next);
    setOverlayState(next);
    setFocusEpoch(tracker.epoch);
  }, []);

  /** Mark the shell busy (status bar "◉ Working · Ns" timer). */
  const startBusy = useCallback(() => {
    const tracker = focusTrackerRef.current!;
    tracker.setBusy(true);
    setBusySince(Date.now());
    // New run — reset the approval-wait clock for this run.
    approvalSinceRef.current = null;
    setApprovalSince(null);
    setApprovalAccumMs(0);
    setFocusEpoch(tracker.epoch);
  }, []);

  /** End the busy state — restores composer focus exactly once. */
  const stopBusy = useCallback(() => {
    const tracker = focusTrackerRef.current!;
    tracker.setBusy(false);
    setBusySince(null);
    approvalSinceRef.current = null;
    setApprovalSince(null);
    setFocusEpoch(tracker.epoch);
  }, []);

  /**
   * Approval window opened — the run is BLOCKED on a human, not working.
   * The busy clock keeps its start point, but every ms from here until
   * resumeBusyAfterApproval() is excluded from agent execution time and
   * counted as approval-wait time instead.
   */
  const pauseBusyForApproval = useCallback(() => {
    if (approvalSinceRef.current == null) {
      approvalSinceRef.current = Date.now();
      setApprovalSince(approvalSinceRef.current);
    }
  }, []);

  /** Approval resolved — fold the wait into the accumulated wait, resume the run. */
  const resumeBusyAfterApproval = useCallback(() => {
    const opened = approvalSinceRef.current;
    if (opened != null) {
      approvalSinceRef.current = null;
      setApprovalAccumMs((acc) => acc + Math.max(0, Date.now() - opened));
      setApprovalSince(null);
    }
  }, []);

  // ─── Terminal → IDLE auto-transition (race-safe) ─────────────────
  // After a run settles (COMPLETE/FAILED/CANCELLED/TIMEOUT), the UI
  // auto-transitions back to IDLE after a short display delay. The old
  // approach was `setTimeout(() => setHoloState("IDLE"), N)` — fire-and-
  // forget. If the user started a NEW run within the delay window, the
  // stale timer would override the new run's UNDERSTANDING/RUNNING state
  // back to IDLE, causing the composer to unblock mid-run and the status
  // bar to drop "Working".
  //
  // scheduleIdle fixes this with THREE guards:
  //   1. Only ONE idle timer is pending at a time (previous is cleared).
  //   2. The timer captures the mission generation counter at scheduling and
  //      aborts if a newer logical mission has started since then.
  //   3. The timer uses the functional updater `setHoloState((prev) => …)`
  //      so it reads the CURRENT state, not the stale closure state. It
  //      only transitions to IDLE from a terminal state — a new mission that
  //      started during the delay window is left untouched.
  const scheduleIdle = useCallback((delayMs: number) => {
    if (terminalIdleTimerRef.current) clearTimeout(terminalIdleTimerRef.current);
    const epochAtSchedule = missionEpochRef.current;
    terminalIdleTimerRef.current = setTimeout(() => {
      terminalIdleTimerRef.current = null;
      if (missionEpochRef.current !== epochAtSchedule) {
        // A newer logical mission superseded the terminal state; don't reset it.
        return;
      }
      setHoloState(idleTransitionFromTerminal);
    }, delayMs);
  }, []);

  /**
   * A new model turn begins. Cancels any pending idle timer and resets
   * terminal UI truth: a leftover COMPLETE/FAILED/CANCELLED/TIMEOUT
   * holoState returns to IDLE and a terminal missionState is cleared
   * (lastCompletedMission is preserved — it is history, not state).
   * Without this a failed chat turn after a completed mission showed
   * the OLD mission's COMPLETE footer.
   */
  const beginTurn = useCallback((task?: string) => {
    if (task !== undefined) activeTurnTaskRef.current = task;
    // A new request is a NEW run: the previous run's cancellation fence is
    // closed here (and only here), so stale events/holo writes from it can
    // never contaminate this turn — and a fresh failure record starts
    // empty, so a successful turn never displays a previous "Cancelled".
    runFenceRef.current = null;
    if (terminalIdleTimerRef.current) {
      clearTimeout(terminalIdleTimerRef.current);
      terminalIdleTimerRef.current = null;
    }
    terminalMissionStateRef.current = null;
    // A new turn supersedes the previous failure record — `v View`
    // must never show a stale failure once new work has begun.
    setLastFailure(null);
    setHoloState((prev) =>
      prev === "COMPLETE" || prev === "FAILED" || prev === "CANCELLED" || prev === "TIMEOUT"
        ? "IDLE"
        : prev,
    );
    setMissionState((prev) =>
      prev && (prev.state === "COMPLETE" || prev.state === "FAILED" || prev.state === "CANCELLED" || prev.state === "TIMEOUT")
        ? null
        : prev,
    );
  }, []);

  /**
   * Close the current run. Cancellation is bound to the run ids the shell
   * knows about (turn + backend run/mission ids); while the fence is open
   * no live phase may replace the terminal state, and event-bridge drops
   * the fenced execution's events. beginTurn() is the only release.
   */
  const fenceRun = useCallback((opts: {
    turnId?: number | null;
    task?: string | null;
    runIds?: Array<string | null | undefined>;
  }) => {
    runFenceRef.current = buildRunFence({
      turnId: opts.turnId ?? null,
      task: opts.task ?? activeTurnTaskRef.current,
      runIds: opts.runIds,
    });
    retireRunIds(retiredRunIdsRef.current, opts.runIds ?? []);
  }, []);

  /** Synchronous fence check for event producers (event bridge). */
  const isExecutionFenced = useCallback((runId?: string | null) => {
    return isFencedRun(runFenceRef.current, runId)
      || isRetiredRun(retiredRunIdsRef.current, runId);
  }, []);

  /** Explicit focus restoration (e.g. typing returns from history). */
  const bumpFocus = useCallback(() => {
    const tracker = focusTrackerRef.current!;
    tracker.bump();
    setFocusEpoch(tracker.epoch);
  }, []);

  // ─── Transcript scroll (viewport position — never mutates history) ──
  const scrollPgUp = useCallback(() => {
    const page = Math.max(1, transcriptPage);
    setTranscriptAnchor((prev) => {
      const base = prev ?? chatTranscript.length;
      return Math.max(0, base - page);
    });
  }, [transcriptPage, chatTranscript.length]);

  const scrollPgDn = useCallback(() => {
    const page = Math.max(1, transcriptPage);
    setTranscriptAnchor((prev) => {
      if (prev === null) return null;
      const next = prev + page;
      return next >= chatTranscript.length ? null : next;
    });
  }, [transcriptPage, chatTranscript.length]);

  const scrollHome = useCallback(() => setTranscriptAnchor(0), []);
  const scrollEnd = useCallback(() => setTranscriptAnchor(null), []);
  const resetTranscriptScroll = useCallback(() => setTranscriptAnchor(null), []);

  // ─── Mouse wheel — one notch moves a few messages, never a page ──
  // Wheel-up from LIVE anchors just above the live window's top (the
  // shell reports it as transcriptLiveStart) so each notch reveals a
  // little more history. Wheel-down returns to live at the bottom.
  const MOUSE_WHEEL_STEP = 2;
  const scrollWheel = useCallback((direction: "up" | "down") => {
    setTranscriptAnchor((prev) => {
      const len = chatTranscript.length;
      if (len === 0) return prev ?? null;
      if (direction === "up") {
        const base = prev ?? transcriptLiveStart;
        return Math.max(0, base - MOUSE_WHEEL_STEP);
      }
      if (prev === null) return null;
      const next = prev + MOUSE_WHEEL_STEP;
      return next >= len ? null : next;
    });
  }, [chatTranscript.length, transcriptLiveStart]);

  // Auto-clear approval prompt when holoState transitions away from APPROVAL
  useEffect(() => {
    if (holoStateRaw !== "APPROVAL" && approvalPrompt) {
      setApprovalPrompt(null);
    }
  }, [holoStateRaw, approvalPrompt]);

  return {
    state: {
      selectedPanel,
      holoState: holoStateRaw,
      commandHistory,
      historyIndex,
      approvalPrompt,
      activityLog,
      connected,
      executionTarget,
      localOnly,
      localRuntime,
      remoteRuntime,
      currentRunId,
      selectedModel,
      routingMode,
      modelDefaultSource,
      activeModel,
      activeProvider,
      overlay,
      mission,
      missionState,
      lastCompletedMission,
      lastFailure,
      canonicalMission,
      isProcessing,
      branch,
      chatTranscript,
      toolProgress,
      mode,
      project,
      cwd,
      gitModified,
      gitUntracked,
      composerValue,
      overlayQuery,
      busySince,
      approvalSince,
      approvalAccumMs,
      transcriptAnchor,
      transcriptPage,
      transcriptLiveStart,
      focusEpoch,
      toolDetails,
      expandedActivityIds,
      workstream,
    },
    actions: {
      setSelectedPanel,
      setHoloState,
      addActivity,
      addCommand,
      navigateHistory,
      setApprovalPrompt,
      clearApproval,
      setConnected,
      setLocalRuntime,
      setRemoteRuntime,
      setExecutionTarget,
      setCurrentRunId,
      updateSelectedModel,
      updateRoutingMode,
      applyAutoSelectedModel,
      applyAutoRoutingMode,
      setActiveModel,
      setActiveProvider,
      setOverlay,
      setMission,
      startMission,
      updateMissionState,
      getTerminalMissionState,
      getHoloState,
      addMissionFile,
      addMissionCommand,
      setMissionTestResults,
      setMissionTypecheck,
      setMissionBuild,
      setMissionRuntimeProven,
      setMissionBaseline,
      setMissionDelta,
      setMissionReadOnly,
      addMissionTool,
      clearMission,
      setCanonicalMission,
      setIsProcessing,
      setBranch,
      addChatMessage,
      appendAssistantDelta,
      finalizeAssistantMessage,
      cancelAssistantMessage,
      getChatTranscript,
      clearChatTranscript,
      startToolProgressMission,
      completeToolProgressMission,
      failToolProgressMission,
      startToolProgress,
      completeToolProgress,
      failToolProgress,
      terminalToolProgress,
      appendToolProgressChunk,
      clearToolProgress,
      setMode,
      toggleMode,
      setWorkspace,
      setComposerValue,
      setOverlayQuery,
      startBusy,
      stopBusy,
      pauseBusyForApproval,
      resumeBusyAfterApproval,
      scheduleIdle,
      beginTurn,
      fenceRun,
      isExecutionFenced,
      bumpFocus,
      setTranscriptAnchor,
      setTranscriptPage,
      setTranscriptLiveStart,
      scrollPgUp,
      scrollPgDn,
      scrollHome,
      scrollEnd,
      scrollWheel,
      resetTranscriptScroll,
      toggleToolDetails,
      toggleActivityExpanded,
      workstreamPush,
      workstreamToggleExpand,
      workstreamClear,
    },
    composerValueRef,
  };
}

export type CockpitStore = ReturnType<typeof useCockpitStore>;
