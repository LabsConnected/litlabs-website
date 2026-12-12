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
  decomposeSequentialRequest,
  detectExecRequest,
  ToolRegistry,
  buildDateContext,
  LITT_COMPACT_IDENTITY,
  LITT_HONESTY_RULES,
  type AgentLoopResult,
  type AgentLoopOptions,
  buildToolList,
  type ChatMessage,
  type RuntimeEvent,
  type StreamChunk,
  type ExecutionRequest,
  type RiskAssessment,
  type ToolResult,
} from "@litt/agent-core";
import { classifyUtilityIntent, executeUtilityLookup } from "../lib/utility-lane.js";
import { runVisionLane, formatVisionReceipt, VISION_LANE_ID } from "../lib/vision-lane.js";
import { attachmentKindOf, extractAttachmentPaths, prepareAttachments } from "../lib/documents.js";
import { downloadPdf, extractPdfUrls } from "../lib/url-pdf.js";
import { isConversationalPrompt, needsWorkspaceAccess, matchGreeting, chatSystemPrompt, CONVERSATIONAL_EVIDENCE_RE } from "../lib/conversational.js";
import { isConditionalRepairRequest, isReportClause, planDirectOps, type DirectOp } from "../lib/direct-ops.js";
import {
  executeReadTools,
  formatDeterministicReadAnswer,
  isVerbatimReadRequest,
  matchReadTools,
  formatReadResultsForSynthesis,
  type ReadMatch,
} from "../lib/read-lane.js";
import {
  matchMachineLane,
  refusalReason,
  formatMachineResult,
  commandFromInputs,
  isProvablyReadOnly,
  type MachineCommandResult,
} from "../lib/machine-lane.js";
import {
  firstAvailableRuntime,
  isPronounRunClause,
  lastWrittenPath,
  resolveRunnableFile,
  runtimeCandidatesForPath,
} from "../lib/run-file.js";
import { createRuntimeSession } from "../lib/runtime-session.js";
import { configuredMcpServers, registerMcpTools } from "../lib/mcp/register.js";
import {
  isEditRequest,
  missingEditTarget,
  snapshotExistingTargets,
  unmodifiedTargets,
} from "../lib/request-verification.js";
import {
  collectFileReadEvidence,
  isFileContentQuestion,
  missingReadPaths,
  verifyRepositoryFileRead,
} from "../lib/file-read-evidence.js";
import { createToolCallStreamFilter } from "../lib/tool-call-stream.js";
import { createAskOutput } from "../lib/ask-output.js";
import { hasAnyProviderKey, resolveProviderAdapter, providerLabel, resolveIdleStallMs } from "../lib/model-provider.js";
import { ModelRuntime } from "../lib/model-runtime.js";
import { probeLocalLane, probeLocalModelInfo } from "../lib/local-lane.js";
import {
  localRoutePolicy,
  resolveRequestedLocalModel,
  resolveLocalModel,
  estimateAskContextTokens,
  selectContextFitModel,
  preferredFastLocalModel,
} from "../lib/local-model-resolution.js";
import {
  modelDefaultDisplayLabel,
  modelSelectionResolutionIssue,
  resolveModelDefault,
  type ResolvedModelDefault,
} from "../lib/model-default.js";
import { getDefaultPrefsPath, loadModelPrefs } from "../lib/provider-registry.js";
import { resolveExecutionTarget, resolveLocalOnly } from "../lib/execution-target.js";
import { isCapabilityQuestion, formatCapabilities } from "../lib/capability-answer.js";
import { checkWorkspaceAccess } from "../lib/runtime-capabilities.js";
import { headlessApproves } from "../lib/ask-approval.js";
import { ok, fail, warn, info, header, c, detectProject, resolveProjectCwd } from "../lib/utils.js";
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
import * as fs from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { perfMark } from "../lib/perf.js";
import {
  createSession,
  listSessions,
  loadSession,
  saveSession,
  saveSessionTurn,
  sessionPriorMessages,
  type AskSession,
} from "../lib/ask-session.js";

/**
 * Attaches wallClockMs (elapsed time since the actual Node process
 * started, via performance.now()/performance.timeOrigin — no manual
 * early-capture needed) to any agent-loop-shaped result, alongside the
 * existing loop-internal durationMs. Diagnostic only: this makes the
 * CLI-startup/project-detection/model-load time BEFORE the loop starts
 * visible for the first time; it does not change behavior.
 */
export function withWallClock<T extends { durationMs: number }>(result: T): T & { wallClockMs: number } {
  return { ...result, wallClockMs: Math.round(performance.now()) };
}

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

// Conversational classification lives in lib/conversational.ts, shared
// with the TUI controller. Re-exported so existing tests/consumers keep
// their import path.
export { isConversationalPrompt };

/**
 * Identity questions ("who are you", "which model serves this request")
 * are answered by the runtime, not the model: small local builds
 * routinely recite their base-model identity (e.g. a Tongyi/Qwen
 * creator) over the LiTT persona, and prompt rules alone cannot make
 * that reliable. The deterministic answer names LiTT and the ACTUAL
 * serving provider/model resolved by routing — never a guessed one.
 */
