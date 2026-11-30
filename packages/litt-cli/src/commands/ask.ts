/**
 * litt ask — Ask LiTT a question about your project.
 *
 * Canonical path:
 *   User question
 *     → RuntimeSession
 *     → ExecutionGateway (identity, policy, approval)
 *     → runAgentLoop (model + tool calls)
 *     → CommandExecutor / ToolRegistry
 *     → actual execution
 *
 * A configured provider or discovered local model runs the full agent
 * loop through the ExecutionGateway. Explicit model overrides use the
 * runtime's strict pinned route; unconfigured requests use heuristics.
 */

import {
  runAgentLoop,
  ToolRegistry,
  type RuntimeEvent,
  type StreamChunk,
} from "@litt/agent-core";
import { createRuntimeSession } from "../lib/runtime-session.js";
import { BROWSER_TOOL_ENTRIES } from "../lib/browser/tools.js";
import { createToolCallStreamFilter } from "../lib/tool-call-stream.js";
import { createAskOutput, parseAskArgs } from "../lib/ask-output.js";
import { hasAnyProviderKey, resolveProviderAdapter, providerLabel, resolveIdleStallMs } from "../lib/model-provider.js";
import { ModelRuntime } from "../lib/model-runtime.js";
import { probeLocalLane } from "../lib/local-lane.js";
import {
  localRoutePolicy,
  resolveRequestedLocalModel,
} from "../lib/local-model-resolution.js";
import {
  modelDefaultDisplayLabel,
  modelSelectionResolutionIssue,
  resolveModelDefault,
  type ResolvedModelDefault,
} from "../lib/model-default.js";
import { resolveExecutionTarget, resolveLocalOnly } from "../lib/execution-target.js";
import { ok, fail, warn, header, c, detectProject } from "../lib/utils.js";
import { resolveActiveProject } from "../lib/active-project.js";
import type { RuntimeSession } from "../lib/runtime-session.js";
import { getAuthSession } from "../lib/auth/auth-session.js";
import { getTerminalUrl } from "../lib/auth/auth-config.js";
import { ApprovalBridge } from "../ink/approval-bridge.js";
import { getGitState } from "../lib/git-state.js";
import {
  captureFilesystemMissionBaseline,
  computeFilesystemMissionDelta,
  porcelainPaths,
  computeMissionDelta,
} from "../lib/mission-delta.js";
import { toolLabel } from "../lib/tool-labels.js";
import * as readline from "node:readline/promises";

const EXACT_ANSWER_RE = /^\s*(?:reply|respond|answer|say)\s+(?:with\s+)?exactly(?:\s*:\s*|\s+)(.+?)\s*$/i;
const PROJECT_EVIDENCE_RE = /\b(project|repo|repository|file|path|git|build|test|check|code|command|tool|read|write|edit|search|status|diff|log|package)\b/i;

/**
 * True only for literal echo-style asks such as `Reply with exactly: OK`.
 * Multi-part or repository-aware requests keep tools enabled.
 */
export function isExactAnswerPrompt(question: string): boolean {
  const match = EXACT_ANSWER_RE.exec(question);
  return !!match && !PROJECT_EVIDENCE_RE.test(match[1]);
}

