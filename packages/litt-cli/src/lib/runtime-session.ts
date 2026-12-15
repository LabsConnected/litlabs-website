/**
 * RuntimeSession — the CLI's single source of runtime truth.
 *
 * One RuntimeSession per CLI process. It owns:
 *   - ShellExecutor (process spawning)
 *   - RuntimeStore (canonical state)
 *   - CommandExecutor (hardened execution boundary)
 *   - Event handling (litt_event consumption, streaming, lifecycle)
 *
 * All CLI commands route through this session. No command creates its
 * own ShellExecutor or CommandRouter. This eliminates duplicated runtime
 * truth — there is exactly one RuntimeStore, one CommandExecutor, and
 * one event stream per CLI process.
 *
 * Ctrl+C handling:
 *   The session installs a SIGINT handler that cancels the active run
 *   instead of killing the CLI. A second SIGINT (when idle) exits.
 *
 * Reconnect/resync:
 *   When connected to terminal-server (--remote), the session can
 *   reconnect and resync state from the server's RuntimeStore.
 */

import { restoreTerminal } from "./terminal-teardown.js";
import { BROWSER_TOOL_ENTRIES } from "./browser/tools.js";
import {
  createShellExecutor,
  CommandExecutor,
  RuntimeStore,
  CommandRouter,
  ExecutionGateway,
  ToolRegistry,
  VerificationGate,
  VerificationEvidenceCache,
  type RuntimeEvent,
  type RuntimeState,
  type ShellExecutor,
  type ToolResult,
  type StreamChunk,
  type ExecutionRequest,
  type RiskAssessment,
  type VerificationResult,
  type VerificationConfig,
  type BrowserVerifier,
  type RecoveryResult,
} from "@litt/agent-core";

// ─── Types ─────────────────────────────────────────────────────────

/**
 * Human approval callback for ExecutionGateway.
 * When the gateway needs human approval, it calls this.
 * The callback must return true to approve, false to deny.
 * If not provided, pending approvals are denied (fail closed).
 */
export type ApprovalCallback = (request: ExecutionRequest, risk: RiskAssessment | null) => Promise<boolean>;

export interface RuntimeSessionOptions {
  cwd: string;
  mode?: "plan" | "act" | "auto";
  /** Optional event handler for live event consumption */
  onEvent?: (event: RuntimeEvent) => void;
  /** Optional stream handler for live stdout/stderr */
  onStream?: (chunk: StreamChunk) => void;
  /**
   * Optional human approval callback for ExecutionGateway.
   * When provided, the gateway calls this when approval is required.
   * The callback must return true to approve, false to deny.
   * If not provided, pending approvals are denied (fail closed).
   */
  onApprovalRequired?: ApprovalCallback;
}

export interface CommandRunOptions {
  /** Command name (e.g. "check", "test", "build", "status") */
  command: string;
  /** Arguments for the command */
  args?: string[];
  /** Human-readable label */
  label?: string;
  /** Timeout in milliseconds */
  timeoutMs?: number;
}

export interface CommandRunResult {
  result: ToolResult;
  runId: string;
  toolCallId: string;
  status: "success" | "failed" | "cancelled" | "timeout";
  durationMs: number;
}

// ─── RuntimeSession ────────────────────────────────────────────────

/**
 * The CLI's single runtime session.
 *
 * One instance per CLI process. All commands route through this.
 */
export class RuntimeSession {
  private _shell: ShellExecutor;
  private _store: RuntimeStore;
  private _executor: CommandExecutor;
  private _router: CommandRouter;
  private _gateway: ExecutionGateway | null = null;
  private _defaultTools: ToolRegistry | null = null;
  private _verificationGate: VerificationGate | null = null;
  private readonly _verificationEvidence = new VerificationEvidenceCache();
  private _cwd: string;
  private _mode: "plan" | "act" | "auto";
  private _onEvent: ((event: RuntimeEvent) => void) | null;
  private _onStream: ((chunk: StreamChunk) => void) | null;
  private _onApprovalRequired: ApprovalCallback | null;
  private _sigintInstalled: boolean = false;
  private _originalSigint: ((signal: "SIGINT") => void) | null = null;
  /**
   * Set by the UI layer (once it has a live persistSession()) so the
   * idle-exit branch of the SIGINT handler can save the current chat
   * session before process.exit(). Read dynamically at signal time,
   * not captured at install time, so it can be wired up after the
   * handler is installed (UI mounts after the session is created).
   */
  private _onPersistBeforeExit: (() => void) | null = null;