const IDENTITY_SUBJECT_RE =
  /\b(?:who\s+(?:are|r)\s+you|who\s+(?:made|built|created|developed|trained|designed|owns?)\s+(?:you|this|it|litt)\b|what\s+(?:are|r)\s+you|what'?s\s+your\s+name|what\s+is\s+your\s+name|introduce\s+yourself|which\s+(?:model|llm|ai)\s+are\s+you|what\s+(?:model|llm|ai)\s+(?:are|is)\s+(?:you|this|that|running|serving))\b/i;

const IDENTITY_ROUTE_RE =
  /\b(?:which|what)\s+(?:model|provider|llm|engine|backend)\b[^?]{0,100}\b(?:serv\w+|behind|power\w+|run\w+|answer\w+|respond\w+)/i;

export function isIdentityQuestion(question: string): boolean {
  const q = question.trim();
  if (!q || q.length > 400) return false;
  if (!IDENTITY_SUBJECT_RE.test(q) && !IDENTITY_ROUTE_RE.test(q)) return false;
  // Any project/task evidence keeps the normal path — "who are you,
  // then fix the build" is not an identity question.
  return !CONVERSATIONAL_EVIDENCE_RE.test(q);
}

// ─── Execution modes (CHAT / CODE / AGENT) ─────────────────────────
//
// `litt ask` supports three distinct execution lanes:
//
//   CHAT  — conversational reply. Zero tools, direct-answer system
//           prompt, no project inspection, no mutation tracking.
//   CODE  — generate code directly in the reply. Zero tools, code-
//           focused system prompt. The code is the answer; nothing is
//           written to the project.
//   AGENT — controlled project tool execution. Full default tool
//           registry; every call still passes through the
//           ExecutionGateway (identity, policy, approval).
//
// Selection: explicit `--chat|--code|--agent` (or `--exec <mode>`,
// LITT_EXEC_MODE=chat|code|agent) wins; otherwise auto-classification:
// code-generation phrasing → CODE, conversational phrasing → CHAT,
// everything else → AGENT.

export type AskExecMode = "chat" | "code" | "agent";

/** Leading polite/filler prefixes stripped before mode classification. */
const POLITE_PREFIX_RE =
  /^\s*(?:please|pls|can you|could you|would you|will you|help me|i need you to|i want you to|i'd like you to|let's|lets)\s+/i;

/**
 * Creation imperatives — the user wants an artifact PRODUCED, not a
 * project inspected. Kept tighter than DIRECT_IMPERATIVE_RE: "explain"
 * and "describe" stay conversational, "list" stays evidence-seeking.
 */
const CODE_CREATE_RE =
  /^\s*(?:write|implement|create|generate|make|build|code|script|develop|design|craft|produce|compose|draft|code up| whip up)\b/i;

/** Nouns that indicate the desired output is code or a document. */
const CODE_ARTIFACT_RE =
  /\b(?:function|func|script|program|calculator|calc|regex|regexp|algorithm|class|component|module|snippet|app|application|game|cli|bot|parser|sorter|converter|scraper|endpoint|api|query|code|coding|website|web\s?site|webpage|web\s?page|landing\s?page|dashboard|form|schema|workflow|agent|skill|prompt|documentation|docs|readme|readme\.md|sql|html|css|json|xml|yaml|macro|plugin|extension|widget|animation|effect|shader|model(?:\s+in\s+\w+)?|neural\s+net(?:work)?|machine\s+learning\s+model)\b/i;

/** Programming-language names count as code intent on their own. */
const CODE_LANG_RE =
  /\b(?:python|javascript|typescript|java|kotlin|swift|go|golang|rust|ruby|php|cpp|c\+\+|c#|csharp|bash|shell|powershell|lua|perl|scala|haskell|dart|julia|matlab|fortran|cobol|assembly|asm|vimscript|solidity|move|lean|ocaml|f#|fsharp|zig|nim|crystal|elixir|erlang|clojure|racket|common\s+lisp|scheme|prolog|smalltalk|forth|ada|pascal|delphi|objective-\w+|groovy|apex|plsql|tcl|awk|sed|regex|sql|html|css|scss|less|xml|json|yaml|toml)\b/i;

/**
 * References that mean the request is about THIS project/repo or an
 * existing artifact — those belong to AGENT (tools), never CODE.
 * Deliberately does NOT include bare "code"/"function"/"script" (those
 * are codegen artifacts) — only concrete project/file/test signals.
 */
const PROJECT_REF_RE =
  /(?:\b[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|json|jsonc|md|mdx|css|scss|less|html?|py|pyi|rs|go|java|kt|kts|rb|php|sh|bash|zsh|fish|ps1|psm1|yaml|yml|toml|sql|xml|env|lock|gradle|cmake|proto|graphql|prisma|vue|svelte|astro|swift|m|mm|h|hpp|c|cc|cpp|cs|fs|ex|exs|erl|hrl|clj|cljs|edn|hs|lhs|ml|mli|fsx|fsi|dart|lua|pl|pm|r|jl|m|nb|scala|sc|groovy|gvy|gsh|adb|ads|apex|cls|trigger|ipynb)\b|\b(?:project|repo|repository|codebase|workspace|git|github|gitlab|bitbucket|branch|commit|diff|merge|package\.json|src\/|lib\/|app\/|test\/|tests\/|spec\/|__tests__|node_modules|existing|bug|error|fix|debug|failing|flaky|lint|typecheck|tsc|eslint|prettier|refactor|migrate|migration|deploy|deployment|install|uninstall|dependenc|server|database|db|auth|login|signup|checkout|payment|stripe|webhook|cron|queue|worker|docker|kubernetes|k8s|ci\/cd|pipeline|workflow\s+file|env\s+var|secret|credential|ssh|ftp|api\s+key|token)\b)/i;

/**
 * True when the prompt asks for code/artifacts to be PRODUCED as the
 * reply itself — "write a python calculator", "implement a REST client
 * in TypeScript", "create a regex that...". Requests that reference the
 * project, existing files, tests, bugs, or deployments stay on the
 * AGENT lane where tools can gather evidence.
 */
export function isCodeGenPrompt(question: string): boolean {
  const q = question.trim().replace(POLITE_PREFIX_RE, "");
  if (!q) return false;
  if (!CODE_CREATE_RE.test(q)) return false;
  if (PROJECT_REF_RE.test(q)) return false;
  return CODE_ARTIFACT_RE.test(q) || CODE_LANG_RE.test(q);
}

/**
 * Resolve the execution lane for an ask. Explicit mode (flag/env) wins;
 * otherwise auto-classify: codegen → code, conversational → chat,
 * everything else → agent.
 */
export function resolveAskExecMode(
  question: string,
  explicit?: AskExecMode | null,
): AskExecMode {
  if (explicit === "chat" || explicit === "code" || explicit === "agent") {
    return explicit;
  }
  // An explicitly-specified file action is an EXECUTION request. The
  // zero-tool CHAT/CODE lanes cannot create or read a file, yet a run that
  // produced only prose still reports termination "complete" — a false
  // success. Measured live: "create w.txt containing exactly one line:
  // installed-cli-ok ..." was classified CODE because the literal payload
  // contains "cli"/"install"; the model answered with a Python snippet
  // (zero tool calls) and the run exited 0 claiming completion while no
  // file existed. The payload is not a code-generation signal.
  if (planDirectOps(question) !== null) return "agent";
  // An explicit execution request is execution too ("run node --version",
  // "execute `pnpm test`"). The zero-tool lanes cannot run anything, and a
  // run that answered from memory still reported termination "complete".
  if (detectExecRequest(question)) return "agent";
  if (isCodeGenPrompt(question)) return "code";
  // A conversational SHAPE is not a zero-tool request. "List the actual
  // directory contents." reads like a question, so it was classified chat,
  // stripped of every tool, given the "you have no filesystem" system
  // prompt, and answered with a refusal — the exact false refusal this
  // build exists to remove. Anything that names workspace access keeps the
  // agent lane (and its tools).
  if (isExactAnswerPrompt(question)) return "chat";
  if (isConversationalPrompt(question) && !needsWorkspaceAccess(question)) return "chat";
  return "agent";
}

/** Parse leading execution-mode/approval/session flags out of ask args. */
export interface ParsedAskArgs {
  question: string;
  execMode?: AskExecMode;
  /** Explicit non-interactive authorization for approval-required actions. */
  yes: boolean;
  /** Session name for persistent conversation history (--session). */
  session?: string;
  /** Start the named session fresh instead of resuming it. */
  newSession: boolean;
  /** List stored sessions and exit (--sessions). */
  sessionsList: boolean;
  /** Read the question from a UTF-8 file (--prompt-file). */
  promptFile?: string;
  /** Structured output format (--json / --jsonl). */
  format: "text" | "json" | "jsonl";
  /** Both --json and --jsonl were passed. */
  conflict: boolean;
}

export function parseAskArgs(args: string[]): ParsedAskArgs {
  // Everything after a bare "--" is question text, matching the
  // lib/ask-output.ts contract used by the index.ts early dispatch.
  const separator = args.indexOf("--");
  const flagArgs = separator < 0 ? args : args.slice(0, separator);
  const rest = [...flagArgs];
  const json = flagArgs.includes("--json");
  const jsonl = flagArgs.includes("--jsonl");
  let execMode: AskExecMode | undefined;
  let yes = false;
  let session: string | undefined;
  let promptFile: string | undefined;
  let newSession = false;
  let sessionsList = false;
  const takeMode = (value: string | undefined): void => {
    if (value === "chat" || value === "code" || value === "agent") {
      execMode = value;
    }
  };
  // Flags are recognised ANYWHERE before "--", not only in a leading run.
  // `litt ask "append hello to notes.md" --yes` used to leave "--yes" inside
  // the question, which defeated deterministic routing (the planner saw a
  // trailing flag and gave up) and sent the raw flag to the model as prompt
  // text. Literal text that looks like a flag can be passed after "--".
  const questionWords: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const head = rest[i]!;
    if (head === "--chat") { execMode = "chat"; continue; }
    if (head === "--code") { execMode = "code"; continue; }
    if (head === "--agent") { execMode = "agent"; continue; }
    if (head === "--yes" || head === "-y") { yes = true; continue; }
    if (head === "--json" || head === "--jsonl") continue;
    if (head === "--sessions" || head === "--list-sessions") { sessionsList = true; continue; }
    if (head === "--new" || head === "--new-session") { newSession = true; continue; }
    if (head === "--prompt-file" && i + 1 < rest.length) {
      promptFile = rest[i + 1];
      i += 1;
      continue;
    }
    if ((head === "--session" || head === "--resume") && i + 1 < rest.length) {
      session = rest[i + 1];
      i += 1;
      continue;
    }
    if ((head === "--exec" || head === "--mode-exec") && i + 1 < rest.length) {
      takeMode(rest[i + 1]);
      i += 1;
      continue;
    }
    questionWords.push(head);
  }
  if (separator >= 0) questionWords.push(...args.slice(separator + 1));
  return {
    question: questionWords.join(" ").trim(),
    execMode,
    yes,
    session,
    promptFile,
    newSession,
    sessionsList,
    format: jsonl ? "jsonl" : json ? "json" : "text",
    conflict: json && jsonl,
  };
}

/** Env override for the execution lane (bridge/launcher use). */
export function execModeFromEnv(): AskExecMode | null {
  const raw = process.env.LITT_EXEC_MODE?.trim().toLowerCase();
  return raw === "chat" || raw === "code" || raw === "agent" ? raw : null;
}

/** Per-mode model override: LITT_MODEL_<MODE> beats LITT_MODEL. */
export function modelEnvForMode(mode: AskExecMode): string {
  return `LITT_MODEL_${mode.toUpperCase()}`;
}

// Date context is built per-call inside chatSystemPrompt()/CODE prompt —
// a long-lived process must never serve a stale calendar.
/**
 * CODE-mode system prompt.
 *
 * Exported so the identity/answer rules are testable exactly as the model
 * receives them — the "answers are generated, not executed" contract is a
 * prompt guarantee, not a post-hoc string edit.
 */
export const buildCodeSystemPrompt = () => `${buildDateContext()}

${LITT_COMPACT_IDENTITY}
You are LiTT in CODE mode. The user wants code produced directly in this reply.
Output the complete, runnable code plus a brief explanation. No tools are available: do not inspect the project, do not emit tool calls, and do not ask for files. If the request genuinely requires changing the project, say so plainly instead of pretending to edit anything.
${LITT_HONESTY_RULES}
If asked who you are, who made you, or what model/company serves this request, answer as LiTT (LiTTree Lab Studios) and name the serving provider/model — never claim a different assistant identity or developer.`;
const CODE_SYSTEM_PROMPT = buildCodeSystemPrompt;

export async function askCommand(args: string[], session?: RuntimeSession): Promise<number> {
  perfMark("ask:entry");
  const parsed = parseAskArgs(args);
  const { format, conflict } = parsed;
  const output = createAskOutput(format);
  const problem = (message: string) => {
    if (output.structured) console.error(message);
    else fail(message);
    return output.finish(1, "error", { message });
  };
  const explicitYes = parsed.yes || process.env.LITT_ASK_YES === "1";

  let question = parsed.question;
  if (parsed.promptFile) {
    try {
      question = fs.readFileSync(parsed.promptFile, "utf8").trim();
    } catch {
      return problem(`Cannot read prompt file: ${parsed.promptFile}`);
    }
    if (!question) return problem(`Prompt file is empty: ${parsed.promptFile}`);
  }

  if (parsed.sessionsList) {
    const sessions = listSessions();
    if (sessions.length === 0) {
      console.log("No saved sessions. Start one with: litt ask --session <name> \"your question\"");
      return 0;
    }
    for (const s of sessions) {
      console.log(`${s.name}  [${s.ws}]  (${s.turns} turns, updated ${s.updatedAt})`);
      console.log(`  ${s.preview || "(empty)"}`);
    }
    return 0;
  }

  if (conflict) return problem("Choose either --json or --jsonl.");
  if (!question) {
    return problem("Please provide a question. Example: litt ask \"How do I fix the build?\"");
  }

  // Capability questions are answered from the SAME registry the cockpit and
  // the gateway use — never by the model. `ask` used to skip this route, so a
  // local model invented protocols and denied capabilities it actually has.
  if (isCapabilityQuestion(question.trim().toLowerCase())) {
    const workspace = resolveProjectCwd();
    let mcpNames: string[] | undefined;
    try {
      mcpNames = (await configuredMcpServers({})).names;
    } catch {
      mcpNames = undefined;
    }
    const text = formatCapabilities(session?.getMode() ?? "act", {
      execution: resolveExecutionTarget() === "remote" ? "REMOTE" : "LOCAL",
      localOnly: resolveLocalOnly(),
      model: resolveModelDefault().selectedModel,
      ...(mcpNames ? { mcpServers: mcpNames } : {}),
      workspace,
      workspaceWritable: checkWorkspaceAccess(workspace).writable,
    });
    if (!output.structured) {
      header("LiTT Capabilities");
      console.log(text);
    }
    return output.finish(0, "complete", {
      content: text,
      rounds: 0,
      durationMs: 0,
      usage: { total_tokens: 0, available: true },
    });
  }

  // ─── Model-free utility fast path ────────────────────────────────
  // Calculator/time/date need no project, session, provider probe or
  // gateway. The entrypoint already skips those for this class of prompt;
  // answering here keeps the whole process off the 20s service-start path.
  {
    const earlyUtility = classifyUtilityIntent(question);
    if (
      earlyUtility &&
      (earlyUtility.kind === "calculator" || earlyUtility.kind === "time" || earlyUtility.kind === "date")
    ) {
      const started = Date.now();
      const lookup = await executeUtilityLookup(earlyUtility, async () => {
        throw new Error("model-free utility lane requires no tools");
      });
      if (lookup.satisfied) {
        const durationMs = Date.now() - started;
        if (output.structured) {
          output.event("utility.lookup", {
            kind: earlyUtility.kind,
            toolsUsed: [],
            durationMs,
          });
          return output.finish(0, "complete", {
            content: lookup.text,
            rounds: 0,
            durationMs,
            usage: { total_tokens: 0, available: true },
            provider: "utility-lane",
            model: "utility-lane",
            toolCalls: [],
            filesChanged: [],
          });
        }
        console.log(`${c.dim}Direct lookup (${earlyUtility.kind}) — no model call${c.reset}`);
        console.log(lookup.text);
        return 0;
      }
    }
  }

  const startCwd = resolveProjectCwd();
  let project = detectProject(startCwd);

  if (!project.hasPackageJson) {
    // Interactive runs recover through the canonical resolution pipeline
    // (recent → picker → discovery → scaffold).
    const canPrompt =
      !output.structured && Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (canPrompt) {
      const resolved = await resolveActiveProject({ cwd: startCwd });
      if (!resolved) {
        fail("No package.json found. Run this command from your project root.");
        return 1;
      }
      project = resolved.project;
    } else {
      // Non-interactive (--yes, --json/--jsonl, ssh/bridge/cron callers)
      // can never answer a picker, so resolveActiveProject() would only
      // return null and kill the command. It must ALSO not fall back to
      // "the one recent project": silently binding a task issued in
      // /tmp/x to an unrelated repo is how a run inspects and edits the
      // wrong files while reporting confident paths. The caller's cwd IS
      // the workspace for a standalone task — `litt ask` in an empty or
      // non-Node directory is a legitimate execution target, and the
      // sandbox, approval and verification gates are all rooted here.
      project = { ...project, rootDir: startCwd };
      if (!output.structured) {
        warn(`No project found — running this task in ${startCwd} as a standalone workspace.`);
      }
    }
  }

  if (!output.structured) header("LiTT Ask");

  // Execution lane: explicit flag/env wins, else auto-classify. CHAT and
  // CODE get a zero-tool registry — tool restriction is enforced by the
  // registry itself at runtime, not by prompt wording alone.
  const execMode = resolveAskExecMode(question, parsed.execMode ?? execModeFromEnv());

  // ─── Bounded project detection before verification ──────────────────
  // A request to run tests/build/typecheck in a directory with no
  // package.json can never succeed, no matter how many rounds the model
  // spends on it. Measured on the installed build: "Do the tests pass in
  // this project?" burned 42,612 tokens and 18 s in an empty directory
  // before failing. Report the missing configuration immediately instead.
  const asksForProjectVerification =
    /^(?:do|did|are|is|can)\b[^?]*\b(?:tests?|test\s+suite|build|suite)\b[^?]*\?/i.test(question) ||
    /\b(?:run|execute)\s+(?:the\s+)?(?:tests?|test\s+suite|build|typecheck|type[- ]check|lint)\b/i.test(question);
  if (asksForProjectVerification) {
    const verifyRoot = project.rootDir ?? startCwd;
    if (!fs.existsSync(path.join(verifyRoot, "package.json"))) {
      return problem(
        `No supported test/build configuration in ${verifyRoot} — there is no package.json, ` +
          `so no test, build or typecheck command can run. The task was NOT completed; ` +
          `nothing was executed and no result is being claimed.`,
      );
    }
  }
  perfMark("ask:after-project-detect");

  // A credential-less Ollama daemon is a real provider lane. Only drop to
  // heuristic analysis when neither hosted/BYOK credentials nor a proven
  // local model are available.
  const strictRouting = process.env.OLLAMA_ROUTE_STRICT === "1";
  const executionTarget = resolveExecutionTarget();
  const identityOnly = isIdentityQuestion(question);
  // Same rule one level down: a chat/code lane may answer directly ONLY
  // when the request does not need the workspace. Otherwise the read lane
  // and the tool list are nulled out and the model is asked to answer a
  // filesystem question from memory.
  const directAnswerOnly =
    (execMode !== "agent" && !needsWorkspaceAccess(question)) || isExactAnswerPrompt(question);
  // The CLI entrypoint's auth gate remains authoritative. After admission,
  // a fully bound LOCAL plan needs only the existing ExecutionGateway, not
  // a model/catalog/context window. Strict endpoint and REMOTE modes keep
  // their current behavior, as do ambiguous and conversational requests.
  const localDirectOpsPlan =
    executionTarget === "local" && !strictRouting && !identityOnly && !directAnswerOnly
      ? planDirectOps(question)
      : null;
  const providerConfigured = !strictRouting && hasAnyProviderKey();
  // ─── Deterministic lane resolution (before ANY provider probe) ────
  // A request that a deterministic lane can answer in full never needs a
  // model, so it must never pay for the provider probe (up to
  // PROBE_TIMEOUT_MS, and on Android that was the dominant cold-start cost).
  // Resolve all three deterministic shapes here, once, and reuse them at
  // dispatch time so the decision made before the probe is the same one
  // that runs the lane:
  //   1. direct-ops   — calculator, git status, fully-bound commands
  //   2. sequential   — a decomposed multi-step request of known tools
  //   3. read lane    — a single request fully covered by read tools
  const deterministicOpsPlan = localDirectOpsPlan ??
    (!identityOnly && !directAnswerOnly ? planDirectOps(question) : null);
  // A conditional repair loop ("run the tests; if they fail, fix them")
  // is not a fixed sequence of known operations: decomposing it made the
  // run execute the first step, report the failure and stop. Those requests
  // go to the agent loop, which can actually repair and re-verify.
  const deterministicSequential =
    !identityOnly && !directAnswerOnly && !deterministicOpsPlan && !isConditionalRepairRequest(question)
      ? decomposeSequentialRequest(question)
      : null;
  // Read coverage is checked even when the prompt also decomposes into
  // clauses: a single read-only inspection often contains several sentences
  // ("Read package.json …. Identify the name and build scripts. Do not modify
  // anything."), and decomposition used to win, sending a fully-answerable
  // read through the model for several rounds. Measured live 2026-12-08: 3
  // redundant inspect_package calls, 6 rounds. A fully-covered read is the
  // more specific classification and takes precedence below.
  // Computed even when direct ops also matched: a fully-covered READ is
  // presented by the read lane's own formatters (real file bytes, real
  // directory names), which is strictly better than a bare tool message.
  // A read match can only cover read-only clauses, so it never shadows a
  // mutation the direct planner would perform.
  const deterministicReadMatch =
    !identityOnly && !directAnswerOnly ? matchReadTools(question) : null;
  // Inspection and directory-explanation matches carry their own evidence
  // set and MUST run it: left to the agent loop, the model picked a single
  // identity tool and answered from that. A forced match keeps the
  // deterministic calls and still asks the model to explain them.
  const deterministicReadPlan =
    deterministicReadMatch && (!deterministicReadMatch.needsSynthesis || deterministicReadMatch.forceDeterministicEvidence)
      ? deterministicReadMatch
      : null;
  // Only model-FREE lanes may skip the probe. Two neighbours stay out:
  //   - a sequential request is decomposed deterministically but each step
  //     still runs through runAgentLoop, so it keeps probe + modelRuntime;
  //   - the identity answer is template text, but the cockpit prints the
  //     routed provider/model line with it (ask-model-selection asserts that
  //     contract), so it keeps the route it has always had.
  // A forced-evidence match is NOT model-free: its calls are deterministic
  // but the ANSWER is an explanation the model must write over that
  // evidence. Counting it as deterministic skipped the provider probe,
  // left `model` null, and printed the raw listing as the "explanation".
  const deterministicOnly = Boolean(
    deterministicOpsPlan ||
    (deterministicReadPlan && !deterministicReadPlan.forceDeterministicEvidence),
  );
  perfMark("ask:before-local-lane-probe");
  const localLane = deterministicOnly || providerConfigured ? null : await probeLocalLane();
  perfMark("ask:after-local-lane-probe");
  const resolvedDefault = resolveModelDefault();
  const persistedPrefs = loadModelPrefs(getDefaultPrefsPath());
  // Per-mode model pin: LITT_MODEL_CHAT / LITT_MODEL_CODE / LITT_MODEL_AGENT
  // beat the generic LITT_MODEL so each lane can run its verified best.
  // resolveModelDefault already covers env LITT_MODEL/OPENROUTER_MODEL,
  // the account-synced cache, legacy prefs, and the built-in local default.
  const modeModelEnv = modelEnvForMode(execMode);
  const modeModelOverride = process.env[modeModelEnv]?.trim() || null;
  const selectedModel = modeModelOverride || resolvedDefault.selectedModel;
  // A per-mode env pin is an explicit operator choice (same class as
  // resolvedDefault.source === "environment"): the strict router validates
  // it and fails without substitution, so the stored-selection block
  // below only applies when no explicit override is in effect.
  if (!deterministicOnly && !modeModelOverride) {
    const selectionIssue = modelSelectionResolutionIssue(resolvedDefault, executionTarget);
    if (selectionIssue) return problem(selectionIssue);
  }

  if (!deterministicOnly && !providerConfigured && !localLane?.available) {
    if (strictRouting) {
      fail(`PC inference unavailable: ${localLane?.reason ?? "No permitted endpoint reachable"}`);
      return 1;
    }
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

  // ─── Request verification (pre-flight) ──────────────────────────
  // An edit request that names a file which does not exist is a request
  // error. Left to the model, the measured behaviour was to invent the
  // file (`missing-file.js`, 29 junk bytes) and run a build.
  const missingEditPath = missingEditTarget(question, projectRoot);
  if (missingEditPath) {
    fail(`Cannot edit ${missingEditPath}: no such file in ${projectRoot}.`);
    console.log(`${c.dim}  Name an existing file, or ask to create it. Nothing was changed.${c.reset}`);
    return 1;
  }
  // Snapshot the request's own existing targets so completion can be
  // checked against the user's actual request, not just tool success.
  const requestedEdit = isEditRequest(question);
  const requestedTargets = requestedEdit ? snapshotExistingTargets(question, projectRoot) : [];

  // Persistent conversation: --session NAME resumes stored history,
  // --new starts the named session over. History is replayed through
  // compactHistory so small context windows stay bounded.
  let askSession: AskSession | null = null;
  if (parsed.session) {
    askSession = parsed.newSession ? null : loadSession(parsed.session, projectRoot);
    if (!askSession) {
      askSession = createSession(parsed.session, projectRoot, execMode, selectedModel);
    } else {
      askSession.execMode = execMode;
      askSession.model = selectedModel;
    }
  }
  // index.ts binds session commands to resolveActiveProject()'s result,
  // whose non-interactive path falls back to the most recent project.
  // This command's standalone-workspace policy (above) says the caller's
  // cwd IS the workspace — a session rooted elsewhere writes files into
  // an unrelated repo while this function reports the cwd. Rebind a
  // fresh session when they disagree; a matching session is reused so
  // cancellation, mission persistence and the event bus stay shared.
  const sessionCwd =
    session && typeof session.getCwd === "function" ? session.getCwd() : null;
  const sess =
    sessionCwd !== null && path.resolve(sessionCwd) !== path.resolve(projectRoot)
      ? createRuntimeSession({ cwd: projectRoot, mode: session!.getMode() })
      : (session ?? createRuntimeSession({ cwd: projectRoot, mode: "act" }));

  // The effective mode comes from the session, which carries the --mode
  // flag (index.ts builds it from dispatch). It is never hardcoded here:
  // PLAN must reach the execution policy layer so the gateway denies
  // mutations, and ACT must ask a real human instead of auto-approving.
  const mode = sess.getMode();

  // Genuine human approval through the existing ApprovalBridge.
  // Interactive TTY: a prompt drives the bridge and the human decides.
  // Non-interactive: the loop declares headless interaction and the
  // gateway's policy layer denies approval-required actions (fail closed).
  // Structured (--json/--jsonl) output is always non-interactive so events
  // stay machine-readable. --yes runs reach the explicitYes policy branch.
  const interactive = !output.structured && Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const approvalBridge = new ApprovalBridge();
  let closeApprovalPrompt: (() => void) | null = null;
  let onApprovalRequired: (
    request: ExecutionRequest,
    risk: RiskAssessment | null,
  ) => Promise<boolean>;
  if (interactive) {
    closeApprovalPrompt = driveApprovalBridgeFromTty(approvalBridge);
    onApprovalRequired = (request, risk) => approvalBridge.request(request, risk);
  } else if (explicitYes) {
    // --yes is explicit operator authorization for approval-required work on
    // this invocation. Dangerous/destructive risk is NEVER auto-approved.
    //
    // Non-shell mutating tools arrive with risk=null, so risk alone cannot
    // decide them. `project.run` stays outside this allowlist on purpose: an
    // arbitrary argv with no risk assessment is exactly the case where an
    // automatic yes must not substitute for a human. Project-script tools
    // (build/check/test) and write_file (path-safety enforced by its handler)
    // are approved, which is what a headless deterministic run needs.
    onApprovalRequired = async (request, risk) => headlessApproves(request, risk);
  } else {
    onApprovalRequired = async () => false;
  }

  // The session's own store/shell/executor — the ONE canonical runtime
  // host for this process. ask() used to build a second, disconnected
  // store/shell/executor/gateway here, which meant a `litt ask` running
  // inside an existing session (e.g. a future TUI /ask) shared none of
  // that session's cancellation, mission persistence, or event bus.
  const store = sess.getStore();
  const shell = sess.getShell();
  // CHAT/CODE lanes register ZERO tools: a weak local model that imitates
  // the tool-call protocol produces "unknown tool" noise for no benefit —
  // and the empty registry is the runtime enforcement, not a prompt hint.
  // AGENT keeps the full default surface; the gateway still gates every
  // call (policy, approval, path safety). Exact-answer prompts need no
  // repository evidence either way (observed: `Reply with exactly...` ->
  // project.check), so they get the zero-tool registry in every lane.
  //
  // The agent-mode registry comes from sess.getDefaultTools() — the SAME
  // accessor the cockpit (controller.ts) builds its gateway from — rather
  // than a second, hand-built ToolRegistry(BROWSER_TOOL_ENTRIES) that
  // happened to compute the same content. Two independently-maintained
  // copies of "what tools exist" is exactly the shape of bug fixed
  // elsewhere this session (machine-lane, intent-router): they agree
  // today and silently drift the next time either one changes.
  const tools = directAnswerOnly
    ? new ToolRegistry({}, { includeDefaults: false })
    : sess.getDefaultTools();
  // ask's own ToolRegistry (exact-answer/lane scoping) and its own
  // TTY-driven ApprovalBridge both need a gateway built for THIS call —
  // createGateway still shares the session's shell/executor/store rather
  // than forking a second host for them.
  perfMark("ask:before-create-gateway");
  const gateway = sess.createGateway(tools, onApprovalRequired);
  perfMark("ask:after-create-gateway");

  // ─── MCP tools ────────────────────────────────────────────────────
  // Configured MCP servers (see lib/mcp) register into THIS registry, so
  // their tools go through the same gateway/approval/policy path as every
  // built-in tool. No config means one ENOENT read and no child processes.
  // A broken server is reported, never fatal; it simply contributes no
  // tools, and the run continues with real capabilities only.
  perfMark("ask:before-mcp");
  const mcpReport = directAnswerOnly ? null : await registerMcpTools(tools);
  perfMark("ask:after-mcp");
  if (mcpReport && mcpReport.degraded) {
    for (const server of mcpReport.servers.filter((s) => !s.connected)) {
      console.error(`${c.yellow}!${c.reset} MCP server ${server.name} unavailable: ${server.error ?? "unknown error"}`);
    }
    for (const error of mcpReport.configErrors) {
      console.error(`${c.yellow}!${c.reset} MCP config: ${error}`);
    }
  }
  if (mcpReport) {
    process.once("exit", () => {
      void mcpReport.dispose();
    });
  }

  // ─── MACHINE lane — parity with the cockpit ────────────────────────
  // The identical request used to behave differently by entry point:
  // "check my PC health" ran real local commands in the TUI and went to
  // the model in `litt ask`. The lane, the refusal rules and the
  // read-only auto-approval boundary are the SAME code the cockpit uses;
  // only the rendering differs.
  const machineMatch = matchMachineLane(question);
  if (machineMatch) {
    const machineReadOnly = machineMatch.readOnly === true;
    const machineGateway = machineReadOnly
      ? sess.createGateway(tools, async (request, approvalRisk) => {
          if (request.toolId === "project.run") {
            const requested = commandFromInputs(request.inputs);
            if (requested && isProvablyReadOnly(requested)) return true;
          }
          return onApprovalRequired(request, approvalRisk);
        })
      : gateway;
    const machineStartedAt = Date.now();
    const results: MachineCommandResult[] = [];
    for (const cmd of machineMatch.commands) {
      const refusal = refusalReason(cmd, { readOnly: machineReadOnly });
      if (refusal) {
        results.push({
          command: cmd,
          result: {
            status: "failed",
            success: false,
            message: `Refused: ${refusal}`,
            data: { code: machineReadOnly ? "READ_ONLY_REFUSED" : "DESTRUCTIVE_REFUSED" },
          },
          ms: 0,
          locus: "local",
        });
        continue;
      }
      const t0 = Date.now();
      let result: ToolResult;
      try {
        const gr = await machineGateway.execute({
          toolId: "project.run",
          inputs: { command: cmd.command, args: cmd.args },
          cwd: projectRoot,
          mode,
          identity: {
            tenantId: "cli-tenant",
            userId: "cli-user",
            actorId: "cli-user",
            trusted: false,
            // Headless with no approver means SEC-4 refuses before any
            // callback is consulted, which would make every local
            // diagnostic fail in `litt ask` while the same request works
            // in the cockpit. For this lane the approver below IS the
            // consent channel, and it grants ONLY commands proven
            // read-only; anything else is handed to onApprovalRequired,
            // which still refuses without --yes.
            interaction: machineReadOnly ? "interactive" : (interactive || explicitYes ? "interactive" : "headless"),
          },
        });
        result = gr.result;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        result = { status: "failed", success: false, message: msg, data: { error: msg } };
      }
      results.push({ command: cmd, result, ms: Date.now() - t0, locus: "local" });
    }

    const machineText = results.map((r) => formatMachineResult(r)).join("\n\n");
    const machineOk = results.every((r) => r.result.success);
    const machineDurationMs = Date.now() - machineStartedAt;

    if (askSession) {
      askSession.messages.push({ role: "user", content: question, ts: Date.now() });
      askSession.messages.push({
        role: "assistant",
        content: machineText,
        ts: Date.now(),
        termination: machineOk ? "complete" : "failed",
      });
      if (askSession.messages.length > 400) {
        askSession.messages = askSession.messages.slice(-400);
      }
      try {
        if (parsed.newSession) saveSession(askSession);
        else saveSessionTurn(askSession);
      } catch { /* session save must not fail the ask */ }
    }

    if (output.structured) {
      for (const r of results) {
        output.event("tool.result", {
          toolId: "project.run",
          success: r.result.success,
          message: r.result.message,
          durationMs: r.ms,
        });
      }
      return output.finish(machineOk ? 0 : 1, machineOk ? "complete" : "failed", {
        content: machineText,
        rounds: 0,
        durationMs: machineDurationMs,
        usage: { total_tokens: 0, available: true },
        provider: "local-machine-lane",
        model: "local-machine-lane",
        toolCalls: results.map(({ command, result, ms }) => ({
          toolId: "project.run",
          toolCallId: `machine_${command.raw}`,
          durationMs: ms,
          status: result.status,
          success: result.success,
          message: result.message,
        })),
        filesChanged: [],
      });
    }
    console.log(`${c.dim}LOCAL machine lane — no model call (${machineDurationMs}ms)${c.reset}`);
    console.log(machineText);
    return machineOk ? 0 : 1;
  }

  // ─── DOCUMENTS — PDF/DOCX/TXT/MD/JSON/CSV become bounded context ───
  // Same pipeline as the cockpit's /attach: text documents are extracted,
  // page-referenced and bounded; images are left for the vision lane. The
  // question variable carries the context from here on, so every lane
  // below sees the document while the receipt stays honest about what
  // was included.
  {
    // Public PDF URLs are downloaded first (SSRF-safe, signature-checked),
    // then read by the same unpdf extractor as a local attachment. Without
    // this, web.fetch decoded the binary as text and PDFs were refused.
    const downloadedPdfs: string[] = [];
    for (const url of extractPdfUrls(question).slice(0, 2)) {
      const got = await downloadPdf(url, { cwd: projectRoot });
      if (!got.ok) return problem(`Cannot download the PDF at ${url}: ${got.error}`);
      downloadedPdfs.push(got.path);
      if (!output.structured) {
        console.log(`${c.dim}downloaded ${got.bytes} bytes from ${url}${c.reset}`);
      }
    }

    // Only explicitly marked paths (quoted, @path, file://) are treated as
    // inline attachments. A plain mention like "read package.json" is an
    // ordinary request for the existing lanes, not a document to ingest.
    const referenced = extractAttachmentPaths(question, { cwd: projectRoot, requireMarker: true });
    const documents = [
      ...referenced.paths.filter((p) => attachmentKindOf(p) !== "image"),
      ...downloadedPdfs.filter((p) => !referenced.paths.includes(p)),
    ];
    if (documents.length > 0) {
      const prepared = await prepareAttachments(documents);
      if (prepared.context) {
        const stripped = referenced.rest.trim();
        question = `${prepared.context}\n\n${stripped || "Summarize the attached document(s)."}`;
      }
      if (!output.structured) {
        for (const note of prepared.notes) console.log(`${c.dim}${note}${c.reset}`);
      }
      if (!prepared.context && prepared.failures.length > 0) {
        return problem(
          `Cannot read the attached document(s):\n${
            prepared.failures.map((f) => `  ${f.path} — ${f.reason}`).join("\n")
          }`,
        );
      }
    }
  }

  // ─── VISION lane — attached images are served by the local vision model ───
  // Runs before the utility/chat paths because those lanes cannot see an
  // image at all: a screenshot would reach the coding model as a path in
  // prose and produce either "I can't see images" or an invented
  // description. Scoping (which requests count as vision, and which
  // implementation requests must keep their normal route) lives in
  // lib/vision-lane.ts and is shared with the cockpit.
  {
    const visionStartMs = Date.now();
    const vision = await runVisionLane(question, {
      cwd: projectRoot,
      onStatus: (text) => {
        if (!output.structured) console.log(`${c.dim}${text}${c.reset}`);
      },
    });
    if (vision.kind === "failed") return problem(vision.message);
    if (vision.kind === "completed") {
      const durationMs = Date.now() - visionStartMs;
      if (askSession) {
        askSession.messages.push({ role: "user", content: question, ts: Date.now() });
        askSession.messages.push({
          role: "assistant",
          content: vision.result.text,
          ts: Date.now(),
          termination: "complete",
        });
        if (askSession.messages.length > 400) {
          askSession.messages = askSession.messages.slice(-400);
        }
        try {
          if (parsed.newSession) saveSession(askSession);
          else saveSessionTurn(askSession);
        } catch { /* session save must not fail the ask */ }
      }
      if (output.structured) {
        output.event("vision.analysis", {
          lane: vision.target.laneId,
          tag: vision.target.tag,
          locus: vision.target.locus,
          task: vision.request.task,
          contextWindow: vision.target.contextWindow,
          images: vision.loaded.images.map((i) => ({ name: i.name, bytes: i.bytes })),
          skipped: vision.loaded.failures,
          notes: vision.notes,
          durationMs,
          timing: vision.result.timing,
          usage: vision.result.usage,
        });
        return output.finish(0, "complete", {
          content: vision.result.text,
          rounds: 1,
          durationMs,
          usage: {
            total_tokens: vision.result.usage.completionTokens ?? 0,
            available: vision.result.usage.completionTokens !== null,
          },
          provider: "vision-lane",
          model: vision.target.laneId,
          toolCalls: [],
          filesChanged: [],
        });
      }
      console.log(vision.result.text);
      console.log(`${c.dim}${formatVisionReceipt(vision)}${c.reset}`);
      for (const note of vision.notes) console.log(`${c.dim}${note}${c.reset}`);
      return 0;
    }
  }

  // ─── UTILITY lane — the same direct-lookup fast path the TUI uses ───
  // Trivial factual lookups (weather/time/date/calculator/business-
  // hours/local-place) are answered by ONE bounded realtime tool call —
  // or pure local computation — instead of auth resolution, model
  // routing, and an agent loop. This runs BEFORE all of that, so a
  // weather question costs one HTTPS fetch, not a model round trip.
  //
  // Scope: skipped for CODE mode (the user explicitly wants model
  // output). Auto-classified "agent" queries still get the lane — a
  // weather/date/calculator question is trivial regardless of which
  // lane the classifier picked, and this is where the <5s target lives.
  // A declined classification or an unsatisfied lookup falls through
  // untouched — identical contract to the TUI lane.
  if (execMode !== "code") {
    const utilityMatch = classifyUtilityIntent(question);
    if (utilityMatch) {
      const utilityStartMs = Date.now();
      const utilityToolCalls: Array<{
        toolId: string;
        toolCallId: string;
        durationMs: number;
        result: ToolResult;
      }> = [];
      const lookup = await executeUtilityLookup(utilityMatch, async (toolId, args) => {
        const t0 = Date.now();
        const gr = await gateway.execute({
          toolId,
          inputs: args,
          cwd: projectRoot,
          mode,
          identity: {
            tenantId: "cli-tenant",
            userId: "cli-user",
            actorId: "cli-user",
            trusted: false,
            interaction: interactive ? "interactive" : "headless",
          },
        });
        utilityToolCalls.push({
          toolId,
          toolCallId: `tc_utility_${utilityToolCalls.length}`,
          durationMs: Date.now() - t0,
          result: gr.result,
        });
        return gr.result;
      });
      if (lookup.satisfied) {
        const durationMs = Date.now() - utilityStartMs;
        if (askSession) {
          askSession.messages.push({ role: "user", content: question, ts: Date.now() });
          askSession.messages.push({
            role: "assistant",
            content: lookup.text,
            ts: Date.now(),
            termination: "complete",
          });
          if (askSession.messages.length > 400) {
            askSession.messages = askSession.messages.slice(-400);
          }
          try {
            if (parsed.newSession) saveSession(askSession);
            else saveSessionTurn(askSession);
          } catch { /* session save must not fail the ask */ }
        }
        if (output.structured) {
          output.event("utility.lookup", {
            kind: utilityMatch.kind,
            toolsUsed: lookup.toolsUsed,
            durationMs,
          });
          return output.finish(0, "complete", {
            content: lookup.text,
            rounds: 0,
            durationMs,
            usage: { total_tokens: 0, available: true },
            provider: "utility-lane",
            model: "utility-lane",
            toolCalls: utilityToolCalls.map(({ toolId, toolCallId, durationMs: d, result }) => ({
              toolId,
              toolCallId,
              durationMs: d,
              status: result.status,
              success: result.success,
              message: result.message,
            })),
            filesChanged: [],
          });
        }
        console.log(`${c.dim}Direct lookup (${utilityMatch.kind}) — no model call${c.reset}`);
        console.log(lookup.text);
        return 0;
      }
      // Unsatisfied — nothing was rendered; the normal path below runs
      // exactly as if the lane did not exist.
    }
  }

  // ─── Deterministic greeting — bare small talk, ZERO model call ────
  // "hello" on a cold 3 GB-GPU local model measured ~33s (model load +
  // full tool-schema prompt eval). A bare greeting needs neither —
  // answer it directly, same contract as the TUI local fast lane.
  // Exact-match only: "hello, fix the build" falls through untouched.
  const greetingReply = matchGreeting(question);
  if (greetingReply) {
    if (askSession) {
      askSession.messages.push({ role: "user", content: question, ts: Date.now() });
      askSession.messages.push({
        role: "assistant",
        content: greetingReply,
        ts: Date.now(),
        termination: "complete",
      });
      if (askSession.messages.length > 400) {
        askSession.messages = askSession.messages.slice(-400);
      }
      try {
        if (parsed.newSession) saveSession(askSession);
        else saveSessionTurn(askSession);
      } catch { /* session save must not fail the ask */ }
    }
    if (output.structured) {
      return output.finish(0, "complete", {
        content: greetingReply,
        rounds: 0,
        durationMs: 0,
        usage: { total_tokens: 0, available: true },
        provider: "local",
        model: "local",
        toolCalls: [],
        filesChanged: [],
      });
    }
    console.log(`${c.dim}Local greeting — no model call${c.reset}`);
    console.log(greetingReply);
    return 0;
  }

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
    perfMark("ask:before-authstate");
    const authSession = getAuthSession();
    const authState = await authSession.getAuthState();
    perfMark("ask:after-authstate");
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
    // Deterministic lanes need no model, no catalog and no context window;
    // a modelRuntime here would only re-probe the daemon (policy.kind ===
    // "local-required") before the deterministic dispatch, which is exactly
    // the redundant probe this change removes.
    const modelRuntime = deterministicOnly ? null : new ModelRuntime(authState.signedIn && !hasLocalKey);

    // Determine whether the local daemon must serve this request.
    // When executionTarget=local (LITT_LOCAL_MODE=1, --local, or default),
    // the local daemon (Ollama/LM Studio) is the ONLY provider lane.
    // A persisted or env-selected remote model is never used in LOCAL mode.
    const requestedLocalModel = resolveRequestedLocalModel(
      resolvedDefault.selectedModel,
      modeModelOverride ?? process.env.LITT_MODEL,
    ).model;
    const policy = localRoutePolicy({
      executionTarget,
      localOnly,
      signedIn: authState.signedIn,
      requestedLocalModel,
      hasCloudCredential: hasLocalKey,
    });

    // Catalog discovery/health refresh is only meaningful for the remote
    // lane. In local-required mode routeLocal() picks from the daemon's own
    // /api/tags (already fetched by probeLocalLane) — refresh() would just
    // re-fetch /api/tags and POST /api/show for every unknown model,
    // adding hundreds of ms of pure latency to every local ask.
    if (modelRuntime && policy.kind !== "local-required") {
      await modelRuntime.refresh();
    }
    abort.signal.throwIfAborted();

    let routed: ReturnType<ModelRuntime["route"]> | undefined;
    let routingMode: ResolvedModelDefault["routingMode"] | undefined;
    let servedContextWindow: number | null = null;
    let contextReroute: string | null = null;
    if (modelRuntime && policy.kind === "local-required") {
      // LOCAL mode: route through the local daemon.
      perfMark("ask:before-local-lane-2");
      const lane = await probeLocalLane();
      perfMark("ask:after-local-lane-2");
      // Per-model /api/show facts (effective num_ctx + capabilities),
      // cached ~30s — one parallel batch, never throws, empty map when
      // the daemon cannot answer (unknown stays unknown, never guessed).
      const modelInfo = await probeLocalModelInfo(lane);
      perfMark("ask:after-model-info");
      const neededTokens = estimateAskContextTokens({
        question,
        priorMessages: askSession ? sessionPriorMessages(askSession) : [],
        // Measure the tool list the way the prompt renders it (compact for
        // every local Ollama lane). Estimating from the full JSON schemas
        // overstated the request ~4× and forced an unnecessary 8k -> 16k
        // context reroute on every agent turn (measured 2026-12-08).
        toolsJson: buildToolList(tools.list(), true),
        execMode,
      });
      // Context-aware routing: when the resolved model's PROVEN window is
      // smaller than this request needs, serve the smallest installed
      // model that provably fits instead of hitting an HTTP 400 mid-run.
      // The reroute is always announced (warn + stats) — never silent.
      let effectiveRequested = requestedLocalModel;
      // Casual chat turns on the never-chosen built-in default serve
      // from the smallest installed fast build — the 3.5 GB builder
      // cannot fully fit a 3 GB GPU and cold load + tool-schema eval
      // measured ~33s. Any explicit selection (env/prefs/account/
      // per-mode override) is honoured untouched; agent/code lanes
      // keep the resolved model.
      if (
        execMode === "chat" &&
        resolvedDefault.source === "built-in" &&
        !modeModelOverride &&
        !process.env.LITT_MODEL
      ) {
        effectiveRequested = preferredFastLocalModel(lane) ?? effectiveRequested;
      }
      const first = resolveLocalModel(lane, effectiveRequested, modelInfo);
      if (first.ok) {
        servedContextWindow = first.resolution.contextWindow ?? null;
        const ctx = first.resolution.contextWindow;
        if (ctx != null && ctx < neededTokens) {
          const alt = selectContextFitModel(
            lane.models, modelInfo, neededTokens, execMode === "agent",
          );
          if (alt && alt !== first.resolution.tag) {
            contextReroute = `${first.resolution.tag} -> ${alt}`;
            effectiveRequested = `ollama:${alt}`;
            const second = resolveLocalModel(lane, effectiveRequested, modelInfo);
            if (second.ok) servedContextWindow = second.resolution.contextWindow ?? null;
          } else if (!alt) {
            return problem(
              `Local model "${first.resolution.tag}" has a ${ctx}-token context window ` +
              `but this request needs ~${neededTokens} tokens (estimated). ` +
              `No installed model has a proven larger window — install a bigger-context ` +
              `build (e.g. litt-builder:16k) or shorten the request.`,
            );
          }
        }
      }
      if (contextReroute && !output.structured) {
        warn(`context reroute: ${contextReroute} (~${neededTokens} tokens needed)`);
      }
      routed = modelRuntime.routeLocal(lane, effectiveRequested, modelInfo);
      routingMode = "fixed";
    } else if (modelRuntime) {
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
    const model = routed === undefined ? undefined : resolveProviderAdapter(routed, {
      tools: tools.list(),
      routingMode: routingMode === "fixed" ? "fixed" : "auto",
      idleStallMs: resolveIdleStallMs(),
    });
    inFlightModel = model ? model as { cancel?: () => void } : null;

    output.event("run.started", { provider: model?.providerId ?? "local", model: model?.configuredModel ?? null });
    if (!output.structured) {
      if (model) {
        console.log(`${c.dim}Default: ${modelDefaultDisplayLabel(resolvedDefault)}${c.reset}`);
        console.log(`${c.dim}Provider: ${providerLabel(model.providerId)} | Model: ${model.configuredModel}${c.reset}`);
      } else {
        console.log(`${c.dim}Local deterministic execution — no model call${c.reset}`);
      }
      console.log(`${c.cyan}▶${c.reset} Asking: ${c.bold}${question}${c.reset}\n`);
    }

    const toolCallFilter = createToolCallStreamFilter();
    // Did any model prose actually reach the terminal? A synthesized answer
    // (evidence fallback, duplicate refusal, max-rounds receipt) is NOT
    // streamed — it only exists in result.content. Measured live: "Analyze
    // the project structure" answered from project.profile's real result and
    // printed nothing, so a correct answer looked like a silent failure.
    let streamedAny = false;
    const writeDelta = (text: string) => {
      if (!text || abort.signal.aborted) return;
      streamedAny = true;
      if (output.structured) output.event("model.delta", { text });
      else process.stdout.write(text);
    };
    const askStartedAt = Date.now();
    let firstDeltaAt = 0;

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

    const loopOptions: AgentLoopOptions = {
      get model() {
        if (!model) throw new Error("Model adapter unavailable for a model-backed request");
        return model;
      },
      tools,
      shell,
      gateway,
      cwd: projectRoot,
      userId: "cli-user",
      mode,
      abortSignal: abort.signal,
      // Non-interactive runs declare headless interaction so the gateway's
      // policy layer denies approval-required actions (fail closed).
      // --yes runs "interactive" so approvals reach the policy callback
      // above; plain headless stays fail-closed at the provider.
      interaction: interactive || explicitYes ? "interactive" : "headless",
      maxRounds: 12,
      totalTimeoutMs: Number(process.env.LITT_ASK_TIMEOUT_MS) > 0
        ? Number(process.env.LITT_ASK_TIMEOUT_MS)
        : 120000, // 2 min default — override with LITT_ASK_TIMEOUT_MS for slow local models
      systemPrompt: execMode === "chat"
        ? chatSystemPrompt()
        : execMode === "code"
          ? CODE_SYSTEM_PROMPT()
          : undefined,
      directAnswer: directAnswerOnly,
      // Size the compact input budget from the model actually serving the
      // turn, leaving room for native tool schemas and the reply. The old
      // fixed 2400-token default was smaller than the system prompt, so
      // pruning deleted the tool result and the model re-ran the call.
      contextBudget: servedContextWindow && servedContextWindow > 0
        ? Math.max(1600, servedContextWindow - 3000)
        : undefined,
      priorMessages: askSession ? sessionPriorMessages(askSession) : undefined,
      projectContext: {
        name: String(project.packageJson?.name ?? "unnamed"),
        root: project.rootDir,
        branch: project.gitBranch ?? "unknown",
        sha: project.gitSha ?? null,
        authenticated: authState.signedIn,
        authEmail: authState.email,
        authProvider: authState.signedIn ? "Clerk OAuth" : null,
        remoteUrl,
      },
      store,
      onModelStream: (event) => {
        if (event.type === "delta") {
          if (!firstDeltaAt) firstDeltaAt = Date.now();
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
    };

    // Compound sequential requests ("create X, then print it, then …")
    // are decomposed deterministically and each clause runs through the
    // SAME gated loop — every mutation/exec/evidence gate still applies
    // per step. Prior step prompts+answers are replayed as priorMessages
    // so later steps see real context. Stops at the first step that does
    // not reach "complete" — never builds on unverified state.
    // Deterministic direct-ops path: when EVERY clause of the request
    // maps to a fully-parameterized operation (create/read/list file,
    // literal command, git status/diff, text replace, trailing report),
    // execute it directly through the SAME gateway — no model call, no
    // stochastic tool-call formatting. Policy/approval/path checks are
    // identical; only the planner differs. Anything not fully covered
    // falls through to the sequential/model paths unchanged.
    const runDirectOps = async (ops: DirectOp[]): Promise<AgentLoopResult> => {
      const startedAt = Date.now();
      const toolCalls: AgentLoopResult["toolCalls"] = [];
      const lines: string[] = [];
      let allOk = true;
      const execOne = async (
        toolId: string,
        inputs: Record<string, unknown>,
        label: string,
      ): Promise<{ success: boolean; message: string; data: Record<string, unknown> }> => {
        const toolCallId = `direct_${Date.now()}_${toolCalls.length}`;
        if (output.structured) {
          output.event("tool.requested", { toolId, toolCallId });
        } else {
          console.log(`\n${c.blue}○${c.reset} ${c.bold}${label}${c.reset} ${c.dim}(${toolId})${c.reset}`);
        }
        const t0 = Date.now();
        let result: { success: boolean; message: string; data: Record<string, unknown>; status?: string };
        try {
          const gr = await gateway.execute({
            toolId,
            inputs,
            cwd: projectRoot,
            mode,
            identity: {
              tenantId: "cli-tenant",
              userId: "cli-user",
              actorId: "cli-user",
              trusted: false,
              interaction: interactive || explicitYes ? "interactive" : "headless",
            },
            toolCallId,
          });
          result = gr.result;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          result = { success: false, message: msg, data: { error: msg }, status: "failed" };
        }
        const durationMs = Date.now() - t0;
        toolCalls.push({
          toolCallId,
          toolId,
          toolName: toolId,
          inputs,
          result: {
            status: (result.status as ToolResult["status"]) ?? (result.success ? "success" : "failed"),
            success: result.success,
            message: result.message,
            data: result.data ?? {},
          },
          durationMs,
        });
        if (output.structured) {
          output.event("tool.result", {
            toolId,
            success: result.success,
            message: result.message,
            durationMs,
            toolCallId,
          });
        } else {
          const icon = result.success ? `${c.green}✓${c.reset}` : `${c.red}✗${c.reset}`;
          console.log(`${icon} ${toolId}: ${result.message}`);
        }
        return { success: result.success, message: result.message, data: result.data ?? {} };
      };

      for (const op of ops) {
        abort.signal.throwIfAborted();
        if (op.kind === "report") continue;
        // "then run it": the target is the file this request just wrote.
        // Verify it exists on disk before executing, pick the first
        // runtime actually on PATH, and dispatch project.run through the
        // same gateway — a missing file or missing interpreter is an
        // honest failure, never a fabricated run.
        if (op.kind === "run_file") {
          const target = resolveRunnableFile(projectRoot, op.path);
          if (!target.ok) {
            allOk = false;
            lines.push(`✗ ${op.label}: ${target.reason}`);
            if (!output.structured) console.log(`\n${c.red}✗${c.reset} ${op.label}: ${target.reason}`);
            continue;
          }
          const runtime = firstAvailableRuntime(op.runtimes);
          if (!runtime) {
            allOk = false;
            const tried = op.runtimes.map((r) => r[0]).join(", ");
            lines.push(`✗ ${op.label}: no runtime found for ${op.path} (tried ${tried})`);
            if (!output.structured) console.log(`\n${c.red}✗${c.reset} ${op.label}: no runtime found for ${op.path} (tried ${tried})`);
            continue;
          }
          const r = await execOne(
            "project.run",
            { command: runtime[0], args: [...runtime.slice(1), op.path] },
            `${op.label} (${runtime[0]})`,
          );
          // The program's real output is the point of "run it" — surface
          // it in text mode too, not only inside the structured result.
          if (!output.structured) {
            const out = typeof r.data?.stdout === "string" ? r.data.stdout.trim() : "";
            const errOut = typeof r.data?.stderr === "string" ? r.data.stderr.trim() : "";
            const cap = (s: string) => (s.length > 4000 ? `${s.slice(0, 4000)}\n… (truncated)` : s);
            if (out) console.log(cap(out));
            if (errOut) console.log(`${c.dim}${cap(errOut)}${c.reset}`);
          }
          if (!r.success) {
            allOk = false;
            lines.push(`✗ ${op.label}: ${r.message}`);
          } else {
            lines.push(`✓ ${op.label}: ${r.message}`);
          }
          continue;
        }
        if (op.kind === "file_append") {
          const read = await execOne("project.read_file", { path: op.path }, `Reading ${op.path}`);
          if (!read.success) { allOk = false; lines.push(`✗ read ${op.path}: ${read.message}`); continue; }
          const current = typeof read.data.content === "string" ? read.data.content : "";
          // Append never replaces: existing bytes stay byte-for-byte, and the
          // new line goes after a separating newline when needed.
          const separator = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
          const next = `${current}${separator}${op.content}\n`;
          const write = await execOne("project.write_file", { path: op.path, content: next }, op.label);
          if (!write.success) { allOk = false; lines.push(`✗ ${op.label}: ${write.message}`); continue; }
          const verify = await execOne("project.read_file", { path: op.path }, `Verifying ${op.path}`);
          const after = verify.success && typeof verify.data.content === "string" ? verify.data.content : null;
          if (after === null || !after.startsWith(current) || !after.includes(op.content)) {
            allOk = false;
            lines.push(`✗ ${op.label}: written content did not match — existing bytes or appended text missing`);
            continue;
          }
          lines.push(`✓ ${op.label}: appended ${op.content.length} bytes, ${after.length} total`);
          continue;
        }
        if (op.kind === "file_rename_symbol") {
          const read = await execOne("project.read_file", { path: op.path }, `Reading ${op.path}`);
          if (!read.success) { allOk = false; lines.push(`✗ read ${op.path}: ${read.message}`); continue; }
          const current = typeof read.data.content === "string" ? read.data.content : "";
          const escaped = op.from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const pattern = new RegExp(`\\b${escaped}\\b`, "g");
          const occurrences = (current.match(pattern) ?? []).length;
          if (occurrences === 0) {
            allOk = false;
            lines.push(`✗ ${op.label}: symbol "${op.from}" not found — file left unchanged`);
            continue;
          }
          const next = current.replace(pattern, op.to);
          const write = await execOne("project.write_file", { path: op.path, content: next }, op.label);
          if (!write.success) { allOk = false; lines.push(`✗ ${op.label}: ${write.message}`); continue; }
          const verify = await execOne("project.read_file", { path: op.path }, `Verifying ${op.path}`);
          const after = verify.success && typeof verify.data.content === "string" ? verify.data.content : null;
          const oldLeft = after ? (after.match(pattern) ?? []).length : -1;
          const newCount = after ? (after.match(new RegExp(`\\b${op.to.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "g")) ?? []).length : 0;
          const preservedLines = after !== null && after.split("\n").length === current.split("\n").length;
          if (oldLeft !== 0 || newCount < occurrences || !preservedLines) {
            allOk = false;
            lines.push(`✗ ${op.label}: verification failed (old refs left: ${oldLeft}, new refs: ${newCount}, expected ≥${occurrences})`);
            continue;
          }
          lines.push(`✓ ${op.label}: ${occurrences} reference${occurrences === 1 ? "" : "s"} updated`);
          continue;
        }
        if (op.kind === "file_insert") {
          const read = await execOne("project.read_file", { path: op.path }, `Reading ${op.path}`);
          if (!read.success) { allOk = false; lines.push(`✗ read ${op.path}: ${read.message}`); continue; }
          const current = typeof read.data.content === "string" ? read.data.content : "";
          const fileLines = current.split("\n");
          const anchorIndex = fileLines.findIndex((line) => line.includes(op.anchor));
          if (anchorIndex === -1) {
            allOk = false;
            lines.push(`✗ ${op.label}: anchor line not found ("${op.anchor}") — file left unchanged`);
            continue;
          }
          const insertAt = op.position === "before" ? anchorIndex : anchorIndex + 1;
          const nextLines = [...fileLines.slice(0, insertAt), op.content, ...fileLines.slice(insertAt)];
          const write = await execOne("project.write_file", { path: op.path, content: nextLines.join("\n") }, op.label);
          if (!write.success) { allOk = false; lines.push(`✗ ${op.label}: ${write.message}`); continue; }
          const verify = await execOne("project.read_file", { path: op.path }, `Verifying ${op.path}`);
          const after = verify.success && typeof verify.data.content === "string" ? verify.data.content : null;
          // Evidence, not a claim: the anchor and every previous line must
          // still be present, plus exactly one new line.
          const preserved = after !== null && current.split("\n").every((line) => after.includes(line));
          if (!preserved || !after.includes(op.content) || after.split("\n").length !== fileLines.length + 1) {
            allOk = false;
            lines.push(`✗ ${op.label}: written content did not match — insertion or preservation failed`);
            continue;
          }
          lines.push(`✓ ${op.label}: inserted ${op.position} "${op.anchor}"`);
          continue;
        }
        if (op.kind === "file_replace") {
          const read = await execOne("project.read_file", { path: op.path }, `Reading ${op.path}`);
          if (!read.success) { allOk = false; lines.push(`✗ read ${op.path}: ${read.message}`); continue; }
          const current = typeof read.data.content === "string" ? read.data.content : "";
          if (!op.find || !current.includes(op.find)) {
            allOk = false;
            lines.push(`✗ ${op.path}: text not found`);
            toolCalls[toolCalls.length - 1].result.success = false;
            toolCalls[toolCalls.length - 1].result.message = "Text not found in file";
            continue;
          }
          const next = current.split(op.find).join(op.replace);
          const write = await execOne("project.write_file", { path: op.path, content: next }, op.label);
          if (!write.success) allOk = false;
          continue;
        }
        const r = await execOne(op.toolId, op.args, op.label);
        // The point of "read X and tell me …" is the file's real content.
        // runDirectOps already carries it in result.content (the structured
        // path and scripts consume it), but text mode only printed the tool
        // result line — measured on Android, the answer said "N chars from
        // fixture.txt" and never surfaced the requested seed line. Print
        // the actual bytes here, bounded like command output.
        if (!output.structured && op.toolId === "project.read_file" && r.success) {
          const text = typeof r.data?.content === "string" ? r.data.content : "";
          if (text.trim()) {
            const cap = text.length > 4000 ? `${text.slice(0, 4000)}\n… (truncated)` : text;
            console.log(cap);
          }
        }
        // A write that reports success must leave a real file behind —
        // verify before letting a later "run it" trust the path.
        const wroteMissing =
          op.toolId === "project.write_file" && r.success
            ? resolveRunnableFile(projectRoot, String(op.args.path ?? ""))
            : null;
        if (!r.success) {
          allOk = false;
          lines.push(`✗ ${op.label}: ${r.message}`);
        } else if (wroteMissing && !wroteMissing.ok) {
          allOk = false;
          lines.push(`✗ ${op.label}: written file failed verification — ${wroteMissing.reason}`);
        } else {
          lines.push(`✓ ${op.label}: ${r.message}`);
        }
      }

      // Report actual tool output for read/run ops — truncated, real.
      const detailLines: string[] = [];
      for (const tc of toolCalls) {
        // stderr is the LAST fallback, not an omission: a failing test run
        // writes its diagnostic there, and reading only stdout printed the
        // vitest banner while hiding "No test files found" — the one line
        // needed to diagnose the failure.
        const out =
          typeof tc.result.data?.stdout === "string" && tc.result.data.stdout.trim() ? tc.result.data.stdout :
          typeof tc.result.data?.content === "string" && tc.result.data.content.trim() ? tc.result.data.content :
          typeof tc.result.data?.output === "string" && tc.result.data.output.trim() ? tc.result.data.output :
          typeof tc.result.data?.stderr === "string" ? tc.result.data.stderr : "";
        if (out.trim()) {
          const truncated = out.length > 2000 ? `${out.slice(0, 2000)}\n… (truncated)` : out;
          detailLines.push(`\n--- ${tc.toolId} output ---\n${truncated}`);
        }
      }
      const header = allOk
        ? `Completed ${ops.filter((o) => o.kind !== "report").length} operation${ops.length === 1 ? "" : "s"} (direct execution — no model call)`
        : `Completed with failures — ${lines.filter((l) => l.startsWith("✗")).length} of ${ops.filter((o) => o.kind !== "report").length} operations failed`;
      return {
        content: `${header}\n\n${lines.join("\n")}${detailLines.join("")}`,
        toolCalls,
        rounds: toolCalls.length,
        durationMs: Date.now() - startedAt,
        usage: { total_tokens: 0, available: true },
        termination: allOk ? "complete" : "failed",
      };
    };

    /**
     * Deterministic READ lane for `litt ask` — the same bounded
     * read-only path the cockpit uses (packages/litt-cli/src/lib/
     * read-lane.ts), so one entry point cannot answer a metadata
     * question differently from another.
     *
     * Measured live (2026-12-06, real Ollama): "what package manager and
     * framework does this project use?" ran project.profile successfully
     * (real answer: repro@1.0.0), then the model repeated the identical
     * call, the duplicate guard refused it, and the run stopped with
     * "the task was NOT completed" — correct evidence, wrong answer. A
     * single bounded read has a deterministic formatter; there is no
     * reason to ask a model to restate it (or to pay its context).
     *
     * Only used when NO synthesis is required: a compound read request
     * still goes to the agent lane with real evidence, unchanged.
     */
    const runReadLane = async (match: ReadMatch): Promise<AgentLoopResult> => {
      const startedAt = Date.now();
      const toolCalls: AgentLoopResult["toolCalls"] = [];
      const results = await executeReadTools(match.calls, async (toolId, args) => {
        const toolCallId = `read_${Date.now()}_${toolCalls.length}`;
        const label = match.calls.find((call) => call.toolId === toolId)?.label ?? toolId;
        if (output.structured) {
          output.event("tool.requested", { toolId, toolCallId });
        } else {
          console.log(`\n${c.blue}○${c.reset} ${c.bold}${label}${c.reset} ${c.dim}(${toolId})${c.reset}`);
        }
        const t0 = Date.now();
        let result: ToolResult;
        try {
          const gr = await gateway.execute({
            toolId,
            inputs: args,
            cwd: projectRoot,
            mode,
            identity: {
              tenantId: "cli-tenant",
              userId: "cli-user",
              actorId: "cli-user",
              trusted: false,
              interaction: interactive || explicitYes ? "interactive" : "headless",
            },
            toolCallId,
          });
          result = gr.result;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          result = { status: "failed", success: false, message: msg, data: { error: msg } };
        }
        const durationMs = Date.now() - t0;
        toolCalls.push({
          toolCallId,
          toolId,
          toolName: toolId,
          inputs: args,
          result,
          durationMs,
        });
        if (output.structured) {
          output.event("tool.result", {
            toolId,
            success: result.success,
            message: result.message,
            durationMs,
            toolCallId,
          });
        } else {
          const icon = result.success ? `${c.green}✓${c.reset}` : `${c.red}✗${c.reset}`;
          console.log(`${icon} ${toolId}: ${result.message}`);
        }
        return result;
      });

      const deterministic = formatDeterministicReadAnswer(results);
      const allOk = results.every((r) => r.result.success);
      const fallback = results
        .map((r) => `${r.label}: ${r.result.success ? r.result.message : `FAILED — ${r.result.message}`}`)
        .join("\n");
      // Optional synthesis over the REAL evidence. Inspection and
      // directory-explanation matches exist because the answer is prose
      // about the evidence — printing the tool lines as the "explanation"
      // both duplicated the tool output and answered nothing. The prompt
      // contains only the evidence and forbids fabrication.
      let synthesized: AgentLoopResult | null = null;
      if (match.forceDeterministicEvidence && model) {
        const synthesisPrompt = formatReadResultsForSynthesis(question, results);
        // ONE round: the evidence is already gathered. Without the cap the
        // model re-ran list_files/status/check on top of the evidence and
        // the answer took 225s instead of explaining what it was given.
        synthesized = await runAgentLoop(synthesisPrompt, { ...loopOptions, maxRounds: 1 });
      }
      const synthesizedText = synthesized?.content?.trim() ?? "";
      const content = synthesizedText || deterministic || fallback;
      // A synthesis that RETURNED prose is the answer. The loop's
      // max-rounds verdict describes the tool loop, not whether the user
      // got an explanation — reporting it as a failed run made a correct,
      // complete answer exit 1 and print "agent may not have finished".
      const complete = synthesizedText.length > 0 || allOk;
      return {
        content,
        // The evidence calls are THIS lane's receipt. A synthesis round
        // that re-listed the same directory is not additional work the
        // operator should see repeated in the tool count.
        toolCalls,
        rounds: results.length + (synthesized?.rounds ?? 0),
        durationMs: Date.now() - startedAt,
        usage: synthesized?.usage ?? { total_tokens: 0, available: true },
        termination: !allOk ? "failed" : complete ? "complete" : "failed",
      };
    };

    const runSequentialSteps = async (steps: string[]): Promise<AgentLoopResult> => {
      const sessionPriors = askSession ? sessionPriorMessages(askSession) : [];
      const stepPriors: ChatMessage[] = [...sessionPriors];
      const allToolCalls: AgentLoopResult["toolCalls"] = [];
      let rounds = 0;
      let durationMs = 0;
      let totalTokens = 0;
      let last: AgentLoopResult | null = null;
      let completed = 0;
      // Prior-step context is injected into each step's user prompt —
      // NOT into the assistant transcript — so the model reads it as
      // task context rather than its own prior wording to parrot.
      const stepContext: string[] = [];
      // A pronoun execution step ("then run it") resolves to the file the
      // earlier steps actually wrote — verified on disk, run through the
      // same gateway. When nothing runnable was produced the step fails
      // honestly instead of sending the literal word "it" to the model
      // (measured: approval-gate denial loop, ~65k tokens, no file run).
      const runPronounStep = async (step: string): Promise<AgentLoopResult> => {
        const target = lastWrittenPath(allToolCalls);
        const runtimes = target ? runtimeCandidatesForPath(target) : null;
        if (target && runtimes) {
          return runDirectOps([
            { kind: "run_file", path: target, runtimes, label: `Running ${target}` },
          ]);
        }
        const content =
          `Cannot execute "${step.trim()}" — ` +
          (target
            ? `no known runtime for ${target}`
            : "the earlier steps did not create or edit a file");
        if (!output.structured) console.log(`\n${c.red}✗${c.reset} ${c.dim}${content}${c.reset}`);
        return {
          content,
          toolCalls: [],
          rounds: 0,
          durationMs: 0,
          usage: { total_tokens: 0, available: true },
          termination: "failed",
        };
      };
      for (let i = 0; i < steps.length; i++) {
        const prior = stepContext.length
          ? `\n\nCompleted earlier steps:\n${stepContext.join("\n")}`
          : "";
        // A step that is fully specified ("run `node calc.js`") executes
        // deterministically — measured: litt-coder:16k answered step 2 of
        // "create calc.js, then run it" with JSON reasoning instead of a
        // tool call, so the sequence stopped after a correct write. The
        // gateway applies the same policy either way.
        const stepOps = planDirectOps(steps[i]);
        // A pure report clause is answered from what actually ran — the
        // model once restated a command's output as "4" when it printed 5.
        const lastExec = [...allToolCalls].reverse().find(
          (tc) => typeof tc.result.data?.stdout === "string" && String(tc.result.data.stdout).trim(),
        );
        const reportOnly = !stepOps && isReportClause(steps[i]) && allToolCalls.length > 0;
        const stepResult = isPronounRunClause(steps[i])
          ? await runPronounStep(steps[i])
          : reportOnly
          ? {
              content: lastExec
                ? `It printed:\n${String(lastExec.result.data.stdout).trim()}`
                : "The executed steps produced no command output.",
              toolCalls: [],
              rounds: 0,
              durationMs: 0,
              usage: { total_tokens: 0, available: true },
              termination: "complete" as const,
            }
          : stepOps
          ? await runDirectOps(stepOps)
          : await runAgentLoop(`${steps[i]}${prior}`, {
              ...loopOptions,
              // The injected prior-step history must not re-trigger the
              // completion gates (a later "tell me what it printed" step was
              // classified as a mutation because step 1 said "create …").
              gatePrompt: steps[i],
              priorMessages: i === 0 ? (stepPriors.length ? stepPriors : undefined) : stepPriors,
            });
        allToolCalls.push(...stepResult.toolCalls);
        rounds += stepResult.rounds;
        durationMs += stepResult.durationMs;
        totalTokens += stepResult.usage?.total_tokens ?? 0;
        const evidence = stepResult.toolCalls
          .slice(-4)
          .map((tc) => `- ${steps[i]}: ${tc.toolId} ${tc.result.success ? "ok" : "failed"} — ${tc.result.message.slice(0, 120)}`)
          .join("\n");
        stepContext.push(evidence || `- ${steps[i]}: ${stepResult.content.slice(0, 200)}`);
        stepPriors.push(
          { role: "user", content: steps[i] },
          { role: "assistant", content: stepResult.content },
        );
        last = stepResult;
        if (stepResult.termination !== "complete") break;
        completed++;
      }
      const finalStep = last!;
      const allDone = completed === steps.length;
      // The terminal receipt only prints result.content for "error"
      // terminations — surface partial progress explicitly so a stopped
      // sequence never looks like a silent single-step failure.
      if (!allDone && !output.structured) {
        console.log(
          `\n${c.yellow}◐${c.reset} ${c.bold}Completed ${completed} of ${steps.length} steps${c.reset} ${c.dim}— stopped at: "${steps[completed]}"${c.reset}`,
        );
      }
      const content = allDone
        ? finalStep.content
        : `Completed ${completed} of ${steps.length} step${steps.length === 1 ? "" : "s"}. ` +
          `Stopped at step ${completed + 1}: "${steps[completed]}" — it did not verify.\n\n${finalStep.content}`;
      return {
        ...finalStep,
        content,
        toolCalls: allToolCalls,
        rounds,
        durationMs,
        usage: { ...finalStep.usage, total_tokens: totalTokens },
        termination: allDone ? "complete" : finalStep.termination,
      };
    };

    // Resolved before the provider probe (see `deterministicOnly` above) so
    // the lane that skipped the probe is the lane that runs here.
    const directOpsPlan = deterministicOpsPlan;
    // Pronoun follow-ups ("then run it") no longer suppress decomposition:
    // the sequential runner resolves them to the file the earlier steps
    // wrote instead of letting the model execute a literal "it".
    const sequentialSteps = deterministicSequential;
    // Single, fully-covered read requests are answered from the tool's
    // own result. Compound reads need synthesis and stay on the agent
    // lane; anything mutating was already planned by planDirectOps.
    const readMatch = deterministicReadMatch;
    const deterministicRead = deterministicReadPlan;
    perfMark("ask:before-loop");
    const result: AgentLoopResult = identityOnly
      ? {
          content:
            `I'm LiTT, a coding assistant built by LiTTree Lab Studios. ` +
            `This request is served by ${model ? providerLabel(model.providerId) : "LiTT"} ` +
            `running the ${model?.activeModel ?? model?.configuredModel ?? "configured"} model.`,
          toolCalls: [],
          rounds: 0,
          durationMs: Date.now() - askStartedAt,
          usage: { total_tokens: 0, available: true },
          termination: "complete",
        }
      : deterministicRead
        ? await runReadLane(deterministicRead)
        : directOpsPlan
          ? await runDirectOps(directOpsPlan)
          : sequentialSteps
            ? await runSequentialSteps(sequentialSteps)
            : await runAgentLoop(question, loopOptions);
    perfMark("ask:after-loop");
    const streamTail = toolCallFilter.flush();
    writeDelta(streamTail);
    // Deterministic lanes (identity, direct-ops, deterministic-read) never
    // stream model deltas — print their answer explicitly, otherwise text
    // mode shows a successful receipt with no result at all. Measured live
    // 2026-12-08: "Read package.json … identify the name and build scripts"
    // completed in 3ms with the right tool call and printed NOTHING; only
    // the model lane happened to stream its prose. `!streamedAny` is kept as
    // a catch-all for the other non-streaming terminations (evidence
    // fallback, duplicate refusal, max-rounds receipt).
    const deterministicLane =
      identityOnly || directOpsPlan !== null || deterministicRead !== null;
    // Print only when nothing was streamed. A forced-evidence lane now
    // synthesizes through the same streaming path, so re-printing
    // `result.content` after it produced the SAME answer twice on screen
    // (the duplicate-response defect).
    if (!output.structured && result.content?.trim() && !streamedAny) {
      console.log(result.content);
    }

    // ─── File-read grounding (post-flight) ─────────────────────────
    // A read-only answer about a named repository file is checked against
    // the bytes the read returned — or a fresh disk read when the model
    // never opened the file. Invented content is never presented: the
    // answer is replaced with the file's actual contents and the run is
    // reported as failed. Mutating runs are exempt (a proposed fix may
    // legitimately quote code that is not in the file yet).
    if (result.termination === "complete" && !interrupted) {
      const mutated = result.toolCalls.some(
        (tc) => tc.toolId === "project.write_file" || tc.toolId === "project.edit_file",
      );
      const readOnly = !requestedEdit && !mutated;
      if (readOnly && isFileContentQuestion(question)) {
        const evidence = collectFileReadEvidence(result.toolCalls);
        // A named file the model never opened is read through the SAME
        // gateway as every other tool call — workspace ownership, path
        // confinement, secret redaction and approvals are not bypassed by
        // this fallback. A refused read yields no evidence, which the
        // verdict reports as unverified rather than inventing contents.
        for (const relative of missingReadPaths(question, evidence, projectRoot)) {
          try {
            const read = await gateway.execute({
              toolId: "project.read_file",
              inputs: { path: relative },
              cwd: projectRoot,
              mode,
              identity: {
                tenantId: "cli-tenant",
                userId: "cli-user",
                actorId: "cli-user",
                trusted: false,
                interaction: interactive || explicitYes ? "interactive" : "headless",
              },
              toolCallId: `read_grounding_${evidence.length}`,
            });
            const content = read.result.data?.content;
            if (read.result.success && typeof content === "string") {
              evidence.push({ path: relative, content });
            }
          } catch {
            // No evidence — the verdict reports the file as unread.
          }
        }
        const readVerdict = verifyRepositoryFileRead({
          question,
          answer: result.content,
          evidence,
          root: projectRoot,
          readOnly,
          verbatim: isVerbatimReadRequest(question),
        });
        if (readVerdict.replaced) {
          // The request WAS satisfied — with the file's real bytes instead
          // of a summary. Not a failed run.
          result.content = readVerdict.content;
          if (!output.structured) {
            console.log(
              `${c.dim}Showing the file's actual contents — ` +
                `${readVerdict.reason ?? "the answer was not the requested verbatim contents"}.${c.reset}`,
            );
            console.log(readVerdict.content);
          }
        } else if (readVerdict.checked && !readVerdict.verified) {
          result.termination = "failed";
          result.content = readVerdict.content;
          if (!output.structured) {
            fail(
              `Read answer rejected: ${readVerdict.reason ?? "it did not match the file"}. ` +
                `Showing the file's actual contents.`,
            );
          }
        }
      }
    }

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

    // Machine-readable run stats for the POCKETOS bridge (latency, tps,
    // mode, tools). Written only when the caller asks for it.
    const statsFile = process.env.LITT_ASK_STATS_FILE;
    if (statsFile) {
      try {
        fs.writeFileSync(statsFile, JSON.stringify({
          termination: result.termination,
          rounds: result.rounds,
          toolCalls: result.toolCalls.length,
          toolIds: result.toolCalls.map((tc) => tc.toolId),
          durationMs: result.durationMs,
          ttftMs: firstDeltaAt ? firstDeltaAt - askStartedAt : null,
          totalTokens: result.usage && result.usage.total_tokens > 0 ? result.usage.total_tokens : null,
          execMode,
          provider: model?.providerId ?? "local",
          model: model ? model.activeModel ?? model.configuredModel ?? selectedModel : null,
          contextWindow: servedContextWindow,
          contextReroute,
          session: askSession?.id ?? null,
          workspace: project.rootDir,
          cwd: startCwd,
          requestedCwd: process.env.LITT_REQUEST_CWD ?? null,
          gitBranch: project.gitBranch,
          gitSha: project.gitSha,
        }));
      } catch { /* stats are best-effort */ }
    }

    // ─── Request verification (post-flight) ─────────────────────────
    // "complete" means the run claims it did the work. If the file the
    // request named still has its pre-run content, that claim is false —
    // measured: a 22-byte write to a NEW src/js/app.js, described as
    // success while the requested app.js was never touched.
    if (result.termination === "complete" && requestedTargets.length > 0) {
      const untouched = unmodifiedTargets(requestedTargets, projectRoot);
      if (untouched.length === requestedTargets.length) {
        result.termination = "failed";
        result.content =
          `The requested file${untouched.length === 1 ? "" : "s"} ${untouched.join(", ")} ` +
          `did not change. ${result.content}`;
        if (!output.structured) {
          fail(`Request NOT satisfied: ${untouched.join(", ")} is unchanged.`);
        }
      }
    }

    const exitCode = interrupted || result.termination === "cancelled" ? 130 : result.termination === "complete" ? 0 : 1;

    // Persist the turn BEFORE any output branch returns. The structured
    // (--json/--jsonl) branch used to return above this block, so every
    // machine-readable `ask --session` silently forgot the conversation:
    // the next turn was context-free and `--sessions` never listed it.
    // Stored history is capped — compaction handles the model-side budget.
    if (askSession) {
      askSession.messages.push({ role: "user", content: question, ts: Date.now() });
      if (result.content?.trim()) {
        askSession.messages.push({
          role: "assistant",
          content: result.content,
          ts: Date.now(),
          termination: result.termination,
        });
      }
      if (askSession.messages.length > 400) {
        askSession.messages = askSession.messages.slice(-400);
      }
      try {
        // --new intentionally overwrites; resumed sessions merge so a
        // concurrent writer's turns are never silently lost.
        if (parsed.newSession) saveSession(askSession);
        else saveSessionTurn(askSession);
      } catch { /* session save must not fail the ask */ }
    }

    if (output.structured) {
      return output.finish(exitCode, interrupted ? "cancelled" : result.termination, {
        content: result.content,
        rounds: result.rounds,
        durationMs: result.durationMs,
        wallClockMs: withWallClock(result).wallClockMs,
        // A provider that reports no counts yields 0 from the adapter —
        // say "unavailable" rather than presenting that as a real zero.
        usage: result.usage?.available === true || (result.usage?.total_tokens ?? 0) > 0
          ? result.usage
          : { total_tokens: null, available: false },
        provider: model?.providerId ?? "local",
        model: model?.activeModel || model?.configuredModel || null,
        // The model the caller ASKED for, and every transition away from it
        // with its reason. A configured alias must never be reported as
        // the served model, and a context reroute must not look silent.
        modelRequested: selectedModel ?? null,
        modelTransition: contextReroute,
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
    info(`(${result.durationMs}ms agent execution, ${withWallClock(result).wallClockMs}ms total wall clock since process start)`);
    if (model?.activeModel) {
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
      // Name the thing that actually failed. The old line always blamed a
      // "required mutation", which is false for a failed READ (a missing
      // file reported as a mutation problem) and repeated the tool's own
      // message that the lane had already printed.
      const failedTool = result.toolCalls.find((tc) => !tc.result.success);
      const alreadyShown = failedTool !== undefined &&
        (result.content ?? "").includes(failedTool.result.message);
      if (!alreadyShown) {
        warn(
          failedTool
            ? `The requested task was not completed — ${failedTool.toolId} failed: ${failedTool.result.message}`
            : "The requested task was not completed — no successful progress was recorded.",
        );
      }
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
  // Cancellation must cover the ways runs actually end: Ctrl+C (SIGINT),
  // a timeout or terminal kill (SIGTERM), and a dropped ssh session
  // (SIGHUP). Only SIGINT was handled, so the others terminated the
  // process before its cleanup ran — leaving the cross-process Ollama
  // model-load lock on disk, which then made every follow-up run wait or
  // fail for up to 15 minutes (observed: 92s stall, then
  // "ollama stream stalled" on a healthy daemon).
  const CANCEL_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  let cancelSignalCount = 0;
  let forceExitTimer: ReturnType<typeof setTimeout> | null = null;
  const onCancelSignal = (sig: string) => {
    cancelSignalCount += 1;
    interrupt();
    // A second signal is an explicit "stop now". Re-aborting and waiting
    // again is why a background run could ignore repeated interrupts for
    // ten seconds on Android: every press only restarted the grace timer.
    if (cancelSignalCount > 1) {
      if (!output.structured) console.error(`\n${c.red}Force exit${c.reset} (${sig}).`);
      process.exit(130);
    }
    // One signal: give cooperative cancellation a bounded window (fetch
    // abort + child-process tree kill are immediate; this only covers a
    // provider that ignores the abort). Never become unkillable.
    forceExitTimer = setTimeout(() => process.exit(130), 3_000);
    forceExitTimer.unref();
  };
  for (const sig of CANCEL_SIGNALS) process.on(sig, onCancelSignal);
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
    for (const sig of CANCEL_SIGNALS) process.off(sig, onCancelSignal);
    // The run has settled: a pending force-exit from an earlier signal must
    // not kill the process three seconds later. Measured in the full test
    // suite: a SIGINT test left this timer armed and it terminated the
    // whole runner. Same defect class in a long-lived host — a cancelled
    // ask must never exit the cockpit after it has already finished.
    if (forceExitTimer) {
      clearTimeout(forceExitTimer);
      forceExitTimer = null;
    }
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
