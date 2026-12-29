/**
 * Canonical ProjectRuntimeState — the ONE source of truth for the active
 * project's runtime status across the entire Studio.
 *
 * Every Studio panel (header, terminal, health, files, preview, activity rail,
 * LiTT conversation tools) must consume this state instead of calculating
 * readiness independently.
 *
 * Server-side resolution: /api/project-runtime
 * Client-side hook: useProjectRuntime
 */

import type { RuntimeFreshness } from "@/hooks/useLiTTRuntime";

export type RuntimePhase =
  | "idle" // no project selected
  | "resolving" // resolving project + workspace
  | "ready" // workspace mounted, terminal server reachable, execution available
  | "workspace_not_provisioned" // project exists but no workspaceId
  | "workspace_not_ready" // workspaceId exists but workspaceStatus !== "ready"
  | "terminal_unreachable" // workspace ready but terminal server unreachable
  | "terminal_unavailable" // workspace ready, server reachable, execution disabled fail-closed
  | "terminal_reconnecting" // attempting to reconnect terminal
  | "error" // unrecoverable error
  | "unauthenticated"; // no user

export interface ProjectRuntimeError {
  code: string;
  message: string;
  recoveryAction?: string;
  recoveryHref?: string;
}

export interface ProjectRuntimeState {
  /** Current phase of the runtime — single source of truth for "is it ready" */
  phase: RuntimePhase;
  /**
   * True when the workspace is mounted AND the terminal server is reachable.
   * This is server-side executability (transport.exec → terminal-server HTTP)
   * — it does NOT require an interactive PTY to be attached.
   */
  executionAvailable: boolean;
  /** True when workspace is provisioned and status is "ready" */
  workspaceProvisioned: boolean;
  /** True when terminal WebSocket is connected (client-side transport; status feed only, NOT the execution pipe) */
  terminalConnected: boolean;
  /** True when terminal server is reachable (server-side health check) */
  terminalServerReachable: boolean;
  /**
   * True only when terminal execution is enabled (host or verified
   * sandbox). Reachable-but-disabled is terminal_unavailable, never
   * ready/idle. Optional for server payloads that predate the field;
   * the client hook always sets it from the probe verdict.
   */
  terminalExecutionEnabled?: boolean;

  /** Project identity */
  projectId: string | null;
  projectName: string | null;
  /** Connected GitHub repository ("owner/repo"), or null. OPTIONAL. */
  repository: string | null;
  /** The workspace's real Git branch. Managed projects report "main". */
  branch: string | null;
  /** How the project source was created (raw stored value) */
  sourceType: "github" | "upload" | "template" | "blank" | "managed" | null;

  // ─── Source model (Git != GitHub) ────────────────────────────────
  /** Who owns the durable source: LiTT ("managed") or GitHub. */
  sourceKind: "managed" | "github" | null;
  /** Display label for the source: "LiTT Managed" or "GitHub". */
  sourceLabel: string | null;
  /**
   * Provisioning state of the source itself, separate from the agent.
   * "unavailable" is the deliberate repo gate: a GitHub-backed project
   * whose live workspace the hosted service does not offer yet (no
   * verified sandbox) — a product decision, not an error.
   */
  sourceStatus: "provisioning" | "ready" | "error" | "needs_setup" | "unavailable" | null;
  /** Whether the workspace has a Git repository. Managed projects do. */
  versionControl: "git" | "none";
  /** Whether a GitHub repository is connected. Optional by design. */
  githubConnected: boolean;

  /** Workspace identity */
  workspaceId: string | null;
  workspacePath: string | null;
  workspaceStatus: string | null;

  /** Terminal identity */
  terminalSessionId: string | null;

  /** Preview state — client-side hook refines this */
  previewState: "idle" | "preparing" | "ready" | "running" | "failed";
  /** Logs state — client-side hook refines this */
  logsState: "idle" | "streaming" | "failed";
  /** Deployment state — from project metadata */
  deploymentState: "none" | "preview" | "production" | "failed";

