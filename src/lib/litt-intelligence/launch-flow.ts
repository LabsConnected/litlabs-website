/**
 * LiTT Launch Flow — prompt → plan → generate → build → preview → deploy.
 *
 * This orchestrator wires together the existing V2 agent loop, build-fix
 * loop, workspace preview runtime, and deployment verification into one
 * bounded, truthful state machine.
 *
 * Design goals:
 * - Never claim success before validation passes.
 * - Surface real build/runtime/deploy errors.
 * - Bounded repair for both build-time and runtime failures.
 * - Preserve existing project work (checkpoint before mutation is handled by
 *   the V2 agent loop and transport checkpoint helpers).
 * - Honest cancellation and exhaustion states.
 */

import "server-only";

import { randomUUID } from "crypto";
import type { WorkspaceTransport } from "./workspace-transport";
import type { WorkspaceChangeEvidence } from "@/lib/studio/completion-evidence";
import { runAgentLoopV2, type AgentLoopResult, type AgentLoopConfig, type LLMMessage, DEFAULT_LOOP_CONFIG } from "./agent-loop-v2";
import { toolRegistry } from "./tool-registry";
import type { LLMCallMetadata } from "@/lib/evals/braintrust";
import type { BuildFixLoopResult } from "./build-fix-loop";
import {
  recordActionEventActivity,
  type ActionEventInput,
  type ActionExecutionContext,
} from "@/lib/action-runtime";
import { ProgressEmitter } from "./progress-events";
import { buildPreviewProxyUrl } from "@/lib/terminal-internal-client";
import { userConstraintsFromBrief } from "./brief-sections";
import {
  buildRedesignPrompt,
  finalizeQualityLoop,
  noteBuildArtifacts,
  notePreviewReady,
  restoreQualityLoopSession,
  runQualityInspection,
  snapshotQualityLoopSession,
  type InspectionResult,
} from "./quality-loop-flow";

// ─── Types ────────────────────────────────────────────────────────

export interface LaunchFlowOptions {
  userMessage: string;
  /**
   * Image attachments on the current turn (uploaded URLs). Forwarded
   * to the agent loop as `userImages` so the model sees the images the
   * user sent — including a photo-only send whose userMessage is "".
   */
  images?: string[];
  projectId: string;
  /**
   * Display name of the project this flow operates in, resolved
   * server-side by the caller. Forwarded to the agent loop so approval
   * reasons name the run's target project (see approval-target.ts).
   */
  projectName?: string;
  userId: string;
  transport: WorkspaceTransport;
  systemPrompt?: string;
  /**
   * The Brain block already prepended to systemPrompt (PR #1378
   * round 5). Forwarded to every agent-loop pass so
   * fitBrainToOfferedTools can trim ONLY the Brain text against the
   * tools actually offered; without it the loop cannot tell Brain
   * text from the base prompt and trimming silently no-ops, which
   * pushed launch turns past the free lane's token ceiling. Guarded
   * build passes keep the full block (Groq is excluded there).
   */
  brainBlock?: string;
  model?: string;
  executionMode?: AgentLoopConfig["executionMode"];
  /**
   * Kernel intent routing flag (decision.routing.requiresExecution). When true
   * and the first agent pass applies zero workspace mutations, the flow issues
   * one bounded reprompt so weak models that end their turn after announcing
   * writes get a second chance to actually write the files.
   */
  requiresExecution?: boolean;
  enableBuildFix?: boolean;
  /** Canonical framework fact, supplied by the authenticated caller. */
  isStaticWorkspace?: boolean;
  enableDeploy?: boolean;
  /**
   * Require a real website entry artifact before this flow can report a
   * successful build. Production chat enables this for execution requests;
   * keeping it opt-in preserves the lower-level orchestration tests and
   * non-website callers.
   */
  requireProjectArtifacts?: boolean;
  /**
   * Read-only run (kernel-classified workspace inspection): the run
   * must NOT mutate the project, so completion is the tool lane's
   * answer — not a mutation, an artifact, or a preview. When set, the
   * flow returns the agent-loop result directly after phase 1: no
   * zero-mutation reprompt (which would order the model to write
   * files the user forbade), no build-capability guard, and no
   * artifact/preview phases. Success requires at least one successful
   * tool call and, when a quality session ran, its verdict.
   */
  readOnly?: boolean;
  /**
   * Exec-only run (kernel-classified shell-command execution,
   * taskKind "exec"): the user asked for a command to run, not for
   * files to be written. Completion semantics mirror readOnly — the
   * phase-1 result IS the outcome: no build-capability guard (its
   * file-writing criterion can only misread a successful command as
   * a failed build), no zero-mutation reprompt, and no
   * artifact/preview phases. Unlike readOnly the run MAY mutate
   * through the command itself; terminal.execute keeps its own
   * per-command approval policy. Success requires at least one
   * successful tool call and, when a quality session ran, its
   * verdict.
   */
  execOnly?: boolean;
  /**
   * Media-generation run (kernel-classified media generation,
   * taskKind "media"): the user asked for a media file to be
   * generated, not for a site to be built. Completion semantics
   * mirror readOnly/execOnly — the phase-1 result IS the outcome:
   * no build-capability guard (its file-writing criterion can only
   * misread a successful generation as a failed build), no
   * zero-mutation reprompt (which would order the model to write
   * site files the user never asked for), and no artifact/preview
   * phases. Unlike readOnly the run DOES mutate through the
   * generation tools themselves (image.generate is a workspace-write
   * tool); the generation tools keep their own approval policy.
   * Success requires at least one successful tool call and, when a
   * quality session ran, its verdict.
   */
  mediaOnly?: boolean;
  /**
   * Quality-loop opt-in, passed through to the main agent-loop phase.
   * When set, the build is gated by the UNDERSTAND→VERIFY evidence stages
   * plus the visual-quality judge. (Was silently dropped before AUTO-mode
   * support: the option existed on the route's loop config but never
   * reached the agent loop.)
   */
  qualityLoop?: AgentLoopConfig["qualityLoop"];
  maxPreviewWaitMs?: number;
  previewPollIntervalMs?: number;
  maxRuntimeRepairAttempts?: number;
  runtimeRepairBudgetSteps?: number;
  signal?: AbortSignal;
  progress?: ProgressEmitter;
  evalMetadata?: LLMCallMetadata;
  /**
   * Canonical parent run context created by the authenticated orchestrator.
   * Launch flow must propagate it to every agent-loop pass so files,
   * terminal, preview, deployment, and browser work share one ActionRun.
   */
  actionContext?: ActionExecutionContext;
  /** Conversation scope for trusted context/user-scoped tools. */
  conversationId?: string;
  /**
   * Item 5a — optional durable event sink for the Activity truth.
   * Forwarded into every agent-loop pass this flow starts so the run's
   * ProgressEvents persist to the run's action_events log.
   */
  persistEvent?: AgentLoopConfig["persistEvent"];
  /**
   * P1: Server-derived entitlement for managed paid providers.
   * NEVER from client input. Forwarded to agent-loop so v2 routing
   * can include LITT_PAID routes (managed OpenAI) as last resort.
   */
  allowLittPaidProviders?: boolean;
  /**
   * Web browsing switch from the chat composer (Larry, 2026-12-11).
   * False removes/refuses web tools in every loop pass of this flow.
   */
  webBrowsingEnabled?: boolean;
  /** Injected for tests. */
  runAgentLoop?: (
    userMessage: string,
    transport: WorkspaceTransport,
    config: Partial<AgentLoopConfig>,
    progress?: ProgressEmitter,
  ) => Promise<AgentLoopResult>;
  /** Injected for tests. */
  buildPreviewUrl?: (workspaceId: string) => string;
}