export async function askCommand(args: string[], session?: RuntimeSession): Promise<number> {
  const { question, format, conflict } = parseAskArgs(args);
  const output = createAskOutput(format);
  const problem = (message: string) => {
    if (output.structured) console.error(message);
    else fail(message);
    return output.finish(1, "error", { message });
  };

  if (conflict) return problem("Choose either --json or --jsonl.");
  if (!question) {
    return problem("Please provide a question. Example: litt ask \"How do I fix the build?\"");
  }

  let project = detectProject(process.env.LITT_CWD);

  if (!project.hasPackageJson) {
    if (output.structured) return problem("No package.json found. Set --cwd to the project root.");
    // Recover via the canonical resolution pipeline instead of dying.
    const resolved = await resolveActiveProject();
    if (!resolved) {
      fail("No package.json found. Run this command from your project root.");
      return 1;
    }
    project = resolved.project;
  }

  if (!output.structured) header("LiTT Ask");

  // A credential-less Ollama daemon is a real provider lane. Only drop to
  // heuristic analysis when neither hosted/BYOK credentials nor a proven
  // local model are available.
  const providerConfigured = hasAnyProviderKey();
  const localLane = providerConfigured ? null : await probeLocalLane();
  const resolvedDefault = resolveModelDefault();
  const selectedModel = resolvedDefault.selectedModel;
  const executionTarget = resolveExecutionTarget();
  const selectionIssue = modelSelectionResolutionIssue(resolvedDefault, executionTarget);
  if (selectionIssue) return problem(selectionIssue);

  if (!providerConfigured && !localLane?.available) {
    if (selectedModel) {
      return problem(`Cannot serve selected model "${selectedModel}": ${localLane?.reason ?? "no provider available"}`);
    }
    if (output.structured) return problem("No provider API key and no reachable local model.");
    warn("No provider API key and no local model available — using local heuristic analysis (no agent loop).");
    console.log(`${c.dim}Run 'litt login' for managed keys, configure a BYOK provider, or start Ollama with a local model.${c.reset}\n`);
    return heuristicAnalysis(question, project);
  }

  // Full agent path: RuntimeSession → ExecutionGateway → runAgentLoop
  // Use the detected project root (walks upward from cwd)
  const projectRoot = project.rootDir;
  const sess = session ?? createRuntimeSession({ cwd: projectRoot, mode: "act" });

  // The effective mode comes from the session, which carries the --mode
  // flag (index.ts builds it from dispatch). It is never hardcoded here:
  // PLAN must reach the execution policy layer so the gateway denies
  // mutations, and ACT must ask a real human instead of auto-approving.
  const mode = sess.getMode();

  // Genuine human approval through the existing ApprovalBridge.
  // Interactive TTY: a prompt drives the bridge and the human decides.
  // Non-interactive: the loop declares headless interaction and the
  // gateway's policy layer denies approval-required actions (fail closed).
  // The old unconditional auto-approval is removed.
  const interactive = !output.structured && Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const approvalBridge = new ApprovalBridge();
  let closeApprovalPrompt: (() => void) | null = null;
  if (interactive) {
    closeApprovalPrompt = driveApprovalBridgeFromTty(approvalBridge);
  }

  // The session's own store/shell/executor — the ONE canonical runtime
  // host for this process. ask() used to build a second, disconnected
  // store/shell/executor/gateway here, which meant a `litt ask` running
  // inside an existing session (e.g. a future TUI /ask) shared none of
  // that session's cancellation, mission persistence, or event bus.
  const store = sess.getStore();
  const shell = sess.getShell();
  // Exact-answer prompts need no repository evidence. Keeping tools enabled
  // lets weak local models invoke expensive checks for a prompt that cannot
  // use their results (observed: `Reply with exactly...` -> project.check).
  const directAnswerOnly = isExactAnswerPrompt(question);
  const tools = new ToolRegistry(
    directAnswerOnly ? {} : BROWSER_TOOL_ENTRIES,
    { includeDefaults: !directAnswerOnly },
  );
  // ask's own ToolRegistry (exact-answer scoping) and its own TTY-driven
  // ApprovalBridge both need a gateway built for THIS call — createGateway
  // still shares the session's shell/executor/store rather than forking a
  // second host for them.
  const gateway = sess.createGateway(tools, (request, risk) => approvalBridge.request(request, risk));

  let inFlightModel: { cancel?: () => void } | null = null;
  const abort = new AbortController();
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
    abort.abort();
    approvalBridge.cancel();
  };
  const cancelled = () => {
    if (!output.structured) console.error("Agent cancelled.");
    return output.finish(130, "cancelled");
  };
  const askBody = async (): Promise<number> => {
  try {
    // Resolve auth + REMOTE state so the model knows who it's acting for
    // and whether the REMOTE transport is available. Without this, the
    // agent cannot truthfully answer "am I authenticated?" or "is REMOTE
    // reachable?" — it would guess or say "unable to determine."
    const authSession = getAuthSession();
    const authState = await authSession.getAuthState();
    abort.signal.throwIfAborted();
    const remoteUrl = getTerminalUrl();

    // Route through the same ModelRuntime as the TUI — picks the best
    // available provider (OpenAI direct, OpenRouter, Groq, etc.) and passes
    // native tool schemas so the model can call tools.
    // In remote mode (signed in), the server holds all provider keys.
    // BUT: when a local BYOK key is present, use local mode so the router
    // only selects models the CLI can actually serve locally. This prevents
    // the router from selecting OpenAI models (LiTT defaults) when only
    // Groq is configured locally.
    const hasLocalKey = !!(
      process.env.GROQ_API_KEY ||
      process.env.OPENAI_API_KEY ||
      process.env.OPENROUTER_API_KEY ||
      process.env.ANTHROPIC_API_KEY ||
      process.env.OPENAGENTS_API_KEY ||
      process.env.DEEPSEEK_API_KEY ||
      process.env.MISTRAL_API_KEY
    );
    const localOnly = resolveLocalOnly();
    const modelRuntime = new ModelRuntime(authState.signedIn && !hasLocalKey);
    await modelRuntime.refresh();
    abort.signal.throwIfAborted();

    // Determine whether the local daemon must serve this request.
    // When executionTarget=local (LITT_LOCAL_MODE=1, --local, or default),
    // the local daemon (Ollama/LM Studio) is the ONLY provider lane.
    // A persisted or env-selected remote model is never used in LOCAL mode.
    const requestedLocalModel = resolveRequestedLocalModel(resolvedDefault.selectedModel).model;
    const policy = localRoutePolicy({
      executionTarget,
      localOnly,
      signedIn: authState.signedIn,
      requestedLocalModel,
      hasCloudCredential: hasLocalKey,
    });

    let routed;
    let routingMode: ResolvedModelDefault["routingMode"];
    if (policy.kind === "local-required") {
      // LOCAL mode: route through the local daemon.
      const lane = await probeLocalLane();
      routed = modelRuntime.routeLocal(lane, requestedLocalModel);
      routingMode = "fixed";
    } else {
      // REMOTE/BYOK mode: route through the cloud catalog.
      const selectedId = selectedModel && (
        modelRuntime.registry.getById(selectedModel)?.canonicalId ??
        modelRuntime.registry.getAll().find((entry) =>
          entry.providerModelId === selectedModel || entry.openRouterModelId === selectedModel,
        )?.canonicalId ?? selectedModel
      );
      routingMode = resolvedDefault.routingMode;
      routed = modelRuntime.route(routingMode, selectedId, question);
    }
    abort.signal.throwIfAborted();
    const model = resolveProviderAdapter(routed, {
      tools: tools.list(),
      routingMode: routingMode === "fixed" ? "fixed" : "auto",
      idleStallMs: resolveIdleStallMs(),
    });
    inFlightModel = model as { cancel?: () => void };

    output.event("run.started", { provider: model.providerId, model: model.configuredModel });
    if (!output.structured) {
      console.log(`${c.dim}Default: ${modelDefaultDisplayLabel(resolvedDefault)}${c.reset}`);
      console.log(`${c.dim}Provider: ${providerLabel(model.providerId)} | Model: ${model.configuredModel}${c.reset}`);
      console.log(`${c.cyan}▶${c.reset} Asking: ${c.bold}${question}${c.reset}\n`);
    }

    const toolCallFilter = createToolCallStreamFilter();
    const writeDelta = (text: string) => {
      if (!text || abort.signal.aborted) return;
      if (output.structured) output.event("model.delta", { text });
      else process.stdout.write(text);
    };

    // Mission delta baseline — captured BEFORE the loop runs, same
    // pattern the TUI's mission tracking uses (controller.ts), so the
    // terminal receipt can truthfully say "files changed: none" instead
    // of silently omitting the fact when nothing changed, or attributing
    // pre-existing dirty files to this ask.
    const initialGitState = getGitState(projectRoot);
    const missionBaselineFiles = initialGitState.isGitRepo
      ? porcelainPaths(initialGitState.porcelain)
      : null;
    const missionFilesystemBaseline = initialGitState.isGitRepo
      ? null
      : captureFilesystemMissionBaseline(projectRoot);

    const result = await runAgentLoop(question, {
      model,
      tools,
      shell,
      gateway,
      cwd: projectRoot,
      userId: "cli-user",
      mode,
      abortSignal: abort.signal,
      // Non-interactive runs declare headless interaction so the gateway's
      // policy layer denies approval-required actions (fail closed).
      interaction: interactive ? "interactive" : "headless",
      maxRounds: 12,
      totalTimeoutMs: Number(process.env.LITT_ASK_TIMEOUT_MS) > 0
        ? Number(process.env.LITT_ASK_TIMEOUT_MS)
        : 120000, // 2 min default — override with LITT_ASK_TIMEOUT_MS for slow local models
      projectContext: {
        name: String(project.packageJson?.name ?? "unnamed"),
        root: project.rootDir,
        branch: project.gitBranch ?? "unknown",
        authenticated: authState.signedIn,
        authEmail: authState.email,
        authProvider: authState.signedIn ? "Clerk OAuth" : null,
        remoteUrl,
      },
      store,
      onModelStream: (event) => {
        if (event.type === "delta") {
          // Suppress tool_call/json protocol markup — never dump model
          // protocol internals to the user-facing transcript.
          const visible = toolCallFilter.next(event.text);
          writeDelta(visible);
        } else if (event.type === "done") {
          writeDelta(toolCallFilter.flush());
          output.event("model.done", { model: event.model, usage: event.usage, timing: event.timing });
        } else if (event.type === "meta") {
          output.event("model.started", { provider: event.provider, model: event.model });
        }
      },
      onToolStream: (chunk: StreamChunk) => {
        if (output.structured) {
          output.event("tool.output", { stream: chunk.stream, text: chunk.text });
          return;
        }
        if (chunk.stream === "stdout") {
          process.stdout.write(`${c.gray}${chunk.text}${c.reset}`);
        } else {
          process.stderr.write(`${c.red}${chunk.text}${c.reset}`);
        }
      },
      emitter: (event: RuntimeEvent) => {
        // Lifecycle events — could render in cockpit
        if (event.subtype === "agent_tool_call") {
          const toolId = (event.data as { toolId?: string }).toolId ?? "unknown";
          if (output.structured) {
            output.event("tool.requested", { toolId, toolCallId: event.toolCallId });
            return;
          }
          // The same plain-language phrasing the TUI's tool-progress
          // panel uses (tool-labels.ts) — "Checking git status" rather
          // than the raw "project.status" — with the raw toolId kept
          // alongside so scripts/tests that grep for it still find it.
          console.log(`\n${c.blue}○${c.reset} ${c.bold}${toolLabel(toolId)}${c.reset} ${c.dim}(${toolId})${c.reset}`);
        } else if (event.subtype === "agent_tool_result") {
          const data = event.data as {
            toolId?: string;
            status?: string;
            success?: boolean;
            message?: string;
            durationMs?: number;
          };
          if (output.structured) {
            output.event("tool.result", { ...data, toolCallId: event.toolCallId });
            return;
          }
          const icon = data.success ? `${c.green}✓${c.reset}` : `${c.red}✗${c.reset}`;
          console.log(
            `${icon} ${data.toolId ?? "Tool"}: ${data.message ?? data.status ?? "No details"}`,
          );
        }
      },
      });
    const streamTail = toolCallFilter.flush();
    writeDelta(streamTail);

    // Terminal failure/completion receipt must be truthful about what
    // actually changed on disk — not silent about it. Pre-existing dirty
    // files are never attributed to this ask (computeMissionDelta), and
    // "files changed: none" is said explicitly rather than omitted.
    const currentGitState = getGitState(projectRoot);
    const missionDelta = missionBaselineFiles && currentGitState.isGitRepo
      ? computeMissionDelta(
          missionBaselineFiles,
          porcelainPaths(currentGitState.porcelain),
        )
      : computeFilesystemMissionDelta(
          missionFilesystemBaseline ?? new Map(),
          captureFilesystemMissionBaseline(projectRoot),
        );

    const exitCode = interrupted || result.termination === "cancelled" ? 130 : result.termination === "complete" ? 0 : 1;
    if (output.structured) {
      return output.finish(exitCode, interrupted ? "cancelled" : result.termination, {
        content: result.content,
        rounds: result.rounds,
        durationMs: result.durationMs,
        usage: result.usage,
        provider: model.providerId,
        model: model.activeModel || model.configuredModel,
        toolCalls: result.toolCalls.map(({ toolId, toolCallId, result: tool, durationMs }) => ({
          toolId, toolCallId, durationMs, status: tool.status, success: tool.success, message: tool.message,
          exitCode: typeof tool.data?.exitCode === "number" ? tool.data.exitCode : undefined,
        })),
        filesChanged: missionDelta.changed,
      });
    }

    const completionLabel = result.termination === "complete"
      ? `${c.green}■${c.reset} Agent completed`
      : result.termination === "failed"
        ? `${c.red}■${c.reset} Agent failed`
        : result.termination === "cancelled"
          ? `${c.yellow}■${c.reset} Agent cancelled`
          : result.termination === "verification_failed"
            ? `${c.red}■${c.reset} Agent stopped (verification failed)`
            : result.termination === "max_rounds"
              ? `${c.yellow}■${c.reset} Agent stopped (max rounds)`
              : `${c.red}■${c.reset} Agent stopped (error)`;
    console.log(`\n\n${completionLabel} (${result.rounds} rounds, ${result.toolCalls.length} tool calls, ${result.durationMs}ms)`);
    if (model.activeModel) {
      console.log(`${c.dim}Served by: ${providerLabel(model.providerId)} | Model: ${model.activeModel}${c.reset}`);
    }
    console.log(
      missionDelta.changed.length === 0
        ? `${c.dim}Files changed: none${c.reset}`
        : `${c.dim}Files changed: ${missionDelta.changed.length} (${missionDelta.changed.join(", ")})${c.reset}`,
    );

    if (result.termination === "max_rounds") {
      warn("Stopped at max rounds — agent may not have finished.");
    }
    if (result.termination === "failed") {
      warn("The requested task was not completed — a required mutation failed or was not performed.");
    }
    if (result.termination === "error" && result.content) {
      // Surface the actual error/reason so the user can see why the agent
      // stopped, instead of just "Agent stopped (error)" with no context.
      console.log(`${c.dim}Reason: ${result.content}${c.reset}`);
    }

    return exitCode;
  } catch (err) {
    if (interrupted) return cancelled();
    return problem(`Agent error: ${err instanceof Error ? err.message : String(err)}`);
  }
  };

  // Hard wall-clock deadline over the WHOLE ask — auth/routing, model
  // discovery, provider probe, and all agent rounds/network requests.
  // A dead endpoint can hang before the agent loop even starts, so the
  // deadline lives outside it; firing cancels the in-flight request.
  const deadlineMs = Number(process.env.LITT_ASK_TIMEOUT_MS) > 0
    ? Number(process.env.LITT_ASK_TIMEOUT_MS)
    : 120000;
  process.on("SIGINT", interrupt);
  try {
    return await withAskDeadline(askBody(), deadlineMs, () => {
      abort.abort();
      inFlightModel?.cancel?.();
    });
  } catch (err) {
    await shell.cancel();
    if (interrupted) return cancelled();
    return problem(err instanceof Error ? err.message : String(err));
  } finally {
    process.off("SIGINT", interrupt);
    closeApprovalPrompt?.();
  }
}

