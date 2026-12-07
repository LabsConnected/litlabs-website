/**
 * EventBridge — translates RuntimeClient lifecycle events into
 * CockpitStore activity entries and Holo state transitions.
 *
 * This is the ONLY place where runtime events are converted to UI state.
 * The bridge reads from canonical runtime events and writes to the
 * CockpitStore. It never invents events or guesses state.
 *
 * Holo state transitions:
 *   run.started       → RUNNING
 *   agent.thinking    → THINKING
 *   approval.required → APPROVAL
 *   run.completed     → SUCCESS
 *   run.failed        → FAILED
 *   tool.cancelled    → CANCELLED
 *   tool.timeout      → TIMEOUT
 *   (idle)            → IDLE
 */

import { useCallback, useEffect } from "react";
import type { RuntimeClient, LifecycleEvent } from "../lib/runtime-client.js";
import type { RuntimeState } from "@litt/agent-core";
import type { CockpitStore, ActivityEntry, HoloState } from "./cockpit-store.js";
import type { SessionEventBridge } from "./session-event-bridge.js";
import type { WorkstreamStore } from "./workstream-store.js";
import { toolKind, toolPhase, humanizeToolLabel } from "./workstream-normalizer.js";

let entryCounter = 0;

/** Maps a toolCallId → live workstream activity id so a tool.started can
 *  be completed/failed by its matching terminal event. */
const toolWsIds = new Map<string, string>();

function makeEntry(
  type: string,
  text: string,
  event: LifecycleEvent,
  stream?: "stdout" | "stderr",
  fullText?: string,
  tag?: string,
): ActivityEntry {
  return {
    id: `act_${++entryCounter}`,
    ts: event.ts,
    type,
    runId: event.runId,
    toolCallId: event.toolCallId,
    text,
    fullText: fullText ?? text,
    stream,
    tag,
  };
}

/**
 * Resolve a human-readable tool label from event data.
 *
 * Priority: data.tool (canonical agent event) > data.label
 * (CommandExecutor human-readable label) > data.command
 * (CommandExecutor command name) > "tool" (last resort).
 *
 * This ensures the activity feed NEVER shows `→ unknown` or `✓ tool`
 * when a real tool name or command is available in the event payload.
 * The canonical path (agent_tool_call/agent_tool_result) always sets
 * data.tool; this fallback covers CommandExecutor-level events that
 * carry label/command instead.
 */
/**
 * Build the activity-feed text for a mission step lifecycle event.
 *
 * CONTRACT: returns ICON-FREE text. The transcript renderer owns the
 * semantic glyph (semanticOf() → SEMANTIC_GLYPH). Baking "→"/"✓"/"✗"
 * here caused the observed `→ → Run static validation` /
 * `✓ ✓ Run automated tests` duplicate-marker bug. Exported so the
 * icon-free contract can be locked by regression tests.
 */
export function missionStepText(data: Record<string, unknown>): string {
  const title = data.title ?? data.stepId ?? "";
  return typeof title === "string" ? title : String(title ?? "");
}

function toolLabel(data: Record<string, unknown>): string {
  const toolName = String(data.tool ?? data.toolId ?? data.label ?? data.command ?? "");
  if (toolName.length === 0) return "tool";
  return humanizeToolLabel(toolName, data);
}

function toolTag(data: Record<string, unknown>): string | undefined {
  const toolName = String(data.tool ?? data.toolId ?? data.label ?? data.command ?? "");
  if (toolName.length === 0) return undefined;
  const kind = toolKind(toolName);
  switch (kind) {
    case "inspect": return "READ";
    case "edit": return "EDIT";
    case "command": return "RUN";
    case "test": return "TEST";
    case "verify": return "VERIFY";
    case "reason": return "THINK";
    case "warning": return "WARN";
    case "retry": return "RETRY";
    case "failure": return "FAIL";
    case "success": return "PASS";
    case "tool":
    default: return undefined;
  }
}

function resultMessage(data: Record<string, unknown>): string | undefined {
  const msg = data.message ?? data.output ?? data.error ?? data.result;
  if (typeof msg === "string" && msg.length > 0) return msg;
  return undefined;
}