export interface LaunchFlowResult {
  success: boolean;
  /**
   * "completed" = a read-only run finished with the tool lane's answer
   * (no preview/deploy phases exist for it). All other statuses keep
   * their build-flow meanings.
   */
  status: "preview_ready" | "deployed" | "failed" | "cancelled" | "completed";
  previewUrl?: string | null;
  productionUrl?: string | null;
  /**
   * True once the flow reached the preview verification phase — i.e. the
   * build produced runnable artifacts and preview startup was actually
   * attempted. A "failed" status WITHOUT this flag means the run died
   * before preview ever launched (build checks, model failure, missing
   * artifacts), so callers must not report it as a preview failure.
   */
  previewAttempted?: boolean;
  finalText: string;
  buildFixResult?: BuildFixLoopResult;
  error?: string;
  repairAttempts: number;
  runtimeRepairAttempts: number;
  steps: string[];
  pendingApproval?: AgentLoopResult["pendingApproval"];
  /** The last agent-loop result that ran the plan/build/repair phase. */
  agentLoopResult?: AgentLoopResult;
  cancelled: boolean;
  cancelReason?: string;
  totalDurationMs: number;
}

class LaunchFlowCancelledError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "LaunchFlowCancelledError";
  }
}

// ─── Helpers ──────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatBuildFixErrors(result: BuildFixLoopResult): string {
  const failed = result.results.filter((r) => !r.passed);
  if (failed.length === 0) return "";
  return failed
    .map((r) => `- ${r.check} failed (exit ${r.exitCode}): ${r.stderr?.slice(0, 500) || r.stdout?.slice(0, 500) || "no output"}`)
    .join("\n");
}

function emitStep(progress: ProgressEmitter, steps: string[], summary: string): void {
  steps.push(summary);
  progress.emit({ type: "status", summary });
}

function checkSignal(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new LaunchFlowCancelledError(signal.reason as string);
  }
}

/** True when at least one successful call went to a non-read-only tool. */
function hasAppliedMutation(result: AgentLoopResult): boolean {
  return result.toolCalls.some((call) => {
    if (!call.success) return false;
    return toolRegistry.get(call.toolId)?.readOnly === false;
  });
}

async function recordPreviewRuntimeEvent(
  actionContext: ActionExecutionContext | undefined,
  type: ActionEventInput["type"],
  payload: Record<string, string>,
  message: string,
): Promise<void> {
  if (!actionContext) return;
  await recordActionEventActivity({
    runId: actionContext.actionRunId,
    userId: actionContext.userId,
    type,
    payload,
    message,
  });
}

async function startAndWaitForPreview(
  transport: WorkspaceTransport,
  opts: {
    maxWaitMs: number;
    pollIntervalMs: number;
    signal?: AbortSignal;
  },
  progress: ProgressEmitter,
  actionContext?: ActionExecutionContext,
): Promise<"ready" | "failed" | "timeout"> {
  let terminalEventRecorded = false;
  let previewStartPersistFailed = false;
  const recordTerminal = async (
    type: "preview.ready" | "preview.failed",
    payload: Record<string, string>,
    message: string,
  ) => {
    terminalEventRecorded = true;
    await recordPreviewRuntimeEvent(actionContext, type, payload, message);
  };

  try {
    try {
      await recordPreviewRuntimeEvent(
        actionContext,
        "preview.started",
        { workspaceId: transport.workspaceId },
        "Starting project preview",
      );
    } catch (persistError) {
      console.error("[action-runtime] preview start could not be persisted; preview start aborted", {
        runId: actionContext?.actionRunId,
        workspaceId: transport.workspaceId,
        errorClass: persistError instanceof Error ? persistError.message : String(persistError),
      });
      previewStartPersistFailed = true;
      throw persistError;
    }
    await transport.startPreview();
  } catch (error) {
    // A rejected start request (e.g. preview_no_dev_command on a workspace
    // with no servable entry) is a normal "failed" outcome — returning it
    // lets callers run the repair loop or surface a pending approval
    // instead of escaping as a generic launch crash. A runtime persistence
    // failure is different: it remains an explicit error and never retries
    // hidden untracked work.
    progress.emit({ type: "preview_status", status: "failed", healthy: false });
    if (!terminalEventRecorded) {
      await recordTerminal(
        "preview.failed",
        { error: error instanceof Error ? error.message.slice(0, 300) : "preview_start_failed" },
        "Project preview failed to start",
      );
    }
    if (previewStartPersistFailed) throw error;
    return "failed";
  }

  try {
    const deadline = Date.now() + opts.maxWaitMs;
    while (Date.now() < deadline) {
      checkSignal(opts.signal);

      const status = await transport.getPreviewStatus();
      progress.emit({ type: "preview_status", status: status.status, healthy: status.status === "ready" && !status.error });

      if (status.status === "ready" && !status.error) {
        await recordTerminal(
          "preview.ready",
          { workspaceId: transport.workspaceId, ...(status.port ? { port: String(status.port) } : {}) },
          "Project preview is ready",
        );
        return "ready";
      }
      if (status.status === "failed" || status.error) {
        await recordTerminal(
          "preview.failed",
          { error: (status.error ?? `Preview status ${status.status}`).slice(0, 300) },
          "Project preview failed",
        );
        return "failed";
      }

      await sleep(opts.pollIntervalMs);
    }

    await recordTerminal(
      "preview.failed",
      { error: "preview_ready_timeout" },
      "Project preview timed out",
    );
    return "timeout";
  } catch (error) {
    if (!terminalEventRecorded) {
      await recordTerminal(
        "preview.failed",
        { error: error instanceof Error ? error.message.slice(0, 300) : "preview_wait_failed" },
        "Project preview failed",
      );
    }
    throw error;
  }
}

export interface ProjectArtifactCheck {
  ok: boolean;
  files: string[];
  error?: string;
}

const WEBSITE_ENTRY_FILES = new Set([
  "index.html",
  "index.htm",
  "app/page.tsx",
  "app/page.ts",
  "app/page.jsx",
  "app/page.js",
  // Next.js App Router under a src/ directory — the standard layout for
  // repo-backed projects (litlabs-website itself lives here). Without
  // these, the artifact gate could never pass for a src-dir project.
  "src/app/page.tsx",
  "src/app/page.ts",
  "src/app/page.jsx",
  "src/app/page.js",
  "pages/index.tsx",
  "pages/index.ts",
  "pages/index.jsx",
  "pages/index.js",
  "src/main.tsx",
  "src/main.ts",
  "src/main.jsx",
  "src/main.js",
]);

/**
 * Marker comment the platform seeds into blank-workspace entry files
 * (source of truth: terminal-server/workspace/welcome-screen.ts
 * WELCOME_SCREEN_MARKER). A build that stalled before replacing the
 * starter leaves this marker behind — the filename check alone cannot
 * tell a real project from the welcome screen, so entry candidates are
 * read and rejected when the marker is still present.
 */
const WELCOME_SCREEN_MARKER = "LITT-WELCOME-SCREEN";