  constructor(options: RuntimeSessionOptions) {
    this._cwd = options.cwd;
    this._mode = options.mode ?? "act";
    this._onEvent = options.onEvent ?? null;
    this._onStream = options.onStream ?? null;
    this._onApprovalRequired = options.onApprovalRequired ?? null;

    this._shell = createShellExecutor(this._cwd);
    // Pass projectRoot to RuntimeStore so mission persistence is enabled.
    // Without this, missions are never written to disk and recovery is impossible.
    this._store = new RuntimeStore({
      emitter: (event) => this._handleEvent(event),
      projectRoot: this._cwd,
    });
    this._executor = new CommandExecutor(this._shell, this._store, (event) => this._handleEvent(event));
    this._router = new CommandRouter(this._shell, { cwd: this._cwd, store: this._store });
  }

  // ── Startup / Recovery ──────────────────────────────────────────

  /**
   * Startup recovery — load any persisted active mission from disk.
   *
   * This is the automatic restart/checkpoint recovery path:
   *   RuntimeSession startup
   *     → loadWithRecovery()
   *     → active mission restored (if it was non-terminal)
   *     → checkpoint restored
   *     → canonical events/state exposed once
   *
   * Terminal missions (COMPLETE, FAILED, CANCELLED) are NOT restored —
   * they are done. Only working/verifying/blocked missions resume.
   *
   * Call this once after creating the session, before rendering the UI.
   * Returns the recovery result so the caller can surface a "mission
   * restored" notification if desired.
   */
  async startup(): Promise<RecoveryResult> {
    return this._store.loadWithRecovery();
  }

  // ── Public API ──────────────────────────────────────────────────

  /**
   * Get the canonical runtime state.
   */
  getState(): RuntimeState {
    return this._store.getState();
  }

  /**
   * Get the active run identity, if any.
   */
  getActiveRun(): { runId: string; toolCallId: string } | null {
    return this._executor.getActiveRun();
  }

  /**
   * Check if a command is currently running.
   */
  isRunning(): boolean {
    return this._executor.isRunning();
  }

  /**
   * Get the CommandRouter for slash-command dispatch.
   */
  getRouter(): CommandRouter {
    return this._router;
  }

  /**
   * Get the CommandExecutor for direct execution.
   */
  getExecutor(): CommandExecutor {
    return this._executor;
  }

  /**
   * Get the canonical RuntimeStore — the ONE source of runtime truth.
   *
   * Natural-language agent loops MUST use this store (not a fresh one)
   * so that mission state, persistence, recovery, command_start/end
   * events, and state_sync all flow through the canonical event bus.
   * This is the fix for the Shell's "second brain" problem.
   */
  getStore(): RuntimeStore {
    return this._store;
  }

  /**
   * Get the canonical ShellExecutor — shared by CommandExecutor and
   * ExecutionGateway. Agent loops need this for the ToolRegistry path
   * (non-gateway fallback); in the canonical path the gateway handles
   * execution, but the shell reference is still required by runAgentLoop.
   */
  getShell(): ShellExecutor {
    return this._shell;
  }

  /**
   * Emit a RuntimeEvent through the canonical event bus.
   *
   * Agent loops call this for agent_tool_call / agent_tool_result /
   * verification_failed_repair events so they reach SessionEventBridge
   * → EventBridge → CockpitStore — the same path as command_start/end.
   */
  emitAgentEvent(event: RuntimeEvent): void {
    this._handleEvent(event);
  }

  /**
   * Get the current execution mode (plan/act/auto).
   */
  getMode(): "plan" | "act" | "auto" {
    return this._mode;
  }

  /**
   * Set the execution mode live (Tab toggle, /plan, /act).
   * PLAN is enforced at the ExecutionGateway — mutations are denied,
   * never silently allowed. The agent loop + gateway + executor all
   * read the mode through this session, so one setter flips the
   * whole chain.
   */
  setMode(mode: "plan" | "act" | "auto"): void {
    this._mode = mode;
  }

  /**
   * Wire (or clear, with null) the idle-exit persist callback. The UI
   * layer calls this once it has a live persistSession() — the SIGINT
   * handler reads _onPersistBeforeExit dynamically at signal time.
   */
  setOnPersistBeforeExit(fn: (() => void) | null): void {
    this._onPersistBeforeExit = fn;
  }

  /**
   * Switch the session's canonical working directory (/workspace).
   * The gateway (projectId) and verification gate are invalidated so
   * the next access re-binds to the new root. The store keeps its own
   * per-mission roots — missions created after the switch use the new
   * projectRoot.
   */
  setCwd(cwd: string): void {
    if (cwd === this._cwd) return;
    this._cwd = cwd;
    this._gateway = null;
    this._verificationGate = null;
  }

  /**
   * Get the canonical working directory (project root).
   */
  getCwd(): string {
    return this._cwd;
  }