/**
 * Salient invocation detail for a tool.started row — the actual command
 * or target argument, not just the tool name. "project.run" without its
 * command is exactly the generic-message problem this exists to fix.
 * Returns null when the event carries no usable inputs.
 */
export function toolInvocationDetail(data: Record<string, unknown>): string | null {
  const inputs = data.inputs;
  if (typeof inputs !== "object" || inputs === null) return null;
  const rec = inputs as Record<string, unknown>;
  const cmd = rec.command;
  if (typeof cmd === "string" && cmd.length > 0) {
    const args = Array.isArray(rec.args)
      ? rec.args.filter((a): a is string => typeof a === "string").join(" ")
      : "";
    return `${cmd}${args ? ` ${args}` : ""}`.slice(0, 140);
  }
  for (const key of ["path", "file", "query", "pattern", "script", "url"] as const) {
    const v = rec[key];
    if (typeof v === "string" && v.length > 0) {
      return `${key === "path" || key === "file" ? "" : `${key}=`}${v}`.slice(0, 140);
    }
  }
  return null;
}

/** Pretty-printed tool inputs for the expandable detail — capped so a
 *  huge args blob cannot flood the feed. Redaction happens at render. */
export function toolInvocationFullText(data: Record<string, unknown>): string | undefined {
  const inputs = data.inputs;
  if (typeof inputs !== "object" || inputs === null) return undefined;
  try {
    return JSON.stringify(inputs, null, 2).slice(0, 4000);
  } catch {
    return undefined;
  }
}

const TERMINAL_HOLO_STATES: ReadonlySet<HoloState> = new Set([
  "COMPLETE", "FAILED", "CANCELLED", "TIMEOUT",
]);

/**
 * Decide whether an incoming holo transition may be applied.
 *
 * RUNNING (from run.started/tool.started/tool.completed) must never
 * overwrite VERIFYING or a terminal state: tool events emitted by the
 * verification gate's checks, or straggler evidence events arriving
 * after the mission already reached COMPLETE/FAILED/CANCELLED/TIMEOUT,
 * would otherwise resurrect "RUNNING" forever — the observed dogfood
 * hang where the canonical mission was complete but the shell spun
 * RUNNING. Once missionState itself is terminal, NO event-driven
 * transition applies — the canonical mission is the truth; only a NEW
 * turn (beginTurn/clearMission/startMission) reopens the holo panel.
 */
export function resolveHoloTransition(
  current: HoloState,
  incoming: HoloState,
  missionTerminal?: HoloState | null,
): HoloState | null {
  // A terminal mission is the canonical truth — no lifecycle event may
  // move the holo panel afterwards (straggler tool/run events observed
  // resurrecting RUNNING over a completed mission). The controller's own
  // direct setHoloState calls bypass this guard; beginTurn/clearMission
  // reset the terminal record for the next turn.
  if (missionTerminal && TERMINAL_HOLO_STATES.has(missionTerminal)) return null;
  if (incoming !== "RUNNING") return incoming;
  if (current === "VERIFYING" || TERMINAL_HOLO_STATES.has(current)) return null;
  return incoming;
}

function holoFromEvent(event: LifecycleEvent): HoloState | null {
  switch (event.type) {
    case "run.started": return "RUNNING";
    case "tool.started": return "RUNNING";
    case "tool.completed": return "RUNNING"; // still in run
    // Per-tool failures/cancellations/timeouts do NOT set the global
    // mission state. The agent loop continues after a recoverable tool
    // failure — the model can retry, use a different tool, or report
    // the failure. Only a TERMINAL run/mission event may mark the whole
    // mission as FAILED/CANCELLED/TIMEOUT. The activity feed still
    // records the per-tool failure with a FAIL tag (red row).
    case "tool.failed": return null;
    case "tool.cancelled": return null;
    case "tool.timeout": return null;
    case "run.completed":
      return (event.data.status as string) === "success" ? "COMPLETE" :
             (event.data.status as string) === "cancelled" ? "CANCELLED" :
             (event.data.status as string) === "timeout" ? "TIMEOUT" : "FAILED";
    default: return null;
  }
}

