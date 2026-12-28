"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, ChevronDown, CircleCheck, Clock3, FileCode2, Loader2, Play, RefreshCw, ShieldCheck, Zap } from "lucide-react";
import { useClerkAuth } from "@/hooks/useClerkAuth";
import { STUDIO_EVENT_OPEN_FILE } from "@/lib/canvas/panel-actions";
import { parseFileRef } from "@/lib/studio/file-ref";
import {
  useBoardPanelStatusStore,
  type BoardPanelStatus,
} from "../stores/useBoardPanelStatusStore";
import { useProjectRuntime } from "../hooks/useProjectRuntime";
import { HOST_EXECUTION_UNAVAILABLE_LABEL, runtimePhaseLabel, runtimeRecoveryActions } from "@/lib/projects/runtime-state";
import { HOST_EXECUTION_DISABLED_CODE } from "@/lib/host-execution-guard";
import { formatSourceSummary } from "@/lib/projects/project-source";
import { isOptimisticConversationId } from "../lib/optimistic-conversation";
import type { ActionRunDisplayState } from "./ActionRunStatusPanel";

type CheckId = "build" | "typecheck" | "lint" | "test" | "security" | "accessibility" | "performance";
type CheckStatus = "not_run" | "running" | "passed" | "failed" | "unavailable" | "not_configured";

interface HealthCheck {
  id: CheckId;
  label: string;
  status: CheckStatus;
  source: string;
  timestamp: string | null;
  durationMs?: number | null;
  output?: string | null;
  error?: string | null;
  exitCode?: number | null;
  suggestedFix?: string | null;
}

interface PendingApproval {
  id: string;
  actionType?: string;
  affectedFiles?: string[];
  riskLevel?: string;
  diff?: string | null;
  createdAt?: string;
  expiresAt?: string | null;
}

/**
 * A V2 agent-loop approval gate, read from the action-run projection's
 * pendingApprovals (the paused-run store). The checks payload's
 * PendingApproval above is the LEGACY mission_approvals queue — a
 * different store that V2 gates never write to.
 */
interface RunPendingApproval {
  id: string;
  toolId: string;
  reason: string;
}

interface RunProjectionResponse {
  projection?: {
    displayState?: ActionRunDisplayState;
    pendingApprovals?: Array<{ id?: unknown; toolId?: unknown; reason?: unknown }>;
  } | null;
}

// Mirrors ACTIVE_STATES in ActionRunStatusPanel: display states in which
// the run is still live, so its pending gates can appear or resolve
// underneath the panel.
const RUN_ACTIVE_DISPLAY_STATES: ReadonlySet<ActionRunDisplayState> = new Set([
  "queued",
  "starting",
  "running",
  "waiting_for_user",
  "awaiting_approval",
  "paused",
  "stopping",
]);

interface HealthPayload {
  checks: HealthCheck[];
  changedFiles: string[];
  pendingApprovals: PendingApproval[];
  checkpoints: Array<{ id?: string; label?: string; gitSha?: string; createdAt?: string }>;
  project?: { workspaceStatus?: string; runtimeStatus?: string; runtimeError?: string | null };
  summary?: { total: number; passed: number; failed: number; notConfigured: number; changedFileCount: number };
}

const CHECK_IDS: CheckId[] = ["build", "typecheck", "lint", "test", "security", "accessibility", "performance"];
const RUNNABLE_CHECKS = new Set<CheckId>(["build", "typecheck", "lint", "test"]);

function isCheck(value: unknown): value is HealthCheck {
  if (!value || typeof value !== "object") return false;
  const check = value as Partial<HealthCheck>;
  return typeof check.id === "string" && CHECK_IDS.includes(check.id as CheckId) && typeof check.status === "string" && typeof check.source === "string";
}

function formatTime(timestamp: string | null | undefined): string {
  if (!timestamp) return "Not run";
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? "Unknown time" : date.toLocaleString();
}

function statusColor(status: CheckStatus): string {
  if (status === "passed") return "var(--litt-primary)";
  if (status === "failed") return "#ef4444";
  if (status === "running") return "var(--color-accent)";
  if (status === "unavailable") return "#e3b341";
  if (status === "not_configured") return "var(--text-muted)";
  return "var(--text-muted)";
}