  // ─── Separated access/permission fields ──────────────────────────
  // These are INDEPENDENT concepts. Do not derive one from another.
  // See the operational-connection model in AGENTS.md / design docs.

  /** Reads work via API even if terminal is down */
  readAccess: boolean;
  /** A write surface exists (workspace provisioned OR terminal connected) */
  writeSurfaceAvailable: boolean;
  /** Policy: writes always require explicit user approval. NOT derived from connection state. */
  writeApprovalRequired: boolean;
  /** Legacy alias — true when a write surface exists. Use writeSurfaceAvailable. */
  writeAccess: boolean;

  // ─── Voice (separate from execution) ─────────────────────────────
  /** Server voice check passed (browser voice + LiveKit health) */
  voiceConfigured: boolean;
  /** Live voice WebSocket session is active (client-side transport) */
  voiceSessionConnected: boolean;

  /** Timestamp of last resolution */
  lastCheckedAt: string;

  /** Error details if phase is "error" or a sub-state */
  error?: ProjectRuntimeError;
}

export const INITIAL_RUNTIME_STATE: ProjectRuntimeState = {
  phase: "idle",
  executionAvailable: false,
  workspaceProvisioned: false,
  terminalConnected: false,
  terminalServerReachable: false,
  terminalExecutionEnabled: false,
  projectId: null,
  projectName: null,
  repository: null,
  branch: null,
  sourceType: null,
  sourceKind: null,
  sourceLabel: null,
  sourceStatus: null,
  versionControl: "none",
  githubConnected: false,
  workspaceId: null,
  workspacePath: null,
  workspaceStatus: null,
  terminalSessionId: null,
  previewState: "idle",
  logsState: "idle",
  deploymentState: "none",
  readAccess: false,
  writeSurfaceAvailable: false,
  writeAccess: false,
  writeApprovalRequired: true, // policy — always true
  voiceConfigured: false,
  voiceSessionConnected: false,
  lastCheckedAt: new Date(0).toISOString(),
};

/**
 * Human-readable summary for the runtime phase.
 * Used by the Studio header and health panel.
 *
 * The parameter still accepts the legacy "terminal_disconnected" string: the
 * phase was replaced by "terminal_unreachable" (dead-phase replacement), but
 * this label case is intentionally left exactly as it was — PASS 2 owns the
 * disconnected→idle semantic fix and will settle the wording.
 */
export function runtimePhaseLabel(
  phase: RuntimePhase | "terminal_disconnected",
): string {
  switch (phase) {
    case "idle":
      return "No project selected";
    case "resolving":
      return "Resolving workspace…";
    case "ready":
      return "Workspace ready";
    case "workspace_not_provisioned":
      return "Workspace not provisioned";
    case "workspace_not_ready":
      return "Workspace not ready";
    case "terminal_disconnected":
      // "Terminal idle" — the workspace is ready; only the visible terminal
      // PTY isn't attached. Builds and commands run server-side regardless,
      // so this must never read as an outage.
      return "Terminal idle";
    case "terminal_unreachable":
      // PASS 2 owns the disconnected→idle semantic fix and will settle the
      // real label for this phase. Until then, surface the raw phase key
      // honestly — never "idle", never undefined.
      return phase;
    case "terminal_unavailable":
      return "Terminal unavailable";
    case "terminal_reconnecting":
      return "Reconnecting terminal…";
    case "error":
      return "Runtime error";
    case "unauthenticated":
      return "Sign in required";
  }
}

/**
 * Honest copy for the HOST_EXECUTION_DISABLED workspace failure (wave-4).
 *
 * Repo-backed workspace preparation is fail-closed on the hosted service:
 * opening the repo as a live workspace runs host git + install, which stays
 * disabled until a verified sandbox exists (terminal-server isolation
 * policy — deliberately no override). The generic "Workspace not ready /
 * preparation failed" states lied about that: they implied a transient
 * failure and offered retries that can never succeed. When the failure
 * carries this code, every surface uses this copy instead, and no retry /
 * restart affordance is offered.
 */
export const HOST_EXECUTION_UNAVAILABLE_LABEL =
  "Repo-backed workspaces aren't available on the hosted service yet";
