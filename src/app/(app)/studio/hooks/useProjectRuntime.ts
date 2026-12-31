"use client";

/**
 * useProjectRuntime — the ONE client-side source of truth for the active
 * project's runtime status, and the ONLY reader of useTerminalStore
 * (besides the TerminalPanel producer that drives the store).
 *
 * Merges:
 * - Server-side workspace state from /api/project-runtime
 * - Real terminal-server reachability from /api/capabilities/project-terminal
 *   (its /health probe — server-side executability)
 * - Client-side PTY connection state from useTerminalStore (status feed only)
 *
 * Separated concepts — do not conflate:
 * - executionAvailable = workspace ready AND terminal server reachable AND execution enabled.
 *   Agent command execution goes through transport.exec → terminal-server
 *   HTTP (server-side, PTY-independent), so a browser/agent job must NEVER
 *   wait on an interactive PTY being attached.
 * - terminal.usable = the visible PTY drawer is interactive right now
 *   (connected + verified session + fresh heartbeat).
 *
 * Every Studio panel should consume this hook instead of independently
 * calculating readiness from useConnectionSummary or useTerminalStore alone.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTerminalStore } from "@/stores/useTerminalStore";
import { useClerkAuth } from "@/hooks/useClerkAuth";
import type {
  TerminalFailureStage,
  TerminalStatus,
} from "@/lib/capabilities/types";
import {
  INITIAL_RUNTIME_STATE,
  type ProjectRuntimeState,
  type RuntimePhase,
} from "@/lib/projects/runtime-state";
import { HOST_EXECUTION_DISABLED_CODE } from "@/lib/host-execution-guard";
import { resolveStudioProjectId } from "../lib/first-run-handoff";

const POLL_INTERVAL_MS = 15_000;
const STALE_MS = 30_000;

/** Visible-PTY drawer executability, derived once at the canonical layer. */
export type TerminalExecutionState =
  | "available"
  | "unavailable"
  | "connecting"
  | "error"
  | "idle";

export interface TerminalRuntimeInfo {
  /** Raw PTY transport status from useTerminalStore — a STATUS FEED, not the execution pipe. */
  status: TerminalStatus;
  /** Verified PTY session id (set by session:ready), or null. */
  sessionId: string | null;
  /**
   * Visible-PTY drawer state: "available" only when the store says connected
   * AND a verified cwd exists; "idle" only when the server is reachable AND
   * execution is enabled but no PTY is attached; "unavailable" when the
   * server is unreachable or execution is disabled fail-closed.
   */
  execution: TerminalExecutionState;
  /** Execution verdict from the probe — false is stable fail-closed. */
  executionEnabled: boolean;
  /** Verified cwd from the PTY session — only set when the PTY is truly ready. */
  cwd: string | null;
  /** Last terminal error from the store, or null. */
  error: string | null;
  /** Specific failure stage from the store — for LiTTAI diagnostics. */
  failureStage: TerminalFailureStage;
  /**
   * True when the terminal server /health endpoint responded OK (real probe
   * of /api/capabilities/project-terminal). This is what gates
   * executionAvailable — NOT PTY attachment.
   */
  serverReachable: boolean;
  /**
   * True when the interactive PTY is usable right now (connected + verified
   * session + fresh heartbeat). Use for "Run in terminal" affordances.
   */
  usable: boolean;
}

export interface UseProjectRuntimeResult {
  state: ProjectRuntimeState;
  /** The canonical terminal derivation — the ONLY place terminal state is derived. */
  terminal: TerminalRuntimeInfo;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}

/**
 * Derive the visible-PTY drawer state from the store status plus the real
 * server-reachability probe. Moved here from useConnectionSummary so the
 * derivation exists exactly once.
 */
