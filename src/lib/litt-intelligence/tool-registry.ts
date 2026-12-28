/**
 * LiTT Tool Registry
 *
 * Canonical tool registry owned by the LiTT Kernel. Every executable
 * tool must declare its schema, risk, approval policy, and permissions.
 *
 * MCP tools and OpenAPI-generated tools are converted into LiTT tool
 * definitions and must pass the same validation as internal tools.
 * They can never bypass the permission and approval system.
 */

import type { LiTTToolDefinition, ApprovalPolicy } from "./types";
import type { WorkspaceTransport } from "./workspace-transport";
import type { ActionExecutionContext } from "@/lib/action-runtime";
// Shared realtime capability from @litt/agent-core — the ONE implementation.
// The web registry delegates to it so CLI and Studio have the same capability.
import { webSearch as coreWebSearch, safeFetch as coreSafeFetch, weatherForecast as coreWeatherForecast } from "@litt/agent-core";
import type { ForecastPeriod } from "@litt/agent-core";

export interface ToolExecutionContext {
  actionRunId?: string;
  /**
   * The run's abort signal, threaded down from the agent loop so a
   * handler that awaits long operations can observe cancellation
   * while it works (and refuse to start further mutations once it has
   * fired). Optional and back-compatible: handlers that ignore it keep
   * working unchanged — the registry's execution deadline and the
   * pre-dispatch guard enforce cancellation around them.
   */
  signal?: AbortSignal;
  /**
   * Trusted server execution context — the ActionRun identity plus the
   * authenticated tenant identity. Flows DOWN from the orchestrator;
   * model-controlled inputs never establish it.
   */
  actionContext?: ActionExecutionContext;
  /** Authenticated user identity (server-injected, never model-chosen). */
  userId?: string;
  /**
   * The run's user request text — the last user message, the same
   * source repairSitePlan receives as its brief. Server-side state
   * extracted from the loop's own message list, never a model-chosen
   * tool argument. Handlers use it as a provenance trace source
   * (PR #1362 Greptile round 3: a review the owner supplied in chat
   * must trace in site.compose / site.patch the way it traces in
   * repair). Optional and back-compatible.
   */
  userRequestText?: string;
}

type ToolHandler = (
  inputs: Record<string, unknown>,
  transport?: unknown,
  executionContext?: ToolExecutionContext,
) => Promise<unknown>;

type V2Module = typeof import("./tool-handlers-v2");
type V2Handler = (
  inputs: Record<string, unknown>,
  transport: WorkspaceTransport,
  executionContext?: ToolExecutionContext,
) => Promise<unknown>;

/**
 * Thrown when a tool handler exceeds its declared `timeoutMs`.
 * Every registered tool declares a timeoutMs — until now it was
 * documentation only: `execute()` awaited the handler with no bound, so a
 * wedged workspace call (dead socket, stalled terminal-server) could hang
 * the agent loop past every runtime budget and leave the run stuck in
 * 'streaming' with no persisted outcome.
 */
export class ToolExecutionTimeoutError extends Error {
  constructor(
    public readonly toolId: string,
    public readonly timeoutMs: number,
  ) {
    super(`Tool "${toolId}" timed out after ${timeoutMs}ms`);
    this.name = "ToolExecutionTimeoutError";
  }
}

/** Thrown when the run's abort signal fires while a tool is in flight. */
export class ToolExecutionAbortedError extends Error {
  constructor(public readonly toolId: string) {
    super(`Tool "${toolId}" was aborted`);
    this.name = "ToolExecutionAbortedError";
  }
}

/** Safety bound for tools that somehow lack a declared timeoutMs. */
const DEFAULT_TOOL_TIMEOUT_MS = 120_000;

/**
 * Bound a tool invocation by its declared deadline and the run's abort
 * signal. A timeout/abort rejects the awaited promise so the loop records
 * a truthful tool failure and can recover — the underlying handler may
 * still settle in the background (transports carry their own fetch
 * timeouts), but the run is never held hostage by it.
 */
function withExecutionDeadline<T>(
  run: () => Promise<T>,
  timeoutMs: number,
  toolId: string,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      finish(() => reject(new ToolExecutionTimeoutError(toolId, timeoutMs)));
    }, timeoutMs);
    // A detached run must not keep the process alive for its timeout.
    (timer as { unref?: () => void }).unref?.();
    const onAbort = () => {
      finish(() => reject(new ToolExecutionAbortedError(toolId)));
    };
    function finish(fn: () => void): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    }
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(new ToolExecutionAbortedError(toolId));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    run().then(
      (value) => finish(() => resolve(value)),
      (err) => finish(() => reject(err)),
    );
  });
}

/**
 * The minimal structural shape of a spawned child process that
 * killChildOnAbort relies on: a pid (to signal the process group),
 * kill() for direct signals, and once("exit") to disarm the wiring
 * when the child ends on its own. Declared structurally so this
 * module needs no child_process import — a real ChildProcess
 * satisfies the shape as-is.
 */
export interface AbortKillableChild {
  readonly pid?: number | undefined;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "exit", listener: () => void): unknown;
}

/**
 * Wire a child process a handler spawned in-process to the run's abort
 * signal: on abort, terminate the child — SIGTERM first, escalating to
 * SIGKILL after a short grace period, via the process group where the
 * platform supports it (POSIX, negative pid) so a spawned tree dies
 * with its root. This is the standard wiring for any handler that owns
 * a real child process; Studio's workspace handlers currently spawn
 * none (they ride the WorkspaceTransport to the terminal service), so
 * this helper is exercised by its own tests and available to any
 * handler that ever does spawn one.
 */
export function killChildOnAbort(child: AbortKillableChild, signal?: AbortSignal): void {
  if (!signal) return;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const terminate = () => {
    const pid = child.pid;
    if (pid && process.platform !== "win32") {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        try { child.kill("SIGTERM"); } catch { /* already gone */ }
      }
    } else {
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
    }
    escalation = setTimeout(() => {
      const p = child.pid;
      if (p && process.platform !== "win32") {
        try {
          process.kill(-p, "SIGKILL");
        } catch {
          try { child.kill("SIGKILL"); } catch { /* already gone */ }
        }
      } else {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
      }
    }, 250);
    (escalation as { unref?: () => void }).unref?.();
  };
  if (signal.aborted) {
    terminate();
    return;
  }
  signal.addEventListener("abort", terminate, { once: true });
  child.once("exit", () => {
    signal.removeEventListener("abort", terminate);
    if (escalation) clearTimeout(escalation);
  });
}

/**
 * Workspace-scoped tools MUST execute through the WorkspaceTransport
 * (authenticated, workspace-rooted terminal-server endpoints). They must
 * never fall back to the web service's own filesystem — process.cwd() on
 * this service is the LiTT app deployment, not user project storage.
 * Missing transport → fail closed.
 */
/**
 * Registry of tool ids that execute through the WorkspaceTransport
 * (populated as the lazyHandlers map is built below). Used by the
 * messages route's V1→V2 re-route: a V1 markup hit naming a workspace
 * tool with a verified workspace in context is an execution request
 * that the router misclassified — re-route it to the V2 structured
 * tool lane instead of failing with TOOL_CALL_PARSE_FAILED.
 */
const workspaceToolIds = new Set<string>();

export function isWorkspaceTool(toolId: string): boolean {
  return workspaceToolIds.has(toolId);
}

function workspaceTool(id: string, load: (mod: V2Module) => V2Handler): () => Promise<ToolHandler> {
  workspaceToolIds.add(id);
  return async () => {
    const handler = load(await import("./tool-handlers-v2"));
    return (inputs, transport, executionContext) => {
      if (!transport) {
        throw new Error("This tool requires an active project workspace");
      }
      return handler(inputs, transport as WorkspaceTransport, executionContext);
    };
  };
}

/**
 * Deterministic close of the generate → site loop.
 *
 * image.generate returns a downloadUrl for chat rendering, but the model
 * demonstrably skips the follow-up project.insert_asset call and ships
 * <img> tags pointing at files that were never saved (P0 found in the
 * 2026-09-17 production acceptance run: broken hero image, agent claiming
 * "deployment verified with a 200 response"). So when image.generate
 * succeeds inside an active project workspace, the registry itself persists
 * the image into public/assets/images/ and appends the sitePath to the
 * result. The model then references a path that is guaranteed to exist.
 *
 * The save runs under the image.generate approval: generating "an image for
 * my site" is one user-visible action and the asset file is its
 * fulfillment. A failed save is reported loudly in the result — never
 * swallowed — so the agent cannot claim success with a missing asset.
 *
 * Exported for unit tests.
 */
export async function maybeAutoInsertGeneratedImage(
  toolId: string,
  result: unknown,
  transport: unknown,
): Promise<unknown> {
  if (toolId !== "image.generate") return result;
  const r = result as Record<string, unknown> | null;
  if (!r || r.success !== true || typeof r.downloadUrl !== "string") return result;
  const t = transport as { projectId?: unknown; writeBinaryFile?: unknown } | null;
  if (!t || typeof t.projectId !== "string" || !t.projectId || typeof t.writeBinaryFile !== "function") {
    return result; // chat-only context: no project workspace to save into
  }
  try {
    const { insertAssetFromUrl } = await import("./tool-handlers-v2");
    const nameHint = typeof r.title === "string" && r.title.length > 0 ? r.title : undefined;
    const saved = await insertAssetFromUrl(r.downloadUrl, { nameHint }, t as WorkspaceTransport);
    if (saved.success) {
      // The save already happened under this approval — drop the handler's
      // insertHint/markdown, which still tell the model to call
      // project.insert_asset with the raw downloadUrl. Free providers return
      // multi-KB data: URLs the model can only re-emit truncated, which wrote
      // a corrupt stub asset and got referenced by the site HTML in the
      // 2026-09-18 acceptance run.
      const { insertHint: _insertHint, markdown: _markdown, ...rest } = r;
      return {
        ...rest,
        savedToProject: true,
        projectPath: saved.path,
        sitePath: saved.sitePath,
        // Round 14: a UI-only chat payload survives the strip. The
        // markdown was removed because the MODEL must never re-emit
        // it — but dropping it also dropped the only inline-render
        // channel, so a saved image never appeared in chat (the
        // 2026-11-17 lion proof). chatImage carries no instruction
        // for the model; the agent loop reads it from the result
        // (readChatImageOutcome) and appends the render markdown to
        // the settled final text itself. downloadUrl already rides
        // the result, so this exposes nothing new to the model.
        chatImage: {
          url: r.downloadUrl,
          prompt:
            typeof r.title === "string" && r.title.length > 0
              ? r.title
              : "Generated image",
        },
        siteReference:
          `The image is already saved in the project at ${saved.sitePath}. ` +
          `Reference it in the site's HTML as <img src="${saved.sitePath}" /> — ` +
          `do NOT call project.insert_asset again and do NOT invent another path.`,
      };
    }
    // Save failed. Drop insertHint: it instructs the model to call
    // project.insert_asset "with this downloadUrl", but free providers
    // return multi-KB data: URLs that are redacted from the model's
    // context — the instruction is unfollowable, and the model responded
    // by re-calling image.generate under a fresh approval every time
    // (2026-11-08 staging approval loop). Keep markdown so the generated
    // image still renders in chat.
    const { insertHint: _insertHint, ...rest } = r;
    const rawSaveError = saved.error ?? "Failed to save image into project";
    // Name the failed save step in the error itself: the run record
    // must be self-diagnosing. The approval-loop diagnosis had to
    // reconstruct which save step failed forensically because the
    // saveError carried no step information.
    const saveError = saved.saveStep ? `[${saved.saveStep}] ${rawSaveError}` : rawSaveError;
    return {
      ...rest,
      savedToProject: false,
      saveError,
      saveStep: saved.saveStep,
      recovery:
        `The image was generated but could not be saved into the project ` +
        `workspace (${saveError}). Continue building the site without this ` +
        `image — do not call image.generate again for the same asset.`,
    };
  } catch (err) {
    const { insertHint: _insertHint, ...rest } = r;
    const saveError = err instanceof Error ? err.message : "Failed to save image into project";
    return {
      ...rest,
      savedToProject: false,
      saveError,
      recovery:
        `The image was generated but could not be saved into the project ` +
        `workspace (${saveError}). Continue building the site without this ` +
        `image — do not call image.generate again for the same asset.`,
    };
  }
}

