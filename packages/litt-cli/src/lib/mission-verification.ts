/**
 * MissionVerificationGate — read-only mission verification.
 *
 * THE RULE: COMPLETE ≠ model says done. COMPLETE = the runtime proved it.
 *
 * For a READ-ONLY (inspection) mission there is nothing to build or test —
 * nothing was mutated. Running the full typecheck/test/build gate is
 * wrong: it takes minutes, holds the mission in RUNNING, and provides no
 * evidence about the inspection itself. The honest proof for an
 * inspection mission is that real tool evidence was collected: at least
 * one read-only project tool (e.g. project.status) returned success.
 *
 * This gate wraps the full VerificationGate:
 *   - read-only missions → evidence gate (fast, honest)
 *   - mutating missions  → full gate (typecheck/test/build, unchanged)
 *
 * It implements the agent-core VerificationGate interface so it can be
 * wired directly into runAgentLoop's verificationGate slot — the loop's
 * repair/revalidation loop then works unchanged for both kinds.
 */

import {
  classifyCommand,
  toolToEvidenceType,
  FILE_ABSENCE_MESSAGE_RE,
} from "@litt/agent-core";
import type {
  VerificationGateLike,
  VerificationResult,
  CheckResult,
  EvidenceType,
  RuntimeStore,
  RuntimeEventEmitter,
} from "@litt/agent-core";

// ─── Goal-scoped evidence contracts ────────────────────────────────
// The step planner infers per-step evidence, but the GOAL itself can
// explicitly demand operations — "create the file, run it, verify the
// output, then delete it". Each demanded operation class must be
// independently proven by real tool evidence before the mission may
// report success; a step passing on unrelated evidence must not let a
// skipped operation through (live residual: file written, run/verify/
// delete silently dropped, mission still reported complete).

export type GoalOperationKind =
  | "write"
  | "execute"
  | "verify"
  | "delete"
  | "hardware"
  | "research";

export interface GoalOperationContract {
  kind: GoalOperationKind;
  /** Human label used in failure messages. */
  label: string;
}

export interface GoalContractState extends GoalOperationContract {
  satisfied: boolean;
  /** Why it is unsatisfied — shown to the model for repair. */
  detail: string;
}

const GOAL_FILEISH_RE =
  /\b(?:file|script|document|fixture|program|\.litt|[\w.@-]+\.(?:txt|js|jsx|ts|tsx|mjs|cjs|json|md|py|sh|bash|html|css|ya?ml|toml|env|log|csv|xml))\b/i;

const GOAL_WRITE_RE =
  /\b(?:create|write|save|generate|make|produce|add|put|draft|scaffold)\b/i;
const GOAL_EXECUTE_RE =
  /\b(?:run|execute|exec|launch|start|invoke|call)\b/i;
const GOAL_EXECUTE_OBJECT_RE =
  /\b(?:script|file|command|program|it|them|that|node|nodejs|python|python3|deno|bun|ruby|perl|php|cat|type|echo|sh|bash|\.js|\.jsx|\.ts|\.tsx|\.mjs|\.cjs|\.py|\.sh|\.bash)\b/i;