/**
 * Project one lifecycle event onto the live workstream store — the
 * operator-facing "watch LiTT work" feed. Extracted from useEventBridge
 * so the mapping is unit-testable without a React renderer.
 *
 * Terminal truth: local turns never emit run.completed (that event is
 * remote-runtime only), so mission.completed/mission.failed — and the
 * controller's direct workstreamPush for chat turns — are what move
 * overallStatus out of "running". Without them the dock's status stays
 * "running" forever after the turn actually ended.
 */
export function projectLifecycleToWorkstream(
  event: LifecycleEvent,
  ws: WorkstreamStore,
): void {
  switch (event.type) {
    case "run.started": {
      const cmd = String(event.data.command ?? "task");
      ws.setObjective(cmd);
      ws.setWorkstreamPhase("understanding");
      ws.addReason(`Working on ${cmd}`);
      break;
    }
    case "tool.started": {
      const toolName = String(event.data.tool ?? event.data.label ?? event.data.command ?? "tool");
      const kind = toolKind(toolName);
      const phase = toolPhase(toolName);
      const label = humanizeToolLabel(toolName, event.data as Record<string, unknown>);
      ws.setWorkstreamPhase(phase);
      const wsId = ws.begin(kind, null, label, label);
      if (event.toolCallId) toolWsIds.set(event.toolCallId, wsId);
      break;
    }
    case "tool.completed": {
      const wsId = event.toolCallId ? toolWsIds.get(event.toolCallId) : undefined;
      if (wsId) {
        ws.complete(wsId, {
          elapsedMs: event.data.durationMs as number | undefined,
          success: (event.data.success as boolean) ?? true,
          command: event.data.command as string | undefined,
        });
      }
      if (event.toolCallId) toolWsIds.delete(event.toolCallId);
      break;
    }
    case "tool.failed": {
      const wsId = event.toolCallId ? toolWsIds.get(event.toolCallId) : undefined;
      if (wsId) ws.fail(wsId, String(event.data.error ?? "error"));
      if (event.toolCallId) toolWsIds.delete(event.toolCallId);
      break;
    }
    case "tool.cancelled": {
      const wsId = event.toolCallId ? toolWsIds.get(event.toolCallId) : undefined;
      if (wsId) ws.fail(wsId, "Cancelled");
      if (event.toolCallId) toolWsIds.delete(event.toolCallId);
      break;
    }
    case "tool.timeout": {
      const wsId = event.toolCallId ? toolWsIds.get(event.toolCallId) : undefined;
      if (wsId) ws.fail(wsId, `Timed out after ${String(event.data.timeoutMs ?? 0)}ms`);
      if (event.toolCallId) toolWsIds.delete(event.toolCallId);
      break;
    }
    case "run.completed": {
      const status = (event.data.status as string) ?? "unknown";
      const dur = event.data.durationMs as number | undefined;
      if (status === "success") {
        ws.addVerify(`Run complete`, true, dur);
        ws.setComplete();
      } else {
        const id = ws.begin("failure", "FAILED", `Run ${status}`);
        ws.fail(id, String(event.data.error ?? status));
        ws.setFailed();
      }
      break;
    }
    case "mission.step_started": {
      // Identity-based upsert: the same stepId may arrive multiple
      // times (mission:step_started, mission:step_working,
      // mission:step_verifying all map to this event type, and the
      // dual sessionBridge + client subscription can redeliver).
      // beginSource is a no-op if an activity with this sourceId
      // already exists — one logical step = one workstream row.
      const stepId = (event.data.stepId as string) ?? "";
      const title = missionStepText(event.data);
      ws.beginSource("reason", "WORKING", title, undefined, stepId || undefined);
      break;
    }
    case "mission.step_passed": {
      // Complete the existing step activity (don't create a new
      // "verify" row). This is the same logical operation — the
      // step transitioned from running to passed.
      const stepId = (event.data.stepId as string) ?? "";
      const title = missionStepText(event.data);
      ws.completeSource(stepId, { success: true, label: title });
      break;
    }
    case "mission.step_failed": {
      // Fail the existing step activity (don't create a new
      // "failure" row). Same logical operation — the step failed.
      const stepId = (event.data.stepId as string) ?? "";
      const title = missionStepText(event.data);
      ws.failSource(stepId, "Step failed", title);
      break;
    }
    case "mission.completed": {
      ws.setComplete();
      break;
    }
    case "mission.failed": {
      ws.setFailed();
      break;
    }
    default:
      break;
  }
}