  /**
   * Get the ExecutionGateway — the ONE canonical execution authority.
   * Created lazily on first access. All tool calls should route through
   * this gateway, which enforces identity, grant, policy, approval, and
   * credential checks before dispatching.
   */
  /**
   * The default tool registry every canonical gateway in this session uses.
   *
   * Exposed so a caller can build a gateway whose approval callback differs
   * (e.g. a lane that can decide provably read-only commands itself) without
   * constructing a SECOND, drifting tool surface.
   */
  getDefaultTools(): ToolRegistry {
    if (!this._defaultTools) {
      this._defaultTools = new ToolRegistry(BROWSER_TOOL_ENTRIES);
    }
    return this._defaultTools;
  }

  /**
   * The session's human-facing approval callback, or null when the session
   * fails closed (no interactive surface). A caller that wants to decide a
   * narrow class of approvals itself delegates everything else here — it
   * never silently approves what this callback would have asked about.
   */
  getApprovalHandler(): ApprovalCallback | null {
    return this._onApprovalRequired;
  }

  getGateway(): ExecutionGateway {
    if (this._gateway) return this._gateway;
    this._gateway = new ExecutionGateway({
      tools: this.getDefaultTools(),
      shell: this._shell,
      executor: this._executor,
      store: this._store,
      projectId: this._cwd,
      onApprovalRequired: this._onApprovalRequired,
      emitter: (event) => this._handleEvent(event),
    });
    return this._gateway;
  }

  /**
   * Build a gateway sharing THIS session's shell/executor/store (the one
   * canonical runtime host) but with a caller-supplied ToolRegistry and
   * approval callback.
   *
   * For callers that need a non-default tool set (e.g. `litt ask`'s
   * exact-answer prompts, which disable tools entirely) or their own
   * approval surface (e.g. `litt ask`'s TTY-driven ApprovalBridge, which
   * must stay distinct from a TUI caller's own bridge) but must NOT fall
   * back to a second independent store/shell/executor to get there — that
   * was the actual "second execution host" bug: a disconnected store
   * means cancellation, mission persistence, and the event bus all stop
   * being shared with the rest of the process.
   *
   * Not cached — getGateway() remains the cached default-tools singleton
   * for callers that don't need an override.
   */
  createGateway(tools: ToolRegistry, onApprovalRequired: ApprovalCallback | null): ExecutionGateway {
    return new ExecutionGateway({
      tools,
      shell: this._shell,
      executor: this._executor,
      store: this._store,
      projectId: this._cwd,
      onApprovalRequired,
      emitter: (event) => this._handleEvent(event),
    });
  }

  /**
   * Get the VerificationGate — the runtime truth boundary.
   *
   * THE SINGLE MOST IMPORTANT RULE:
   *   COMPLETE ≠ model says done
   *   COMPLETE = runtime proved it passed
   *
   * The gate runs the project's configured checks (typecheck/test/build,
   * auto-detected from package.json; browser if configured) through the
   * SAME hardened CommandExecutor as everything else. Created lazily.
   *
   * @param config  Optional per-project config. If omitted, auto-detects.
   * @param browserVerifier  Optional browser verifier (injected by the
   *                         surface that owns the browser).
   */
  getVerificationGate(
    config?: VerificationConfig,
    browserVerifier?: BrowserVerifier | null,
  ): VerificationGate {
    if (this._verificationGate && !config && !browserVerifier) return this._verificationGate;
    // LITT_VERIFICATION_TIMEOUT_MS overrides the per-check timeout
    // (default 180s in VerificationGate). Explicit config.timeoutMs
    // still wins; an invalid/out-of-range env value is ignored, never
    // silently converted — timeouts still FAIL checks, never pass.
    const envTimeout = verificationTimeoutFromEnv();
    const mergedConfig: VerificationConfig = {
      ...(envTimeout !== undefined ? { timeoutMs: envTimeout } : {}),
      ...(config ?? {}),
    };
    this._verificationGate = new VerificationGate({
      executor: this._executor,
      shell: this._shell,
      store: this._store,
      emitter: (event) => this._handleEvent(event),
      cwd: this._cwd,
      browserVerifier: browserVerifier ?? null,
      config: mergedConfig,
      evidenceCache: this._verificationEvidence,
    });
    return this._verificationGate;
  }

  /**
   * The shared verification evidence cache. An expensive check runs at
   * most once per generation; callers bump the generation via
   * invalidate() whenever the project changes (and at mission start, so
   * no mission inherits another's evidence).
   */
  getVerificationEvidenceCache(): VerificationEvidenceCache {
    return this._verificationEvidence;
  }

  /**
   * Run the verification gate and return the canonical result.
   * `proven === true` is the ONLY honest signal that a mission is COMPLETE.
   */
  async verify(
    config?: VerificationConfig,
    browserVerifier?: BrowserVerifier | null,
  ): Promise<VerificationResult> {
    const gate = this.getVerificationGate(config, browserVerifier);
    return gate.verify();
  }