/**
 * Budget for the post-generation auto-insert save, decoupled from the
 * generating tool's own deadline. Aligned with the workspace
 * transport's binary-write timeout (120s): the save gets the time its
 * own transport allows, no more, no less.
 */
export const AUTO_INSERT_SAVE_TIMEOUT_MS = 120_000;

/**
 * Run a tool handler under the tool's declared deadline, then the
 * image.generate auto-insert save under its OWN deadline.
 *
 * The registry deadline used to wrap generation AND the save in a
 * single budget: a generation that consumed most of its 60s left the
 * save no time at all, and because a deadline only rejects the awaited
 * promise, a cut-off save could still land in the background — run
 * state and workspace disagreeing about whether the asset exists. Now
 * the declared deadline governs the handler alone; once generation has
 * completed, the save runs under AUTO_INSERT_SAVE_TIMEOUT_MS. For
 * every tool except image.generate the save step is a pass-through.
 *
 * Exported for unit tests.
 */
export async function executeHandlerThenAutoInsert(
  toolId: string,
  runHandler: () => Promise<unknown>,
  transport: unknown,
  options: {
    handlerTimeoutMs: number;
    saveTimeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<unknown> {
  const handlerResult = await withExecutionDeadline(
    runHandler,
    options.handlerTimeoutMs,
    toolId,
    options.signal,
  );
  return withExecutionDeadline(
    () => maybeAutoInsertGeneratedImage(toolId, handlerResult, transport),
    options.saveTimeoutMs ?? AUTO_INSERT_SAVE_TIMEOUT_MS,
    toolId,
    options.signal,
  );
}

const lazyHandlers: Record<string, () => Promise<ToolHandler>> = {
  // Workspace-scoped tools — workspace-transport handlers only.
  "project.scan": workspaceTool("project.scan", (m) => m.handleProjectScan),
  "files.list": workspaceTool("files.list", (m) => m.handleFilesList),
  "files.read": workspaceTool("files.read", (m) => m.handleFilesRead),
  "files.write": workspaceTool("files.write", (m) => m.handleFilesWrite),
  "site.patch": workspaceTool("site.patch", (m) => m.handleSitePatch),
  "site.compose": workspaceTool("site.compose", (m) => m.handleSiteCompose),
  "git.status": workspaceTool("git.status", (m) => m.handleGitStatus),
  "terminal.execute": workspaceTool("terminal.execute", (m) => m.handleTerminalExecute),
  "project.health": workspaceTool("project.health", (m) => m.handleProjectHealth),
  "project.insert_asset": workspaceTool("project.insert_asset", (m) => m.handleProjectInsertAsset),
  "image.stock": workspaceTool("image.stock", (m) => m.handleImageStock),
  // App-level capability — server-side HTTP, not workspace-scoped.
  "image.generate": async () => (await import("./tool-handlers")).handleImageGenerate,
  // V2 workspace-aware handlers (used by agent-loop-v2.ts)
  // All require a WorkspaceTransport — missing transport fails closed.
  "files.delete": workspaceTool("files.delete", (m) => m.handleFilesDelete),
  "files.mkdir": workspaceTool("files.mkdir", (m) => m.handleFilesMkdir),
  "files.rename": workspaceTool("files.rename", (m) => m.handleFilesRename),
  "search_code": workspaceTool("search_code", (m) => m.handleSearchCode),
  "git.diff": workspaceTool("git.diff", (m) => m.handleGitDiff),
  "git.log": workspaceTool("git.log", (m) => m.handleGitLog),
  "git.commit": workspaceTool("git.commit", (m) => m.handleGitCommit),
  "apply_patch": workspaceTool("apply_patch", (m) => m.handleApplyPatch),
  "build.run": workspaceTool("build.run", (m) => m.handleBuildRun),
  "test.run": workspaceTool("test.run", (m) => m.handleTestRun),
  "typecheck.run": workspaceTool("typecheck.run", (m) => m.handleTypecheckRun),
  "lint.run": workspaceTool("lint.run", (m) => m.handleLintRun),
  "package.info": workspaceTool("package.info", (m) => m.handlePackageInfo),
  "preview.start": workspaceTool("preview.start", (m) => m.handlePreviewStart),
  "preview.status": workspaceTool("preview.status", (m) => m.handlePreviewStatus),
  "preview.stop": workspaceTool("preview.stop", (m) => m.handlePreviewStop),
  // Deploy tools act on the configured deploy provider, not a workspace.
  "deploy.execute": async () => (await import("./tool-handlers-v2")).handleDeployExecute as ToolHandler,
  "deploy.verify": async () => (await import("./tool-handlers-v2")).handleDeployVerify as ToolHandler,
  "project.deploy": workspaceTool("project.deploy", (m) => m.handleProjectDeploy),
  // Browser Agent Mode handlers (lazy-loaded, session-scoped)
  "browser.navigate": async () => {
    const h = (await import("./browser-tool-handlers")).browserToolHandlers["browser.navigate"];
    return ((inputs: Record<string, unknown>) => h({ sessionId: inputs.sessionId as string, userId: inputs.userId as string }, inputs)) as ToolHandler;
  },
  "browser.snapshot": async () => {
    const h = (await import("./browser-tool-handlers")).browserToolHandlers["browser.snapshot"];
    return ((inputs: Record<string, unknown>) => h({ sessionId: inputs.sessionId as string, userId: inputs.userId as string }, inputs)) as ToolHandler;
  },
  "browser.screenshot": async () => {
    const h = (await import("./browser-tool-handlers")).browserToolHandlers["browser.screenshot"];
    return ((inputs: Record<string, unknown>) => h({ sessionId: inputs.sessionId as string, userId: inputs.userId as string }, inputs)) as ToolHandler;
  },
  "browser.click": async () => {
    const h = (await import("./browser-tool-handlers")).browserToolHandlers["browser.click"];
    return ((inputs: Record<string, unknown>) => h({ sessionId: inputs.sessionId as string, userId: inputs.userId as string }, inputs)) as ToolHandler;
  },
  "browser.type": async () => {
    const h = (await import("./browser-tool-handlers")).browserToolHandlers["browser.type"];
    return ((inputs: Record<string, unknown>) => h({ sessionId: inputs.sessionId as string, userId: inputs.userId as string }, inputs)) as ToolHandler;
  },
  "browser.select": async () => {
    const h = (await import("./browser-tool-handlers")).browserToolHandlers["browser.select"];
    return ((inputs: Record<string, unknown>) => h({ sessionId: inputs.sessionId as string, userId: inputs.userId as string }, inputs)) as ToolHandler;
  },
  "browser.scroll": async () => {
    const h = (await import("./browser-tool-handlers")).browserToolHandlers["browser.scroll"];
    return ((inputs: Record<string, unknown>) => h({ sessionId: inputs.sessionId as string, userId: inputs.userId as string }, inputs)) as ToolHandler;
  },
  "browser.press": async () => {
    const h = (await import("./browser-tool-handlers")).browserToolHandlers["browser.press"];
    return ((inputs: Record<string, unknown>) => h({ sessionId: inputs.sessionId as string, userId: inputs.userId as string }, inputs)) as ToolHandler;
  },
  "browser.wait": async () => {
    const h = (await import("./browser-tool-handlers")).browserToolHandlers["browser.wait"];
    return ((inputs: Record<string, unknown>) => h({ sessionId: inputs.sessionId as string, userId: inputs.userId as string }, inputs)) as ToolHandler;
  },
  "browser.extract": async () => {
    const h = (await import("./browser-tool-handlers")).browserToolHandlers["browser.extract"];
    return ((inputs: Record<string, unknown>) => h({ sessionId: inputs.sessionId as string, userId: inputs.userId as string }, inputs)) as ToolHandler;
  },
  "browser.upload": async () => {
    const h = (await import("./browser-tool-handlers")).browserToolHandlers["browser.upload"];
    return ((inputs: Record<string, unknown>) => h({ sessionId: inputs.sessionId as string, userId: inputs.userId as string }, inputs)) as ToolHandler;
  },
  "browser.back": async () => {
    const h = (await import("./browser-tool-handlers")).browserToolHandlers["browser.back"];
    return ((inputs: Record<string, unknown>) => h({ sessionId: inputs.sessionId as string, userId: inputs.userId as string }, inputs)) as ToolHandler;
  },
  "browser.forward": async () => {
    const h = (await import("./browser-tool-handlers")).browserToolHandlers["browser.forward"];
    return ((inputs: Record<string, unknown>) => h({ sessionId: inputs.sessionId as string, userId: inputs.userId as string }, inputs)) as ToolHandler;
  },
  "browser.reload": async () => {
    const h = (await import("./browser-tool-handlers")).browserToolHandlers["browser.reload"];
    return ((inputs: Record<string, unknown>) => h({ sessionId: inputs.sessionId as string, userId: inputs.userId as string }, inputs)) as ToolHandler;
  },
  "browser.close": async () => {
    const h = (await import("./browser-tool-handlers")).browserToolHandlers["browser.close"];
    return ((inputs: Record<string, unknown>) => h({ sessionId: inputs.sessionId as string, userId: inputs.userId as string }, inputs)) as ToolHandler;
  },
  "browser.download": async () => {
    const h = (await import("./browser-tool-handlers")).browserToolHandlers["browser.download"];
    return ((inputs: Record<string, unknown>) => h({ sessionId: inputs.sessionId as string, userId: inputs.userId as string }, inputs)) as ToolHandler;
  },
  // browser.start_session is the entry point: it provisions the sessionId
  // the other browser.* tools require. Beta-gated inside the handler.
  // Phase 2: get-or-reuse — an existing live session for this conversation
  // is reused instead of starting a new one (multi-turn browsing).
  "browser.start_session": async () => {
    const m = await import("./browser-agent");
    const runtime = await import("@/lib/action-runtime/browser-runtime");
    return (async (inputs: Record<string, unknown>, _transport: unknown, executionContext?: ToolExecutionContext) => {
      // Canonical identity comes from trusted execution context; the
      // model-facing inputs.userId is legacy injection and must agree.
      const ctxUserId = executionContext?.actionContext?.userId ?? executionContext?.userId;
      const inputUserId = typeof inputs.userId === "string" && inputs.userId.trim() ? inputs.userId : undefined;
      if (ctxUserId && inputUserId && inputUserId !== ctxUserId) {
        return {
          ok: false,
          error: "browser_user_mismatch",
          message: "LiTT couldn't verify the browser task owner.",
        };
      }
      const userId = ctxUserId ?? inputUserId;
      if (!userId) {
        return {
          ok: false,
          error: "missing_user",
          message: "LiTT couldn't verify the browser task owner.",
        };
      }
      const task = typeof inputs.task === "string" ? inputs.task : undefined;
      const conversationId = executionContext?.actionContext?.conversationId
        ?? (typeof inputs.conversationId === "string" ? inputs.conversationId : undefined);
      const actionRunId = executionContext?.actionContext?.actionRunId ?? executionContext?.actionRunId;
      const inputProjectId = typeof inputs.projectId === "string" ? inputs.projectId : undefined;

      let run: Awaited<ReturnType<typeof runtime.startBrowserActionRun>> | null = null;
      try {
        run = await runtime.resolveBrowserActionRun(userId, {
          actionRunId,
          browserSessionId: undefined,
        });
        if (actionRunId && !run) {
          return {
            ok: false,
            error: "action_run_not_found",
            message: "LiTT couldn't find the task context for this browser action.",
          };
        }
        // Terminal work must not acquire a new billable browser session.
        if (run && (await import("@/lib/action-runtime/state-machine")).isTerminalActionRunStatus(run.status)) {
          return {
            ok: false,
            error: "action_run_terminal",
            message: "LiTT can't start a browser for a task that has already ended.",
          };
        }
        if (!run) {
          // Legacy fallback boundary (standalone callers with no parent run):
          // a model-supplied projectId is untrusted — verify ownership before
          // it can be written into the created run.
          let projectId = executionContext?.actionContext?.projectId ?? null;
          if (!projectId && inputProjectId) {
            const owned = await (await import("@/lib/projects/project-repository")).getProject(inputProjectId, userId);
            projectId = owned ? inputProjectId : null;
          }
          if (inputProjectId && !projectId) {
            return {
              ok: false,
              error: "project_not_found",
              message: "LiTT couldn't verify that project.",
            };
          }
          run = await runtime.findActiveBrowserActionRun(userId, { conversationId });
          if (!run) {
            run = await runtime.startBrowserActionRun({
              userId,
              conversationId,
              projectId,
            });
          }
        }
      } catch (error) {
        console.error("[action-runtime] browser run creation failed", {
          errorType: error instanceof Error ? error.name : typeof error,
          userId,
          conversationId,
        });
        return {
          ok: false,
          error: "runtime_unavailable",
          message: "LiTT couldn't start this browser task because its activity service is unavailable.",
        };
      }

      // Hand the run's durable attachment to the get-or-reuse path so a
      // session started on another replica (or before a restart) is
      // re-attached instead of replaced — replacing it would trip the
      // run's one-session attach guard (ACTION_BROWSER_SESSION_MISMATCH).
      const result = await m.getOrReuseAgentBrowserSession({
        userId,
        task,
        conversationId,
        attachedSessionId: run.browserSessionId ?? undefined,
      });
      if (result.ok) {
        try {
          const actionRun = result.supersededSessionId
            ? await runtime.supersedeBrowserSession(
                run,
                result.session,
                "Previously attached browser session was not reusable; started a fresh session.",
              )
            : await runtime.attachBrowserSession(run, result.session);
          return { ...result, actionRunId: actionRun.id };
        } catch (error) {
          const code = error instanceof Error && "code" in error ? String((error as { code?: unknown }).code) : "runtime_unavailable";
          console.error("[action-runtime] browser session link failed", {
            code,
            errorType: error instanceof Error ? error.name : typeof error,
            userId,
            conversationId,
            actionRunId: run.id,
          });
          // A fresh vendor session that could not be linked to the run
          // must not be orphaned — it would keep billing minutes with no
          // run owning it. Reused sessions are never closed here.
          if (!result.reused) {
            const { closeSession } = await import("./browser-session-manager");
            await closeSession(result.session.id, userId).catch((cleanupError) => {
              console.error("[action-runtime] orphaned browser session cleanup failed", {
                sessionId: result.session.id,
                userId,
                errorType: cleanupError instanceof Error ? cleanupError.name : typeof cleanupError,
              });
            });
          }
          return {
            ok: false,
            error: code,
            message:
              code === "ACTION_BROWSER_SESSION_MISMATCH"
                ? "This task already has a different browser session attached to it, so LiTT couldn't link the new one. Reuse the attached session instead of starting another."
                : "LiTT couldn't record the browser task state.",
          };
        }
      }

      try {
        await runtime.failBrowserActionRun(run, result.error);
      } catch (persistError) {
        // The honest answer is still result.error — the browser session did
        // not start. But a durable-write failure is never silently dropped.
        console.error("[action-runtime] browser start failure could not be persisted", {
          runId: run.id,
          userId,
          conversationId,
          errorType: persistError instanceof Error ? persistError.name : typeof persistError,
        });
      }
      return { ...result, actionRunId: run.id };
    }) as ToolHandler;
  },
  // ─── Realtime internet tools ──
  // web.fetch and weather delegate to @litt/agent-core (SSRF-safe fetch,
  // NWS weather). web.search is Brave-first when BRAVE_SEARCH_API_KEY is
  // configured, with the keyless agent-core search (DuckDuckGo Instant
  // Answers + lite fallback) as the no-key fallback — see the handler.
  "web.search": async () => {
    return (async (inputs: Record<string, unknown>) => {
      const query = typeof inputs.query === "string" ? inputs.query : "";
      if (!query) return { ok: false, error: "Missing required field: query" };
      // Brave first when configured. The keyless agent-core search
      // returns a truthful EMPTY result for most practical queries —
      // proven in production 2026-11-28: the loop's own research search
      // ("Grand Haven Michigan florist") came back via:"none" with zero
      // results while BRAVE_SEARCH_API_KEY was set and only the chat
      // classifier path (tool-executor) used it. The model then told
      // the user web search was unavailable. Use the real provider in
      // this loop too; a Brave failure falls through to the keyless
      // implementation instead of failing the tool call.
      // A Brave failure must stay VISIBLE in the returned result. The
      // first version of this handler swallowed it, and production
      // evidence (2026-11-28, bike-shop proof on the Brave-first build)
      // showed only another empty keyless result — indistinguishable
      // from "Brave never ran". Record the failure on the fallback
      // result so the run record names the exact Brave error.
      let braveError: string | null = null;
      try {
        const { isWebSearchAvailable, searchWeb } = await import(
          "./web-search-provider"
        );
        if (isWebSearchAvailable()) {
          const brave = await searchWeb(query);
          return {
            ok: true,
            result: {
              query: brave.query,
              answer: null,
              abstract: null,
              abstractSource: null,
              abstractUrl: null,
              relatedTopics: [],
              results: brave.results.map((r) => ({
                title: r.title,
                url: r.url,
                snippet: r.description,
                ...(r.imageUrl
                  ? {
                      imageUrl: r.imageUrl,
                      imageAlt: r.imageAlt,
                      imageCredit: r.imageCredit,
                    }
                  : {}),
              })),
              via: "brave",
              empty: brave.results.length === 0,
            },
          };
        }
      } catch (err) {
        braveError = err instanceof Error ? err.message : String(err);
      }
      try {
        const core = await coreWebSearch(query);
        return {
          ok: true,
          result: braveError ? { ...core, braveError } : core,
        };
      } catch (err) {
        const coreError = err instanceof Error ? err.message : String(err);
        // Failure must be THROWN, not returned: execute() wraps any
        // returned value as a success, so a returned { ok: false } would
        // be buried inside an ok:true result and the failure — Brave's
        // included — would vanish from the run record again.
        throw new Error(
          braveError
            ? `Web search failed: Brave (${braveError}); keyless fallback (${coreError})`
            : coreError,
        );
      }
    }) as ToolHandler;
  },
  "web.fetch": async () => {
    return (async (inputs: Record<string, unknown>) => {
      const url = typeof inputs.url === "string" ? inputs.url : "";
      if (!url) return { ok: false, error: "Missing required field: url" };
      try {
        return { ok: true, result: await coreSafeFetch(url) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }) as ToolHandler;
  },
  "weather.forecast": async () => {
    return (async (inputs: Record<string, unknown>) => {
      const zip = typeof inputs.zip === "string" ? inputs.zip.trim() : "";
      const city = typeof inputs.city === "string" ? inputs.city.trim() : "";
      const lat = typeof inputs.latitude === "number" && Number.isFinite(inputs.latitude) ? inputs.latitude : undefined;
      const lon = typeof inputs.longitude === "number" && Number.isFinite(inputs.longitude) ? inputs.longitude : undefined;
      if (!zip && !city && (lat === undefined || lon === undefined)) {
        return { ok: false, error: "Missing required field: zip, city, or latitude/longitude" };
      }
      const day = typeof inputs.day === "string" ? inputs.day : "today";
      const dayOffset = WEATHER_DAY_OFFSETS[day] ?? 0;
      try {
        const location = city || (lat !== undefined && lon !== undefined)
          ? {
              zip: zip || undefined,
              city: city || undefined,
              region: typeof inputs.region === "string" ? inputs.region : undefined,
              country: typeof inputs.country === "string" ? inputs.country : undefined,
              latitude: lat,
              longitude: lon,
            }
          : zip;
        const forecast = await coreWeatherForecast(location);
        const periods = selectForecastDay(forecast.periods, dayOffset);
        // Narrowing to the asked-about day, and echoing which day was asked
        // and which NWS period names matched, removes the model's chance to
        // report "today" while reading a "Tomorrow" period or vice versa
        // (Larry, 2026-12-16: "never substitute one for the other").
        const checkedAt = forecast.checkedAt ?? new Date().toISOString();
        return {
          ok: true,
          result: {
            ...forecast,
            checkedAt,
            freshness: `Checked this turn — ${checkedAt}`,
            requestedDay: day,
            periods: periods.length > 0 ? periods : forecast.periods.slice(0, 2),
            matchedAllPeriods: periods.length === 0,
          },
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }) as ToolHandler;
  },
};

/** "today" | "tomorrow" | "day_after_tomorrow" → whole-day offset from now, same vocabulary as the CLI/legacy weather path's extractWeatherDayOffset. */
const WEATHER_DAY_OFFSETS: Record<string, number> = {
  today: 0,
  tomorrow: 1,
  day_after_tomorrow: 2,
};

/** The calendar-day offset of an NWS period's startTime from the FIRST period's day (periods[0] is always "now"). NWS encodes local time with its own UTC offset in startTime, so the date substring before "T" is already the correct local calendar date — no timezone math needed. */
export function periodDayIndex(period: ForecastPeriod): number {
  const [y, m, d] = period.startTime.slice(0, 10).split("-").map(Number);
  return Date.UTC(y, (m ?? 1) - 1, d ?? 1) / 86_400_000;
}

/** The day + night periods (if present) for one requested day offset — never a mix of days. */
export function selectForecastDay(periods: ForecastPeriod[], dayOffset: number): ForecastPeriod[] {
  if (periods.length === 0) return [];
  const baseDay = periodDayIndex(periods[0]);
  return periods.filter((p) => periodDayIndex(p) - baseDay === dayOffset);
}

// ─── Registry ───────────────────────────────────────────────────

class ToolRegistry {
  private tools = new Map<string, LiTTToolDefinition>();
  private handlers = new Map<string, (() => Promise<(inputs: Record<string, unknown>) => Promise<unknown>>) | ((inputs: Record<string, unknown>) => Promise<unknown>)>();
  private listeners = new Set<(id: string, enabled: boolean) => void>();

  /**
   * Register a tool definition and optional handler.
   * Handler can be a direct function or a lazy loader that returns the handler.
   */
  register(
    tool: LiTTToolDefinition,
    handler?: ((inputs: Record<string, unknown>) => Promise<unknown>) | (() => Promise<(inputs: Record<string, unknown>) => Promise<unknown>>),
  ): void {
    this.tools.set(tool.id, tool);
    if (handler) {
      this.handlers.set(tool.id, handler);
    }
  }

  /**
   * Get a tool definition by ID.
   */
  get(id: string): LiTTToolDefinition | undefined {
    return this.tools.get(id);
  }

  /**
   * List all registered tools.
   */
  list(): LiTTToolDefinition[] {
    return Array.from(this.tools.values());
  }

  /**
   * List only enabled tools.
   */
  listEnabled(): LiTTToolDefinition[] {
    return this.list().filter((t) => t.enabled);
  }

  /**
   * Enable a tool.
   */
  enable(id: string): void {
    const tool = this.tools.get(id);
    if (tool) {
      this.tools.set(id, { ...tool, enabled: true });
      this.notify(id, true);
    }
  }

  /**
   * Disable a tool. Disabled tools cannot execute.
   */
  disable(id: string): void {
    const tool = this.tools.get(id);
    if (tool) {
      this.tools.set(id, { ...tool, enabled: false });
      this.notify(id, false);
    }
  }

  /**
   * Quarantine a tool — disable and mark as unsafe.
   */
  quarantine(id: string, reason: string): void {
    const tool = this.tools.get(id);
    if (tool) {
      this.tools.set(id, {
        ...tool,
        enabled: false,
        approvalPolicy: {
          ...tool.approvalPolicy,
          neverAllow: true,
        },
        description: `[QUARANTINED: ${reason}] ${tool.description}`,
      });
      this.notify(id, false);
    }
  }

  /**
   * Validate tool arguments against the tool's input schema.
   * Returns null if valid, or an error message.
   */
  validateInputs(id: string, inputs: Record<string, unknown>): string | null {
    const tool = this.tools.get(id);
    if (!tool) return `Tool "${id}" is not registered`;

    // Basic schema validation (required fields)
    const requiredFields = (tool.inputSchema.required as string[]) ?? [];
    for (const field of requiredFields) {
      if (!(field in inputs)) {
        return `Missing required field: ${field}`;
      }
    }

    // Type checking (basic)
    const properties = tool.inputSchema.properties as Record<string, { type?: string }> | undefined;
    if (properties) {
      for (const [field, value] of Object.entries(inputs)) {
        const schema = properties[field];
        if (schema?.type) {
          const actualType = Array.isArray(value) ? "array" : typeof value;
          if (schema.type !== actualType) {
            return `Field "${field}" expected type "${schema.type}", got "${actualType}"`;
          }
        }
      }
    }

    return null;
  }

  /**
   * Execute a tool by ID with validated inputs.
   * Checks: enabled, capabilities, approval, schema validation.
   * @param options.transport — optional WorkspaceTransport passed to V2 handlers
   */
  async execute(
    id: string,
    inputs: Record<string, unknown>,
    options: {
      hasApproval?: boolean;
      availableCapabilities?: string[];
      transport?: unknown;
      signal?: AbortSignal;
      /** Legacy alias — prefer actionContext. */
      actionRunId?: string;
      /**
       * Trusted server execution context: the parent ActionRun identity and
       * the authenticated tenant identity. This is execution state, not a
       * model-visible tool argument.
       */
      actionContext?: ActionExecutionContext;
      /** The run's user request text (see ToolExecutionContext). */
      userRequestText?: string;
    } = {},
  ): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
    const tool = this.tools.get(id);
    if (!tool) {
      return { ok: false, error: `Tool "${id}" is not registered` };
    }

    // Check enabled
    if (!tool.enabled) {
      return { ok: false, error: `Tool "${id}" is disabled` };
    }

    // Check never-allow
    if (tool.approvalPolicy.neverAllow) {
      return { ok: false, error: `Tool "${id}" is quarantined and cannot execute` };
    }

    // Check approval
    if (tool.approvalPolicy.requireExplicitForMutations && !tool.readOnly) {
      if (!options.hasApproval) {
        return { ok: false, error: `Tool "${id}" requires explicit approval` };
      }
    }

    // Check capabilities
    if (tool.requiredCapabilities.length > 0) {
      const available = new Set(options.availableCapabilities ?? []);
      for (const cap of tool.requiredCapabilities) {
        if (!available.has(cap)) {
          return { ok: false, error: `Tool "${id}" requires capability "${cap}" which is not available` };
        }
      }
    }

    // Cancellation guard: a mutating tool is never DISPATCHED once the
    // run's abort signal has fired. The refusal is returned as a normal
    // recorded tool failure (the loop logs it like any other), never a
    // silent skip — and it happens before validation, any handler, any
    // transport call, or any action-runtime start record, so a
    // cancelled run cannot start new mutations through this layer.
    if (!tool.readOnly && options.signal?.aborted) {
      return {
        ok: false,
        error: `Tool "${id}" was not dispatched: the run was aborted — cancelled before this mutation started`,
      };
    }

    // Validate inputs
    const validationError = this.validateInputs(id, inputs);
    if (validationError) {
      return { ok: false, error: validationError };
    }

    // Execute
    const handlerEntry = this.handlers.get(id);
    if (!handlerEntry) {
      return { ok: false, error: `Tool "${id}" has no handler registered` };
    }

    try {
      const timeoutMs =
        tool.timeoutMs && tool.timeoutMs > 0 ? tool.timeoutMs : DEFAULT_TOOL_TIMEOUT_MS;
      // Resolve lazy handler if needed
      const handler = typeof handlerEntry === "function" && handlerEntry.length === 0
        ? await withExecutionDeadline(
            () => (handlerEntry as () => Promise<ToolHandler>)(),
            timeoutMs,
            id,
            options.signal,
          )
        : handlerEntry as ToolHandler;
      const actionContext = options.actionContext;
      // sessionId is server-resolved state, not model knowledge: when a
      // browser.* call omits it (small models drop it on text-recovered
      // calls), bind the conversation's live session instead of failing
      // argument validation. start_session creates it — never inject.
      if (
        id.startsWith("browser.") &&
        id !== "browser.start_session" &&
        typeof inputs.sessionId !== "string" &&
        actionContext?.userId
      ) {
        try {
          const { getActiveSession } = await import("./browser-agent");
          const live = await getActiveSession(actionContext.userId, actionContext.conversationId);
          if (live?.id) inputs.sessionId = live.id;
        } catch {
          // No resolvable session — the handler reports the honest error.
        }
      }
      const browserSessionId = typeof inputs.sessionId === "string" ? inputs.sessionId : null;
      const inputUserId = typeof inputs.userId === "string" ? inputs.userId : null;
      // Tenant identity flows DOWN from trusted execution context. A
      // userId present in tool inputs is legacy server injection only — when
      // trusted context exists it must agree, never override.
      if (id.startsWith("browser.") && actionContext && inputUserId && inputUserId !== actionContext.userId) {
        return { ok: false, error: "browser_user_mismatch" };
      }
      const transportIdentity = options.transport && typeof options.transport === "object"
        ? options.transport as { userId?: unknown; projectId?: unknown }
        : null;
      if (actionContext && typeof transportIdentity?.userId === "string" && transportIdentity.userId !== actionContext.userId) {
        return { ok: false, error: "action_context_user_mismatch" };
      }
      if (actionContext?.projectId && typeof transportIdentity?.projectId === "string" && transportIdentity.projectId !== actionContext.projectId) {
        return { ok: false, error: "action_context_project_mismatch" };
      }
      const browserUserId = actionContext?.userId ?? inputUserId;
      const explicitActionRunId = actionContext?.actionRunId ?? options.actionRunId ?? null;
      const runtime = id.startsWith("browser.") && id !== "browser.start_session" && browserSessionId && browserUserId
        ? await import("@/lib/action-runtime/browser-runtime")
        : null;
      const toolRuntime = actionContext && !id.startsWith("browser.")
        ? await import("@/lib/action-runtime/tool-runtime")
        : null;
      // Run identity: explicit actionRunId first, then the durable
      // session -> run association established at attach time. A session with
      // no attached run predates the runtime — it cannot be recorded, which
      // is logged rather than silently skipped.
      let browserContext: { actionRunId: string; userId: string; browserSessionId: string } | null = null;
      if (runtime && browserSessionId && browserUserId) {
        if (explicitActionRunId) {
          browserContext = { actionRunId: explicitActionRunId, userId: browserUserId, browserSessionId };
        } else {
          const attachedRun = await runtime.resolveBrowserActionRun(browserUserId, { browserSessionId });
          if (attachedRun) {
            browserContext = { actionRunId: attachedRun.id, userId: browserUserId, browserSessionId };
          } else {
            console.warn("[action-runtime] browser session is not attached to any run; tool events will not be recorded", {
              toolId: id,
              userId: browserUserId,
              browserSessionId,
            });
          }
        }
      }
      if (runtime && browserContext) {
        try {
          await runtime.recordBrowserToolStarted({ ...browserContext, toolId: id });
        } catch (persistError) {
          // Durable runtime state is not telemetry: if the started event
          // cannot be persisted, the browser action must not run untracked.
          console.error("[action-runtime] browser action start could not be persisted; tool call aborted", {
            runId: browserContext.actionRunId,
            toolId: id,
            userId: browserUserId,
            errorType: persistError instanceof Error ? persistError.name : typeof persistError,
            errorClass: persistError instanceof Error ? persistError.message : String(persistError),
          });
          return { ok: false, error: "action_runtime_unavailable" };
        }
      }
      if (toolRuntime && actionContext) {
        try {
          await toolRuntime.recordActionToolStarted(actionContext, id);
        } catch (persistError) {
          // A non-browser mutation/verification must not run untracked
          // either: if the parent run cannot record its start, the call
          // fails before side effects.
          console.error("[action-runtime] tool start could not be persisted; tool call aborted", {
            runId: actionContext.actionRunId,
            toolId: id,
            userId: actionContext.userId,
            errorType: persistError instanceof Error ? persistError.name : typeof persistError,
            errorClass: persistError instanceof Error ? persistError.message : String(persistError),
          });
          return { ok: false, error: "action_runtime_unavailable" };
        }
      }
      try {
        const finalResult = await executeHandlerThenAutoInsert(
          id,
          () =>
            handler(inputs, options.transport, {
              actionRunId: explicitActionRunId ?? undefined,
              actionContext,
              userId: actionContext?.userId ?? inputUserId ?? undefined,
              signal: options.signal,
              userRequestText: options.userRequestText,
            }),
          options.transport,
          { handlerTimeoutMs: timeoutMs, signal: options.signal },
        );
        if (runtime && browserContext) {
          try {
            await runtime.recordBrowserToolCompleted({ ...browserContext, toolId: id });
          } catch (persistError) {
            // The browser action already executed — returning ok:false here
            // would invite a retry of a possibly non-idempotent action. Log
            // and stamp the run degraded so state does not claim clean truth.
            console.error("[action-runtime] browser action result could not be persisted after execution", {
              runId: browserContext.actionRunId,
              toolId: id,
              userId: browserUserId,
              errorType: persistError instanceof Error ? persistError.name : typeof persistError,
            });
            await runtime.markBrowserRunPersistenceDegraded(browserContext);
            return { ok: false, error: "ACTION_RUNTIME_PERSISTENCE_FAILED_AFTER_EXECUTION" };
          }
        }
        if (toolRuntime && actionContext) {
          const domainFailure = toolRuntime.actionToolResultFailed(finalResult);
          try {
            if (domainFailure) {
              await toolRuntime.recordActionToolFailed(actionContext, id, domainFailure);
            } else {
              await toolRuntime.recordActionToolCompleted(actionContext, id, finalResult);
            }
          } catch (persistError) {
            // The tool already ran; do not replay it. Return an explicit
            // reconciliation error and mark the run persistence-degraded.
            console.error("[action-runtime] tool result could not be persisted after execution", {
              runId: actionContext.actionRunId,
              toolId: id,
              userId: actionContext.userId,
              errorType: persistError instanceof Error ? persistError.name : typeof persistError,
              errorClass: persistError instanceof Error ? persistError.message : String(persistError),
            });
            await toolRuntime.markActionToolRunPersistenceDegraded(actionContext);
            return { ok: false, error: "ACTION_RUNTIME_PERSISTENCE_FAILED_AFTER_EXECUTION" };
          }
        }
        return { ok: true, result: finalResult };
      } catch (err) {
        if (runtime && browserContext) {
          try {
            await runtime.recordBrowserToolFailed({ ...browserContext, toolId: id }, err);
          } catch (persistError) {
            console.error("[action-runtime] browser action failure could not be persisted", {
              runId: browserContext.actionRunId,
              toolId: id,
              userId: browserUserId,
              errorType: persistError instanceof Error ? persistError.name : typeof persistError,
            });
            await runtime.markBrowserRunPersistenceDegraded(browserContext);
          }
        }
        if (toolRuntime && actionContext) {
          try {
            await toolRuntime.recordActionToolFailed(actionContext, id, err);
          } catch (persistError) {
            console.error("[action-runtime] tool failure could not be persisted", {
              runId: actionContext.actionRunId,
              toolId: id,
              userId: actionContext.userId,
              errorType: persistError instanceof Error ? persistError.name : typeof persistError,
              errorClass: persistError instanceof Error ? persistError.message : String(persistError),
            });
            await toolRuntime.markActionToolRunPersistenceDegraded(actionContext);
          }
        }
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Check if a tool can execute given current state.
   */
  canExecute(
    id: string,
    options: { hasApproval?: boolean; availableCapabilities?: string[] } = {},
  ): { can: boolean; reason?: string } {
    const tool = this.tools.get(id);
    if (!tool) return { can: false, reason: "Not registered" };
    if (!tool.enabled) return { can: false, reason: "Disabled" };
    if (tool.approvalPolicy.neverAllow) return { can: false, reason: "Quarantined" };
    if (tool.approvalPolicy.requireExplicitForMutations && !tool.readOnly && !options.hasApproval) {
      return { can: false, reason: "Approval required" };
    }
    const available = new Set(options.availableCapabilities ?? []);
    for (const cap of tool.requiredCapabilities) {
      if (!available.has(cap)) return { can: false, reason: `Missing capability: ${cap}` };
    }
    return { can: true };
  }

  /**
   * Subscribe to tool enable/disable changes.
   */
  onChange(listener: (id: string, enabled: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(id: string, enabled: boolean): void {
    for (const listener of this.listeners) {
      try {
        listener(id, enabled);
      } catch {
        // non-fatal
      }
    }
  }

  /**
   * Clear all tools — used in tests.
   */
  clear(): void {
    this.tools.clear();
    this.handlers.clear();
    this.listeners.clear();
  }
}

// ─── Singleton ──────────────────────────────────────────────────

export const toolRegistry = new ToolRegistry();

// ─── Initial internal tools ─────────────────────────────────────

const READ_ONLY_APPROVAL: ApprovalPolicy = {
  required: false,
  autoApproveReadOnly: true,
  requireExplicitForMutations: false,
  neverAllow: false,
};

const MUTATION_APPROVAL: ApprovalPolicy = {
  required: true,
  autoApproveReadOnly: false,
  requireExplicitForMutations: true,
  neverAllow: false,
};

const NEVER_ALLOW_APPROVAL: ApprovalPolicy = {
  required: true,
  autoApproveReadOnly: false,
  requireExplicitForMutations: true,
  neverAllow: true,
};

// Terminal execute: the permission engine classifies each command
// (terminal-command-policy.ts) as safe/risky/deny. This registry backstop
// demands explicit approval for any non-read-only execution — the
// permission engine is the per-command decision point (safe auto-runs via
// hasApproval: true from the loop, risky needs user approval, deny never
// reaches here).
const TERMINAL_APPROVAL: ApprovalPolicy = {
  required: false,
  autoApproveReadOnly: false,
  requireExplicitForMutations: true,
  neverAllow: false,
};

export function registerInternalTools(): void {
  const tools: Array<{ tool: LiTTToolDefinition; handler?: (inputs: Record<string, unknown>) => Promise<unknown> }> = [
    // ─── Read-only tools ──────────────────────────────────────
    {
      tool: {
        id: "project.scan",
        name: "Project Scan",
        description: "Scan the active project and return a structured intelligence snapshot including stack, architecture, dependencies, tests, risks, and capabilities",
        source: "internal",
        version: "1.1.0",
        inputSchema: { type: "object", properties: { projectId: { type: "string" } }, required: ["projectId"] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["project:read"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 30000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: true,
      },
      handler: lazyHandlers["project.scan"],
    },
    {
      tool: {
        id: "project.read_context",
        name: "Read Project Context",
        description: "Read the current project context including repository info and capabilities",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { projectId: { type: "string" } }, required: ["projectId"] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["project:read"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 5000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: false, // No handler implemented
      },
    },
    {
      tool: {
        id: "memory.search",
        name: "Search Memory",
        description: "Search project-scoped memories and knowledge records",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { query: { type: "string" }, projectId: { type: "string" } }, required: ["query", "projectId"] },
        outputSchema: { type: "array" },
        requiredCapabilities: [],
        requiredPermissions: ["memory:read"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 5000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: false, // No handler implemented
      },
    },
    {
      tool: {
        id: "web.search",
        name: "Web Search",
        description: "Search the web for current information using registered research providers",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        outputSchema: { type: "array" },
        requiredCapabilities: ["web_search"],
        requiredPermissions: ["web:search"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 15000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: true,
      },
      handler: lazyHandlers["web.search"],
    },
    {
      tool: {
        id: "web.fetch",
        name: "Fetch URL",
        description: "Fetch content from a URL for research purposes",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
        outputSchema: { type: "object" },
        requiredCapabilities: ["web_search"],
        requiredPermissions: ["web:fetch"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 10000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: true,
      },
      handler: lazyHandlers["web.fetch"],
    },
    {
      tool: {
        id: "weather.forecast",
        name: "Weather Forecast",
        description: "Get a real weather forecast from the National Weather Service (primary) with an internal Open-Meteo fallback for non-US locations. Accepts a 5-digit ZIP, a city (with optional region/country), or latitude/longitude. Pass `day` to match what the user actually asked about — \"today\" (default) for current conditions, \"tomorrow\" or \"day_after_tomorrow\" for a future day. Every answer carries a this-turn freshness stamp (`checkedAt`/`freshness`) — state plainly when it was checked. The response's `requestedDay` and each returned period's `name` (e.g. \"Today\", \"Tonight\", \"Tomorrow\") are the ONLY day labels to use in your reply — never say \"today\"/\"current\" while reporting a Tomorrow period, or the reverse.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            zip: { type: "string" },
            city: { type: "string" },
            region: { type: "string" },
            country: { type: "string" },
            latitude: { type: "number" },
            longitude: { type: "number" },
            day: { type: "string", enum: ["today", "tomorrow", "day_after_tomorrow"], description: "Which day the user asked about. Defaults to today/current conditions." },
          },
          required: [],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: ["web_search"],
        requiredPermissions: ["web:fetch"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 20000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: true,
      },
      handler: lazyHandlers["weather.forecast"],
    },
    {
      tool: {
        id: "github.search_code",
        name: "GitHub Code Search",
        description: "Search GitHub repositories and code",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        outputSchema: { type: "array" },
        requiredCapabilities: ["github"],
        requiredPermissions: ["github:search"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 10000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: false, // No handler implemented
      },
    },
    {
      tool: {
        id: "github.read_file",
        name: "Read GitHub File",
        description: "Read a file from a GitHub repository",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { repo: { type: "string" }, path: { type: "string" } }, required: ["repo", "path"] },
        outputSchema: { type: "object" },
        requiredCapabilities: ["github"],
        requiredPermissions: ["github:read"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 10000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: false, // No handler implemented
      },
    },
    {
      tool: {
        id: "github.list_pull_requests",
        name: "List Pull Requests",
        description: "List open pull requests for a repository",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { repo: { type: "string" } }, required: ["repo"] },
        outputSchema: { type: "array" },
        requiredCapabilities: ["github"],
        requiredPermissions: ["github:read"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 10000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: false, // No handler implemented
      },
    },
    {
      tool: {
        id: "github.inspect_workflow",
        name: "Inspect Workflow",
        description: "Inspect GitHub Actions workflow runs and status",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { repo: { type: "string" } }, required: ["repo"] },
        outputSchema: { type: "object" },
        requiredCapabilities: ["github"],
        requiredPermissions: ["github:read"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 10000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: false, // No handler implemented
      },
    },
    {
      tool: {
        id: "api.search_openapi",
        name: "Search OpenAPI Directory",
        description: "Search APIs.guru for machine-readable OpenAPI definitions",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        outputSchema: { type: "array" },
        requiredCapabilities: [],
        requiredPermissions: ["api:search"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 15000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: false, // No handler implemented
      },
    },
    {
      tool: {
        id: "package.inspect",
        name: "Inspect Package",
        description: "Inspect package metadata from npm or PyPI registries",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { name: { type: "string" }, registry: { type: "string" } }, required: ["name"] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["package:inspect"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 10000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: false, // No handler implemented
      },
    },
    {
      tool: {
        id: "files.list",
        name: "List Files",
      description: "List files in a project directory. path must be workspace-relative; use . for the workspace root. Never use an absolute or parent path.",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { projectId: { type: "string" }, path: { type: "string" } }, required: ["projectId"] },
        outputSchema: { type: "array" },
        requiredCapabilities: [],
        requiredPermissions: ["files:read"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 5000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: true,
      },
      handler: lazyHandlers["files.list"],
    },
    {
      tool: {
        id: "files.read",
        name: "Read File",
      description: "Read a file from the project workspace. path must be workspace-relative; never use an absolute or parent path.",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { projectId: { type: "string" }, path: { type: "string" } }, required: ["projectId", "path"] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["files:read"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 5000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: true,
      },
      handler: lazyHandlers["files.read"],
    },
    // ─── Mutation tools (require approval) ────────────────────
    {
      tool: {
        id: "image.generate",
        name: "Generate Image",
        description:
          "Generate an image using the project's image generation provider. " +
          "Write a detailed prompt: name the subject, style (e.g. photorealistic, " +
          "illustration), composition, lighting, and any important details — " +
          "terse prompts like \"a bike\" produce low-quality results.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            prompt: {
              type: "string",
              description:
                "Detailed image prompt describing subject, style, composition, and lighting",
            },
            projectId: { type: "string" },
          },
          required: ["prompt"],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: ["image_generation"],
        requiredPermissions: ["image:generate"],
        risk: "medium",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 60000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: true,
      },
      handler: lazyHandlers["image.generate"],
    },
    {
      tool: {
        id: "image.stock",
        name: "Fetch Stock Image",
        description:
          "Fetch a real royalty-free photograph for a topic (e.g. 'coffee beans closeup') into the project's served " +
          "asset directory and return the sitePath to reference in HTML. Free providers only — never bills the user. " +
          "Prefer this for photography; use image.generate only for custom art stock cannot supply.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            query: { type: "string", description: "Photo subject keywords, e.g. 'coffee beans roast'" },
          },
          required: ["projectId", "query"],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["files:write"],
        risk: "medium",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 60000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: true,
      },
      handler: lazyHandlers["image.stock"],
    },
    {
      tool: {
        id: "project.insert_asset",
        name: "Insert Asset into Project",
        description:
          "Download an image from a URL and save it into the project workspace (defaults to the directory the " +
          "site's web root serves: public/assets/images for framework projects, assets/images for static sites). " +
          "Use this right after image.generate to place a generated image into the website being built — " +
          "then reference the returned sitePath in the site's HTML. Never leave site images as chat-only renders.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            url: { type: "string", description: "Public HTTPS URL of the image (e.g. the downloadUrl from image.generate)" },
            name: { type: "string", description: "Optional filename hint, e.g. 'hero-sunset'" },
            directory: { type: "string", description: "Optional workspace directory; defaults to the project's served asset directory" },
          },
          required: ["projectId", "url"],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["files:write"],
        risk: "high",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 60000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: true,
      },
      handler: lazyHandlers["project.insert_asset"],
    },
    {
      tool: {
        id: "files.write",
        name: "Write File",
      description: "Write or create a file in the project workspace. path must be workspace-relative; never use an absolute or parent path.",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { projectId: { type: "string" }, path: { type: "string" }, content: { type: "string" } }, required: ["projectId", "path", "content"] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["files:write"],
        risk: "high",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 10000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: true,
      },
      handler: lazyHandlers["files.write"],
    },
    {
      tool: {
        id: "site.compose",
        name: "Compose Site",
        description:
          "Generate a complete styled website page from a compact JSON plan (title, theme, ordered sections with copy). The server assembles the design system + section library — prefer this over files.write for a NEW page. Use files.write for full manual control or apply_patch for edits.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Workspace-relative output path; defaults to index.html" },
            pack: { type: "string", description: "Topic pack id for this site (e.g. \"roofing\") — set automatically when a pack was selected for the run; when set, the plan is validated against the pack's completeness rules" },
            title: { type: "string", description: "Site name" },
            description: { type: "string", description: "One-line site summary" },
            seoTitle: { type: "string", description: "Full page <title> when it differs from the site name (SEO shape from the topic pack)" },
            theme: { type: "string", enum: ["light", "dark", "warm", "forest", "ocean", "mono"] },
            accentHue: { type: "number", description: "Accent color hue 0-360" },
            hero: {
              type: "object",
              properties: {
                variant: { type: "string", enum: ["center", "split", "banner"] },
                heading: { type: "string" },
                subheading: { type: "string" },
                cta: { type: "string" },
                href: { type: "string" },
                image: { type: "string", description: "Short keywords for the hero photo, e.g. 'coffee roastery'" },
              },
            },
            sections: {
              type: "array",
              description:
                "Ordered page sections. kinds: features/services/cards {heading,items:[{title,text,icon?}]}; menu {heading,items:[{title,text,price?,group?}]} — priced items render as price rows; gallery {heading,images:[keywords]}; testimonials {items:[{quote,author}]}; pricing {plans:[{name,price,features[]}]}; stats {items:[{value,label}]}; about {heading,text,image?}; cta {heading,button,href}; contact {items:[{label,value}]}; process {heading,items:[{title,text}]} — numbered steps; faq {heading,items:[{question,answer}]}; form {heading,formKind:quote|contact|reservation|intake,fields:[{name,label,type:text|tel|email|select|textarea|date|time|number,options?,required?}],button} — a real form posting to the platform form backend; booking — same shape as form, for appointment requests; areas {heading,items:[{town}],text?,href?} — service-area towns + directions link; hours {heading,items:[{day,hours}]}; footer {text,links?}",
              // Deliberately shapeless: small local models mirror nested
              // JSON-Schema keywords ({"type":"object","properties":{…}})
              // into the plan instead of emitting data. The validator in
              // site-compose is authoritative — the kinds and per-kind
              // fields live in the `sections` description above, where the
              // model reads them as content shapes, not schema syntax.
              items: { type: "object" },
            },
          },
          required: ["title", "sections"],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["files:write"],
        risk: "high",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 10000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        // Local-lane only by default: registered disabled unless the
        // small-lane env is set at process start (same predicate as
        // isLocalSmallLane, inlined to avoid a tool-registry ->
        // agent-loop import cycle), so production tool catalogs and
        // prompts are byte-identical — the tool never exists where
        // cloud models run. Topic packs (§4.6.1) additionally enable
        // it in production behind LITT_TOPIC_PACKS=1, so the rollout
        // can be staged and rolled back without a code revert.
        // Enabled in every lane (Larry, 2026-12-11 archetype ruling):
        // when compose was local-only, cloud-lane builds hand-wrote
        // thin HTML and missed the demo standard. LITT_TOPIC_PACKS=0
        // remains the kill switch.
        enabled: process.env.LITT_TOPIC_PACKS !== "0",
      },
      handler: lazyHandlers["site.compose"],
    },
    {
      tool: {
        id: "site.patch",
        name: "Patch Site Section",
        description:
          "Edit one region of a site.compose-generated page by name — hero, footer, or a section kind/id (menu, features-2, …). Give the fields to change (heading, subheading, text, cta, image, or items/plans/images for a full section rebuild); the server splices the update in. Easier and more reliable than apply_patch for section-level changes.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Page file; defaults to index.html" },
            section: { type: "string", description: "Region to edit: hero, footer, or a section kind/id like menu or features-2" },
            heading: { type: "string" },
            subheading: { type: "string" },
            text: { type: "string" },
            cta: { type: "string" },
            button: { type: "string" },
            image: { type: "string", description: "Image keywords for the region's photo slot" },
            items: { type: "array", items: { type: "object" } },
            plans: { type: "array", items: { type: "object" } },
            images: { type: "array", items: { type: "string" } },
            links: { type: "array", items: { type: "object" } },
            fields: { type: "array", items: { type: "object" }, description: "Replacement field list for a form/booking section rebuild" },
          },
          required: ["section"],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["files:write"],
        risk: "high",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 10000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: !!(process.env.LITT_LOCAL_SMALL === "1" || /coder|fast|:(2|4|8)k$/i.test(process.env.OLLAMA_MODEL ?? "")),
      },
      handler: lazyHandlers["site.patch"],
    },
    {
      tool: {
        id: "files.patch",
        name: "Patch File",
        description: "Apply a targeted patch to an existing file",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { projectId: { type: "string" }, path: { type: "string" }, patch: { type: "string" } }, required: ["projectId", "path", "patch"] },
        outputSchema: { type: "object" },
        requiredCapabilities: ["filesystem"],
        requiredPermissions: ["files:write"],
        risk: "high",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 10000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: false, // No handler implemented
      },
    },
    {
      tool: {
        id: "checkpoint.create",
        name: "Create Checkpoint",
        description: "Create a project checkpoint (snapshot)",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { projectId: { type: "string" }, label: { type: "string" } }, required: ["projectId"] },
        outputSchema: { type: "object" },
        requiredCapabilities: ["filesystem"],
        requiredPermissions: ["checkpoint:create"],
        risk: "medium",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 30000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: false, // No handler implemented
      },
    },
    {
      tool: {
        id: "checkpoint.restore",
        name: "Restore Checkpoint",
        description: "Restore a project to a previous checkpoint",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { projectId: { type: "string" }, checkpointId: { type: "string" } }, required: ["projectId", "checkpointId"] },
        outputSchema: { type: "object" },
        requiredCapabilities: ["filesystem"],
        requiredPermissions: ["checkpoint:restore"],
        risk: "critical",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 30000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: false, // No handler implemented
      },
    },
    {
      tool: {
        id: "preview.open",
        name: "Open Preview",
        description: "Open a private preview of the project",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { projectId: { type: "string" } }, required: ["projectId"] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["preview:open"],
        risk: "medium",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 15000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: false, // No handler implemented
      },
    },
    {
      tool: {
        id: "project.deploy",
        name: "Deploy Project",
        description:
          "Deploy the user's current project to a PUBLIC live URL and return it. "
          + "Use this when the user asks to deploy, publish, ship, or go live. "
          + "This is NOT the preview: a preview is a private dev server behind "
          + "login, while this publishes a public snapshot anyone can open. "
          + "Write the project's files first — the deployment publishes what is "
          + "in the workspace, and requires an index.html. The live URL is "
          + "fetched and verified before this reports success, so only report "
          + "the site as live if this tool returned a publicUrl. "
          + "Targets: omit `target` (or pass \"litt\") to publish on LiTT "
          + "Hosting — the default. Pass target \"netlify\" ONLY when the user "
          + "asked to deploy to Netlify; that publishes to the user's own "
          + "connected Netlify account and fails honestly if none is connected.",
        source: "internal",
        version: "1.0.0",
        // No projectId, userId, account or service inputs: identity comes
        // from the authorized server-side transport, so the model cannot
        // deploy another tenant's project or aim this at LiTT's own
        // infrastructure. The only input is the publish TARGET the user
        // chose; the credential for it is resolved server-side from the
        // transport's owner, never from inputs.
        inputSchema: {
          type: "object",
          properties: {
            target: { type: "string", enum: ["litt", "netlify"] },
          },
          required: [],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["deploy:create"],
        risk: "high",
        approvalPolicy: MUTATION_APPROVAL,
        // Collect + persist + publish + HTTP-verify.
        timeoutMs: 60000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: true,
      },
      handler: lazyHandlers["project.deploy"],
    },
    {
      tool: {
        id: "memory.store",
        name: "Store Memory",
        description: "Store a knowledge record in project memory",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { projectId: { type: "string" }, content: { type: "string" }, category: { type: "string" } }, required: ["projectId", "content"] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["memory:write"],
        risk: "low",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 5000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: false, // No handler implemented
      },
    },
    {
      tool: {
        id: "approval.request",
        name: "Request Approval",
        description: "Request user approval for a proposed action",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { action: { type: "string" }, reason: { type: "string" } }, required: ["action", "reason"] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: [],
        risk: "none",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 5000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: false, // No handler implemented
      },
    },
    // ─── Web Intelligence (Browserbase-powered unified web capability) ──
    {
      tool: {
        id: "web.intelligence",
        name: "Web Intelligence (disabled — no handler)",
        description:
          "Unified web capability: search, fetch, research, browse, observe, act, extract, verify, compare, monitor, screenshot, and PDF. " +
          "Uses Browserbase as the execution layer with smart escalation (cache → search → fetch → browser). " +
          "All results are saved to the Source Registry with citations and evidence.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            operation: {
              type: "string",
              enum: ["search", "fetch", "research", "browse", "observe", "act", "extract", "verify", "compare", "monitor", "screenshot", "pdf"],
              description: "The web intelligence operation to perform",
            },
            query: { type: "string", description: "Search or research query" },
            url: { type: "string", description: "Target URL for fetch/browse/observe/act/extract/screenshot/pdf/monitor" },
            urls: { type: "array", items: { type: "string" }, description: "Multiple URLs for compare" },
            action: { type: "string", description: "Natural language action for act operation" },
            instruction: { type: "string", description: "Extraction or observation instruction" },
            claim: { type: "string", description: "Claim to verify" },
            schema: { type: "object", description: "Zod-compatible schema for structured extraction" },
            forceBrowser: { type: "boolean", description: "Skip cache/fetch and use a full browser session" },
            useProxies: { type: "boolean", description: "Route through residential proxies (paid feature)" },
            maxResults: { type: "number", description: "Max results for search/research (default 5)" },
            ownerId: { type: "string", description: "User ID for source ownership" },
            projectId: { type: "string", description: "Project ID for source scoping" },
          },
          required: ["operation", "ownerId"],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: ["web_search"],
        requiredPermissions: ["web:search"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 120000,
        idempotent: false,
        readOnly: true,
        permissionLevel: 'read',
        enabled: false, // No handler implemented
      },
    },
    // ─── Terminal (governed by the terminal command policy) ────────
    {
      tool: {
        id: "terminal.execute",
        name: "Execute Terminal Command",
        description: "Execute a terminal command. Read-only commands (git status, ls, cat, tsc, lint, tests) run automatically. Mutation commands (git commit, npm install, file writes) require approval. Destructive commands are never executed.",
        source: "internal",
        version: "2.0.0",
        inputSchema: { type: "object", properties: { command: { type: "string" }, projectId: { type: "string" }, hasApproval: { type: "boolean" } }, required: ["command", "projectId"] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["terminal:execute"],
        risk: "medium",
        approvalPolicy: TERMINAL_APPROVAL,
        timeoutMs: 30000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: true,
      },
      handler: lazyHandlers["terminal.execute"],
    },
    // ─── Git Status (read-only, auto-approved) ──────────────────
    {
      tool: {
        id: "git.status",
        name: "Git Status",
        description: "Get current git status, branch, recent commits, and diff summary",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { projectId: { type: "string" } }, required: ["projectId"] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["project:read"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 10000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: true,
      },
      handler: lazyHandlers["git.status"],
    },
    // ─── Project Health (read-only, auto-approved) ──────────────
    {
      tool: {
        id: "project.health",
        name: "Project Health Check",
        description: "Run TypeScript check, ESLint, and tests to assess project health",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { projectId: { type: "string" } }, required: ["projectId"] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["project:read"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 120000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: true,
      },
      handler: lazyHandlers["project.health"],
    },
    // ─── New workspace-aware tools (V2) ────────────────────────
    // File delete (mutation, requires approval)
    {
      tool: {
        id: "files.delete",
        name: "Delete File",
        description: "Delete a file from the project workspace",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["files:write"],
        risk: "high",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 10000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: true,
      },
      handler: lazyHandlers["files.delete"],
    },
    // File mkdir (mutation, requires approval)
    {
      tool: {
        id: "files.mkdir",
        name: "Create Directory",
        description: "Create a new directory in the project workspace",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["files:write"],
        risk: "medium",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 10000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: true,
      },
      handler: lazyHandlers["files.mkdir"],
    },
    // File rename (mutation, requires approval)
    {
      tool: {
        id: "files.rename",
        name: "Rename/Move File",
        description: "Rename or move a file within the project workspace",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { path: { type: "string" }, newPath: { type: "string" } }, required: ["path", "newPath"] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["files:write"],
        risk: "medium",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 10000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: true,
      },
      handler: lazyHandlers["files.rename"],
    },
    // Search code (read-only)
    {
      tool: {
        id: "search_code",
        name: "Search Code",
        description: "Search the project codebase using ripgrep. Returns matching file paths, line numbers, and content.",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { query: { type: "string" }, glob: { type: "string" }, maxResults: { type: "number" } }, required: ["query"] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["project:read"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 15000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: true,
      },
      handler: lazyHandlers["search_code"],
    },
    // Git diff (read-only)
    {
      tool: {
        id: "git.diff",
        name: "Git Diff",
        description: "Show git diff for the project. Can show staged or unstaged changes, optionally for a specific path.",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { staged: { type: "boolean" }, path: { type: "string" } }, required: [] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["project:read"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 10000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: true,
      },
      handler: lazyHandlers["git.diff"],
    },
    // Git log (read-only)
    {
      tool: {
        id: "git.log",
        name: "Git Log",
        description: "Show recent git commits with SHA, author, date, and message.",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { maxCount: { type: "number" } }, required: [] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["project:read"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 10000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: true,
      },
      handler: lazyHandlers["git.log"],
    },
    // Git commit (mutation, requires approval)
    {
      tool: {
        id: "git.commit",
        name: "Git Commit",
        description: "Stage files and create a git commit in the project workspace.",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { message: { type: "string" }, files: { type: "array", items: { type: "string" } } }, required: ["message"] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["git:write"],
        risk: "medium",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 15000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: true,
      },
      handler: lazyHandlers["git.commit"],
    },
    // Apply patch (mutation, requires approval)
    {
      tool: {
        id: "apply_patch",
        name: "Apply Patch",
      description: "Apply targeted search-and-replace patches to an existing file. path must be workspace-relative; re-read the file before patching and never use an absolute or parent path.",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { path: { type: "string" }, patches: { type: "array", items: { type: "object", properties: { search: { type: "string" }, replace: { type: "string" } } } } }, required: ["path", "patches"] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["files:write"],
        risk: "high",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 10000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: true,
      },
      handler: lazyHandlers["apply_patch"],
    },
    // Build run (read-only — just executes a build check)
    {
      tool: {
        id: "build.run",
        name: "Run Build",
        description: "Discover the project's package manager and run the build script. Returns exit code and output.",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: {}, required: [] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["project:read"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 120000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: true,
      },
      handler: lazyHandlers["build.run"],
    },
    // Test run (read-only)
    {
      tool: {
        id: "test.run",
        name: "Run Tests",
        description: "Discover the project's package manager and run the test script. Returns exit code and output.",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: {}, required: [] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["project:read"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 120000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: true,
      },
      handler: lazyHandlers["test.run"],
    },
    // Typecheck run (read-only)
    {
      tool: {
        id: "typecheck.run",
        name: "Run Typecheck",
        description: "Discover the project's package manager and run the typecheck script (or tsc --noEmit). Returns exit code and output.",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: {}, required: [] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["project:read"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 120000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: true,
      },
      handler: lazyHandlers["typecheck.run"],
    },
    // Lint run (read-only)
    {
      tool: {
        id: "lint.run",
        name: "Run Lint",
        description: "Discover the project's package manager and run the lint script. Returns exit code and output.",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: {}, required: [] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["project:read"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 60000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: true,
      },
      handler: lazyHandlers["lint.run"],
    },
    // Package info (read-only)
    {
      tool: {
        id: "package.info",
        name: "Package Info",
        description: "Discover the project's package manager, available scripts, and which checks (build/test/typecheck/lint) are configured.",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: {}, required: [] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["project:read"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 10000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: true,
      },
      handler: lazyHandlers["package.info"],
    },
    // Preview tools (workspace mutation)
    {
      tool: {
        id: "preview.start",
        name: "Start Preview",
        description: "Start the project's dev server and begin health probing. Returns the runtime status, port, and framework once the server responds.",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { packageManager: { type: "string" } }, required: [] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["preview:open"],
        risk: "medium",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 120000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: true,
      },
      handler: lazyHandlers["preview.start"],
    },
    {
      tool: {
        id: "preview.status",
        name: "Preview Status",
        description: "Get the current preview runtime status with a live health check and recent logs.",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: {}, required: [] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["preview:open"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 15000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: true,
      },
      handler: lazyHandlers["preview.status"],
    },
    {
      tool: {
        id: "preview.stop",
        name: "Stop Preview",
        description: "Stop the project's running preview dev server.",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: {}, required: [] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["preview:open"],
        risk: "medium",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 15000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'workspace-write',
        enabled: true,
      },
      handler: lazyHandlers["preview.stop"],
    },
    // Deploy tools (production actions)
    {
      tool: {
        id: "deploy.execute",
        name: "Execute Deployment",
        description: "Trigger a Railway or Vercel deployment. Requires RAILWAY_API_TOKEN + RAILWAY_SERVICE_ID or VERCEL_TOKEN + VERCEL_PROJECT_ID. Returns the deployment ID, status, and verified production URL on success, or a truthful error on failure.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {},
          required: [],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["deploy:execute"],
        risk: "high",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 600000,
        idempotent: false,
        readOnly: false,
        permissionLevel: 'production',
        // Only offer when an infra deploy provider is actually configured
        // AND infra deploys are explicitly opted in. This tool redeploys
        // the configured Railway/Vercel service — the LiTT app itself, not
        // the user's project (that's project.deploy). The app service's own
        // deploy creds are present in production, so without the opt-in the
        // model can pick this over project.deploy: pausing the run for an
        // approval that, once granted, redeploys LiTT instead of publishing
        // the user's site (observed in golden run 35056919596).
        enabled:
          process.env.LITT_ENABLE_INFRA_DEPLOY === "1"
          && Boolean(
            (process.env.RAILWAY_API_TOKEN && process.env.RAILWAY_SERVICE_ID && process.env.RAILWAY_ENVIRONMENT_ID)
            || (process.env.VERCEL_TOKEN && process.env.VERCEL_PROJECT_ID),
          ),
      },
      handler: lazyHandlers["deploy.execute"],
    },
    {
      tool: {
        id: "deploy.verify",
        name: "Verify Production URL",
        description: "Fetch a production URL to confirm the deployed site is reachable and healthy.",
        source: "internal",
        version: "1.0.0",
        inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["deploy:execute"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 60000,
        idempotent: true,
        readOnly: true,
        permissionLevel: 'read',
        enabled: true,
      },
      handler: lazyHandlers["deploy.verify"],
    },
    // ─── Browser Agent Mode tools ─────────────────────────────
    // browser.start_session is the entry point: call it FIRST before any
    // other browser.* tool — they all require the sessionId it returns.
    {
      tool: {
        id: "browser.start_session",
        name: "Browser Start Session",
        description:
          "Start a new agent browser session (fresh clean profile: no cookies, no logins, no extensions). Returns a sessionId for the other browser.* tools. If you already have a live session for this conversation it is REUSED (reused: true) instead of starting a new one — keep using the returned sessionId across turns. Private beta: only the owner's account may start sessions; other accounts get an honest error. After starting, announce in chat what you are about to do with the browser. The session auto-closes after 10 idle minutes; close it yourself with browser.close when done. " +
          "If a page needs a login, CAPTCHA, MFA, or anything else you cannot do: do NOT try to bypass it and do NOT ask the user for credentials — announce in chat that you need them to take over, naming the blocker (e.g. 'I need you to take over: this page needs a login. Tap Take control, sign in, then Resume and I'll continue.'). While the user is in control your browser actions are refused; resume only after they tap Resume.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            userId: { type: "string" },
            task: {
              type: "string",
              description: "What the browser session is for, e.g. 'screenshot example.com'",
            },
            conversationId: {
              type: "string",
              description: "Injected server-side; enables session reuse across chat turns.",
            },
          },
          required: [],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["browser:control"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 60000,
        idempotent: false,
        readOnly: true,
        permissionLevel: "read",
        enabled: true,
      },
      handler: lazyHandlers["browser.start_session"],
    },
    // Read-only browser tools (auto-approved)
    {
      tool: {
        id: "browser.navigate",
        name: "Browser Navigate",
        description: "Navigate the browser session to a URL. Returns updated page state (URL, title, screenshot).",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            userId: { type: "string" },
            url: { type: "string" },
            waitUntil: { type: "string", enum: ["load", "domcontentloaded", "networkidle"] },
          },
          required: ["url"],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["browser:control"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 30000,
        idempotent: true,
        readOnly: true,
        permissionLevel: "read",
        enabled: true,
      },
      handler: lazyHandlers["browser.navigate"],
    },
    {
      tool: {
        id: "browser.snapshot",
        name: "Browser Snapshot",
        description: "Capture accessibility tree and visible text content from the current page. Returns structured page state for LiTT to understand the UI.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            userId: { type: "string" },
          },
          required: [],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["browser:control"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 15000,
        idempotent: true,
        readOnly: true,
        permissionLevel: "read",
        enabled: true,
      },
      handler: lazyHandlers["browser.snapshot"],
    },
    {
      tool: {
        id: "browser.screenshot",
        name: "Browser Screenshot",
        description: "Capture a screenshot of the current page. Returns base64 PNG image and page state.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            userId: { type: "string" },
          },
          required: [],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["browser:control"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 10000,
        idempotent: true,
        readOnly: true,
        permissionLevel: "read",
        enabled: true,
      },
      handler: lazyHandlers["browser.screenshot"],
    },
    {
      tool: {
        id: "browser.extract",
        name: "Browser Extract",
        description: "Extract structured data from the current page using a natural language instruction and optional schema.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            userId: { type: "string" },
            instruction: { type: "string" },
            schema: { type: "object" },
          },
          required: ["instruction"],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["browser:control"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 30000,
        idempotent: true,
        readOnly: true,
        permissionLevel: "read",
        enabled: true,
      },
      handler: lazyHandlers["browser.extract"],
    },
    {
      tool: {
        id: "browser.wait",
        name: "Browser Wait",
        description: "Wait for a condition: selector to appear, navigation to complete, or a timeout.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            userId: { type: "string" },
            selector: { type: "string" },
            timeoutMs: { type: "number" },
            waitFor: { type: "string", enum: ["selector", "navigation", "timeout"] },
          },
          required: [],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["browser:control"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 30000,
        idempotent: true,
        readOnly: true,
        permissionLevel: "read",
        enabled: true,
      },
      handler: lazyHandlers["browser.wait"],
    },
    {
      tool: {
        id: "browser.back",
        name: "Browser Back",
        description: "Navigate back in browser history. Returns updated page state.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            userId: { type: "string" },
          },
          required: [],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["browser:control"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 15000,
        idempotent: true,
        readOnly: true,
        permissionLevel: "read",
        enabled: true,
      },
      handler: lazyHandlers["browser.back"],
    },
    {
      tool: {
        id: "browser.forward",
        name: "Browser Forward",
        description: "Navigate forward in browser history. Returns updated page state.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            userId: { type: "string" },
          },
          required: [],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["browser:control"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 15000,
        idempotent: true,
        readOnly: true,
        permissionLevel: "read",
        enabled: true,
      },
      handler: lazyHandlers["browser.forward"],
    },
    {
      tool: {
        id: "browser.reload",
        name: "Browser Reload",
        description: "Reload the current page. Returns updated page state.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            userId: { type: "string" },
          },
          required: [],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["browser:control"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 15000,
        idempotent: true,
        readOnly: true,
        permissionLevel: "read",
        enabled: true,
      },
      handler: lazyHandlers["browser.reload"],
    },
    // Mutation browser tools (require approval in ACT mode)
    {
      tool: {
        id: "browser.click",
        name: "Browser Click",
        description: "Click an element on the page. Uses selector priority: DOM selector > accessibility attributes > text matching > coordinates.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            userId: { type: "string" },
            selector: { type: "string" },
            role: { type: "string" },
            ariaLabel: { type: "string" },
            testId: { type: "string" },
            text: { type: "string" },
            x: { type: "number" },
            y: { type: "number" },
          },
          required: [],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["browser:control"],
        risk: "medium",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 15000,
        idempotent: false,
        readOnly: false,
        permissionLevel: "draft",
        enabled: true,
      },
      handler: lazyHandlers["browser.click"],
    },
    {
      tool: {
        id: "browser.type",
        name: "Browser Type",
        description: "Type text into an input field. Uses selector priority chain to locate the field.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            userId: { type: "string" },
            selector: { type: "string" },
            role: { type: "string" },
            ariaLabel: { type: "string" },
            testId: { type: "string" },
            text: { type: "string" },
            value: { type: "string" },
            clear: { type: "boolean" },
          },
          required: ["value"],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["browser:control"],
        risk: "medium",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 15000,
        idempotent: false,
        readOnly: false,
        permissionLevel: "draft",
        enabled: true,
      },
      handler: lazyHandlers["browser.type"],
    },
    {
      tool: {
        id: "browser.select",
        name: "Browser Select",
        description: "Select an option from a <select> dropdown element.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            userId: { type: "string" },
            selector: { type: "string" },
            testId: { type: "string" },
            ariaLabel: { type: "string" },
            value: { type: "string" },
            label: { type: "string" },
          },
          required: ["value"],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["browser:control"],
        risk: "medium",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 15000,
        idempotent: false,
        readOnly: false,
        permissionLevel: "draft",
        enabled: true,
      },
      handler: lazyHandlers["browser.select"],
    },
    {
      tool: {
        id: "browser.scroll",
        name: "Browser Scroll",
        description: "Scroll the page or a specific element in a direction by a specified amount.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            userId: { type: "string" },
            direction: { type: "string", enum: ["up", "down", "left", "right"] },
            amount: { type: "number" },
            selector: { type: "string" },
          },
          required: [],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["browser:control"],
        risk: "low",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 10000,
        idempotent: true,
        readOnly: false,
        permissionLevel: "draft",
        enabled: true,
      },
      handler: lazyHandlers["browser.scroll"],
    },
    {
      tool: {
        id: "browser.press",
        name: "Browser Press Key",
        description: "Press a keyboard key (e.g. Enter, Tab, Escape, ArrowDown).",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            userId: { type: "string" },
            key: { type: "string" },
          },
          required: ["key"],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["browser:control"],
        risk: "low",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 10000,
        idempotent: true,
        readOnly: false,
        permissionLevel: "draft",
        enabled: true,
      },
      handler: lazyHandlers["browser.press"],
    },
    {
      tool: {
        id: "browser.upload",
        name: "Browser Upload File",
        description: "Upload a file to a file input element on the page.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            userId: { type: "string" },
            selector: { type: "string" },
            testId: { type: "string" },
            ariaLabel: { type: "string" },
            filePath: { type: "string" },
          },
          required: ["filePath"],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["browser:control"],
        risk: "medium",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 30000,
        idempotent: false,
        readOnly: false,
        permissionLevel: "workspace-write",
        enabled: true,
      },
      handler: lazyHandlers["browser.upload"],
    },
    {
      tool: {
        id: "browser.download",
        name: "Browser Download File",
        description: "Download a file through the browser session. Either give a direct file URL (fetched inside the session so its cookies/auth apply) or a clickable element (selector/testId/ariaLabel) that starts a download. The file is saved server-side per session; the result reports filename, byte size, and saved path. Requires user approval.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            userId: { type: "string" },
            url: { type: "string" },
            selector: { type: "string" },
            testId: { type: "string" },
            ariaLabel: { type: "string" },
            role: { type: "string" },
            text: { type: "string" },
            filename: { type: "string" },
          },
          required: [],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["browser:control"],
        risk: "medium",
        approvalPolicy: MUTATION_APPROVAL,
        timeoutMs: 90000,
        idempotent: false,
        readOnly: false,
        permissionLevel: "draft",
        enabled: true,
      },
      handler: lazyHandlers["browser.download"],
    },
    {
      tool: {
        id: "browser.close",
        name: "Browser Close Session",
        description: "Close the browser session and release all resources.",
        source: "internal",
        version: "1.0.0",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            userId: { type: "string" },
          },
          required: [],
        },
        outputSchema: { type: "object" },
        requiredCapabilities: [],
        requiredPermissions: ["browser:control"],
        risk: "low",
        approvalPolicy: READ_ONLY_APPROVAL,
        timeoutMs: 10000,
        idempotent: false,
        readOnly: false,
        permissionLevel: "draft",
        enabled: true,
      },
      handler: lazyHandlers["browser.close"],
    },
  ];

  for (const { tool, handler } of tools) {
    toolRegistry.register(tool, handler);
  }
}

// Initialize on module load
registerInternalTools();