function statusLabel(status: CheckStatus): string {
  if (status === "not_run") return "Not run";
  if (status === "not_configured") return "Not configured";
  return status[0].toUpperCase() + status.slice(1).replace("_", " ");
}

/**
 * Kimi wiring item 4: the clickable file:line chip on a check card.
 * The reference is parsed from the check's OWN error/output text — when
 * neither names a file, no chip renders (nothing is invented). Clicking
 * dispatches the same studio:open-file event the canvas uses; the Code
 * panel opens the file and, with a line present, reveals it.
 */
function CheckFileRefChip({ check, projectId }: { check: HealthCheck; projectId: string }) {
  const ref = parseFileRef(check.error) ?? parseFileRef(check.output);
  if (!ref) return null;
  const label = ref.line ? `${ref.path}:${ref.line}` : ref.path;
  return (
    <button
      type="button"
      data-testid={`check-file-ref-${check.id}`}
      onClick={() => {
        window.dispatchEvent(
          new CustomEvent(STUDIO_EVENT_OPEN_FILE, {
            detail: { projectId, path: ref.path, line: ref.line, source: "checks" },
          }),
        );
      }}
      className="mt-1.5 inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-1 font-mono text-[9px] font-bold transition hover:bg-white/8"
      style={{ borderColor: "var(--studio-border)", color: "var(--text-secondary)" }}
      title={`Open ${label} in Code`}
    >
      <FileCode2 size={10} className="shrink-0" />
      <span className="truncate">{label}</span>
    </button>
  );
}