export const HOST_EXECUTION_UNAVAILABLE_SHORT = "Repo workspace unavailable";
export const HOST_EXECUTION_UNAVAILABLE_MESSAGE =
  "Opening a GitHub repo as a live workspace needs a secure sandbox, which the hosted service doesn't have yet. Your project's files and builds aren't affected — only the live workspace and preview are paused.";

/**
 * The terminal service's standing truth on the hosted service
 * (2026-12-18): the service is up — Logs and Activity work — but
 * running commands is off until the sandbox is proven. Surfaces use
 * this copy when a workspace is ready in LiTT yet the terminal
 * server cannot run commands for it, instead of presenting a
 * provisioning failure (the old flow ended on the server's
 * "workspace was lost" line as the Terminal window's standing
 * state — a broken-part message for a by-design state).
 */
export const TERMINAL_EXECUTION_OFF_MESSAGE =
  "Running commands is off until the sandbox is proven. Logs and Activity still work.";

/**
 * Human-readable label for the socket's heartbeat freshness.
 * The socket is a STATUS FEED, not the execution pipe — tool execution runs
 * server-side over HTTP, so a stale/down feed never blocks chat or builds.
 * Labels say that explicitly so "UNREACHABLE" never reads as an outage.
 */
export function runtimeFreshnessLabel(freshness: RuntimeFreshness): string {
  switch (freshness) {
    case "fresh":
      return "Live";
    case "stale":
      return "State feed stale — status may be behind";
    case "unreachable":
      return "State feed unreachable — chat works; builds run through the server";
  }
}

/**
 * Pre-send expectation hint for the composer.
 *
 * Returns a hint string only when the live status feed is down but the
 * workspace is ready — the one case where the UI would otherwise show an
 * alarming "UNREACHABLE" with zero warning before a build request.
 * Returns null in every other case (nothing needs saying).
 *
 * The composer stays ENABLED regardless — chat always works; the hint only
 * sets expectations.
 */
export function deriveExecutionHint(
  freshness: RuntimeFreshness,
  runtime: { phase: RuntimePhase; workspaceProvisioned: boolean },
): string | null {
  if (freshness !== "unreachable") return null;
  const workspaceReady =
    runtime.workspaceProvisioned ||
    runtime.phase === "ready" ||
    runtime.phase === "terminal_unreachable" ||
    runtime.phase === "terminal_unavailable";
  if (!workspaceReady) return null;
  return "Live status feed is down — LiTT can still chat and run builds through the server.";
}

/**
 * Recovery actions for each non-ready phase.
 * The Studio header and health panel use this to show actionable buttons
 * instead of "Project workspace is not ready."
 */
export function runtimeRecoveryActions(
  phase: RuntimePhase,
): Array<{ label: string; action: string; href?: string }> {
  switch (phase) {
    case "workspace_not_provisioned":
      return [
        { label: "Provision workspace", action: "provision_workspace" },
        { label: "Open connection settings", action: "open_settings", href: "/settings" },
      ];
    case "workspace_not_ready":
      return [
        { label: "Retry workspace", action: "retry_workspace" },
        { label: "Re-clone repository", action: "reclone_repo" },
        { label: "Select another branch", action: "select_branch" },
      ];
    case "terminal_unavailable":
      return [
        { label: "Open connection settings", action: "open_settings", href: "/settings" },
      ];
    case "terminal_unreachable":
      // No "reconnect" action: the socket.io transport in TerminalPanel
      // already reconnects automatically with backoff (1s → 30s, infinite
      // attempts). A manual "Reconnect" button that fires no reconnect is
      // fake UI — the honest recovery path is checking the connection.
      return [
        { label: "Open connection settings", action: "open_settings", href: "/settings" },
      ];
    case "terminal_reconnecting":
      return [];
    case "error":
      return [
        { label: "Retry", action: "retry_runtime" },
        { label: "Open connection settings", action: "open_settings", href: "/settings" },
      ];
    case "unauthenticated":
      return [{ label: "Sign in", action: "sign_in", href: "/sign-in" }];
    default:
      return [];
  }
}