/** Normalize a workspace-relative path for entry-file comparison. */
function normalizeEntryPath(p: string): string {
  return p
    .replace(/\\/g, "/")
    .replace(/^\.?\//, "")
    .replace(/\/+/g, "/")
    .replace(/\/$/, "")
    .toLowerCase();
}

/** True when a workspace-relative path is a runnable website entry file. */
export function isRunnableEntryPath(path: string): boolean {
  const normalized = normalizeEntryPath(path);
  if (WEBSITE_ENTRY_FILES.has(normalized)) return true;
  // Next.js route groups — path segments wrapped in parentheses —
  // organize routes WITHOUT changing the URL they serve:
  // src/app/(marketing)/page.tsx IS the site's root page, and
  // app/(shop)/page.tsx is app/page.tsx. Compare with group segments
  // removed so grouped App Router projects are recognized. Only group
  // segments are dropped — a real subdirectory (about/, assets/) still
  // keeps the path out of the entry set.
  const withoutGroups = normalized
    .split("/")
    .filter((segment) => !/^\(.*\)$/.test(segment))
    .join("/");
  return withoutGroups !== normalized && WEBSITE_ENTRY_FILES.has(withoutGroups);
}

/**
 * Verify that a website build produced a real entry artifact in the bound
 * workspace. This deliberately asks the workspace transport rather than
 * trusting tool-call metadata or the model's final prose.
 *
 * The welcome-screen marker gate detects builds that stalled before
 * replacing the starter — it is only meaningful for launch-type runs. When
 * the caller supplies workspace-change evidence with status "changed", the
 * run provably modified files, so a remaining marker is a legitimate edit
 * to the starter (not a replacement of it): failing here would report "no
 * real project files were created" for a run that provably created them — a
 * false failure as dishonest as a fake success. Absent or "unknown"
 * evidence keeps the strict gate: an unverifiable workspace must not loosen
 * the launch check.
 *
 * Defense in depth (entryFileMutated / diff entry paths): approval-resume
 * callers pass whether the resumed run's own tool-call log shows a
 * successful mutation DECLARED against a runnable entry file, and the
 * workspace diff's file list is checked for entry paths. Only then is the
 * marker rejection skipped — an additive edit to the starter legitimately
 * keeps the marker. Any other mutation (asset inserts, notes, unrelated
 * files) leaves the strict gate: a workspace that still shows only the
 * blank starter fails honestly instead of passing as a fake success.
 */
export async function verifyProjectArtifacts(
  transport: Pick<WorkspaceTransport, "listFiles" | "readFile">,
  options?: {
    workspaceChange?: WorkspaceChangeEvidence | null;
    hadSuccessfulMutation?: boolean;
    /**
     * The run's tool-call log shows a successful mutation DECLARED against
     * a runnable entry file (files.write index.html, apply_patch on
     * app/page.tsx, …). This — not merely "some file changed" — is what
     * permits the welcome-marker rejection to be skipped: an additive edit
     * to the starter legitimately keeps the marker, but a run that only
     * wrote assets/notes must still fail as "blank starter screen".
     */
    entryFileMutated?: boolean;
  },
): Promise<ProjectArtifactCheck> {
  const files: string[] = [];
  const queue: Array<{ path: string; depth: number }> = [{ path: ".", depth: 0 }];
  const visited = new Set<string>();

  try {
    while (queue.length > 0 && files.length < 500) {
      const current = queue.shift()!;
      if (visited.has(current.path)) continue;
      visited.add(current.path);

      const { entries } = await transport.listFiles(current.path);
      const childDirs: Array<{ path: string; depth: number }> = [];
      for (const entry of entries) {
        const name = String(entry.name || "").replace(/\\/g, "/");
        if (!name || name === "." || name === ".." || name.includes("/")) continue;
        const relative = current.path === "." ? name : `${current.path}/${name}`;
        if (entry.type === "folder" || entry.type === "directory") {
          // node_modules can never hold the project's own entry file at
          // an entry-set path, and descending into it burns the walk's
          // file budget on dependency trees (host-installed workspaces).
          if (current.depth < 4 && !name.startsWith(".") && name !== "node_modules") {
            childDirs.push({ path: relative, depth: current.depth + 1 });
          }
        } else {
          files.push(relative);
        }
      }
      // List entry-bearing directories first: the walk stops at 500
      // files, and on a large repo an unordered breadth-first walk can
      // exhaust that budget on bulk directories (packages/, docs/,
      // public/) before ever listing src/app — making the entry check
      // below a coin flip on directory order.
      const ENTRY_DIR_PRIORITY = ["src", "app", "pages", "public"];
      childDirs.sort((a, b) => {
        const rank = (p: string) => {
          const idx = ENTRY_DIR_PRIORITY.indexOf(p.split("/").pop() ?? "");
          return idx === -1 ? ENTRY_DIR_PRIORITY.length : idx;
        };
        return rank(a.path) - rank(b.path);
      });
      queue.push(...childDirs);
    }
  } catch (error) {
    return {
      ok: false,
      files,
      error: error instanceof Error ? error.message : "Could not inspect project artifacts",
    };
  }

  const entryFiles = files.filter((file) => isRunnableEntryPath(file));
  if (entryFiles.length === 0) {
    return {
      ok: false,
      files,
      error: "No runnable website entry file was created in the project workspace.",
    };
  }

  // The blank workspace ships a welcome screen under the entry filename
  // (e.g. index.html). A run that stalled before replacing it must not
  // pass this gate — read each candidate and reject the ones that still
  // carry the welcome-screen marker. An unreadable file keeps the old
  // filename-only signal so exotic transports do not newly fail.
  //
  // Scoping: the marker rejection is skipped when workspace-change evidence
  // proves the run modified files, or when the run's own tool-call log
  // shows a successful file mutation and the diff did not affirmatively
  // prove the workspace untouched (see the doc comment above). The
  // entry-file-exists check above still applies in every scope.
  const provenUntouched = options?.workspaceChange?.status === "unchanged";
  // Skip the marker rejection ONLY when an entry file itself was touched:
  // the workspace diff names an entry path, or the caller's mutation log
  // declared one. A bare "something changed" (an asset insert, a notes
  // file) leaves the starter unedited — treating that as a build would
  // report success for a workspace that still shows the blank starter.
  const entryTouched =
    (options?.workspaceChange?.files ?? []).some(isRunnableEntryPath) ||
    options?.entryFileMutated === true;
  const skipMarkerRejection = entryTouched && !provenUntouched;
  let realEntryFound = false;
  let welcomeOnly = false;
  for (const entry of entryFiles) {
    let content: string | null = null;
    try {
      content = (await transport.readFile(entry)).content;
    } catch {
      content = null;
    }
    if (content === null || !content.includes(WELCOME_SCREEN_MARKER)) {
      realEntryFound = true;
      break;
    }
    welcomeOnly = true;
  }
  if (!realEntryFound && welcomeOnly && !skipMarkerRejection) {
    return {
      ok: false,
      files,
      error:
        "The project workspace still shows the blank starter screen — no real project files were created.",
    };
  }

  return { ok: true, files };
}

/**
 * After an approved mutation, prove the artifact is on disk and bring up a
 * real preview. Used by approval-resume handling so the resumed path has the
 * same physical-artifact gate as the initial launch path.
 *
 * `options.workspaceChange` scopes the welcome-screen marker gate (see
 * verifyProjectArtifacts): approval-resume callers pass the resumed run's
 * own workspace-change evidence so a legitimate edit to the starter cannot
 * fail the run with "no real project files were created".
 */
export async function ensureProjectPreviewReady(
  transport: WorkspaceTransport,
  options: {
    maxWaitMs?: number;
    pollIntervalMs?: number;
    workspaceChange?: WorkspaceChangeEvidence | null;
    /**
     * The resumed run's own tool-call log shows a successful file
     * mutation. Superseded by entryFileMutated for the marker gate — kept
     * for callers that only know "a mutation happened".
     */
    hadSuccessfulMutation?: boolean;
    /** Successful mutation declared against a runnable entry file. */
    entryFileMutated?: boolean;
    /** Server-derived static workspace: preview is served by the file route. */
    isStaticWorkspace?: boolean;
  } = {},
  progress: ProgressEmitter = new ProgressEmitter(),
  actionContext?: ActionExecutionContext,
): Promise<{ ok: boolean; files: string[]; error?: string }> {
  let artifacts: ProjectArtifactCheck = { ok: false, files: [] };
  for (let attempt = 0; attempt < 3; attempt++) {
    artifacts = await verifyProjectArtifacts(transport, {
      workspaceChange: options.workspaceChange ?? null,
      hadSuccessfulMutation: options.hadSuccessfulMutation,
      entryFileMutated: options.entryFileMutated,
    });
    if (artifacts.ok) break;
    if (attempt < 2) await sleep(250);
  }
  if (!artifacts.ok) return artifacts;

  if (options.isStaticWorkspace) {
    // The static preview route serves root index.html. A framework entry or
    // filename alone cannot prove that route has readable content to serve.
    try {
      if (!artifacts.files.includes("index.html")) {
        return { ok: false, files: artifacts.files, error: "Static preview requires root index.html." };
      }
      const { content } = await transport.readFile("index.html");
      if (!content.trim()) {
        return { ok: false, files: artifacts.files, error: "Static preview index.html is empty." };
      }
      return { ok: true, files: artifacts.files };
    } catch {
      return { ok: false, files: artifacts.files, error: "Static preview index.html could not be read." };
    }
  }

  try {
    const status = await startAndWaitForPreview(
      transport,
      {
        maxWaitMs: options.maxWaitMs ?? 120_000,
        pollIntervalMs: options.pollIntervalMs ?? 1_000,
      },
      progress,
      actionContext,
    );
    if (status !== "ready") {
      const runtime = await transport.getPreviewStatus().catch(() => null);
      return {
        ok: false,
        files: artifacts.files,
        error: runtime?.error ?? `Preview did not become ready (status: ${status})`,
      };
    }
    return { ok: true, files: artifacts.files };
  } catch (error) {
    return {
      ok: false,
      files: artifacts.files,
      error: error instanceof Error ? error.message : "Preview startup failed",
    };
  }
}

// ─── Main Orchestrator ────────────────────────────────────────────

export async function runLaunchFlow(options: LaunchFlowOptions): Promise<LaunchFlowResult> {
  const startTime = Date.now();
  const progress = options.progress ?? new ProgressEmitter();
  const transport = options.transport;
  const signal = options.signal;
  const steps: string[] = [];
  let runtimeRepairAttempts = 0;
  const maxRuntimeRepairAttempts = options.maxRuntimeRepairAttempts ?? 2;
  const previewUrlForProject = () => options.isStaticWorkspace
    ? `/api/preview/${encodeURIComponent(options.projectId)}/`
    : (options.buildPreviewUrl ??
      ((workspaceId: string) =>
        buildPreviewProxyUrl(workspaceId, { userId: options.userId, projectId: options.projectId })))(
        transport.workspaceId,
      );
  let staticPreviewError: string | undefined;
  const preparePreview = async (pollIntervalMs: number): Promise<"ready" | "failed" | "timeout"> => {
    if (!options.isStaticWorkspace) {
      return startAndWaitForPreview(transport, {
        maxWaitMs: options.maxPreviewWaitMs ?? 120_000, pollIntervalMs, signal,
      }, progress, actionContext);
    }
    const result = await ensureProjectPreviewReady(transport, { isStaticWorkspace: true }, progress, actionContext);
    staticPreviewError = result.error;
    if (result.ok && lastAgentLoopResult?.qualityLoopState) {
      const session = restoreQualityLoopSession(lastAgentLoopResult.qualityLoopState);
      noteBuildArtifacts(session, result.files);
      lastAgentLoopResult.qualityLoopState = snapshotQualityLoopSession(session);
    }
    return result.ok ? "ready" : "failed";
  };
  // Tenant/project identity is reconstructed from authenticated launch-flow
  // options, never trusted from a forwarded object. The actionRunId itself is
  // the only value taken from the orchestrator's context.
  const actionContext: ActionExecutionContext | undefined = options.actionContext
    ? {
        actionRunId: options.actionContext.actionRunId,
        userId: options.userId,
        conversationId: options.actionContext.conversationId ?? options.conversationId,
        projectId: options.projectId,
      }
    : undefined;

  let lastAgentLoopResult: AgentLoopResult | undefined;
  let previewAttempted = false;

  const baseResult = (overrides: Partial<LaunchFlowResult>): LaunchFlowResult => ({
    success: false,
    status: "failed",
    previewAttempted,
    finalText: "Launch did not complete.",
    repairAttempts: 0,
    runtimeRepairAttempts: 0,
    steps,
    cancelled: false,
    agentLoopResult: lastAgentLoopResult,
    totalDurationMs: Date.now() - startTime,
    ...overrides,
  });

  try {
    checkSignal(signal);

    // Preserve existing work by creating a checkpoint before any mutation.
    const initialCheckpoint = await transport.createCheckpointBeforeMutation(
      `Pre-launch: ${options.userMessage.slice(0, 80)}`,
    ).catch(() => null);
    if (initialCheckpoint) {
      progress.emit({ type: "checkpoint", label: initialCheckpoint.label, gitSha: initialCheckpoint.gitSha });
    }

    // Phase 1: plan / generate / edit / build-fix via the V2 agent loop
    emitStep(progress, steps, "Planning and generating the project...");
    progress.emit({ type: "phase", phase: "call_llm", step: 1 });

    const runPhase1 = (message: string, qualityState = options.qualityLoop?.state, initialMessages?: LLMMessage[]) =>
      (options.runAgentLoop ?? runAgentLoopV2)(
        message,
        transport,
        {
          systemPrompt: options.systemPrompt ?? "",
          brainBlock: options.brainBlock,
          model: options.model,
          executionMode: options.executionMode ?? "act",
          enableBuildFix: options.enableBuildFix ?? true,
          isStaticWorkspace: options.isStaticWorkspace,
          requireToolCallOnFirstStep: options.requiresExecution === true,
          // Execution intent is a separate flag from the first-call
          // requirement: the requirement is inert once a call is emitted
          // (e.g. across an approval resume), while the intent must keep
          // gating prose approval-asks for the whole run.
          executionRequested: options.requiresExecution === true,
          // Early bounded capability guard: a BUILD run that goes 3
          // consecutive steps with tool calls but zero file-writing calls
          // rules that model out for this run and switches to the next
          // registry build model — instead of burning the whole budget on
          // a model that can read but never writes. Never armed for a
          // read-only run: it never writes BY DESIGN, so the guard
          // would only misread a correct read as incapability. Never
          // armed for an exec-only run either: its completion is the
          // command's output, and the guard's end-of-loop verdict
          // failed a successful `pwd && ls` with the build sentence
          // (Step 6 proof, 2026-11-14).
          buildCapabilityGuard:
            options.requiresExecution === true && options.readOnly !== true && options.execOnly !== true && options.mediaOnly !== true
              ? { maxStepsWithoutFileWrite: 3 }
              : undefined,
          evalMetadata: options.evalMetadata,
          // The current turn's image attachments ride on the user
          // message the loop builds (vision routing included).
          userImages: options.images,
          // A bounded reprompt continues the SAME conversation: pass the
          // previous loop's messages so a patch-recovery (validation error
          // + re-read file content) survives the second attempt instead of
          // starting a blind fresh loop.
          initialMessages,
          // Always bounded by the global launch budget — a reprompt must not
          // restart the clock.
          maxRuntimeMs: Math.max(0, startTime + DEFAULT_LOOP_CONFIG.maxRuntimeMs - Date.now()),
          // The launch flow needs more room than the bare agent-loop defaults:
          // a full build explores the workspace, writes multiple files, runs
          // build-fix, starts a preview, and deploys — all within the 10-minute
          // runtime budget. The output-char and step limits are safety valves
          // that must not trigger during normal build activity; the runtime
          // budget remains the real bound.
          maxSteps: 40,
          maxOutputChars: 200_000,
          signal,
          userId: options.userId,
          projectName: options.projectName,
          conversationId: actionContext?.conversationId ?? options.conversationId,
          actionContext,
          // Item 5a — persist this pass's loop events to the run's
          // action_events log (the Activity truth).
          persistEvent: options.persistEvent,
          // Quality loop: gate the main build phase when the caller opted in.
          // (The repair phase below runs without it — it is a bounded
          // sub-task of the already-gated build, not a new build.)
          qualityLoop: options.qualityLoop
            ? { ...options.qualityLoop, state: qualityState }
            : undefined,
          // P1: Server-derived paid-provider entitlement (never from client).
          allowLittPaidProviders: options.allowLittPaidProviders,
          webBrowsingEnabled: options.webBrowsingEnabled,
        },
        progress,
      );

    const guardPhase1 = (r: AgentLoopResult): LaunchFlowResult | null => {
      if (r.pendingApproval) {
        // If the agent already wrote files before hitting the approval gate,
        // start the preview so the user can see the result while deciding
        // whether to approve the deploy. The preview is not a sensitive
        // action — it's just a local dev server. Without this, a website
        // build that pauses for deploy approval shows no preview at all,
        // even though the files exist and are ready to serve.
        if (hasAppliedMutation(r)) {
          try {
            checkSignal(signal);
            emitStep(progress, steps, "Starting live preview...");
            progress.emit({ type: "phase", phase: "preview", step: r.stepsUsed + 1 });
            progress.emit({ type: "preview_start" });
            void preparePreview(1_000).then((previewStatus) => {
              if (previewStatus === "ready") {
                const previewUrl = previewUrlForProject();
                progress.emit({ type: "preview_result", success: true, previewUrl });
              } else {
                progress.emit({ type: "preview_result", success: false, error: `Preview did not become ready (status: ${previewStatus})` });
              }
            }).catch(() => {
              progress.emit({ type: "preview_result", success: false, error: "Preview startup failed" });
            });
          } catch {
            // Preview start is best-effort — don't block the approval flow
          }
        }
        return baseResult({
          success: false,
          status: "failed",
          finalText: `I need your approval to continue: ${r.pendingApproval.reason}`,
          pendingApproval: r.pendingApproval,
          repairAttempts: r.buildFixResult?.repairAttempts ?? 0,
          runtimeRepairAttempts,
        });
      }

      if (r.cancelled) {
        return baseResult({
          success: false,
          status: "cancelled",
          finalText: r.cancelReason
            ? `Cancelled: ${r.cancelReason}`
            : "The launch was cancelled before completion.",
          cancelled: true,
          cancelReason: r.cancelReason,
          repairAttempts: r.buildFixResult?.repairAttempts ?? 0,
          runtimeRepairAttempts,
        });
      }

      if (r.modelFailed && !r.completedWithWarning) {
        return baseResult({
          success: false,
          status: "failed",
          // Prefer the sanitized purpose-written failure message when the loop
          // produced one; otherwise surface the (sanitized) failure detail.
          finalText:
            r.modelFailureText ??
            `The model could not complete the request: ${r.modelFailed}`,
          error: r.modelFailed,
          repairAttempts: r.buildFixResult?.repairAttempts ?? 0,
          runtimeRepairAttempts,
        });
      }
      // Round 11: a completedWithWarning result falls through — the
      // loop already settled it completed (deliverable landed, gate
      // passed) with the warning as its final text; the route failure
      // is recorded in r.failureContributors, not the verdict.

      // A "skipped" build-fix result (static workspace, execution
      // channel unavailable) is not a check failure — the checks never
      // ran. It must not fail a build whose files and preview stand on
      // their own evidence (Duet fix, 2026-12-17).
      if (r.buildFixResult && !r.buildFixResult.allPassed && r.buildFixResult.finalState !== "skipped") {
        return baseResult({
          success: false,
          status: "failed",
          finalText:
            `The project did not pass all checks after ${r.buildFixResult.repairAttempts} repair attempts.\n` +
            formatBuildFixErrors(r.buildFixResult),
          buildFixResult: r.buildFixResult,
          repairAttempts: r.buildFixResult.repairAttempts,
          runtimeRepairAttempts,
        });
      }

      return null;
    };

    let agentResult = await runPhase1(options.userMessage);
    lastAgentLoopResult = agentResult;
    // An execution abort that landed mid-loop surfaces inside the agent
    // result as a provider failure — re-check the signal so an explicit
    // cancellation is reported as "cancelled", not a model failure.
    checkSignal(signal);

    // An honest loop failure (e.g. the model kept asking for approval in
    // prose instead of emitting the gated tool call, so no approval card
    // was ever created) is terminal: the run must be reported as failed,
    // never completed. Short-circuit before the pause/preview logic below.
    if (agentResult.failedHonestly) {
      return baseResult({
        status: "failed",
        finalText: agentResult.failedHonestly,
        error: "HONEST_LOOP_FAILURE",
        repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
        runtimeRepairAttempts,
      });
    }

    // A pause for a sensitive action (e.g. project.deploy) is not a failure:
    // the build output already exists in the workspace, so still bring the
    // preview up while the approval is pending — the user can review the
    // site before deciding. The pause result is returned after Phase 2.
    let pausedApproval = agentResult.pendingApproval;
    if (!pausedApproval) {
      const guarded = guardPhase1(agentResult);
      if (guarded) return guarded;

      // Read-only inspection run: the phase-1 result IS the outcome.
      // Zero mutations is the CORRECT end state here — the zero-mutation
      // reprompt below exists for builds whose model announced writes it
      // never made; for a read it would order the model to write files
      // the user explicitly forbade, and its failure path then replaced
      // the composed answer with a "tool execution unavailable" error
      // (the live defect: a correct file listing never reached the
      // chat). The artifact/preview phases likewise do not apply — a
      // read has nothing to preview. Success = the quality verdict (when
      // a session ran) AND at least one successful tool call; either way
      // the agent's final text is delivered as the run's answer.
      if (options.readOnly === true) {
        const readAnswered = agentResult.toolCalls.some((c) => c.success);
        const qualityOk = agentResult.qualityLoop
          ? agentResult.qualityLoop.verdict.ok
          : true;
        const readSuccess = readAnswered && qualityOk;
        emitStep(
          progress,
          steps,
          readSuccess
            ? "Inspection complete — the read tools answered the request."
            : "Inspection did not complete — reporting what the run produced.",
        );
        return baseResult({
          success: readSuccess,
          status: readSuccess ? "completed" : "failed",
          finalText:
            agentResult.finalText ||
            (readSuccess
              ? "Inspection complete."
              : "The inspection could not be completed."),
          ...(readSuccess ? {} : { error: "INSPECTION_NOT_COMPLETED" }),
          repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
          runtimeRepairAttempts,
        });
      }

      // Exec-only run: the phase-1 result IS the outcome, with the
      // same completion shape as the read-only return above. Zero
      // file writes is the CORRECT end state for a command the user
      // asked to run — the zero-mutation reprompt below exists for
      // builds whose model announced writes it never made; for an
      // exec it would order the model to write files the user never
      // asked for, and the artifact/preview phases do not apply to a
      // command's output. Success = the quality verdict (when a
      // session ran) AND at least one successful tool call; either
      // way the agent's final text — which carries the command
      // output — is delivered as the run's answer.
      if (options.execOnly === true) {
        const execAnswered = agentResult.toolCalls.some((c) => c.success);
        const qualityOk = agentResult.qualityLoop
          ? agentResult.qualityLoop.verdict.ok
          : true;
        const execSuccess = execAnswered && qualityOk;
        emitStep(
          progress,
          steps,
          execSuccess
            ? "Command complete — the terminal answered the request."
            : "Command did not complete — reporting what the run produced.",
        );
        return baseResult({
          success: execSuccess,
          status: execSuccess ? "completed" : "failed",
          finalText:
            agentResult.finalText ||
            (execSuccess
              ? "Command complete."
              : "The command could not be completed."),
          ...(execSuccess ? {} : { error: "EXEC_NOT_COMPLETED" }),
          repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
          runtimeRepairAttempts,
        });
      }

      // Media-generation run: the phase-1 result IS the outcome, with
      // the same completion shape as the read-only/exec returns above.
      // The generation tool's own workspace write (the auto-inserted
      // asset file) is the deliverable — the zero-mutation reprompt
      // below exists for builds whose model announced site writes it
      // never made; for a media ask it would order the model to write
      // site files the user never asked for, and the artifact/preview
      // phases would then fail the run on a website entry file that
      // was never part of the request (the live lion defect,
      // LION-RUN-DIAGNOSIS-2026-11-16 Q1). Success = the quality
      // verdict (when a session ran) AND at least one successful tool
      // call; either way the agent's final text — which carries the
      // generated media result — is delivered as the run's answer.
      if (options.mediaOnly === true) {
        const mediaAnswered = agentResult.toolCalls.some((c) => c.success);
        const qualityOk = agentResult.qualityLoop
          ? agentResult.qualityLoop.verdict.ok
          : true;
        const mediaSuccess = mediaAnswered && qualityOk;
        emitStep(
          progress,
          steps,
          mediaSuccess
            ? "Media complete — the generation tools produced the requested media."
            : "Media generation did not complete — reporting what the run produced.",
        );
        return baseResult({
          success: mediaSuccess,
          status: mediaSuccess ? "completed" : "failed",
          finalText:
            agentResult.finalText ||
            (mediaSuccess
              ? "Media generation complete."
              : "The media generation could not be completed."),
          ...(mediaSuccess ? {} : { error: "MEDIA_NOT_COMPLETED" }),
          repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
          runtimeRepairAttempts,
        });
      }

      // An execution request that ended with zero workspace mutations almost
      // always means a weak model closed its turn after announcing writes it
      // never made. Issue exactly one bounded reprompt, then continue — the
      // second result flows through the same guards.
      //
      // The reprompt CONTINUES the same conversation (the previous loop's
      // messages are re-seeded): when the first attempt's apply_patch was
      // rejected, the loop already holds the validation error and the
      // exact re-read file content. Starting a fresh loop would discard
      // that recovery and hand a blind model to the weakest providers —
      // the recovery would be defeated by construction.
      if (options.requiresExecution && !hasAppliedMutation(agentResult)) {
        emitStep(
          progress,
          steps,
          "No project files were changed — re-prompting the agent to apply the request...",
        );
        const repromptHadRejectedPatch = agentResult.toolCalls.some(
          (c) => c.toolId === "apply_patch" && !c.success,
        );
        const repromptText = repromptHadRejectedPatch
          ? `Your previous file-writing patch was rejected — the validation error and the exact CURRENT FILE CONTENT are in the conversation above. Do not repeat the rejected patch. Regenerate now: copy the search text exactly from CURRENT FILE CONTENT, or use files.write with the complete literal contents of the file. Apply the original request: ${options.userMessage}\n\nWrite or modify the project files with the file tools (files.write / apply_patch), then stop.`
          : `Your previous reply announced changes but did not write any project files. ` +
            `Apply the original request now: ${options.userMessage}\n\n` +
            `Write or modify the project files with the file tools (files.write / apply_patch), then stop.`;
        agentResult = await runPhase1(repromptText, undefined, agentResult.finalMessages);
        lastAgentLoopResult = agentResult;
        checkSignal(signal);
        pausedApproval = agentResult.pendingApproval;
        if (!pausedApproval) {
          const guarded = guardPhase1(agentResult);
          if (guarded) return guarded;
        }

        // An action request is not successful merely because a model emitted
        // prose (including pseudo-tool markup). No structured tool execution
        // means there is no mutation evidence to verify.
        if (!pausedApproval && !hasAppliedMutation(agentResult)) {
          return baseResult({
            status: "failed",
            finalText: "Tool execution unavailable: no available model produced a file-writing tool call after two attempts, so no project files were changed. Try a model with stronger tool-calling support (e.g. Gemini).",
            error: "TOOL_EXECUTION_UNAVAILABLE",
            repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
            runtimeRepairAttempts,
          });
        }
      }
    }

    // A pause that landed before any workspace mutation has nothing to
    // serve — starting a preview on an empty workspace fails with
    // preview_no_dev_command and masks the pending approval behind a
    // misleading launch error. Return the pause directly; the approval
    // boundary brings the preview up once the approved mutation lands.
    if (pausedApproval && !hasAppliedMutation(agentResult)) {
      return baseResult({
        finalText: `I need your approval to continue: ${pausedApproval.reason}`,
        pendingApproval: pausedApproval,
        repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
        runtimeRepairAttempts,
      });
    }

    // Phase 2: start and verify the live preview
    checkSignal(signal);
    if ((options.requireProjectArtifacts || options.qualityLoop?.enabled) && !pausedApproval) {
      const artifacts = await verifyProjectArtifacts(transport);
      if (!artifacts.ok) {
        return baseResult({
          status: "failed",
          finalText: `The build did not produce a runnable project. ${artifacts.error ?? "Required project files are missing."}`,
          error: "PROJECT_ARTIFACTS_MISSING",
          repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
          runtimeRepairAttempts,
        });
      }
      if (agentResult.qualityLoopState) {
        const qualitySession = restoreQualityLoopSession(agentResult.qualityLoopState);
        noteBuildArtifacts(qualitySession, artifacts.files);
        agentResult = {
          ...agentResult,
          qualityLoopState: snapshotQualityLoopSession(qualitySession),
        };
        lastAgentLoopResult = agentResult;
      }
    }
    previewAttempted = true;
    emitStep(progress, steps, "Starting live preview...");
    progress.emit({ type: "phase", phase: "preview", step: agentResult.stepsUsed + 1 });
    progress.emit({ type: "preview_start" });

    let previewStatus = await preparePreview(options.previewPollIntervalMs ?? 2_000);

    // Runtime repair loop
    while (previewStatus !== "ready" && runtimeRepairAttempts < maxRuntimeRepairAttempts) {
      runtimeRepairAttempts++;
      progress.emit({
        type: "repair_attempt",
        attempt: runtimeRepairAttempts,
        maxAttempts: maxRuntimeRepairAttempts,
      });
      emitStep(
        progress,
        steps,
        `Preview runtime failed — repair attempt ${runtimeRepairAttempts}/${maxRuntimeRepairAttempts}...`,
      );

      const status = options.isStaticWorkspace
        ? { status: "failed", error: staticPreviewError }
        : await transport.getPreviewStatus().catch(() => ({ status: "failed" as const, error: "unknown" }));
      const runtimeError = (status as { error?: string | null }).error ?? "Preview server did not become ready";

      const repairMessage = `The preview server failed to start with this error:\n${runtimeError}\n\nInspect the project files, fix the root cause, and stop once you are done. I will re-start the preview and verify it.`;

      const repairResult = await (options.runAgentLoop ?? runAgentLoopV2)(
        repairMessage,
        transport,
        {
          systemPrompt: options.systemPrompt ?? "",
          brainBlock: options.brainBlock,
          model: options.model,
          executionMode: options.executionMode ?? "act",
          enableBuildFix: true,
          isStaticWorkspace: options.isStaticWorkspace,
          maxSteps: options.runtimeRepairBudgetSteps ?? 8,
          // Repair must not restart the global agent runtime budget.
          maxRuntimeMs: Math.max(0, startTime + DEFAULT_LOOP_CONFIG.maxRuntimeMs - Date.now()),
          maxOutputChars: 200_000,
          signal,
          userId: options.userId,
          projectName: options.projectName,
          conversationId: actionContext?.conversationId ?? options.conversationId,
          actionContext,
          // Item 5a — the repair pass is part of the same run's story.
          persistEvent: options.persistEvent,
          // P1: Server-derived paid-provider entitlement (never from client).
          allowLittPaidProviders: options.allowLittPaidProviders,
          webBrowsingEnabled: options.webBrowsingEnabled,
        },
        progress,
      );
      lastAgentLoopResult = repairResult;
      checkSignal(signal);

      if (repairResult.pendingApproval) {
        return baseResult({
          finalText: `I need your approval to continue: ${repairResult.pendingApproval.reason}`,
          pendingApproval: repairResult.pendingApproval,
          repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
          runtimeRepairAttempts,
        });
      }

      if (repairResult.cancelled) {
        return baseResult({
          status: "cancelled",
          finalText: repairResult.cancelReason
            ? `Cancelled during repair: ${repairResult.cancelReason}`
            : "The launch was cancelled during repair.",
          cancelled: true,
          cancelReason: repairResult.cancelReason,
          repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
          runtimeRepairAttempts,
        });
      }

      if (repairResult.modelFailed) {
        return baseResult({
          finalText:
            repairResult.modelFailureText ??
            `The model could not complete the repair: ${repairResult.modelFailed}`,
          error: repairResult.modelFailed,
          repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
          runtimeRepairAttempts,
        });
      }

      if (repairResult.buildFixResult && !repairResult.buildFixResult.allPassed) {
        return baseResult({
          finalText:
            `The repair attempt did not pass all checks after ${repairResult.buildFixResult.repairAttempts} tries.\n` +
            formatBuildFixErrors(repairResult.buildFixResult),
          buildFixResult: repairResult.buildFixResult,
          repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
          runtimeRepairAttempts,
        });
      }

      checkSignal(signal);
      emitStep(progress, steps, "Re-starting preview after repair...");
      progress.emit({ type: "preview_start" });

      previewStatus = await preparePreview(options.previewPollIntervalMs ?? 2_000);
    }

    if (previewStatus !== "ready") {
      const status = options.isStaticWorkspace
        ? { status: "failed", error: staticPreviewError }
        : await transport.getPreviewStatus().catch(() => ({ status: "failed" as const, error: "unknown" }));
      const error = (status as { error?: string | null }).error ?? `Preview did not become ready (status: ${previewStatus})`;
      progress.emit({ type: "preview_result", success: false, error });
      // A pending approval outranks a preview failure — the build completed
      // and the user still needs to approve the sensitive action.
      if (pausedApproval) {
        return baseResult({
          finalText:
            `I need your approval to continue: ${pausedApproval.reason} ` +
            `(Preview could not be started: ${error})`,
          pendingApproval: pausedApproval,
          repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
          runtimeRepairAttempts,
        });
      }
      return baseResult({
        finalText: `The preview could not be started after ${runtimeRepairAttempts} repair attempts. ${error}`,
        error,
        runtimeRepairAttempts,
      });
    }

    const previewUrl = previewUrlForProject();
    progress.emit({ type: "preview_result", success: true, previewUrl });

    let qualitySession = agentResult.qualityLoopState
      ? restoreQualityLoopSession(agentResult.qualityLoopState)
      : null;
    if (qualitySession) {
      notePreviewReady(qualitySession, previewUrl);

      // Visual evidence is collected only after the preview is genuinely
      // reachable. A server-ready response is not a visual pass: the real
      // browser capture also runs the style probe and the visual judge.
      //
      // Design Intelligence Tranche 1: the static lane now attempts the
      // same inspection — a preview URL was just recorded, and the
      // multi-viewport capturer works on any served URL. The required
      // stage set is unchanged (requiredStagesFor still drops
      // inspect/critique for static workspaces); when the capture runs,
      // its verdict and overflow evidence drive the same bounded
      // repair loop as any other lane.
      //
      // Mandatory visual qualification (2026-12-05 follow-up): an
      // ATTEMPT is not a pass. When the static lane's inspection could
      // not run at all — capture unavailable or the judge errored, both
      // of which settle as ran:false with the reason recorded — the
      // build is reported VISUALLY UNVERIFIED by the gate below and is
      // not qualified, exactly as an unverified non-static build is
      // refused above. Only an inspection that actually ran can leave
      // a static build qualified — and one that ran, failed, and still
      // demands a redesign after the bounded repair loop is a quality
      // failure on this lane too (the second gate below), matching the
      // non-static refusal instead of falling through to preview_ready.
      const isStaticLane = qualitySession.state.isStaticWorkspace === true;
      const maxVisualRepairAttempts = 2;
      let visualRepairAttempts = 0;
      let inspection: InspectionResult = await runQualityInspection(qualitySession);
      while (inspection.needsRedesign && visualRepairAttempts < maxVisualRepairAttempts) {
        visualRepairAttempts++;
        progress.emit({
          type: "repair_attempt",
          attempt: visualRepairAttempts,
          maxAttempts: maxVisualRepairAttempts,
        });
        emitStep(
          progress,
          steps,
          `Preview visual verification failed — repair attempt ${visualRepairAttempts}/${maxVisualRepairAttempts}...`,
        );
        // The current inspection is consumed; a repaired preview must be
        // captured again, never reused from the failed pass.
        qualitySession.inspectionRan = false;
        const repairResult = await runPhase1(
          buildRedesignPrompt(inspection, visualRepairAttempts),
          snapshotQualityLoopSession(qualitySession),
        );
        agentResult = repairResult;
        lastAgentLoopResult = agentResult;
        if (repairResult.qualityLoopState) {
          qualitySession = restoreQualityLoopSession(repairResult.qualityLoopState);
        }
        if (repairResult.pendingApproval || repairResult.cancelled || repairResult.modelFailed) break;
        qualitySession.inspectionRan = false;
        progress.emit({ type: "preview_start" });
        const repairedPreview = await preparePreview(options.previewPollIntervalMs ?? 2_000);
        if (repairedPreview !== "ready") break;
        notePreviewReady(qualitySession, previewUrl);
        inspection = await runQualityInspection(qualitySession);
      }

      agentResult = {
        ...agentResult,
        qualityLoopState: snapshotQualityLoopSession(qualitySession),
      };
      lastAgentLoopResult = agentResult;

      if (!isStaticLane && (!inspection.ran || inspection.needsRedesign)) {
        const verificationMessage = inspection.reason ||
          "Verification unavailable: the browser could not provide passing visual evidence.";
        return baseResult({
          status: "failed",
          finalText: `${verificationMessage} The preview is not verified; no completion claim was made.`,
          error: "VISUAL_VERIFICATION_INCOMPLETE",
          repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
          runtimeRepairAttempts,
        });
      }

      if (isStaticLane && !inspection.ran) {
        // Mandatory visual qualification: the static inspection was
        // attempted but never ran (capture unavailable or judge error —
        // runQualityInspection settles both as ran:false with the
        // reason recorded, never a fabricated score). A static build
        // with no visual inspection is VISUALLY UNVERIFIED: it must not
        // be reported as a qualified, finished build and must not
        // proceed to the deploy-approval phase as one.
        const unverifiedReason = inspection.reason ||
          "Verification unavailable: visual inspection could not run.";
        return baseResult({
          status: "failed",
          finalText:
            `Visually unverified: ${unverifiedReason} ` +
            "The site was built and the preview started, but visual inspection did not run, " +
            "so this build is not qualified as finished and no completion claim was made.",
          error: "VISUALLY_UNVERIFIED",
          repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
          runtimeRepairAttempts,
        });
      }

      if (isStaticLane && inspection.needsRedesign) {
        // Mandatory visual qualification, exhaustion case: the static
        // inspection RAN and still demands a redesign after the bounded
        // repair loop above gave it every attempt — the same state the
        // non-static lane refuses with VISUAL_VERIFICATION_INCOMPLETE.
        // A static build that failed visual verification is a quality
        // failure: it is not qualified, must not proceed to the
        // deploy-approval phase as one, and is never reported
        // preview_ready. The generated files and the already-started
        // preview are left exactly as they are — this return discards
        // nothing (no file is deleted, the preview is not stopped, and
        // the result carries the quality-loop state), so the user can
        // preview the build, edit it, and retry.
        const verificationMessage = inspection.reason ||
          "Verification failed: the preview still does not meet the visual quality bar after the bounded repair attempts.";
        return baseResult({
          status: "failed",
          finalText: `${verificationMessage} The preview is not verified; no completion claim was made.`,
          error: "VISUAL_VERIFICATION_INCOMPLETE",
          repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
          runtimeRepairAttempts,
        });
      }
    }

    // A failed quality verdict defeats success on every settlement
    // path, not only the approvals boundary (PR #1366 round 1: a
    // non-paused build whose gallery failure lived only in the
    // quality ledger settled failed in the loop, yet this flow
    // returned success after preview verification and the messages
    // route saved "completed"). The verdict is re-finalized here,
    // after preview evidence and the bounded repair loop have had
    // their chance to change it; a still-failed verdict fails the
    // run honestly. Paused runs keep the approvals boundary.
    if (!pausedApproval && (agentResult.qualityLoopState || agentResult.qualityLoop)) {
      // deployRequested stays false here: Phase 3 has not run, so
      // deploy/verify cannot have passed — demanding them before the
      // publish-approval card that enables them deadlocked every
      // verified-but-undeployed build into QUALITY_VERDICT_FAILED
      // (PR #1366 round 2). The gate blocks on failure evidence — a
      // failed stage or a visual-audit blocker (placeholder/broken/
      // thin-coverage gallery) in the post-inspection snapshot —
      // never on pending bookkeeping stages alone, which is what
      // flipped the passing-inspection path to success:false in CI.
      const gateSession = agentResult.qualityLoopState
        ? restoreQualityLoopSession(agentResult.qualityLoopState)
        : null;
      const finale = gateSession
        ? finalizeQualityLoop(gateSession, { deployRequested: false })
        : null;
      const audit = gateSession?.state.visualAudit;
      // A stage can carry explicit failure evidence while its status
      // stays pending: the finalizer records TEST detail
      // {passed:false, executedChecks:true} and names the stage
      // blocked/missing in the verdict, but never flips it to failed
      // (PR #1366 round 3). That is failure evidence, not pending
      // bookkeeping — the latest executed evidence on any non-deploy
      // stage reporting passed:false blocks. A later passing
      // observation clears it (latest wins, mirroring blockedReason).
      // Skipped checks record {passed:false, executedChecks:false}
      // and are not failures (noteBuildFix contract, PR #1366 round
      // 4): they are transparent here — they neither block nor erase
      // an earlier executed failure. Deploy/verify stay excluded:
      // Phase 3 has not run, so demanding them here re-creates the
      // round-2 approval deadlock.
      const hasBlockedEvidence = gateSession
        ? Object.entries(gateSession.state.stages).some(([stage, s]) => {
            if (stage === "deploy" || stage === "verify") return false;
            for (let i = s.evidence.length - 1; i >= 0; i--) {
              const detail = s.evidence[i]?.detail as
                | { passed?: boolean; executedChecks?: boolean }
                | undefined;
              if (detail?.passed === true) return false;
              if (detail?.passed === false && detail.executedChecks !== false) return true;
            }
            return false;
          })
        : false;
      const hasFailureEvidence = finale
        ? finale.stages.some((stage) => stage.status === "failed") ||
          hasBlockedEvidence ||
          (audit?.placeholderRefs.length ?? 0) > 0 ||
          (audit?.brokenRefs?.length ?? 0) > 0 ||
          (audit?.coverageFindings?.length ?? 0) > 0
        : !agentResult.qualityLoop!.verdict.ok;
      const verdictOk = !hasFailureEvidence;
      if (!verdictOk) {
        return baseResult({
          success: false,
          status: "failed",
          previewUrl,
          finalText: agentResult.finalText || "The build did not pass its quality checks; it is not complete.",
          error: "QUALITY_VERDICT_FAILED",
          buildFixResult: agentResult.buildFixResult,
          repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
          runtimeRepairAttempts,
        });
      }
    }

    // Phase 1 paused for approval — preview is live; return the pause now.
    if (pausedApproval) {
      return baseResult({
        status: "preview_ready",
        previewUrl,
        finalText: `I need your approval to continue: ${pausedApproval.reason}`,
        pendingApproval: pausedApproval,
        buildFixResult: agentResult.buildFixResult,
        repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
        runtimeRepairAttempts,
      });
    }

    if (!options.enableDeploy) {
      return baseResult({
        success: true,
        status: "preview_ready",
        previewUrl,
        finalText: `The project is running and the live preview is ready: ${previewUrl}`,
        buildFixResult: agentResult.buildFixResult,
        repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
        runtimeRepairAttempts,
      });
    }

    // Phase 3: deploy — publishing is a sensitive action and MUST pause for
    // explicit approval, exactly like an agent-initiated `project.deploy`
    // call. Running a deploy inline here would bypass the approval gate —
    // and the previous runDeployFlow path targeted the site's own hosting
    // (DEPLOY_PRODUCTION_URL / a configured Railway service), not the user's
    // project. The pause resolves through the approvals endpoint, which
    // executes `project.deploy` via the normal tool pipeline
    // (deployUserProject → verified public /sites/<id> URL).
    checkSignal(signal);
    emitStep(progress, steps, "Ready to publish — waiting for deploy approval...");
    progress.emit({ type: "phase", phase: "deploy", step: agentResult.stepsUsed + 2 });
    progress.emit({
      type: "approval_required",
      toolId: "project.deploy",
      reason: "Sensitive action — requires explicit approval",
    });

    const deployApproval: NonNullable<AgentLoopResult["pendingApproval"]> = {
      toolId: "project.deploy",
      toolCallId: `phase3-deploy-${randomUUID()}`,
      inputs: {},
      reason: "Sensitive action — requires explicit approval",
      // Resume context: the original request, so the resumed loop's model
      // continuation knows what it was doing when it reports the live URL.
      pausedMessages: [{ role: "user", content: options.userMessage }],
      qualityLoopState: agentResult.qualityLoopState,
      // The synthesized publish gate carries the brief's own
      // constraints into the card's ledger, same as a loop pause.
      userConstraints: userConstraintsFromBrief(options.userMessage),
    };
    // The messages route persists the paused run off agentLoopResult —
    // the synthesized pause must be visible there or the approval card
    // would have no pausedRunId to resume.
    lastAgentLoopResult = { ...agentResult, pendingApproval: deployApproval };

    return baseResult({
      status: "preview_ready",
      previewUrl,
      finalText: `I need your approval to continue: ${deployApproval.reason}`,
      pendingApproval: deployApproval,
      buildFixResult: agentResult.buildFixResult,
      repairAttempts: agentResult.buildFixResult?.repairAttempts ?? 0,
      runtimeRepairAttempts,
    });
  } catch (err) {
    if (err instanceof LaunchFlowCancelledError || signal?.aborted) {
      const reason =
        err instanceof LaunchFlowCancelledError
          ? err.message
          : signal?.reason instanceof Error
            ? signal.reason.message
            : String(signal?.reason ?? "cancelled");
      return baseResult({
        status: "cancelled",
        finalText: `Cancelled: ${reason}`,
        cancelled: true,
        cancelReason: reason,
      });
    }

    const message = err instanceof Error ? err.message : String(err);
    return baseResult({
      finalText: `Launch failed: ${message}`,
      error: message,
    });
  }
}