  /**
   * Execute a command through the hardened CommandExecutor.
   * This is the canonical execution path for all CLI commands.
   */
  async execute(command: string, args: string[], options: Omit<CommandRunOptions, "command" | "args"> = {}): Promise<CommandRunResult> {
    const execResult = await this._executor.execute(command, args, {
      cwd: this._cwd,
      mode: this._mode,
      timeoutMs: options.timeoutMs,
      commandLabel: options.label ?? command,
      onStream: this._onStream ?? undefined,
    });

    return {
      result: execResult.result,
      runId: execResult.runId,
      toolCallId: execResult.toolCallId,
      status: execResult.status,
      durationMs: execResult.durationMs,
    };
  }

  /**
   * Cancel the active run. Kills the process tree.
   * Returns the list of PIDs that were killed.
   */
  async cancel(runId?: string): Promise<number[]> {
    return this._executor.cancel(runId);
  }

  /**
   * Install Ctrl+C handler that cancels the active run instead of
   * killing the CLI. A second Ctrl+C when idle exits the process.
   */
  installSigintHandler(onCancel?: () => void): void {
    if (this._sigintInstalled) return;
    this._sigintInstalled = true;

    const handler = () => {
      if (this._executor.isRunning()) {
        // Cancel the active run — don't exit
        // The execute() promise will resolve with status: "cancelled"
        this._executor.cancel().then((pids) => {
          if (onCancel) onCancel();
          if (pids.length > 0) {
            process.stderr.write(`\nCancelled (killed ${pids.length} process(es))\n`);
          } else {
            process.stderr.write(`\nCancelled\n`);
          }
        }).catch(() => {
          process.stderr.write(`\nCancel failed\n`);
        });
      } else {
        // No active run — exit
        // Persist the current chat session before exiting — an idle
        // SIGINT otherwise exits with no persist call at all.
        this._onPersistBeforeExit?.();
        // process.exit() skips React/Ink effect cleanup, so raw mode and
        // bracketed paste would otherwise leak into the parent shell.
        // Restore synchronously BEFORE exiting rather than relying on an
        // 'exit' listener that races Ink's own teardown.
        restoreTerminal();
        process.stderr.write(`\nExiting...\n`);
        process.exit(130);
      }
    };

    // Remove all existing SIGINT listeners to prevent default exit behavior
    // while a command is running, then add ours
    process.removeAllListeners("SIGINT");
    process.on("SIGINT", handler);
  }

  /**
   * Restore the original SIGINT handler.
   */
  uninstallSigintHandler(): void {
    if (!this._sigintInstalled) return;
    // Node doesn't expose a clean way to remove our specific listener
    // since we used an anonymous closure. We rely on process.exit
    // or the session being short-lived.
    this._sigintInstalled = false;
  }

  // ── Internal ────────────────────────────────────────────────────

  private _handleEvent(event: RuntimeEvent): void {
    if (this._onEvent) {
      try {
        this._onEvent(event);
      } catch {
        // handler must never crash the session
      }
    }
  }
}

/**
 * Create a RuntimeSession for the CLI.
 */
/**
 * LITT_VERIFICATION_TIMEOUT_MS — per-check timeout override for the
 * VerificationGate (default 180_000ms in agent-core). Bounded to
 * [10s, 60min]; unset, malformed, or out-of-range values yield
 * undefined so the gate default applies. Exported for tests.
 */
export function verificationTimeoutFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const raw = env.LITT_VERIFICATION_TIMEOUT_MS?.trim();
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 10_000 || n > 3_600_000) return undefined;
  return n;
}

/**
 * Default total agent-loop deadline for a mission: 45 minutes.
 * Generous for real multi-step missions on local hardware, but finite —
 * a stalled tool call or model stream can no longer spin "verifying"
 * forever (observed: 16+ min hang with no live process).
 */
export const DEFAULT_MISSION_TIMEOUT_MS = 45 * 60_000;

/**
 * LITT_MISSION_TIMEOUT_MS — total agent-loop deadline for a mission, in
 * ms. Bounded to [60s, 4h]. Unset → DEFAULT_MISSION_TIMEOUT_MS (every
 * mission now terminates); malformed or out-of-range → the default,
 * never silently unbounded. A deadline terminates the loop as "error"
 * → truthful mission failure, never a pass. Exported for tests.
 */
export function missionTimeoutFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.LITT_MISSION_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_MISSION_TIMEOUT_MS;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 60_000 || n > 14_400_000) return DEFAULT_MISSION_TIMEOUT_MS;
  return n;
}

export function createRuntimeSession(options: RuntimeSessionOptions): RuntimeSession {
  return new RuntimeSession(options);
}