function deriveTerminalExecution(
  status: TerminalStatus,
  sessionId: string | null,
  cwd: string | null,
  serverReachable: boolean,
  executionEnabled: boolean,
): TerminalExecutionState {
  // PTY is only "available" when the store says connected AND a verified
  // cwd exists (set by session:ready, not by socket connect).
  if (status === "connected" && cwd) return "available";
  // Store says connected but no cwd — PTY not truly ready yet.
  if (status === "connected" || status === "connecting") return "connecting";
  if (
    status === "error" ||
    status === "auth_failed" ||
    status === "pty_failed"
  ) {
    return "error";
  }
  // Policy/context verdicts are unavailable, never an error and never
  // idle — however reachable the server is.
  if (status === "unavailable" || status === "project_context_missing") {
    return "unavailable";
  }
  // Client says disconnected — "idle" only when execution is actually
  // enabled and the server is reachable. Reachable-but-disabled is
  // the staging flap: probe answers read "idle", probe timeouts read
  // "unavailable", while execution was off the whole time.
  return serverReachable && executionEnabled ? "idle" : "unavailable";
}

interface TerminalProbeVerdict {
  serverReachable: boolean;
  executionEnabled: boolean;
  error: string | null;
}

/**
 * Probe the terminal capability route. Returns the explicit verdict
 * (reachable + executionEnabled), or null when the probe itself did
 * not settle (transport failure, non-ok, malformed payload) — the
 * caller applies anti-flap hysteresis to unsettled probes instead of
 * flipping the label on one timeout. Fail-closed: executionEnabled
 * is true only on an explicit true from the route.
 */