export default function StudioHealthPanel({
  mode,
  projectId,
  conversationId = null,
  refreshKey = 0,
  runTrigger = 0,
  hideWhenEmpty = false,
}: {
  mode: "checks" | "approvals";
  projectId: string | null;
  /** Conversation whose action-run projection carries the V2 approval
      gates (approvals mode). Null when no conversation is in scope — the
      panel then shows only the legacy mission approvals queue. */
  conversationId?: string | null;
  refreshKey?: number;
  /** Incremented externally to trigger run-all checks */
  runTrigger?: number;
  /** Approvals mode: render nothing when the queue is empty (Jobs). */
  hideWhenEmpty?: boolean;
}) {
  const { getToken } = useClerkAuth();
  const { state: runtime } = useProjectRuntime();
  const [payload, setPayload] = useState<HealthPayload>({ checks: [], changedFiles: [], pendingApprovals: [], checkpoints: [] });
  const [loading, setLoading] = useState(Boolean(projectId));
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState<CheckId | null>(null);
  const [runningAll, setRunningAll] = useState(false);
  const [resolving, setResolving] = useState<string | null>(null);
  // V2 run gates from the action-run projection. `runApprovalsKnown`
  // stays false until the projection has actually been read (or there is
  // no conversation to read one from), so the panel never claims "No
  // pending approvals" on the strength of the legacy store alone.
  const [runApprovals, setRunApprovals] = useState<RunPendingApproval[]>([]);
  const [runApprovalsKnown, setRunApprovalsKnown] = useState(false);
  const [runActive, setRunActive] = useState(false);

  const authHeaders = useCallback(async (json = false): Promise<HeadersInit> => {
    const token = await getToken?.();
    return {
      ...(json ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }, [getToken]);

  const load = useCallback(async () => {
    if (!projectId) {
      setPayload({ checks: [], changedFiles: [], pendingApprovals: [], checkpoints: [] });
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/studio-projects/${encodeURIComponent(projectId)}/checks`, { cache: "no-store", credentials: "include", headers: await authHeaders() });
      const data = await response.json().catch(() => null) as Partial<HealthPayload> | null;
      if (!response.ok || !data || !Array.isArray(data.checks)) throw new Error(typeof (data as { error?: unknown } | null)?.error === "string" ? String((data as { error: string }).error) : `Checks request failed (${response.status})`);
      setPayload({
        checks: data.checks.filter(isCheck),
        changedFiles: Array.isArray(data.changedFiles) ? data.changedFiles.filter((value): value is string => typeof value === "string") : [],
        pendingApprovals: Array.isArray(data.pendingApprovals) ? data.pendingApprovals.filter((value): value is PendingApproval => Boolean(value && typeof value === "object" && typeof (value as PendingApproval).id === "string")) : [],
        checkpoints: Array.isArray(data.checkpoints) ? data.checkpoints.filter((value): value is NonNullable<HealthPayload["checkpoints"]>[number] => Boolean(value && typeof value === "object")) : [],
        project: data.project,
      });
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Failed to load project checks");
    } finally {
      setLoading(false);
    }
  }, [authHeaders, projectId]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (refreshKey > 0) void load(); }, [load, refreshKey]);

  /**
   * Read the conversation's action-run projection — the store V2
   * agent-loop gates actually live in (paused runs). Read-only: decisions
   * stay in the chat's approval flow; this section only reports them.
   */
  const loadRunApprovals = useCallback(async () => {
    if (!conversationId || isOptimisticConversationId(conversationId)) return;
    try {
      const response = await fetch(`/api/studio/conversations/${encodeURIComponent(conversationId)}/action-run`, { cache: "no-store", credentials: "include", headers: await authHeaders() });
      if (!response.ok) return;
      const data = (await response.json().catch(() => null)) as RunProjectionResponse | null;
      const projection = data?.projection ?? null;
      const pending = Array.isArray(projection?.pendingApprovals) ? projection.pendingApprovals : [];
      setRunApprovals(
        pending
          .filter((approval): approval is { id: string; toolId?: unknown; reason?: unknown } => Boolean(approval && typeof approval.id === "string"))
          .map((approval) => ({
            id: approval.id,
            toolId: typeof approval.toolId === "string" && approval.toolId ? approval.toolId : "Action",
            reason: typeof approval.reason === "string" ? approval.reason : "",
          })),
      );
      setRunActive(Boolean(projection?.displayState && RUN_ACTIVE_DISPLAY_STATES.has(projection.displayState)));
      setRunApprovalsKnown(true);
    } catch {
      // Keep the last known gates — a failed refresh must not blank the
      // section back into a false "No pending approvals."
    }
  }, [authHeaders, conversationId]);

  // Approvals mode: load the run gates with the panel, and keep polling
  // them while the run is live (the status panel's cadence) — previously
  // this section fetched the legacy store once on mount and never again,
  // so it was stale by construction during a live run.
  useEffect(() => {
    if (mode !== "approvals") return;
    if (!conversationId || isOptimisticConversationId(conversationId)) {
      setRunApprovals([]);
      setRunActive(false);
      setRunApprovalsKnown(true);
      return;
    }
    setRunApprovalsKnown(false);
    void loadRunApprovals();
  }, [mode, conversationId, loadRunApprovals, refreshKey]);

  useEffect(() => {
    if (mode !== "approvals" || !runActive) return;
    const timer = setInterval(() => { void loadRunApprovals(); }, 2000);
    return () => clearInterval(timer);
  }, [mode, runActive, loadRunApprovals]);

  const runAllChecks = useCallback(async () => {
    if (!projectId) return;
    setRunningAll(true);
    setError(null);
    // Mark all runnable checks as running
    setPayload((current) => ({
      ...current,
      checks: current.checks.map((check) => RUNNABLE_CHECKS.has(check.id as CheckId) ? { ...check, status: "running" as CheckStatus } : check),
    }));
    try {
      const response = await fetch(`/api/studio-projects/${encodeURIComponent(projectId)}/checks/run-all`, {
        method: "POST",
        credentials: "include",
        headers: await authHeaders(true),
      });
      const data = await response.json().catch(() => null) as Partial<HealthPayload> | null;
      if (!data || !Array.isArray(data.checks)) {
        throw new Error(typeof (data as { error?: unknown } | null)?.error === "string" ? String((data as { error: string }).error) : "Run-all failed");
      }
      setPayload({
        checks: data.checks.filter(isCheck),
        changedFiles: Array.isArray(data.changedFiles) ? data.changedFiles.filter((value): value is string => typeof value === "string") : [],
        pendingApprovals: Array.isArray(data.pendingApprovals) ? data.pendingApprovals.filter((value): value is PendingApproval => Boolean(value && typeof value === "object" && typeof (value as PendingApproval).id === "string")) : [],
        checkpoints: Array.isArray(data.checkpoints) ? data.checkpoints.filter((value): value is NonNullable<HealthPayload["checkpoints"]>[number] => Boolean(value && typeof value === "object")) : [],
        project: data.project,
        summary: data.summary,
      });
    } catch (runError) {
      setError(runError instanceof Error ? runError.message : "Failed to run all checks");
    } finally {
      setRunningAll(false);
    }
  }, [projectId, authHeaders]);

  // External trigger: when runTrigger increments, run all checks automatically
  const lastRunTrigger = useRef(0);
  useEffect(() => {
    if (runTrigger > 0 && runTrigger !== lastRunTrigger.current && mode === "checks" && projectId) {
      lastRunTrigger.current = runTrigger;
      void runAllChecks();
    }
  }, [runTrigger, mode, projectId, runAllChecks]);

  const runCheck = async (id: CheckId) => {
    if (!projectId || !RUNNABLE_CHECKS.has(id)) return;
    setRunning(id);
    setError(null);
    setPayload((current) => ({ ...current, checks: current.checks.map((check) => check.id === id ? { ...check, status: "running" } : check) }));
    try {
      const response = await fetch(`/api/studio-projects/${encodeURIComponent(projectId)}/checks`, { method: "POST", credentials: "include", headers: await authHeaders(true), body: JSON.stringify({ check: id }) });
      const data = await response.json().catch(() => null) as { check?: HealthCheck; error?: string } | null;
      if (!data?.check || !isCheck(data.check)) throw new Error(data?.error ?? `Malformed ${id} check response`);
      setPayload((current) => ({ ...current, checks: current.checks.map((check) => check.id === id ? data.check! : check) }));
    } catch (runError) {
      setError(runError instanceof Error ? runError.message : `Failed to run ${id}`);
      setPayload((current) => ({ ...current, checks: current.checks.map((check) => check.id === id ? { ...check, status: "failed", timestamp: new Date().toISOString(), error: runError instanceof Error ? runError.message : `Failed to run ${id}` } : check) }));
    } finally {
      setRunning(null);
    }
  };

  const resolveApproval = async (approvalId: string, decision: "approved" | "denied") => {
    setResolving(approvalId);
    setError(null);
    try {
      const response = await fetch(`/api/approvals/${encodeURIComponent(approvalId)}`, { method: "POST", credentials: "include", headers: await authHeaders(true), body: JSON.stringify({ decision }) });
      const data = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) throw new Error(data?.error ?? `Approval request failed (${response.status})`);
      await load();
    } catch (resolveError) {
      setError(resolveError instanceof Error ? resolveError.message : "Failed to resolve approval");
    } finally {
      setResolving(null);
    }
  };

  const checks = useMemo(() => CHECK_IDS.map((id) => payload.checks.find((check) => check.id === id) ?? {
    id,
    label: id === "typecheck" ? "TypeScript" : id[0].toUpperCase() + id.slice(1),
    status: "not_run" as const,
    source: "No result returned",
    timestamp: null,
    output: null,
    // ACC-06a item 2: same not-run reason the checks route records —
    // a missing result is still recorded with WHY, never reasonless.
    error: "Not run yet — checks run automatically when a build completes, or on demand from the Checks panel.",
  }), [payload.checks]);

  // Kimi wiring item 2: publish the checks summary as this panel's own
  // board-header status (checks mode only — approvals mode publishes
  // nothing). Derived from the same payload the cards render.
  const setPanelStatus = useBoardPanelStatusStore((s) => s.setPanelStatus);
  useEffect(() => {
    if (mode !== "checks") return;
    const failedCount = checks.filter((check) => check.status === "failed").length;
    const passedCount = checks.filter((check) => check.status === "passed").length;
    const anyRunning = runningAll || running !== null || checks.some((check) => check.status === "running");
    const status: BoardPanelStatus = anyRunning
      ? { tone: "working", label: "Checks running", pulse: true }
      : failedCount > 0
        // Kimi wiring item 11: the failed count also rides as the
        // toolbar badge, so it is visible when the panel is closed.
        ? { tone: "error", label: `${failedCount} check${failedCount === 1 ? "" : "s"} failing`, badge: failedCount }
        : passedCount > 0
          ? { tone: "ready", label: "Checks passing" }
          : { tone: "idle", label: "No checks run yet" };
    setPanelStatus("health", status);
  }, [mode, checks, running, runningAll, setPanelStatus]);
  useEffect(() => () => setPanelStatus("health", null), [setPanelStatus]);

  if (!projectId) return <div className="flex h-full min-h-40 items-center justify-center px-4 text-center text-[10px]" style={{ color: "var(--text-muted)" }}>{mode === "checks" ? "Select a project to run checks." : "Select a project to view approvals."}</div>;

  if (mode === "approvals") {
    const legacyApprovals = payload.pendingApprovals;
    const approvalsEmpty = legacyApprovals.length === 0 && runApprovals.length === 0;
    if (hideWhenEmpty && approvalsEmpty && !error) return null;
    return (
      <div className="space-y-3" data-testid="studio-approvals-panel">
        <div className="flex items-center justify-between"><div><div className="text-[10px] font-black uppercase tracking-[0.16em]" style={{ color: "var(--text-secondary)" }}>Pending approvals</div><div className="mt-1 text-[9px]" style={{ color: "var(--text-muted)" }}>Server-enforced actions for this project.</div></div><button type="button" onClick={() => { void load(); void loadRunApprovals(); }} disabled={loading} className="grid h-10 w-10 place-items-center rounded-lg hover:bg-white/8 disabled:opacity-40" aria-label="Refresh approvals"><RefreshCw size={13} className={loading ? "animate-spin" : ""} /></button></div>
        {error && <div className="rounded-lg border px-2.5 py-2 text-[9px]" style={{ borderColor: "rgba(239,68,68,0.3)", color: "#fca5a5" }}>{error}</div>}
        {loading && approvalsEmpty ? <div className="flex items-center justify-center gap-2 py-8 text-[10px]" style={{ color: "var(--text-muted)" }}><Loader2 size={13} className="animate-spin" /> Loading approvals…</div> : approvalsEmpty ? (runApprovalsKnown ? <div className="flex flex-col items-center gap-2 py-8 text-[10px]" style={{ color: "var(--text-muted)" }}><ShieldCheck size={20} style={{ color: "var(--litt-primary)" }} /> No pending approvals.</div> : <div className="flex items-center justify-center gap-2 py-8 text-[10px]" style={{ color: "var(--text-muted)" }}><Loader2 size={13} className="animate-spin" /> Checking the current run…</div>) : <div className="space-y-3">{runApprovals.length > 0 && <div className="space-y-2">{runApprovals.map((approval) => <div key={approval.id} className="rounded-xl border p-2.5" style={{ borderColor: "rgba(227,179,65,0.35)", backgroundColor: "var(--studio-card)" }}><div className="flex items-center justify-between gap-2"><span className="truncate text-[10px] font-bold" style={{ color: "var(--text-primary)" }}>{approval.toolId}</span><span className="shrink-0 rounded px-1.5 py-0.5 text-[8px] font-black uppercase" style={{ backgroundColor: "rgba(227,179,65,0.15)", color: "#e3b341" }}>Waiting in chat</span></div>{approval.reason && <div className="mt-1.5 text-[9px] leading-4" style={{ color: "var(--text-secondary)" }}>{approval.reason}</div>}<div className="mt-1.5 text-[8px] leading-3" style={{ color: "var(--text-muted)" }}>LiTT is paused on this step — approve or deny it in the chat to continue the run.</div></div>)}</div>}{legacyApprovals.length > 0 && <div className="space-y-2">{legacyApprovals.map((approval) => <div key={approval.id} className="rounded-xl border p-2.5" style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)" }}><div className="flex items-center justify-between"><span className="text-[10px] font-bold" style={{ color: "var(--text-primary)" }}>{approval.actionType ?? "Action"}</span>{approval.riskLevel && <span className="rounded px-1.5 py-0.5 text-[8px] font-black uppercase" style={{ backgroundColor: approval.riskLevel === "high" ? "rgba(239,68,68,0.15)" : "rgba(227,179,65,0.15)", color: approval.riskLevel === "high" ? "#fca5a5" : "#e3b341" }}>{approval.riskLevel}</span>}</div>{approval.affectedFiles && approval.affectedFiles.length > 0 && <div className="mt-1.5 space-y-0.5">{approval.affectedFiles.slice(0, 5).map((file) => <div key={file} className="truncate font-mono text-[8px]" style={{ color: "var(--text-muted)" }}>{file}</div>)}</div>}{approval.diff && <details className="mt-1.5"><summary className="cursor-pointer text-[8px] font-bold" style={{ color: "var(--text-secondary)" }}>View diff</summary><pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap rounded-lg border p-2 text-[7px] leading-3" style={{ borderColor: "var(--studio-border)", color: "var(--text-muted)" }}>{approval.diff}</pre></details>}<div className="mt-2 flex gap-2"><button type="button" onClick={() => void resolveApproval(approval.id, "approved")} disabled={resolving !== null} className="flex-1 rounded-lg px-2 py-1.5 text-[9px] font-bold transition-colors hover:opacity-80 disabled:opacity-40" style={{ backgroundColor: "rgba(182,255,74,0.1)", color: "var(--litt-primary)" }}>Approve</button><button type="button" onClick={() => void resolveApproval(approval.id, "denied")} disabled={resolving !== null} className="flex-1 rounded-lg px-2 py-1.5 text-[9px] font-bold transition-colors hover:opacity-80 disabled:opacity-40" style={{ backgroundColor: "rgba(239,68,68,0.1)", color: "#fca5a5" }}>Deny</button></div></div>)}</div>}</div>}
      </div>
    );
  }

  // Runtime status banner — shows recovery actions instead of "workspace is not ready"
  const showRuntimeBanner = runtime.phase !== "ready" && runtime.phase !== "idle" && runtime.phase !== "resolving";
  // Repo gate: a HOST_EXECUTION_DISABLED runtime is a deliberate product
  // state (repo workspaces not offered on the hosted service yet), not a
  // failure — neutral styling, the gate label instead of the phase's
  // failure wording, and NO recovery actions: every offered retry would
  // be refused by the same policy.
  const hostExecGated = runtime.error?.code === HOST_EXECUTION_DISABLED_CODE;
  const recoveryActions = hostExecGated ? [] : runtimeRecoveryActions(runtime.phase);

  // Kimi wiring item 4: run provenance from the payload itself — the
  // latest check timestamp is the last run; the newest checkpoint's
  // gitSha is the revision it ran against. Files changed since that run
  // (the payload's own changedFiles list) make the results stale.
  // Nothing renders for a fact the payload does not carry.
  const lastRunAt = payload.checks.reduce<string | null>(
    (max, check) => (check.timestamp && (!max || check.timestamp > max) ? check.timestamp : max),
    null,
  );
  const latestCheckpoint = payload.checkpoints.reduce<{ gitSha?: string; createdAt?: string } | undefined>(
    (best, checkpoint) =>
      checkpoint.createdAt && (!best?.createdAt || checkpoint.createdAt > best.createdAt) ? checkpoint : best,
    undefined,
  );
  const lastRevision = latestCheckpoint?.gitSha ?? null;
  const resultsStale = lastRunAt !== null && payload.changedFiles.length > 0;

  return (
    <div className="space-y-3" data-testid="studio-health-panel">
      <div className="flex items-center justify-between">
        <div>
          <div className="text-[10px] font-black uppercase tracking-[0.16em]" style={{ color: "var(--text-secondary)" }}>Project health</div>
          <div className="mt-1 text-[9px]" style={{ color: "var(--text-muted)" }}>
            {formatSourceSummary({
              kind: runtime.sourceKind,
              status: runtime.sourceStatus,
              versionControl: runtime.versionControl,
              branch: runtime.branch,
              githubRepository: runtime.repository,
            })}
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {/* ACC-08 Defect 1: "Run all" is disabled only while a run is
              in flight. It used to also require runtime.phase ===
              "ready", which never happens where host execution is
              disabled (staging, F4) — the button was permanently dead
              even though the run-all route has its own honest errors
              for exactly that state. Those errors now surface in the
              panel's error area below instead of being pre-hidden. */}
          <button
            type="button"
            onClick={() => void runAllChecks()}
            disabled={runningAll}
            className="flex items-center gap-1 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-[9px] font-bold transition-colors hover:opacity-80 disabled:opacity-30"
            style={{ backgroundColor: "color-mix(in srgb, var(--color-accent) 12%, transparent)", color: "var(--litt-primary)", border: "1px solid color-mix(in srgb, var(--color-accent) 25%, transparent)" }}
            aria-label="Run all checks"
            title="Run TypeScript, lint, tests, build, and security audit — if the workspace can't run them, the reason shows in this panel"
          >
            {runningAll ? <Loader2 size={11} className="shrink-0 animate-spin" /> : <Zap size={11} className="shrink-0" />}
            Run all
          </button>
          <button type="button" onClick={() => void load()} disabled={loading} className="grid h-10 w-10 shrink-0 place-items-center rounded-lg hover:bg-white/8 disabled:opacity-40" aria-label="Refresh project checks"><RefreshCw size={13} className={`shrink-0 ${loading ? "animate-spin" : ""}`} /></button>
        </div>
      </div>

      {/* Runtime status banner with recovery actions */}
      {showRuntimeBanner && (
        <div className="rounded-xl border px-2.5 py-2.5" style={hostExecGated ? { borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)" } : { borderColor: "rgba(239,68,68,0.25)", backgroundColor: "rgba(239,68,68,0.04)" }}>
          <div className="flex items-start gap-2">
            <AlertCircle size={13} className="mt-0.5 shrink-0" style={{ color: hostExecGated ? "var(--text-muted)" : "#fca5a5" }} />
            <div className="min-w-0 flex-1">
              <div className="text-[10px] font-bold" style={{ color: hostExecGated ? "var(--text-primary)" : "#fca5a5" }}>{hostExecGated ? HOST_EXECUTION_UNAVAILABLE_LABEL : runtimePhaseLabel(runtime.phase)}</div>
              <div className="mt-0.5 text-[9px] leading-4" style={{ color: "var(--text-muted)" }}>
                {runtime.error?.message ?? "The workspace is not fully connected."}
              </div>
              {recoveryActions.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {recoveryActions.map((action) => (
                    <a
                      key={action.action}
                      href={action.href ?? "#"}
                      onClick={(e) => {
                        if (!action.href) e.preventDefault();
                      }}
                      className="rounded-lg px-2 py-1 text-[9px] font-bold transition-colors hover:opacity-80"
                      style={{ backgroundColor: "color-mix(in srgb, var(--color-accent) 12%, transparent)", color: "var(--litt-primary)", border: "1px solid color-mix(in srgb, var(--color-accent) 25%, transparent)" }}
                    >
                      {action.label}
                    </a>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Summary after run-all */}
      {payload.summary && (
        <div className="flex items-center gap-3 rounded-xl border px-2.5 py-2 text-[9px]" style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)" }}>
          <span style={{ color: "var(--litt-primary)" }}>{payload.summary.passed} passed</span>
          {payload.summary.failed > 0 && <span style={{ color: "#ef4444" }}>{payload.summary.failed} failed</span>}
          {payload.summary.notConfigured > 0 && <span style={{ color: "var(--text-muted)" }}>{payload.summary.notConfigured} not configured</span>}
          <span style={{ color: "var(--text-muted)" }}>· {payload.summary.changedFileCount} changed files</span>
        </div>
      )}

      {error && <div className="flex items-start gap-2 rounded-lg border px-2.5 py-2 text-[9px]" style={{ borderColor: "rgba(239,68,68,0.3)", color: "#fca5a5" }}><AlertCircle size={12} className="shrink-0" />{error}</div>}

      {/* Stale pill (Kimi wiring item 4): files changed after the last
          run, so these results describe older code. */}
      {resultsStale && (
        <div
          className="flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[9px] font-bold"
          style={{ borderColor: "rgba(227,179,65,0.35)", color: "#e3b341", backgroundColor: "rgba(227,179,65,0.06)" }}
          data-testid="checks-stale-pill"
        >
          <AlertCircle size={11} className="shrink-0" />
          Results may be stale — files changed since this run
        </div>
      )}
      <div className="space-y-1.5">
        {checks.map((check) => (
          <div key={check.id} className="rounded-xl border px-2.5 py-2" style={{ borderColor: "var(--studio-border)", backgroundColor: "var(--studio-card)" }}>
            <div className="flex items-center gap-2">
              <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: statusColor(check.status), boxShadow: check.status === "passed" ? `0 0 6px ${statusColor(check.status)}` : undefined }} aria-hidden />
              <span className="min-w-0 flex-1 text-[10px] font-bold" style={{ color: "var(--text-primary)" }}>{check.label}</span>
              <span className="shrink-0 text-[9px] font-bold" style={{ color: statusColor(check.status) }}>{statusLabel(check.status)}</span>
              {RUNNABLE_CHECKS.has(check.id) && (
                <button type="button" onClick={() => void runCheck(check.id)} disabled={running !== null || runningAll} className="grid h-9 w-9 shrink-0 place-items-center rounded-md hover:bg-white/8 disabled:opacity-35" aria-label={`Run ${check.label}`} title={`Run ${check.label}`}>
                  {running === check.id ? <Loader2 size={11} className="shrink-0 animate-spin" /> : <Play size={11} className="shrink-0" />}
                </button>
              )}
            </div>
            <div className="mt-1 text-[9px] leading-4" style={{ color: "var(--text-muted)" }}>{check.source} · {formatTime(check.timestamp)}</div>
            {check.error && <div className="mt-1 text-[9px] leading-4" style={{ color: check.status === "unavailable" ? "#e3b341" : check.status === "not_run" ? "var(--text-muted)" : "#fca5a5" }}>{check.error}</div>}
            {projectId && <CheckFileRefChip check={check} projectId={projectId} />}
            {check.suggestedFix && <div className="mt-1 text-[9px] leading-4" style={{ color: "var(--litt-primary)" }}>Fix: {check.suggestedFix}</div>}
            {check.output && (
              <details className="mt-1.5">
                <summary className="flex cursor-pointer items-center gap-1 text-[9px] font-bold" style={{ color: "var(--text-secondary)" }}>
                  <ChevronDown size={11} /> Output{check.durationMs ? ` · ${check.durationMs}ms` : ""}{check.exitCode != null ? ` · exit ${check.exitCode}` : ""}
                </summary>
                <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap rounded-lg border p-2 text-[8px] leading-4" style={{ borderColor: "var(--studio-border)", color: "var(--text-muted)" }}>{check.output}</pre>
              </details>
            )}
          </div>
        ))}
      </div>
      <div className="space-y-3">
        <div>
          <div className="mb-1.5 flex items-center gap-1.5 text-[9px] font-black uppercase tracking-[0.16em]" style={{ color: "var(--text-muted)" }}><CircleCheck size={11} /> Changed files</div>
          {payload.changedFiles.length ? <div className="space-y-1">{payload.changedFiles.map((file) => <div key={file} className="truncate rounded-md border px-2 py-1.5 font-mono text-[9px]" style={{ borderColor: "var(--studio-border)", color: "var(--text-secondary)" }}>{file}</div>)}</div> : <div className="text-[9px]" style={{ color: "var(--text-muted)" }}>No changed files reported by Git.</div>}
        </div>
        <div>
          <div className="mb-1.5 flex items-center gap-1.5 text-[9px] font-black uppercase tracking-[0.16em]" style={{ color: "var(--text-muted)" }}><Clock3 size={11} /> Checkpoints</div>
          {payload.checkpoints.length ? <div className="space-y-1">{payload.checkpoints.slice(0, 4).map((checkpoint, index) => <div key={checkpoint.id ?? `${checkpoint.gitSha}-${index}`} className="flex items-center gap-2 rounded-md border px-2 py-1.5" style={{ borderColor: "var(--studio-border)" }}><span className="min-w-0 flex-1 truncate text-[9px]" style={{ color: "var(--text-secondary)" }}>{checkpoint.label ?? checkpoint.gitSha ?? "Checkpoint"}</span><span className="shrink-0 text-[8px]" style={{ color: "var(--text-muted)" }}>{formatTime(checkpoint.createdAt)}</span></div>)}</div> : <div className="text-[9px]" style={{ color: "var(--text-muted)" }}>No checkpoints reported.</div>}
        </div>
      </div>

      {/* Run provenance footer (Kimi wiring item 4) — only the facts
          the payload carries: last run time, and the revision when a
          checkpoint recorded one. */}
      {lastRunAt && (
        <div className="text-[9px]" style={{ color: "var(--text-muted)" }} data-testid="checks-footer">
          Last run {formatTime(lastRunAt)}
          {lastRevision ? <> · revision <span className="font-mono">{lastRevision.slice(0, 7)}</span></> : null}
        </div>
      )}
    </div>
  );
}