const GOAL_VERIFY_RES =
  /\b(?:verify|confirm|ensure|validate|double-?check|check)\b[^.?!]{0,60}\b(?:output|result|results|print|prints|printed|expect|expected|correct|value|values|content|contents|works?|passes?|passed|says?|contain|contains|equal|match|matches|be)\b|\bexpect(?:ed|s|ing)?\b|\bshould\s+(?:print|output|say|show|contain|equal|be|return|give)\b|\bprints?\s*[`'"]?\s*[\w"']/i;
const GOAL_DELETE_RE =
  /\b(?:delete|remove|erase|unlink|clean\s?up|cleanup|discard|drop)\b|\brm\s+[\w.@/-]/i;

// Live acceptance failure (2026-12-12, qualify-compound-research.mjs): a
// compound request asked to inspect real CPU/RAM/GPU/storage AND to
// research/cite external sources, but nothing demanded the real
// system.resources/web.fetch evidence those clauses require — the model
// answered from its own memory (coincidentally close on CPU name, no
// outbound fetch at all) and the mission still reported success. These two
// contracts close that gap the same way write/execute/verify/delete do.
//
// Paired noun+intent, not a single broad regex: a bare hardware noun in a
// definitional question ("what does RAM stand for?") must NOT demand a live
// system.resources call.
const GOAL_HARDWARE_NOUN_RE =
  /\b(?:cpu|gpu|vram|ram|processor|hardware|cores?|disk\s+(?:space|usage)|storage\s+usage|storage\s+capacity|memory\s+usage)\b/i;
const GOAL_HARDWARE_INSPECT_RE =
  /\b(?:inspect|check|report|show|monitor|current|real-?time|what'?s|what\s+is|tell\s+me|identify)\b/i;
// Research/citation language only — deliberately excludes "recommend"/
// "compare" alone (too generic: a model can recommend from its own
// knowledge without fetching anything) and "active model"/"execution
// provider" (RESEARCH_SYNTHESIS_RE in machine-lane.ts matches those for a
// different purpose — excluding fast-lane routing, not demanding evidence).
const GOAL_RESEARCH_RE =
  /\b(?:research|citations?|credible\s+sources?|verified\s+citations?|cite\s+(?:your\s+)?sources?|open\s+(?:\d+|a\s+few|several|two|three|four|five)\s+(?:credible\s+)?sources?|browse\s+(?:the\s+)?web|browse\s+for|web\s+research|search\s+(?:online|the\s+web))\b/i;

/**
 * Derive the goal-level operation contracts explicitly requested by the
 * user's prompt. Conservative: only fires on unambiguous operation
 * language; conversational text produces no contracts.
 */
export function deriveGoalEvidenceContracts(
  goal: string | null | undefined,
): GoalOperationContract[] {
  if (!goal) return [];
  const text = goal.trim();
  if (!text) return [];
  const contracts: GoalOperationContract[] = [];
  const hasFile = GOAL_FILEISH_RE.test(text);

  if (GOAL_WRITE_RE.test(text) && hasFile) {
    contracts.push({ kind: "write", label: "write the requested file/script" });
  }
  if (GOAL_EXECUTE_RE.test(text) && (GOAL_EXECUTE_OBJECT_RE.test(text) || /\bit\b|\bthat\b/i.test(text))) {
    contracts.push({ kind: "execute", label: "execute the requested script/command" });
  }
  if (GOAL_VERIFY_RES.test(text)) {
    contracts.push({ kind: "verify", label: "independently verify the requested outcome" });
  }
  if (GOAL_DELETE_RE.test(text) && (hasFile || /\b(it|them|that|file|script|temp|temporary|scratch)\b/i.test(text))) {
    contracts.push({ kind: "delete", label: "delete/remove the requested file" });
  }
  if (GOAL_HARDWARE_NOUN_RE.test(text) && GOAL_HARDWARE_INSPECT_RE.test(text)) {
    contracts.push({ kind: "hardware", label: "inspect real hardware via system.resources" });
  }
  if (GOAL_RESEARCH_RE.test(text)) {
    contracts.push({ kind: "research", label: "gather real web evidence via web.fetch/web.search" });
  }
  return contracts;
}

// ─── Verification scope ────────────────────────────────────────────

/**
 * Tools that report PROJECT HEALTH rather than answer a question.
 * They are expensive (a full suite is minutes) and, for an inspection
 * mission, entirely optional: nothing about "what branch am I on" is
 * proven or disproven by whether the test suite is green.
 */
const HEALTH_CHECK_TOOLS: ReadonlySet<string> = new Set([
  "project.test",
  "project.build",
  "project.typecheck",
  "project.check",
]);

/** Package-manager script names that mean "run project health checks". */
const HEALTH_SCRIPTS: ReadonlySet<string> = new Set([
  "test",
  "tests",
  "build",
  "typecheck",
  "type-check",
  "lint",
]);

/**
 * Phrases that mean the user actually asked about project health. Only
 * then may an inspection mission be gated on the full suite.
 *
 * Deliberately narrow: "status" or "check the branch" must NOT match,
 * or we are back to turning a one-second Git question into an
 * eight-minute audit.
 */
const HEALTH_REQUEST_PATTERNS: readonly RegExp[] = [
  /\b(run|execute)\b[^.?!]{0,40}\b(tests?|test suite|build|typecheck|type-check|lint)\b/i,
  /\b(project|full|overall|repo|repository)\s+health\b/i,
  /\bhealth\s+check\b/i,
  /\bverify\b[^.?!]{0,40}\b(health|tests?|build|compiles?|typecheck)\b/i,
  /\b(do|does|are)\b[^.?!]{0,30}\b(tests?|builds?)\b[^.?!]{0,20}\b(pass|passing|green|work)\b/i,
  /\bis\b[^.?!]{0,30}\b(build|suite|project)\b[^.?!]{0,20}\b(green|passing|healthy|broken)\b/i,
  /\b(compiles?|typechecks?|builds?)\s+(cleanly|successfully|ok)\b/i,
];

/**
 * Does the user's request actually ask about project health?
 *
 * This is the switch between "prove the facts I asked for" and "prove
 * the project is healthy". A read-only inspection defaults to the
 * former — the expensive suite is not implied by asking a question.
 */
export function requiresProjectHealth(requestText: string | null | undefined): boolean {
  if (!requestText) return false;
  return HEALTH_REQUEST_PATTERNS.some((re) => re.test(requestText));
}

/**
 * Is this tool call a project-health check rather than an objective?
 *
 * `project.run` is the generic escape hatch, so it is judged by the
 * command it actually runs — `pnpm run test` is a health check, `git
 * status` is not.
 */
export function isHealthCheckTool(
  toolId: string,
  inputs?: Record<string, unknown> | null,
): boolean {
  if (HEALTH_CHECK_TOOLS.has(toolId)) return true;
  if (toolId !== "project.run" || !inputs) return false;
  const command = typeof inputs.command === "string" ? inputs.command.toLowerCase() : "";
  const args = Array.isArray(inputs.args)
    ? inputs.args.filter((a): a is string => typeof a === "string")
    : [];
  if (["npm", "pnpm", "yarn", "bun"].includes(command)) {
    // `pnpm test` and `pnpm run test` both count.
    const script = args[0] === "run" ? args[1] : args[0];
    return typeof script === "string" && HEALTH_SCRIPTS.has(script.toLowerCase());
  }
  if (command === "npx" || command === "tsc") {
    return args.includes("--noEmit") || args.includes("tsc");
  }
  if (command === "vitest" || command === "jest") return true;
  return false;
}

/**
 * Does this tool call mutate the project?
 *
 * `project.run` must be judged by its actual command. Classifying the
 * whole tool as mutating is what made a read-only Git inspection
 * escalate to the full test suite: six `git rev-parse`/`status`/`log`
 * calls flipped the mission to "mutating", which sent verification to
 * the full typecheck/test/build gate.
 *
 * Falls back to the static tool set when no inputs are available —
 * unknown means "assume mutating", never the reverse.
 */
export function isMutatingToolCall(
  toolId: string,
  mutationTools: ReadonlySet<string>,
  inputs?: Record<string, unknown> | null,
  cwd?: string,
): boolean {
  if (toolId === "project.run" && inputs) {
    const command = typeof inputs.command === "string" ? inputs.command : "";
    if (!command) return true; // malformed call — stay conservative
    const args = Array.isArray(inputs.args)
      ? inputs.args.filter((a): a is string => typeof a === "string")
      : [];
    try {
      return classifyCommand(command, args, cwd).mutating;
    } catch {
      return true;
    }
  }
  return mutationTools.has(toolId);
}

/**
 * File-writing tools whose target path is visible in `inputs`.
 * `.litt/` is LiTT's own gitignored workspace — writes confined there
 * (scratch scripts, mission state) never mutate PROJECT source, so they
 * must not escalate verification to the full repo check gate.
 */
const SCRATCH_FILE_TOOLS: ReadonlySet<string> = new Set([
  "project.write_file",
  "project.edit_file",
]);
const SCRATCH_PATH_RE = /^(?:\.\/)?\.litt(\/|\\)/;

/** Interpreters whose script operand can be path-checked for scratch confinement. */
const SCRIPT_INTERPRETERS: ReadonlySet<string> = new Set([
  "node", "nodejs", "python", "python3", "deno", "bun", "ruby", "perl",
]);

export function isScratchConfinedCall(
  toolId: string,
  inputs?: Record<string, unknown> | null,
): boolean {
  if (!inputs) return false;
  if (SCRATCH_FILE_TOOLS.has(toolId)) {
    const p =
      typeof inputs.path === "string" ? inputs.path
      : typeof inputs.file === "string" ? inputs.file
      : null;
    return p !== null && SCRATCH_PATH_RE.test(p);
  }
  // project.run <interpreter> <script-under-.litt/> — the script itself
  // was written into LiTT's gitignored workspace; running it cannot be
  // proven to touch project source, but it is the authorized scratch
  // execution path and must not trigger repo-wide verification.
  // Inline code (`node -e ...`) and unknown commands stay mutating.
  if (toolId === "project.run") {
    const command = typeof inputs.command === "string" ? inputs.command.toLowerCase() : "";
    if (!SCRIPT_INTERPRETERS.has(command)) return false;
    const args = Array.isArray(inputs.args)
      ? inputs.args.filter((a): a is string => typeof a === "string")
      : [];
    const script = args.find((a) => !a.startsWith("-"));
    return script !== undefined && SCRATCH_PATH_RE.test(script);
  }
  return false;
}

/**
 * True when every explicit path the goal mentions lives under `.litt/`
 * (LiTT's gitignored scratch workspace). Such goals mutate only scratch
 * state — project-health checks (typecheck/test/build) are not
 * proportional and must not be planned or acquired.
 *
 * Conservative: requires at least one `.litt/` path AND no other
 * path-like token outside `.litt/`. Goals with no paths at all return
 * false — an unscoped mutation may touch project source.
 */
const GOAL_PATH_TOKEN_RE =
  /(?:\.{1,2}\/|\/|\\)?[\w.@-]+(?:[\/\\][\w.@-]+)+\.[A-Za-z0-9]{1,12}\b|\.litt[\/\\][\w./\\-]+/g;

export function goalConfinedToScratch(text: string | null | undefined): boolean {
  if (!text) return false;
  const tokens = text.match(GOAL_PATH_TOKEN_RE) ?? [];
  const littPaths = tokens.filter((t) => /(^|[\/\\])\.litt([\/\\]|$)/.test(t) || t.startsWith(".litt/"));
  if (littPaths.length === 0) return false;
  return tokens.every((t) => /(^|[\/\\])\.litt([\/\\]|$)/.test(t) || t.startsWith(".litt/"));
}

export interface MissionVerificationGateOptions {
  /** The full gate — used when the mission mutated the project. */
  fullGate: VerificationGateLike;
  /** The canonical RuntimeStore (for phase transitions + audit). */
  store?: RuntimeStore | null;
  /** Optional event emitter — mirrors the full gate's canonical
   *  verification_* lifecycle events so read-only missions participate
   *  in the same event bus (activity feed, audits). */
  emitter?: RuntimeEventEmitter | null;
  /** True when the mission made no project mutations. Evaluated at verify() time. */
  isReadOnly: () => boolean;
  /** True when at least one read-only tool produced a successful result. */
  hasSuccessfulEvidence: () => boolean;
  /**
   * Canonical typed-evidence lookup. Required whenever a mission step
   * declares requiredEvidence. stepId scopes evidence to the active step.
   */
  hasSuccessfulEvidenceType?: (
    type: EvidenceType,
    stepId?: string | null,
  ) => boolean;
  /**
   * Required evidence for the step being verified.
   * When omitted, the gate reads it from the active RuntimeStore step.
   */
  stepRequiredEvidence?: () => readonly EvidenceType[];
  /** True when at least one read-only tool FAILED. When true, the
   *  evidence gate must NOT prove the mission complete — a failed
   *  objective means the user's request was only partially fulfilled. */
  hasFailedEvidence: () => boolean;
  /**
   * Per-type evidence state for the mission's required-evidence
   * contract. "attempted" = the producer tool ran at least once;
   * "failed" = it ran and every result failed (none succeeded).
   * Required for the mission-scoped requiredEvidence check.
   */
  evidenceTypeState?: (type: EvidenceType) => { attempted: boolean; succeeded: boolean; failed: boolean; lastFailureMessage: string };
  /**
   * Titles of mission steps that still lack successful evidence.
   * Synthesis steps (report/verify/plan/summarize scopes or titles) are
   * excluded by the implementation.
   */
  uncoveredStepTitles?: () => string[];
  /** Human summary of the collected evidence (tool results). */
  evidenceSummary: () => string;
  /** Human summary of FAILED results only (for truthful failure messages). */
  failedSummary: () => string;
  /**
   * True when the user's request actually asked about project health.
   * When true, a read-only mission still delegates to the full gate —
   * "do the tests pass?" can only be answered by running them.
   * Defaults to false: asking a question is not asking for an audit.
   */
  healthRequested?: () => boolean;
  /** True when an OPTIONAL project-health check failed. */
  hasFailedHealthCheck?: () => boolean;
  /** Human summary of failed optional health checks. */
  healthSummary?: () => string;
  /**
   * Goal-scoped operation contracts (write/execute/verify/delete)
   * derived from the user's request. Each must be independently proven
   * by tool evidence — checked BEFORE either gate path so an unmet
   * contract fails fast with a truthful, repairable message instead of
   * burning a full repo check or passing on unrelated evidence.
   */
  goalContracts?: () => GoalContractState[];
  /**
   * True when the goal's mutations are confined to LiTT's scratch
   * workspace (.litt/). Such missions verify proportionally — goal
   * contracts plus tool evidence — even when a run call (e.g. inline
   * `node -e`) is conservatively classified as mutating. Repo-wide
   * health checks are not the requested objective.
   */
  scratchScoped?: () => boolean;
}

export class MissionVerificationGate implements VerificationGateLike {
  private readonly _fullGate: VerificationGateLike;
  private readonly _store: RuntimeStore | null;
  private readonly _emitter: RuntimeEventEmitter | null;
  private readonly _isReadOnly: () => boolean;
  private readonly _hasSuccessfulEvidence: () => boolean;
  private readonly _hasSuccessfulEvidenceType:
    | ((type: EvidenceType, stepId?: string | null) => boolean)
    | null;
  private readonly _stepRequiredEvidence:
    | (() => readonly EvidenceType[])
    | null;
  private readonly _hasFailedEvidence: () => boolean;
  private readonly _evidenceTypeState:
    | ((type: EvidenceType) => { attempted: boolean; succeeded: boolean; failed: boolean; lastFailureMessage: string })
    | null;
  private readonly _uncoveredStepTitles: (() => string[]) | null;
  private readonly _evidenceSummary: () => string;
  private readonly _failedSummary: () => string;
  private readonly _healthRequested: () => boolean;
  private readonly _hasFailedHealthCheck: () => boolean;
  private readonly _healthSummary: () => string;
  private readonly _goalContracts: (() => GoalContractState[]) | null;
  private readonly _scratchScoped: (() => boolean) | null;

  constructor(options: MissionVerificationGateOptions) {
    this._fullGate = options.fullGate;
    this._store = options.store ?? null;
    this._emitter = options.emitter ?? null;
    this._isReadOnly = options.isReadOnly;
    this._hasSuccessfulEvidence = options.hasSuccessfulEvidence;
    this._hasSuccessfulEvidenceType =
      options.hasSuccessfulEvidenceType ?? null;
    this._stepRequiredEvidence =
      options.stepRequiredEvidence ?? null;
    this._hasFailedEvidence = options.hasFailedEvidence;
    this._evidenceTypeState = options.evidenceTypeState ?? null;
    this._uncoveredStepTitles = options.uncoveredStepTitles ?? null;
    this._evidenceSummary = options.evidenceSummary;
    this._failedSummary = options.failedSummary;
    this._healthRequested = options.healthRequested ?? (() => false);
    this._hasFailedHealthCheck = options.hasFailedHealthCheck ?? (() => false);
    this._healthSummary = options.healthSummary ?? (() => "");
    this._goalContracts = options.goalContracts ?? null;
    this._scratchScoped = options.scratchScoped ?? null;
  }

  async verify(): Promise<VerificationResult> {
    // ─── Goal-scoped contracts — checked before EITHER gate path ────
    // An explicitly requested write/execute/verify/delete that lacks
    // its own evidence means the goal was not fulfilled, regardless of
    // what the steps or the project-health gate say. Failing here is
    // also cheaper: no full typecheck/test/build for an unmet op.
    const unmetGoals = (this._goalContracts?.() ?? []).filter((s) => !s.satisfied);
    if (unmetGoals.length > 0) {
      const runId = `verify_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const t0 = Date.now();
      const message =
        `Unmet goal requirements: ${unmetGoals
          .map((g) => `${g.label} (${g.detail})`)
          .join("; ")}`;
      const check: CheckResult = {
        id: "goal_evidence",
        status: "failed",
        success: false,
        exitCode: 1,
        message,
        durationMs: 0,
        runId,
        toolCallId: "",
      };
      this._emit("verification_start", { runId, checks: ["goal_evidence"] }, runId);
      if (this._store) this._store.setPhase("verifying");
      this._emit(
        "verification_check_start",
        { runId, toolCallId: "", check: "goal_evidence", label: "Goal evidence" },
        runId,
        "",
      );
      this._emit(
        "verification_check_result",
        { runId, toolCallId: "", check: "goal_evidence", status: "failed", success: false, exitCode: 1, durationMs: 0 },
        runId,
        "",
      );
      const result: VerificationResult = {
        proven: false,
        status: "failed",
        checks: [check],
        totalDurationMs: Date.now() - t0,
        message,
        runId,
        ranChecks: ["goal_evidence"],
        skippedChecks: [],
      };
      this._emit(
        "verification_result",
        { runId, proven: false, status: "failed", ranChecks: result.ranChecks, skippedChecks: [], message, totalDurationMs: result.totalDurationMs },
        runId,
      );
      if (this._store) this._store.setPhase("failed");
      return result;
    }

    // Mutating missions keep the full runtime gate — nothing changes —
    // EXCEPT scratch-scoped goals: their mutations live in .litt/ and
    // repo health checks were never the requested objective, so they
    // verify proportionally through the evidence path below.
    if (!this._isReadOnly() && !(this._scratchScoped?.() ?? false)) {
      return this._fullGate.verify();
    }

    // The user explicitly asked about project health. Then the suite IS
    // the requested objective, not an optional extra, and only the full
    // gate can answer it — UNLESS the plan already narrowed that request
    // to declared check evidence (a step requiring typecheck_result is
    // satisfied by project.check alone; the full suite is not the ask).
    const missionSteps = this._store?.getMission()?.steps ?? [];
    const declaresCheckEvidence = missionSteps.some((s) =>
      (s.requiredEvidence ?? []).some((e) =>
        e === "typecheck_result" || e === "test_result" || e === "build_result",
      ),
    );
    if (this._healthRequested() && !declaresCheckEvidence) {
      return this._fullGate.verify();
    }

    // ─── Read-only inspection: evidence gate ─────────────────────
    // Proof requires BOTH:
    //   1. At least one successful tool result (positive evidence)
    //   2. NO failed tool results (all requested objectives succeeded)
    //
    // A compound request where repo inspection succeeds but weather
    // lookup fails must NOT be COMPLETE — the user's entire request
    // was not fulfilled. The gate returns proven=false with a truthful
    // message listing which objectives failed.
    const runId = `verify_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const t0 = Date.now();
    const hasSuccess = this._hasSuccessfulEvidence();
    const hasFailures = this._hasFailedEvidence();
    const summary = this._evidenceSummary();

    // Required evidence is the union of every mission step's contract —
    // a step's evidence proves the mission, not just that step. The
    // VerificationGate's own output type is never a step contract.
    const mission = this._store?.getMission();
    const activeStep = mission?.steps.find(
      (step) =>
        step.status === "working" ||
        step.status === "verifying",
    ) ?? null;

    const requiredEvidence: EvidenceType[] = this._stepRequiredEvidence
      ? [...this._stepRequiredEvidence()]
      : [...new Set(
          (mission?.steps ?? [])
            .flatMap((s) => s.requiredEvidence ?? [])
            .filter((e) => e !== "verification_result"),
        )];

    // Fail closed: if the mission declares requiredEvidence but no typed
    // evidence checker exists, every declared type remains missing.
    const missingRequiredEvidence: EvidenceType[] = [];
    const failedRequiredEvidence: EvidenceType[] = [];
    const failedEvidenceDetails: string[] = [];
    for (const type of requiredEvidence) {
      if (this._evidenceTypeState) {
        const state = this._evidenceTypeState(type);
        if (state.succeeded) continue;
        if (state.attempted || state.failed) {
          failedRequiredEvidence.push(type);
          if (state.lastFailureMessage) failedEvidenceDetails.push(`${type} — ${state.lastFailureMessage}`);
        } else {
          missingRequiredEvidence.push(type);
        }
      } else if (!this._hasSuccessfulEvidenceType?.(type, activeStep?.id ?? null)) {
        missingRequiredEvidence.push(type);
      }
    }

    // Coverage: every non-synthesis step must have produced successful
    // evidence. A report step is allowed to have none — it IS the
    // synthesis of the others' evidence.
    const uncoveredSteps = this._uncoveredStepTitles?.() ?? [];

    const failedSummary = this._failedSummary();
    const healthFailed = this._hasFailedHealthCheck();
    const healthSummary = this._healthSummary();

    // Proven only when there is positive evidence AND no failed
    // OBJECTIVE. An optional health check the model volunteered — a
    // test suite nobody asked about — is reported, never fatal: a red
    // suite does not make "you are on main, tree clean" untrue.
    // A typed evidence contract is stronger than generic "some tool
    // succeeded". When requiredEvidence exists, ALL declared types must
    // have successful evidence. Without a typed contract, preserve the
    // existing inspection rule.
    const positiveEvidence =
      requiredEvidence.length > 0
        ? missingRequiredEvidence.length === 0 && failedRequiredEvidence.length === 0
        : hasSuccess;

    const proven =
      positiveEvidence &&
      !hasFailures &&
      failedRequiredEvidence.length === 0 &&
      uncoveredSteps.length === 0;

    this._emit("verification_start", { runId, checks: ["evidence"] }, runId);
    if (this._store) this._store.setPhase("verifying");

    // Every branch only appends a detail clause when there IS a detail —
    // "No successful tool evidence — " and "Collected: " with nothing
    // after them were the malformed verdicts reported in live use.
    const collected = summary.trim();
    const failedDetail = failedSummary.trim();
    let message: string;
    if (failedRequiredEvidence.length > 0) {
      message =
        `Required check failed: ${failedEvidenceDetails.length > 0 ? failedEvidenceDetails.join("; ") : failedRequiredEvidence.join(", ")}`;
    } else if (missingRequiredEvidence.length > 0) {
      message =
        `Missing required evidence: ${missingRequiredEvidence.join(", ")}` +
        (collected ? `. Collected: ${collected}` : ".");
    } else if (uncoveredSteps.length > 0) {
      message = `Steps without evidence: ${uncoveredSteps.join(", ")}`;
    } else if (proven && healthFailed) {
      // Requirement: never silently redefine an inspection mission as
      // "project fully healthy". Report both facts, separately.
      message =
        `REQUESTED TASK VERIFIED — Evidence collected: ${collected || "the requested inspection"}. ` +
        `OPTIONAL PROJECT HEALTH CHECK FAILED (not required by this request): ${healthSummary}`;
    } else if (proven) {
      message = `REQUESTED TASK VERIFIED — Evidence collected: ${collected || "the requested inspection"}`;
    } else if (hasSuccess && hasFailures) {
      message =
        `Partial success — some objectives failed: ${failedDetail || "see failed checks"}` +
        (collected ? `. Succeeded: ${collected}` : "");
    } else if (hasFailures) {
      message = `All tool evidence failed${failedDetail ? `: ${failedDetail}` : ""}`;
    } else {
      message = `No successful tool evidence was collected${collected ? ` — ${collected}` : ""}`;
    }

    const check: CheckResult = {
      id: "evidence",
      status: proven ? "success" : "failed",
      success: proven,
      exitCode: proven ? 0 : 1,
      message,
      durationMs: 0,
      runId,
      toolCallId: "",
    };

    this._emit(
      "verification_check_start",
      { runId, toolCallId: "", check: "evidence", label: "Evidence" },
      runId,
      "",
    );
    this._emit(
      "verification_check_result",
      { runId, toolCallId: "", check: "evidence", status: check.status, success: check.success, exitCode: check.exitCode, durationMs: 0 },
      runId,
      "",
    );

    const totalDurationMs = Date.now() - t0;
    const result: VerificationResult = {
      proven,
      status: proven ? "proven" : "failed",
      checks: [check],
      totalDurationMs,
      message,
      runId,
      ranChecks: ["evidence"],
      skippedChecks: [],
      ...(missingRequiredEvidence.length > 0 ? { missingEvidence: missingRequiredEvidence } : {}),
      ...(failedRequiredEvidence.length > 0 ? { failedEvidence: failedRequiredEvidence } : {}),
      ...(uncoveredSteps.length > 0 ? { uncoveredSteps } : {}),
    };

    this._emit(
      "verification_result",
      { runId, proven, status: result.status, ranChecks: result.ranChecks, skippedChecks: result.skippedChecks, message: result.message, totalDurationMs },
      runId,
    );

    if (this._store) this._store.setPhase(proven ? "complete" : "failed");

    return result;
  }

  private _emit(
    subtype: string,
    data: Record<string, unknown>,
    runId: string,
    toolCallId?: string,
  ): void {
    if (!this._emitter) return;
    try {
      this._emitter({
        type: "litt_event",
        subtype,
        ts: Date.now(),
        data,
        runId,
        toolCallId,
      });
    } catch {
      // emitter must never crash the gate
    }
  }
}

/**
 * The /ship commit gate — the runtime's defense-in-depth rule.
 * A commit is allowed ONLY when the last verification run PROVEN the
 * work. `null` (no verification ever ran) and `proven: false` (a
 * failed/blocked gate) both reject. Pure + exported so the controller
 * and its regression tests share the exact same rule.
 */
export function isShipCommitAllowed(lastVerification: VerificationResult | null): boolean {
  return lastVerification?.proven === true;
}

/**
 * Track tool outcomes for the evidence gate. The controller feeds this
 * synchronously from agent_tool_call / agent_tool_result events — no
 * async store reads, no races with the loop's verify() call.
 */
export interface MissionEvidenceTracker {
  /**
   * Call on every agent_tool_call. Pass the tool's `inputs` whenever
   * they are available — `project.run` can only be classified by the
   * command it actually runs.
   */
  recordToolCall(toolId: string, inputs?: Record<string, unknown> | null): void;
  /** Call on every agent_tool_result. */
  recordToolResult(
    toolId: string,
    success: boolean,
    message: string,
    stepId?: string | null,
  ): void;
  /** True when the mission mutated the project. */
  isReadOnly(): boolean;
  /** True when at least one OBJECTIVE tool result succeeded. */
  hasSuccessfulEvidence(): boolean;
  /**
   * True when successful evidence of the requested canonical type exists.
   * When stepId is supplied, evidence MUST belong to that exact step.
   */
  hasSuccessfulEvidenceType(
    type: EvidenceType,
    stepId?: string | null,
  ): boolean;
  /** True when at least one OBJECTIVE tool result FAILED and was never
   *  recovered by a later success of the same tool. */
  hasFailedEvidence(): boolean;
  /**
   * Per-type evidence state for the mission's required-evidence
   * contract. attempted = any record of that type; succeeded = at least
   * one successful record; failed = records exist and none succeeded.
   */
  evidenceTypeState(type: EvidenceType): { attempted: boolean; succeeded: boolean; failed: boolean; lastFailureMessage: string };
  /** True when an optional project-health check failed. */
  hasFailedHealthCheck(): boolean;
  /** Human summary of results. */
  summary(): string;
  /** Human summary of FAILED objective results only. */
  failedSummary(): string;
  /** Human summary of failed optional health checks. */
  healthSummary(): string;
  /**
   * Goal-scoped operation contracts derived from the user's request.
   * Each explicitly requested write/execute/verify/delete must be
   * independently proven — a passed step on unrelated evidence does
   * not satisfy them.
   */
  goalContractStates(contracts: readonly GoalOperationContract[]): GoalContractState[];
}

/**
 * Mark every non-terminal step of a read-only inspection mission as
 * passed, so the canonical mission can honestly reach "complete".
 *
 * For an inspection mission the plan steps (inspect → verify → report)
 * are all satisfied by the collected evidence + the delivered answer —
 * there is no remaining semantic work. Without this, later plan steps
 * stay "pending" and RuntimeStore.completeMission() refuses the
 * transition, leaving the canonical mission stuck at "verifying" while
 * the UI shows COMPLETE (and the mission would resurrect on restart).
 *
 * Safety: only called for READ-ONLY missions whose evidence gate proved
 * (verified by the caller). A step that FAILED a read-only tool attempt
 * is recovered through the state machine (failed → working → passed) —
 * the mission was runtime-proven via other evidence, so the failed
 * attempt is recorded history, not a blocker. Blocked steps are left
 * untouched.
 */
/** Steps whose job is to synthesize other steps' evidence — they are
 *  covered by the final answer itself, not by tool evidence. */
const SYNTHESIS_SCOPES: ReadonlySet<string> = new Set([
  "report",
  "verify",
  "plan",
  "summarize",
]);
const SYNTHESIS_TITLE_RE =
  /\b(report|summar\w*|recommend\w*|propos\w*|design\w*|verif\w*|conclu\w*|present\w*|deliver\w*)\b/i;

export function isSynthesisStep(step: {
  title: string;
  allowedActionScope: readonly string[];
}): boolean {
  return (
    step.allowedActionScope.some((s) => SYNTHESIS_SCOPES.has(s)) ||
    SYNTHESIS_TITLE_RE.test(step.title)
  );
}

/**
 * Titles of mission steps that produced no successful evidence.
 * Synthesis steps are exempt — a "Report findings" step's output is
 * the final answer, not a tool call.
 */
export function uncoveredMissionSteps(
  mission: { steps: readonly { id: string; title: string; allowedActionScope: readonly string[] }[]; evidence: readonly { stepId: string | null; success?: boolean }[] } | null | undefined,
): string[] {
  if (!mission) return [];
  return mission.steps
    .filter((s) => !isSynthesisStep(s))
    .filter(
      (s) =>
        !mission.evidence.some((e) => e.stepId === s.id && e.success === true),
    )
    .map((s) => s.title);
}

export async function markInspectionStepsComplete(
  store: RuntimeStore,
  reason: string,
): Promise<void> {
  const mission = store.getMission();
  if (!mission) return;

  // The evidence gate verified the current semantic step.
  // Later steps with their own requiredEvidence MUST NOT be
  // auto-passed by inspection completion.
  const verifiedStepId = mission.currentStepId;

  for (const step of mission.steps) {
    const hasOwnEvidenceContract =
      Array.isArray(step.requiredEvidence) &&
      step.requiredEvidence.length > 0;

    if (hasOwnEvidenceContract && step.id !== verifiedStepId) {
      continue;
    }

    if (step.status === "pending" || step.status === "failed") {
      // Transition first without stamping verification twice.
      await store.updateMissionStepStatus(
        step.id,
        "working",
      ).catch(() => {});
    }

    // Re-read after the transition: `step` is the pre-transition snapshot,
    // so testing it again left every pending step stuck at "working" —
    // completeMission() then refused and a PROVEN inspection was reported
    // as failed ("Verification proved but mission steps incomplete").
    const current = store.getMission()?.steps.find((s) => s.id === step.id);
    if (current?.status === "working" || current?.status === "verifying") {
      await store.updateMissionStepStatus(step.id, "passed", {
        verificationPassed: true,
        verificationEvidence: reason,
      }).catch(() => {});
    }
  }
}

/** Bounded history — long missions must not grow memory forever. */
const MAX_EVIDENCE_RESULTS = 200;

export interface MissionEvidenceTrackerOptions {
  /** Project root — lets `project.run` commands be classified in context. */
  cwd?: string;
  /**
   * Called when a mutating tool call is seen. Wire this to the
   * VerificationEvidenceCache so cached check results are invalidated
   * the moment the project changes.
   */
  onMutation?: () => void;
}

// ─── Goal-contract evidence classification ─────────────────────────
// Tool-level predicates for the goal-scoped contracts. EvidenceType is
// too coarse here: project.write_file and project.run BOTH map to
// "command_result", so a write and an execute are indistinguishable by
// type alone — the contract check reads the recorded call inputs.

const GOAL_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "project.write_file",
  "project.edit_file",
]);
/** Evidence types that prove something was actually executed. */
const GOAL_EXECUTE_EVIDENCE: ReadonlySet<EvidenceType> = new Set([
  "command_result",
  "test_result",
  "build_result",
  "typecheck_result",
]);
/** Read-only observe tools whose "not found" failure can prove a delete. */
const GOAL_OBSERVE_TOOLS: ReadonlySet<string> = new Set([
  "project.read_file",
  "project.search",
]);
/** `project.run` commands that write file content without write_file. */
const GOAL_WRITE_RUN_RE =
  /writeFileSync|writeFile|createWriteStream|Set-Content|Out-File|fs\.write/i;
/** Fallback delete-command match when classifyCommand misses a shell. */
const GOAL_DELETE_CMD_RE =
  /\b(?:rm|del|erase|unlink|rmdir|remove-item|rd|ri)\b/i;

function runArgsText(inputs: Record<string, unknown> | null | undefined): string {
  if (!inputs) return "";
  const command = typeof inputs.command === "string" ? inputs.command : "";
  const args = Array.isArray(inputs.args)
    ? inputs.args.filter((a): a is string => typeof a === "string")
    : [];
  return [command, ...args].join(" ");
}

/** Is this recorded call/result a file write? */
function isWriteEvidence(
  toolId: string,
  success: boolean,
  inputs: Record<string, unknown> | null,
): boolean {
  if (!success) return false;
  if (GOAL_WRITE_TOOLS.has(toolId)) return true;
  return toolId === "project.run" && GOAL_WRITE_RUN_RE.test(runArgsText(inputs));
}

/** Is this recorded call/result an execution? */
function isExecuteEvidence(
  toolId: string,
  success: boolean,
  evidenceType: EvidenceType,
): boolean {
  if (!success) return false;
  if (toolId === "project.run") return true;
  return GOAL_EXECUTE_EVIDENCE.has(evidenceType) && toolId !== "project.write_file" && toolId !== "project.edit_file";
}

/** Is this `project.run` call a delete/remove operation? */
function isDeleteRunCall(
  toolId: string,
  inputs: Record<string, unknown> | null,
  cwd?: string,
): boolean {
  if (toolId !== "project.run" || !inputs) return false;
  const command = typeof inputs.command === "string" ? inputs.command : "";
  if (!command) return false;
  const args = Array.isArray(inputs.args)
    ? inputs.args.filter((a): a is string => typeof a === "string")
    : [];
  try {
    if (classifyCommand(command, args, cwd).capability === "destructive") return true;
  } catch { /* fall through to pattern match */ }
  return GOAL_DELETE_CMD_RE.test(runArgsText(inputs));
}

export function createMissionEvidenceTracker(
  mutationTools: ReadonlySet<string>,
  options?: MissionEvidenceTrackerOptions,
): MissionEvidenceTracker {
  let mutated = false;
  const cwd = options?.cwd;
  const onMutation = options?.onMutation;
  // A tool is an optional health check only if its CALL said so; the
  // result event carries no inputs, so remember the classification.
  const healthTools = new Set<string>();
  /**
   * Mutating calls awaiting their result, in call order. recordToolCall
   * classifies with inputs (project.run needs the actual command);
   * recordToolResult consumes one entry per result so a DENIED or
   * cancelled mutation attempt never counts as an executed mutation.
   * `scratch` marks calls confined to `.litt/` — LiTT's own gitignored
   * workspace — which never counts as a PROJECT mutation.
   */
  const pendingMutationCalls: { toolId: string; scratch: boolean }[] = [];
  let executedMutations = 0;
  /**
   * Failures that prove the command NEVER ran — approval denied,
   * cancelled before spawn, or refused by a pre-execution gate
   * ("Blocked: ... outside the project sandbox"). Anything else
   * (exit codes, timeouts, partial output) may have changed the
   * project and stays conservative. A sandbox-blocked write_file
   * provably wrote nothing — counting it as a mutation sent a
   * trivial temp-file mission into the full repo check gate.
   */
  const NON_EXECUTION_RE = /approval denied|cancelled by user|not available|blocked:/i;
  /**
   * Call inputs awaiting their result, in call order — same consumption
   * pattern as pendingMutationCalls but for EVERY tool, so goal
   * contracts can classify what a `project.run` actually ran (a delete
   * is a destructive-classified command, a write is a file-mutating
   * one). Bounded; the loop is sequential so depth stays tiny.
   */
  const pendingCallInputs: { toolId: string; inputs: Record<string, unknown> | null; consumed: boolean }[] = [];
  const results: {
    toolId: string;
    evidenceType: EvidenceType;
    stepId: string | null;
    success: boolean;
    message: string;
    health: boolean;
    inputs: Record<string, unknown> | null;
    /** Failed read/search whose message reports the target absent —
     *  a deletion-proof candidate, exempt from failure accounting ONLY
     *  when a destructive command succeeded before it. */
    absenceCandidate: boolean;
  }[] = [];

  // ─── Goal-contract predicates ──────────────────────────────────
  // An absence-reporting read ("file not found") is NOT a failure when
  // it is the requested proof that a delete happened: a destructive
  // command succeeded earlier, and this read confirms the target is
  // gone. Without the exemption the verification step itself would
  // count as an unrecovered failure and fail the mission it proved.
  const isExemptAbsenceProof = (idx: number): boolean => {
    const r = results[idx];
    if (!r?.absenceCandidate) return false;
    for (let j = 0; j < idx; j++) {
      const prior = results[j];
      if (prior.success && isDeleteRunCall(prior.toolId, prior.inputs, cwd)) {
        return true;
      }
    }
    return false;
  };
  const isCountedFailure = (r: (typeof results)[number], idx: number): boolean =>
    !r.success && !r.health && !(r.absenceCandidate && isExemptAbsenceProof(idx));

  return {
    recordToolCall(toolId: string, inputs?: Record<string, unknown> | null): void {
      if (isHealthCheckTool(toolId, inputs)) healthTools.add(toolId);
      pendingCallInputs.push({
        toolId,
        inputs: inputs ?? null,
        consumed: false,
      });
      if (pendingCallInputs.length > 200) {
        let drop = 0;
        while (drop < pendingCallInputs.length && pendingCallInputs[drop].consumed) drop++;
        pendingCallInputs.splice(0, drop === 0 ? 1 : drop);
      }
      if (isMutatingToolCall(toolId, mutationTools, inputs, cwd)) {
        const scratch = isScratchConfinedCall(toolId, inputs);
        pendingMutationCalls.push({ toolId, scratch });
        if (!mutated && !scratch) {
          mutated = true;
          onMutation?.();
        }
      }
    },
    recordToolResult(
      toolId: string,
      success: boolean,
      message: string,
      stepId?: string | null,
    ): void {
      const idx = pendingMutationCalls.findIndex((e) => e.toolId === toolId);
      const pending = idx !== -1 ? pendingMutationCalls[idx] : undefined;
      if (pending) pendingMutationCalls.splice(idx, 1);
      const wasScratchAttempt = pending?.scratch === true;
      const wasMutatingAttempt = pending !== undefined && !wasScratchAttempt;

      // The mission counts as MUTATING only when a mutation could have
      // actually changed the project: a success, or a failure that is
      // not a clean non-execution. A denied project.write_file during a
      // "scan" must not escalate the mission to the full check gate —
      // nothing was written (observed: approval-denied writes flipped
      // isReadOnly() and sent verification into a 14-min stall).
      // project.run is classified per-CALL (a `git status` is read-only,
      // `npm install` is not) — it only counts when THIS call was queued
      // as mutating at recordToolCall time. Always-mutating tools count
      // on any non-denied result.
      const mutatingResult =
        wasMutatingAttempt ||
        (toolId !== "project.run" && mutationTools.has(toolId) && !wasScratchAttempt);
      if (mutatingResult && (success || !NON_EXECUTION_RE.test(message))) {
        executedMutations++;
      }

      // Attach this result to its call's inputs (first unconsumed match)
      // so goal contracts can classify what actually ran.
      const callIdx = pendingCallInputs.findIndex(
        (c) => !c.consumed && c.toolId === toolId,
      );
      const callInputs = callIdx !== -1 ? pendingCallInputs[callIdx].inputs : null;
      if (callIdx !== -1) pendingCallInputs[callIdx].consumed = true;

      results.push({
        toolId,
        evidenceType: toolToEvidenceType(toolId),
        stepId: stepId ?? null,
        success,
        message: message.slice(0, 200),
        health: healthTools.has(toolId),
        inputs: callInputs,
        absenceCandidate:
          !success &&
          GOAL_OBSERVE_TOOLS.has(toolId) &&
          FILE_ABSENCE_MESSAGE_RE.test(message),
      });
      if (results.length > MAX_EVIDENCE_RESULTS) results.shift();
    },
    isReadOnly(): boolean {
      // A queued mutation whose result never arrived is UNCERTAIN — it
      // may have run. Stay conservative (not read-only) until the
      // outcome is known; only a clean non-execution result clears it.
      return executedMutations === 0 && pendingMutationCalls.length === 0;
    },
    hasSuccessfulEvidence(): boolean {
      return results.some((r) => r.success && !r.health);
    },
    hasSuccessfulEvidenceType(
      type: EvidenceType,
      stepId?: string | null,
    ): boolean {
      return results.some(
        (r) =>
          r.success &&
          r.evidenceType === type &&
          (stepId == null || r.stepId === stepId),
      );
    },
    hasFailedEvidence(): boolean {
      // Only UNRECOVERED failures count — a tool that failed and later
      // succeeded is recorded history, not an outstanding objective.
      // Exempt: absence-proof reads that verified a requested delete.
      const succeeded = new Set(results.filter((r) => r.success).map((r) => r.toolId));
      return results.some(
        (r, i) =>
          isCountedFailure(r, i) && !succeeded.has(r.toolId),
      );
    },
    evidenceTypeState(type: EvidenceType): { attempted: boolean; succeeded: boolean; failed: boolean; lastFailureMessage: string } {
      // Required-evidence tracking sees every record of the type —
      // the health/objective split only applies to unrequested checks,
      // never to a type the mission's contract requires.
      const ofType = results.filter((r) => r.evidenceType === type);
      const succeeded = ofType.some((r) => r.success);
      const lastFail = ofType.filter((r) => !r.success).at(-1);
      return {
        attempted: ofType.length > 0,
        succeeded,
        failed: ofType.some((r) => !r.success) && !succeeded,
        lastFailureMessage: lastFail ? `${lastFail.toolId}: ${lastFail.message}` : "",
      };
    },
    hasFailedHealthCheck(): boolean {
      return results.some((r) => !r.success && r.health);
    },
    failedSummary(): string {
      const succeeded = new Set(results.filter((r) => r.success).map((r) => r.toolId));
      const failed = results.filter(
        (r, i) => isCountedFailure(r, i) && !succeeded.has(r.toolId),
      );
      if (failed.length === 0) return "";
      return failed
        .map((r) => `${r.toolId}: ${r.message.slice(0, 100)}`)
        .join("; ");
    },
    healthSummary(): string {
      const failed = results.filter((r) => !r.success && r.health);
      if (failed.length === 0) return "";
      return failed
        .map((r) => `${r.toolId}: ${r.message.slice(0, 100)}`)
        .join("; ");
    },
    goalContractStates(
      contracts: readonly GoalOperationContract[],
    ): GoalContractState[] {
      if (contracts.length === 0) return [];

      // First index of any successful action-class result — write,
      // execute, or delete. "verify" needs an observation AFTER the
      // work began, not after the LAST action ("verify output, then
      // delete" must not require a post-delete observation).
      const firstActionIdx = results.findIndex(
        (r) =>
          r.success &&
          (isWriteEvidence(r.toolId, true, r.inputs) ||
            isExecuteEvidence(r.toolId, true, r.evidenceType) ||
            isDeleteRunCall(r.toolId, r.inputs, cwd)),
      );
      const hasPostActionObservation = results.some(
        (r, i) => i > firstActionIdx && r.success && !r.health,
      );
      // A check execution (tests/build/typecheck) IS its own
      // verification — "run tests and verify they pass" needs no
      // second observation. An arbitrary script run does: its exit
      // code proves it ran, not that its output was checked.
      const execIsSelfVerifying =
        contracts.every((c) => c.kind === "execute" || c.kind === "verify") &&
        results.some(
          (r) =>
            r.success &&
            (r.evidenceType === "test_result" ||
              r.evidenceType === "build_result" ||
              r.evidenceType === "typecheck_result"),
        );

      const writeOk = results.some((r) =>
        isWriteEvidence(r.toolId, r.success, r.inputs),
      );
      const executeOk = results.some((r) =>
        isExecuteEvidence(r.toolId, r.success, r.evidenceType),
      );
      const deleteOk = results.some(
        (r) => r.success && isDeleteRunCall(r.toolId, r.inputs, cwd),
      );
      // Real hardware/research evidence, never the model's own memory —
      // same rule system.resources' own description states.
      const hardwareOk = results.some(
        (r) => r.success && r.toolId === "system.resources",
      );
      const researchOk = results.some(
        (r) => r.success && (r.toolId === "web.fetch" || r.toolId === "web.search"),
      );

      const hasActionContracts = contracts.some((c) => c.kind !== "verify");
      // Verify = an independent observation after the action work.
      // When the goal asks ONLY to verify ("verify the tests pass"),
      // the executing check IS the verification — no extra step.
      const verifyOk = !hasActionContracts
        ? executeOk
        : hasPostActionObservation || execIsSelfVerifying;

      const satisfiedFor = (kind: GoalOperationKind): { ok: boolean; detail: string } => {
        switch (kind) {
          case "write":
            return {
              ok: writeOk,
              detail: writeOk
                ? ""
                : "no successful file write recorded — project.write_file/edit_file or a file-writing command must succeed",
            };
          case "execute":
            return {
              ok: executeOk,
              detail: executeOk
                ? ""
                : "no successful execution recorded — the script/command must actually run",
            };
          case "verify":
            return {
              ok: verifyOk,
              detail: verifyOk
                ? ""
                : "no observation after the last action — re-check the output/result explicitly (read the file or re-run and inspect)",
            };
          case "delete":
            return {
              ok: deleteOk,
              detail: deleteOk
                ? ""
                : "no successful delete/remove recorded — a destructive command (rm/del/Remove-Item/etc.) must succeed",
            };
          case "hardware":
            return {
              ok: hardwareOk,
              detail: hardwareOk
                ? ""
                : "no successful system.resources call recorded — real CPU/RAM/GPU/storage figures must come from that tool, not the model's own estimate",
            };
          case "research":
            return {
              ok: researchOk,
              detail: researchOk
                ? ""
                : "no successful web.fetch/web.search call recorded — sources/citations must come from a real fetch, not the model's own memory",
            };
        }
      };

      return contracts.map((c) => {
        const { ok, detail } = satisfiedFor(c.kind);
        return { ...c, satisfied: ok, detail };
      });
    },
    summary(): string {
      if (results.length === 0) return "no tool evidence collected";
      return results
        .map((r) => `${r.toolId}: ${r.success ? "ok" : "failed"}`)
        .join("; ");
    },
  };
}