async function probeTerminalServer(
  headers: Record<string, string>,
): Promise<TerminalProbeVerdict | null> {
  try {
    const response = await fetch("/api/capabilities/project-terminal", {
      cache: "no-store",
      credentials: "include",
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as {
      serverReachable?: unknown;
      executionEnabled?: unknown;
      error?: unknown;
    };
    if (typeof data.serverReachable !== "boolean") return null;
    return {
      serverReachable: data.serverReachable,
      executionEnabled: data.executionEnabled === true,
      error: typeof data.error === "string" ? data.error : null,
    };
  } catch {
    return null;
  }
}

export function useProjectRuntime(options?: { disabled?: boolean }): UseProjectRuntimeResult {
  const [state, setState] = useState<ProjectRuntimeState>(INITIAL_RUNTIME_STATE);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const { getToken, isLoaded: authLoaded, isSignedIn } = useClerkAuth();
  const searchParams = useSearchParams();
  const explicitProjectId = resolveStudioProjectId(searchParams.get("project"));

  // Client-side terminal store — source of truth for the PTY status feed.
  // This hook is the ONLY consumer of the store besides the TerminalPanel
  // producer. Everything below is re-exported via `terminal` — consumers
  // must NOT read useTerminalStore directly.
  const terminalStatus = useTerminalStore((s) => s.status);
  const terminalSessionId = useTerminalStore((s) => s.sessionId);
  const terminalCwd = useTerminalStore((s) => s.cwd);
  const terminalError = useTerminalStore((s) => s.error);
  const terminalFailureStage = useTerminalStore((s) => s.failureStage);
  const terminalUsable = useTerminalStore((s) => s.isUsable());

  const refreshTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const mountedRef = useRef(true);
  // Anti-flap hysteresis: one unsettled probe (timeout/transport)
  // keeps the last explicit verdict; two in a row fail closed to
  // unavailable. A settled verdict always replaces it immediately,
  // so a real disable/enable is never masked.
  const probeVerdictRef = useRef<TerminalProbeVerdict | null>(null);
  const probeFailuresRef = useRef(0);
  // Render-visible mirror of the verdict's error. The ref above is
  // hysteresis bookkeeping for refresh() only; reading it during
  // render is a react-hooks/refs lint error and can serve stale UI.
  const [probeError, setProbeError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!authLoaded) return;
    if (!isSignedIn) {
      setState((prev) => ({
        ...prev,
        phase: "unauthenticated" as RuntimePhase,
        lastCheckedAt: new Date().toISOString(),
      }));
      setLoading(false);
      return;
    }

    try {
      const token = await getToken?.();
      const headers: Record<string, string> = token
        ? { Authorization: `Bearer ${token}` }
        : {};
      const url = `/api/project-runtime${
        explicitProjectId ? `?projectId=${encodeURIComponent(explicitProjectId)}` : ""
      }`;
      const [runtimeResponse, probe] = await Promise.all([
        fetch(url, {
          cache: "no-store",
          credentials: "include",
          headers,
          signal: AbortSignal.timeout(8000),
        }),
        probeTerminalServer(headers),
      ]);
      let verdict: TerminalProbeVerdict;
      if (probe) {
        probeVerdictRef.current = probe;
        probeFailuresRef.current = 0;
        verdict = probe;
      } else {
        probeFailuresRef.current += 1;
        verdict =
          probeVerdictRef.current && probeFailuresRef.current < 2
            ? probeVerdictRef.current
            : { serverReachable: false, executionEnabled: false, error: null };
      }
      const serverReachable = verdict.serverReachable;
      const executionEnabled = verdict.executionEnabled;
      if (mountedRef.current) setProbeError(verdict.error);
      if (!runtimeResponse.ok) {
        throw new Error(`Runtime resolve failed (${runtimeResponse.status})`);
      }
      const serverState = (await runtimeResponse.json()) as ProjectRuntimeState;
      if (!mountedRef.current) return;

      // Merge server workspace state with the real reachability probe.
      // (Direct object form — nothing here depends on previous state.)
      const workspaceReady = serverState.workspaceProvisioned && serverState.workspaceStatus === "ready";
      // PTY attachment state — status feed only; it no longer gates phases.
      const terminalConnected =
        terminalStatus === "connected" && Boolean(terminalSessionId) && Boolean(terminalCwd);

      // Separated concepts:
      // - executionAvailable = workspace ready AND terminal SERVER reachable
      //   AND execution enabled (reachable-but-disabled is unavailable).
      //   Agent execution goes through transport.exec → terminal-server HTTP
      //   (server-side, PTY-independent) — never gated on PTY attachment.
      // - "ready" = workspace ready + server reachable (provably executable
      //   after a fresh load / refresh, no terminal drawer needed).
      // - "terminal_unreachable" = workspace ready but the server itself is
      //   down (replaces the dead "terminal_disconnected" phase, which was
      //   produced from PTY state and never matched the real blocker).
      let phase: RuntimePhase = serverState.phase;
      if (workspaceReady && serverReachable && executionEnabled) {
        phase = "ready";
      } else if (workspaceReady && serverReachable && !executionEnabled) {
        // Reachable but execution disabled fail-closed: a stable
        // unavailable verdict, never ready and never flapping with
        // probe timeouts.
        phase = "terminal_unavailable";
      } else if (workspaceReady && !serverReachable) {
        phase = "terminal_unreachable";
      }

      // A write surface exists when the workspace is ready OR the PTY is
      // attached (the PTY can execute file writes in local dev).
      const writeSurfaceAvailable = workspaceReady || terminalConnected;

      setState({
        ...serverState,
        phase,
        terminalConnected,
        terminalSessionId: terminalSessionId ?? serverState.terminalSessionId,
        // Real probe — replaces the old hardcoded `false`.
        terminalServerReachable: serverReachable,
        terminalExecutionEnabled: executionEnabled,
        // A server-reported execution gate (repo-backed project on the
        // hosted service) overrides the reachability math: the server
        // is reachable and the workspace row reads ready, yet execution
        // is unavailable by design (2026-12-19).
        executionAvailable:
          workspaceReady &&
          serverReachable &&
          executionEnabled &&
          serverState.error?.code !== HOST_EXECUTION_DISABLED_CODE,
        readAccess: workspaceReady, // reads work even if terminal is down (via API)
        writeSurfaceAvailable,
        writeAccess: writeSurfaceAvailable, // legacy alias
        writeApprovalRequired: true, // policy — not derived from connection
        lastCheckedAt: new Date().toISOString(),
      });
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : "Failed to resolve runtime");
      // Stamp the preserved state: a resolve was attempted and failed,
      // which is settled truth (consumers may render the honest error).
      // Without the stamp the state keeps the epoch sentinel of
      // INITIAL_RUNTIME_STATE and reads as "never checked" forever —
      // indistinguishable from a resolve that is still in flight.
      setState((prev) => ({ ...prev, lastCheckedAt: new Date().toISOString() }));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [authLoaded, isSignedIn, getToken, explicitProjectId, terminalStatus, terminalSessionId, terminalCwd]);

  // Project identity change: the previous project's settled state must
  // never be presented as the new project's truth while its first
  // resolve is in flight. Reset to the unresolved placeholder (epoch
  // stamp → downstream surfaces render their neutral loading state)
  // and re-arm loading; the poll effect below starts the new resolve
  // on the same commit. Declared first so the reset lands before that
  // resolve begins. Same-identity polls never touch this effect.
  const resolvedProjectIdRef = useRef(explicitProjectId);
  useEffect(() => {
    if (resolvedProjectIdRef.current === explicitProjectId) return;
    resolvedProjectIdRef.current = explicitProjectId;
    setState(INITIAL_RUNTIME_STATE);
    setLoading(true);
    setError(null);
  }, [explicitProjectId]);

  // Initial resolve + polling — skipped entirely when disabled so a
  // second hook instance can't double the runtime poll stack.
  useEffect(() => {
    if (options?.disabled) return;
    mountedRef.current = true;
    void refresh();

    if (refreshTimerRef.current) clearInterval(refreshTimerRef.current);
    refreshTimerRef.current = setInterval(() => {
      if (!document.hidden) void refresh();
    }, POLL_INTERVAL_MS);

    return () => {
      mountedRef.current = false;
      if (refreshTimerRef.current) clearInterval(refreshTimerRef.current);
    };
  }, [refresh, options?.disabled]);

  // Re-merge PTY status-feed fields when the store changes (without
  // re-fetching from the server). Phase and executionAvailable are NOT
  // touched here — they depend on the server-side workspace state and the
  // reachability probe, never on PTY attachment.
  useEffect(() => {
    setState((prev) => {
      // Only refine if we have a server state already
      if (prev.phase === "idle" || prev.phase === "unauthenticated") return prev;

      const terminalConnected =
        terminalStatus === "connected" && Boolean(terminalSessionId) && Boolean(terminalCwd);
      if (
        terminalConnected === prev.terminalConnected &&
        (terminalSessionId ?? prev.terminalSessionId) === prev.terminalSessionId
      ) {
        return prev;
      }

      const workspaceReady = prev.workspaceProvisioned && prev.workspaceStatus === "ready";
      const writeSurfaceAvailable = workspaceReady || terminalConnected;

      return {
        ...prev,
        terminalConnected,
        terminalSessionId: terminalSessionId ?? prev.terminalSessionId,
        writeSurfaceAvailable,
        writeAccess: writeSurfaceAvailable, // legacy alias
        writeApprovalRequired: true, // policy — not derived from connection
      };
    });
  }, [terminalStatus, terminalSessionId, terminalCwd]);

  // The canonical terminal derivation — the ONLY place terminal state is
  // derived. Consumers map these fields; they never re-derive.
  const terminal = useMemo<TerminalRuntimeInfo>(() => {
    const serverReachable = state.terminalServerReachable;
    const executionEnabled = state.terminalExecutionEnabled === true;
    return {
      status: terminalStatus,
      sessionId: terminalSessionId,
      execution: deriveTerminalExecution(
        terminalStatus,
        terminalSessionId,
        terminalCwd,
        serverReachable,
        executionEnabled,
      ),
      executionEnabled,
      cwd: terminalCwd,
      // The probe's disabled reason explains an unavailable terminal
      // when the PTY store itself has no error to report.
      error: terminalError ?? probeError ?? null,
      failureStage: terminalFailureStage,
      serverReachable,
      usable: terminalUsable,
    };
  }, [
    terminalStatus,
    terminalSessionId,
    terminalCwd,
    terminalError,
    terminalFailureStage,
    terminalUsable,
    probeError,
    state.terminalServerReachable,
    state.terminalExecutionEnabled,
  ]);

  return { state, terminal, loading, error, refresh };
}