// ─── Hard ask deadline ─────────────────────────────────────────────

/**
 * Race a promise against a hard wall-clock deadline.
 *
 * The agent loop's own `totalTimeoutMs` only checks BETWEEN rounds — a
 * model request that never settles (dead endpoint, hung socket) never
 * reaches that check, and an escalation path retries the same hung
 * call for every remaining round. This deadline bounds the WHOLE wait:
 * when it fires, `onTimeout` is invoked to cancel in-flight work (the
 * provider's own stall abort also closes the socket so the process can
 * exit), and the promise rejects with a timeout error.
 *
 * Exported for tests.
 */
export function withAskDeadline<T>(
  work: Promise<T>,
  deadlineMs: number,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      try { onTimeout?.(); } catch { /* cancel must never mask the deadline */ }
      reject(new Error(`Ask timed out after ${deadlineMs}ms — the provider did not respond.`));
    }, deadlineMs);
    work.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

// ─── TTY approval driver ───────────────────────────────────────────

/**
 * Drive an ApprovalBridge from a plain TTY prompt (litt ask has no Ink UI).
 * Subscribes to pending approvals, asks the human on the terminal, and
 * resolves the bridge with their decision. Fail closed: any prompt error
 * denies. Prompts are serialized one at a time: parallel approvals queue
 * behind the active prompt and are asked in order, so none is dropped,
 * double-asked, or left hanging. Returns a cleanup function.
 *
 * `input`/`output` default to the process stdio; tests inject fakes.
 */