/** Heartbeat TTL — if heartbeat is older than this, runtime is stale */
const HEARTBEAT_TTL_MS = 30_000; // 2x typical 15s interval

/** Check if a runtime state has a fresh heartbeat */
function isHeartbeatFresh(state: RuntimeState | null): boolean {
  if (!state?.heartbeat) return false;
  const age = Date.now() - state.heartbeat.lastHeartbeatAt;
  return age < HEARTBEAT_TTL_MS && state.heartbeat.failures < state.heartbeat.maxFailures;
}

export function useEventBridge(
  client: RuntimeClient | null,
  store: CockpitStore,
  sessionBridge: SessionEventBridge | null,
): void {
  // ─── Tool progress — drive the structured per-tool view ──────────
  // Maps lifecycle events to ToolProgressStore mutations. This is the
  // canonical wiring: tool.started → startTool, tool.completed →
  // completeTool, tool.stdout/stderr → appendChunk, mission.* →
  // mission lifecycle. The renderer reads from store.state.toolProgress.
  const updateToolProgress = useCallback((event: LifecycleEvent) => {
    switch (event.type) {
      case "mission.created":
      case "mission.started":
        store.actions.startToolProgressMission();
        break;
      case "mission.completed":
        store.actions.completeToolProgressMission();
        break;
      case "mission.failed":
        store.actions.failToolProgressMission();
        break;
      case "tool.started": {
        const toolId = (event.data.toolId as string) ?? (event.data.tool as string) ?? "";
        const toolName = (event.data.tool as string) ?? toolId;
        store.actions.startToolProgress(event.toolCallId ?? "", toolId, toolName);
        break;
      }
      case "tool.completed": {
        const success = (event.data.success as boolean) ?? true;
        const message = (event.data.message as string) ?? "";
        const durationMs = event.data.durationMs as number | undefined;
        store.actions.completeToolProgress(event.toolCallId ?? "", success, message, durationMs);
        break;
      }
      case "tool.failed": {
        const message = (event.data.error as string) ?? (event.data.message as string) ?? "error";
        const durationMs = event.data.durationMs as number | undefined;
        store.actions.failToolProgress(event.toolCallId ?? "", message, durationMs);
        break;
      }
      case "tool.cancelled": {
        const message = (event.data.message as string) ?? "cancelled";
        store.actions.terminalToolProgress(event.toolCallId ?? "", "cancelled", message);
        break;
      }
      case "tool.timeout": {
        const message = (event.data.message as string) ?? "timed out";
        store.actions.terminalToolProgress(event.toolCallId ?? "", "timeout", message);
        break;
      }
      case "tool.stdout":
      case "tool.stderr": {
        const chunk = String(event.data.chunk ?? "");
        if (chunk) store.actions.appendToolProgressChunk(event.toolCallId ?? "", chunk);
        break;
      }
      default:
        break;
    }
  }, [store]);

  const onLifecycle = useCallback((event: LifecycleEvent) => {
    // ─── Cancelled-run fence ──────────────────────────────────────
    // A run the operator stopped may not keep mutating the shell: its
    // late tool/mission events would resurrect RUNNING, restart the
    // activity feed, and re-attribute the failure to the next request.
    // beginTurn() (the next accepted submission) releases the fence, so
    // nothing that belongs to the new run is ever dropped.
    if (store.actions.isExecutionFenced(event.runId)) return;

    // Map event to activity entry
    let entry: ActivityEntry | null = null;

    switch (event.type) {
      case "run.started":
        entry = makeEntry("run.started", `${event.data.command ?? "command"}`, event, undefined, undefined, "RUN");
        store.actions.setCurrentRunId(event.runId);
        break;
      case "tool.started": {
        const detail = toolInvocationDetail(event.data);
        const fullText = toolInvocationFullText(event.data);
        entry = makeEntry(
          "tool.started",
          `${toolLabel(event.data)}${detail ? ` · ${detail}` : ""}`,
          event,
          undefined,
          fullText,
          toolTag(event.data) ?? "RUN",
        );
        break;
      }
      case "tool.stdout": {
        const chunk = String(event.data.chunk ?? "");
        entry = makeEntry("tool.stdout", chunk.length > 60 ? chunk.slice(0, 59) + "…" : chunk, event, "stdout", chunk);
        break;
      }
      case "tool.stderr": {
        const chunk = String(event.data.chunk ?? "");
        entry = makeEntry("tool.stderr", chunk.length > 60 ? chunk.slice(0, 59) + "…" : chunk, event, "stderr", chunk);
        break;
      }
      case "tool.completed":
        entry = makeEntry("tool.completed", `${toolLabel(event.data)} · ${event.data.durationMs ?? 0}ms`, event, undefined, resultMessage(event.data), "PASS");
        break;
      case "tool.failed":
        entry = makeEntry("tool.failed", `${toolLabel(event.data)} — ${event.data.error ?? "error"}`, event, undefined, resultMessage(event.data), "FAIL");
        break;
      case "tool.cancelled":
        entry = makeEntry("tool.cancelled", `${toolLabel(event.data)}`, event, undefined, resultMessage(event.data), "FAIL");
        break;
      case "tool.timeout":
        entry = makeEntry("tool.timeout", `${toolLabel(event.data)} · ${event.data.timeoutMs ?? 0}ms`, event, undefined, resultMessage(event.data), "FAIL");
        break;
      case "run.completed": {
        const status = event.data.status as string ?? "unknown";
        const seconds = ((event.data.durationMs as number ?? 0) / 1000).toFixed(1);
        entry = makeEntry(
          status === "success" ? "run.completed" : "run.failed",
          `${status} · ${seconds}s`,
          event,
          undefined,
          resultMessage(event.data),
          status === "success" ? "DONE" : "FAIL",
        );
        store.actions.setCurrentRunId(null);
        break;
      }

      // ─── Mission lifecycle events — project from RuntimeStore.mission ───
      // These come from SessionEventBridge mapping mission:* subtypes.
      // The controller also sets holo/missionState directly, but these
      // events ensure the cockpit reflects canonical runtime truth.
      case "mission.created":
        // The mission goal is the human-readable identity; the raw
        // mission ID is debug detail (/status, /activity) — never the feed.
        entry = makeEntry("mission.created", event.data.goal
          ? `Mission: ${String(event.data.goal).slice(0, 80)}`
          : "Mission created", event, undefined, undefined, "MISSION");
        // Project canonical mission into cockpit
        store.actions.setCanonicalMission({
          id: (event.data.missionId as string) ?? "",
          goal: (event.data.goal as string) ?? "",
          status: "planning",
          currentStepId: null,
          steps: [],
          verificationProven: null,
          restored: false,
          completionReason: null,
          failureReason: null,
        });
        break;
      case "mission.started":
        entry = makeEntry("mission.started", "Mission started", event, undefined, undefined, "MISSION");
        break;
      case "mission.step_created":
        entry = makeEntry("mission.step_created", `Step: ${event.data.title ?? event.data.stepId ?? ""}`, event, undefined, undefined, "STEP");
        break;
      case "mission.step_started":
        // Icon-free text: the transcript renderer owns the semantic glyph
        // (semanticOf() → SEMANTIC_GLYPH). Baking "→" here caused the
        // observed `→ → Run static validation` duplicate-marker bug.
        entry = makeEntry("mission.step_started", missionStepText(event.data), event, undefined, undefined, "STEP");
        break;
      case "mission.step_passed":
        // Icon-free text — renderer prepends ✓ via SEMANTIC_GLYPH.success.
        entry = makeEntry("mission.step_passed", missionStepText(event.data), event, undefined, undefined, "PASS");
        break;
      case "mission.step_failed": {
        // Icon-free text — renderer prepends × via SEMANTIC_GLYPH.failed.
        // The failure reason belongs in the expandable detail, not the
        // one-line feed text.
        const reason = event.data.failureReason ?? event.data.reason ?? event.data.blockingReason;
        entry = makeEntry(
          "mission.step_failed",
          missionStepText(event.data),
          event,
          undefined,
          typeof reason === "string" && reason ? reason.slice(0, 2000) : undefined,
          "FAIL",
        );
        break;
      }
      case "mission.verifying":
        entry = makeEntry("mission.verifying", "Verifying mission", event, undefined, undefined, "VERIFY");
        break;
      case "mission.completed":
        entry = makeEntry("mission.completed", `Mission COMPLETE: ${event.data.completionReason ?? ""}`, event, undefined, undefined, "DONE");
        break;
      case "mission.failed": {
        const reason = String(event.data.failureReason ?? event.data.completionReason ?? "");
        entry = makeEntry(
          "mission.failed",
          `Mission FAILED: ${reason || "verification not proven"}`.slice(0, 200),
          event,
          undefined,
          reason ? reason.slice(0, 3000) : undefined,
          "FAIL",
        );
        break;
      }
      case "mission.evidence": {
        // Real evidence collection — type, success, summary. This is the
        // "what did the mission actually prove" row the operator asked
        // for; previously mission:evidence_recorded was dropped entirely.
        const ok = event.data.success !== false;
        const evType = String(event.data.type ?? "evidence");
        const summary = String(event.data.summary ?? "");
        const stepId = event.data.stepId ? `step:${String(event.data.stepId)}` : null;
        const source = event.data.source ? `via ${String(event.data.source)}` : null;
        entry = makeEntry(
          "mission.evidence",
          `${evType} ${ok ? "collected" : "FAILED"}${summary ? ` — ${summary.slice(0, 90)}` : ""}`,
          event,
          undefined,
          [summary, stepId, source].filter(Boolean).join("\n").slice(0, 2000) || undefined,
          "EVIDENCE",
        );
        entry.semantic = ok ? "success" : "failed";
        break;
      }
      case "verification.repair": {
        // The gate's "not proven — fix and retry" feedback. Shows the
        // operator that verification ran and what it rejected, live.
        const msg = String(event.data.message ?? "verification not proven");
        const failedChecks = Array.isArray(event.data.failedChecks)
          ? (event.data.failedChecks as Array<Record<string, unknown>>)
          : [];
        const detail = [
          msg.slice(0, 1500),
          ...failedChecks.slice(0, 8).map((c) =>
            `- ${String(c.id ?? "check")}: ${String(c.status ?? "?")} ${String(c.message ?? "").slice(0, 200)}` +
            (typeof c.stderr === "string" && c.stderr ? `\n  stderr: ${c.stderr.slice(0, 800)}` : ""),
          ),
        ].join("\n");
        entry = makeEntry(
          "verification.repair",
          "Verification gate: not proven — repair feedback sent to model",
          event,
          undefined,
          detail.slice(0, 3000),
          "VERIFY",
        );
        entry.semantic = "warning";
        break;
      }
      case "mission.restored":
        entry = makeEntry("mission.restored", "Mission restored", event, undefined, undefined, "MISSION");
        break;
      default:
        return;
    }

    if (entry) {
      store.actions.addActivity(entry);
    }

    // ─── Live workstream feed (observable intent, NO chain-of-thought) ──
    // Map lifecycle events onto structured workstream activities so the
    // operator WATCHES what LiTT is doing. `reason` entries are concise
    // conclusions only. Failures stay visible even when retried later.
    // The normalization layer (workstream-normalizer.ts) maps raw tool
    // names to semantic kinds + human-readable labels.
    store.actions.workstreamPush((ws) => {
      projectLifecycleToWorkstream(event, ws);
    });

    // ─── Tool progress updates ────────────────────────────────────
    // Drive the structured ToolProgressStore from the same lifecycle
    // events. This fills the main content area during tool execution
    // with friendly per-tool blocks instead of an empty streaming area.
    updateToolProgress(event);

    // Map event to Holo state. The decision is computed from the
    // synchronous refs (getHoloState/getTerminalMissionState) and a plain
    // VALUE is dispatched — never a functional updater. React evaluates
    // functional updaters against the last-rendered state via its eager
    // path, so a updater dispatched just after setHoloState("COMPLETE")
    // can still see prev=RUNNING and its stale result lands AFTER
    // COMPLETE in the queue (observed dogfood hang). Value dispatch keeps
    // last-writer-wins ordering intact.
    const holo = holoFromEvent(event);
    if (holo) {
      const applied = resolveHoloTransition(
        store.actions.getHoloState(),
        holo,
        store.actions.getTerminalMissionState(),
      );
      if (applied !== null) {
        store.actions.setHoloState(applied);
        // Auto-return to IDLE after terminal states (except APPROVAL which stays).
        // Use scheduleIdle so a new run started during the delay window does
        // not get clobbered by a stale terminal→IDLE timer (runtime-state P0).
        if (applied === "COMPLETE" || applied === "FAILED" || applied === "CANCELLED" || applied === "TIMEOUT") {
          store.actions.scheduleIdle(2000);
        }
      }
    }
  }, [store, updateToolProgress]);
  // the cockpit's remoteRuntime field. This is INDEPENDENT of local runtime.
  // Local runtime readiness is set once on mount — it does not flap.
  const onConnection = useCallback((state: string) => {
    // Map ConnectionState → RemoteRuntimeState
    switch (state) {
      case "connected":
        // Socket connected — also check heartbeat freshness
        store.actions.setRemoteRuntime("connected");
        // Update legacy connected flag for backward compat
        store.actions.setConnected(isHeartbeatFresh(client?.getState() ?? null));
        break;
      case "connecting":
        store.actions.setRemoteRuntime("connecting");
        store.actions.setConnected(false);
        break;
      case "reconnecting":
        store.actions.setRemoteRuntime("reconnecting");
        store.actions.setConnected(false);
        break;
      case "error":
        store.actions.setRemoteRuntime("error");
        store.actions.setConnected(false);
        break;
      default:
        store.actions.setRemoteRuntime("offline");
        store.actions.setConnected(false);
    }
  }, [store, client]);

  // Re-evaluate remote connection when runtime state updates (heartbeat may go stale)
  const onState = useCallback((state: RuntimeState) => {
    if (client?.is_connected()) {
      store.actions.setConnected(isHeartbeatFresh(state));
      if (!isHeartbeatFresh(state)) {
        store.actions.setRemoteRuntime("error");
      }
    }
  }, [store, client]);

  useEffect(() => {
    const cleanups: Array<() => void> = [];

    // Local runtime: the RuntimeSession is always available.
    // This proves LOCAL readiness only — it does NOT fabricate remote connectivity.
    if (sessionBridge) {
      cleanups.push(sessionBridge.subscribe(onLifecycle));
      store.actions.setLocalRuntime("ready");
      // Legacy connected flag: true only because local runtime is ready.
      // Remote connectivity is tracked separately in remoteRuntime.
      store.actions.setConnected(true);
    }

    // Remote runtime: subscribe to terminal-server events if available.
    // This is INDEPENDENT — remote being offline does not affect local readiness.
    if (client) {
      cleanups.push(client.onLifecycle(onLifecycle));
      cleanups.push(client.onConnectionChange(onConnection as (conn: import("../lib/runtime-client.js").ConnectionState) => void));
      cleanups.push(client.onState(onState));
    } else {
      // No remote client — explicitly mark remote as offline
      store.actions.setRemoteRuntime("offline");
    }

    return () => {
      for (const cleanup of cleanups) {
        try { cleanup(); } catch { /* ignore */ }
      }
    };
  }, [client, sessionBridge, onLifecycle, onConnection, onState, store]);
}