export function driveApprovalBridgeFromTty(
  bridge: ApprovalBridge,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): () => void {
  const rl = readline.createInterface({ input, output });
  let closed = false;
  let prompting = false;

  async function promptHead(): Promise<void> {
    if (prompting || closed) return;
    const head = bridge.pending;
    if (!head) return;
    prompting = true;
    try {
      const answer = (
        await rl.question(`\nApproval required: ${head.action} [risk: ${head.risk}] (y/N): `)
      )
        .trim()
        .toLowerCase();
      bridge.decide(answer === "y" || answer === "yes");
    } catch {
      // Fail closed: any prompt error denies.
      bridge.decide(false);
    } finally {
      prompting = false;
      // A new head may have queued while we were prompting.
      if (!closed && bridge.pending) void promptHead();
    }
  }

  const unsubscribe = bridge.subscribe(() => {
    void promptHead();
  });

  return () => {
    closed = true;
    unsubscribe();
    bridge.cancel();
    rl.close();
  };
}

// ─── Heuristic fallback (no API key) ──────────────────────────────

function heuristicAnalysis(question: string, project: ReturnType<typeof detectProject>): number {
  console.log(`${label("Project:")} ${value(String(project.packageJson?.name ?? "unnamed"), c.bold)}`);
  console.log(`${label("Framework:")} ${value(project.framework ?? "unknown", c.cyan)}`);
  console.log(`${label("Question:")} ${value(question, c.yellow)}`);
  console.log();

  const lowerQ = question.toLowerCase();

  if (lowerQ.includes("build") || lowerQ.includes("compile")) {
    const scripts = (project.packageJson?.scripts ?? {}) as Record<string, string>;
    if (scripts.build) {
      ok(`Build command: ${project.packageManager} run build`);
      console.log(`  ${c.dim}Runs: ${scripts.build}${c.reset}`);
    } else {
      warn("No build script found in package.json");
    }
  }

  if (lowerQ.includes("test")) {
    const scripts = (project.packageJson?.scripts ?? {}) as Record<string, string>;
    if (scripts.test) {
      ok(`Test command: ${project.packageManager} test`);
    } else {
      warn("No test script found");
    }
  }

  if (lowerQ.includes("type") || lowerQ.includes("tsc") || lowerQ.includes("typescript")) {
    if (project.hasTsConfig) {
      ok("TypeScript is configured");
      ok("Type-check: npx tsc --noEmit");
    } else {
      warn("No tsconfig.json found");
    }
  }

  if (lowerQ.includes("fix") || lowerQ.includes("error") || lowerQ.includes("bug")) {
    ok("Suggested steps:");
    console.log(`  1. Run ${c.cyan}npx tsc --noEmit${c.reset} to check for type errors`);
    console.log(`  2. Run ${c.cyan}${project.packageManager} run lint${c.reset} to check for lint errors`);
    console.log(`  3. Run ${c.cyan}${project.packageManager} test${c.reset} to run tests`);
    console.log(`  4. Run ${c.cyan}${project.packageManager} run build${c.reset} to verify the build`);
  }

  return 0;
}

// Local helpers to avoid extra import
function label(text: string): string {
  return `${c.bold}${text.padEnd(12)}${c.reset}`;
}
function value(text: string, color?: string): string {
  return color ? `${color}${text}${c.reset}` : text;
}
