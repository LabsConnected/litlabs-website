/**
 * LiTT Quality Loop — gated stage machine for serious builds.
 *
 * UNDERSTAND → RESEARCH → PLAN → DESIGN → BUILD → RUN → INSPECT →
 * CRITIQUE → FIX → POLISH → TEST → DEPLOY → VERIFY
 *
 * The hard product rule: the loop can never advance past a stage, and can
 * never declare success, without that stage's required evidence recorded.
 * A conversational acknowledgement is never evidence. Stages that genuinely
 * do not apply are marked `skipped` with an explicit reason — skipping is a
 * recorded decision, not a silent omission.
 *
 * This module is pure (no LLM calls, no I/O) so the gating rules are fully
 * unit-testable. The orchestrator lives in quality-loop-flow.ts.
 */

import "server-only";

// ─── Stage definitions ────────────────────────────────────────────

export const QUALITY_STAGES = [
  "understand",
  "research",
  "plan",
  "design",
  "build",
  "run",
  "inspect",
  "critique",
  "fix",
  "polish",
  "test",
  "deploy",
  "verify",
] as const;

export type QualityStage = (typeof QUALITY_STAGES)[number];

export type StageStatus = "pending" | "active" | "passed" | "skipped" | "failed";

/** What each stage must record before the loop may advance past it. */
export interface StageRequirement {
  stage: QualityStage;
  /** Human-readable description of the evidence this stage demands. */
  evidence: string;
  /**
   * When true, the stage may be marked skipped with an explicit reason
   * (e.g. RESEARCH when the brief establishes no external research is
   * needed; INSPECT/CRITIQUE when no screenshot infra is available).
   * Non-skippable stages must pass with evidence.
   */
  skippable: boolean;
}

export const STAGE_REQUIREMENTS: Record<QualityStage, StageRequirement> = {
  understand: {
    stage: "understand",
    evidence: "Structured brief: audience, business goal, conversion goal, brand, constraints.",
    skippable: false,
  },
  research: {
    stage: "research",
    evidence: "Research notes (competitors, required features, references) or an explicit no-research-needed reason.",
    skippable: true,
  },
  plan: {
    stage: "plan",
    evidence: "Plan: information architecture, user journeys, build steps, mobile behavior, empty/loading/error states.",
    skippable: false,
  },
  design: {
    stage: "design",
    evidence: "Design intent: typography, spacing system, visual hierarchy, component language, responsive layout, motion.",
    skippable: false,
  },
  build: {
    stage: "build",
    evidence: "A workspace inspection proves a runnable entry artifact exists after the build.",
    skippable: false,
  },
  run: {
    stage: "run",
    evidence: "Preview server reached ready status; preview URL recorded.",
    skippable: false,
  },
  inspect: {
    stage: "inspect",
    evidence: "Machine-captured screenshot of the running preview with a passing style probe.",
    // Once a preview exists, visual inspection is mandatory for UI/site
    // missions. A missing browser is verification-unavailable, never a pass.
    skippable: false,
  },
  critique: {
    stage: "critique",
    evidence: "Machine-captured screenshot reviewed by the visual judge with a passing scorecard.",
    skippable: false,
  },
  fix: {
    stage: "fix",
    evidence: "Design-pass fixes applied in response to a below-threshold critique, or a recorded decision that no fix was needed.",
    skippable: true,
  },
  polish: {
    stage: "polish",
    evidence: "Polish pass summary (copy, spacing, motion, feedback, edge cases) or a recorded decision that polish was not needed.",
    skippable: true,
  },
  test: {
    stage: "test",
    evidence: "At least one real build/typecheck/test check executed and all results passed.",
    skippable: false,
  },
  deploy: {
    stage: "deploy",
    evidence: "Deployment completed with a live public URL.",
    skippable: true,
  },
  verify: {
    stage: "verify",
    evidence: "The live URL was fetched and verified serving the expected content.",
    skippable: true,
  },
};

// ─── Task scope ────────────────────────────────────────────────────

/**
 * How much of the quality pipeline a task requires.
 *
 * The scope is determined by the SYSTEM from the user's request
 * (classifyTaskScope) — never by the agent. A narrower scope means fewer
 * stages apply, but the stages that remain still demand real evidence.
 * Scope can narrow which stages apply; it can never fabricate evidence
 * for the stages that remain, and it never excuses a failed stage.
 */
/**
 * Task scopes the quality gate can run under.
 * - "full" / "standard" / "trivial": work that CHANGES the project —
 *   derived from the request text by classifyTaskScope below.
 * - "inspection": a read-only workspace-inspection turn. This scope is
 *   NEVER derived from prose here; it is assigned only from the
 *   kernel's classification signal (kernel taskKind "inspection",
 *   threaded route → agent loop → session creation). A read produces
 *   no build/test evidence BY NATURE — gating it on those stages
 *   failed every correct listing run (live defect, ART-20261111-041).
 *   Its required stages are exactly the cognitive stages the loop
 *   files from the request itself; the read's tool output is judged
 *   as the run's evidence by the completion path, not by this gate.
 * - "media": a media-generation turn (kernel taskKind "media", same
 *   threading). A generation produces a media file, not a site build —
 *   gating it on build/test stages failed a successful image
 *   generation whose only "mutation" was the generation tool itself
 *   (live defect, LION-RUN-DIAGNOSIS-2026-11-16 Q1). Its required
 *   stages match inspection's set for the same reason: the cognitive
 *   stages are filed from the request itself, and the generation's
 *   tool result is judged by the completion path, not by this gate.
 * - "deploy": a deploy-only turn (publish the workspace exactly as it
 *   stands). Assigned only from the SYSTEM's deterministic deploy-only
 *   classification (deploy-intent.ts, threaded route → agent loop →
 *   session creation, like inspection/media) — never derived from
 *   prose here and never agent-chosen. A transport publish produces
 *   no build/test evidence BY NATURE — gating it on those stages made
 *   a completed deploy log "Quality gate failed: 3 required stage(s)
 *   lack evidence" beside "Deploy completed" (Acceptance Run 1 on
 *   8935b2a9, ACC-05 item 3). Its required stages match inspection's
 *   set; whether the deploy actually delivered is judged from the
 *   deployment evidence by the completion path, not by this gate.
 */
export type QualityTaskScope = "trivial" | "standard" | "full" | "inspection" | "media" | "deploy";

/**
 * Stages that must pass with recorded evidence for each task scope.
 * Deploy/verify bind to the deploy request instead (see declareSuccess)
 * and are deliberately not listed here.
 */
export const REQUIRED_STAGES_BY_SCOPE: Record<QualityTaskScope, readonly QualityStage[]> = {
  // A single text/content mutation with no behavioral change (typo fix,
  // HTML comment, copy tweak). The work IS the mutation: only the build
  // stage applies, proven by the machine-recorded mutation — not by the
  // agent's word, and not by an artifact inspection that cannot exist
  // for a one-line edit.
  trivial: ["build"],
  // Bug fixes, small features, multi-file changes. Understand the problem,
  // plan the change, make it, prove the checks pass.
  standard: ["understand", "plan", "build", "test"],
  // A new product surface. The complete pipeline, as originally designed.
  full: ["understand", "plan", "design", "build", "run", "inspect", "critique", "test"],
  // Read-only workspace inspection (kernel-classified): the run must
  // not mutate, so build/test evidence can never exist. The gate
  // requires exactly the cognitive stages the loop files from the
  // request itself; whether the read actually answered is judged from
  // the tool results by the completion path.
  inspection: ["understand", "plan"],
  // Media generation (kernel-classified): the run's deliverable is a
  // generated media file. Build/test evidence for a site the user
  // never asked to build can never exist, so — exactly as with
  // inspection — the gate requires only the cognitive stages; whether
  // the generation actually delivered is judged from the tool results
  // by the completion path.
  media: ["understand", "plan"],
  // Deploy-only transport (system-classified via deploy-intent): the
  // run's deliverable is the publish itself. Build/test evidence for
  // content the user never asked to change can never exist, so —
  // exactly as with inspection/media — the gate requires only the
  // cognitive stages; the deployment's own evidence (recorded by the
  // loop's deployment path and bound via deployRequested in
  // declareSuccess) is judged by the completion path.
  deploy: ["understand", "plan"],
};

/**
 * The stages a run must actually validate, given the workspace's
 * capabilities. Task scope sets the intent; capability narrows it to the
 * stages that can produce evidence there.
 *
 * A static (gitless) workspace has no host execution, and browser
 * screenshot capture cannot be GUARANTEED there (the preview may be
 * token-gated or the browser service unavailable), so INSPECT and
 * CRITIQUE cannot be required stages in the static lane — requiring
 * them made every successful static build report failure (the run
 * wrote a verified site and still ended "Quality gate failed:
 * N required stage(s) lack evidence"). RUN and TEST stay required: the
 * served static preview reaching ready is the RUN evidence, and a
 * verified read-back is the TEST check. Everything else is unchanged —
 * a static run cannot skip understand/plan/design/build, and a failed
 * stage still blocks.
 *
 * Tranche 1 (2026-11-29) note: the static lane now ATTEMPTS the
 * visual inspection whenever a preview URL exists (multi-viewport
 * capture + judge, see runQualityInspection) and a scored critique
 * can drive the bounded redesign bounce — the stages stay
 * non-required here because the attempt's availability is not
 * guaranteed, not because the loop is blind for static builds.
 *
 * Non-static workspaces keep the strict set: once host execution and
 * browser inspection exist, verification stays mandatory.
 */
export function requiredStagesFor(
  taskScope: QualityTaskScope,
  opts?: { isStaticWorkspace?: boolean },
): readonly QualityStage[] {
  const base = REQUIRED_STAGES_BY_SCOPE[taskScope];
  if (opts?.isStaticWorkspace !== true) return base;
  return base.filter((stage) => stage !== "inspect" && stage !== "critique");
}

/**
 * Request patterns that ask for a whole product surface. Checked BEFORE
 * the trivial patterns: "build me a website and fix a typo" is a full
 * build, not a typo fix.
 */
const FULL_SCOPE_PATTERNS: RegExp[] = [
  /\b(build|create|generate|make|design|redesign|rebuild|scaffold|develop|launch)\b[\s\S]{0,60}\b(website|web\s?site|webapp|web\s?app|app|application|landing\s?page|home\s?page|product|platform|dashboard|store|shop|portfolio|blog|site)\b/i,
  /\bnew\b[\s\S]{0,30}\b(website|web\s?site|app|page|product|platform|site)\b/i,
  /\bfrom scratch\b/i,
  /\bredesign\b/i,
];

/** Request patterns for a single tiny text/content tweak. */
const TRIVIAL_SCOPE_PATTERNS: RegExp[] = [
  /\btypos?\b/i,
  /\bhtml comment\b/i,
  /\b(spelling|grammar|punctuation)\b/i,
  /\b(change|update|edit|fix|tweak|adjust|modify)\b[\s\S]{0,40}\b(text|copy|wording|headline|title|heading|label|button text|link text)\b/i,
  /\brename\b/i,
];

/**
 * Deterministically classify a task's scope from the user's request.
 * Conservative by design: unknown requests are "standard", and anything
 * that smells like a product build is "full". The agent cannot change
 * its scope mid-run — the scope lives on the session, not in the prompt.
 */
export function classifyTaskScope(userRequest: string): QualityTaskScope {
  const req = userRequest.trim();
  if (!req) return "standard";
  if (FULL_SCOPE_PATTERNS.some((p) => p.test(req))) return "full";
  if (TRIVIAL_SCOPE_PATTERNS.some((p) => p.test(req))) return "trivial";
  return "standard";
}

// ─── Evidence ─────────────────────────────────────────────────────

/** Who recorded a piece of evidence. */
export type EvidenceSource = "agent" | "system" | "judge" | "user";

export interface StageEvidence {
  /** Short statement of what was established. */
  summary: string;
  /** Supporting artifacts: file paths, URLs, check names, score references. */
  artifacts?: string[];
  /** ISO timestamp of when the evidence was recorded. */
  at: string;
  /** Who/what produced the evidence. */
  by: EvidenceSource;
  /** Optional machine-readable detail (scorecards, check results). */
  detail?: Record<string, unknown>;
}

export interface StageState {
  stage: QualityStage;
  status: StageStatus;
  evidence: StageEvidence[];
  /** Set when status is "skipped" — why this stage did not apply. */
  skipReason?: string;
  /** Set when status is "failed" — what went wrong. */
  failureReason?: string;
}

export interface QualityLoopState {
  /** Unique id for this loop run (correlates with the agent run). */
  runId: string;
  projectId: string;
  userId: string;
  version: typeof QUALITY_LOOP_VERSION;
  stages: Record<QualityStage, StageState>;
  /** How many DESIGN←CRITIQUE fix passes have run (bounded by MAX_DESIGN_PASSES). */
  designPasses: number;
  /**
   * Static (gitless) workspace flag — set at session start, persisted with
   * the state so an approval-resume keeps the same required-stage set.
   * Narrows required stages via {@link requiredStagesFor}.
   */
  isStaticWorkspace?: boolean;
  /**
   * Latest static-lane visual audit outcome, recorded by
   * noteStaticVisualAudit (quality-loop-flow.ts) from the enrichment
   * pass's post-build audit: the placeholder image references still
   * present in the built page. While placeholderRefs is non-empty the
   * TEST stage cannot pass — a build that ships placeholder imagery is
   * not visually complete, no matter what other evidence exists
   * (production defect 2026-11-11). Absent until the first audit.
   *
   * P0 R3 (audit D3): brokenRefs carries the same audit's BROKEN
   * references — local assets the built pages reference that do not
   * exist in the workspace. They gate TEST identically: a page that
   * points at a never-written file is not complete, and completion
   * must discover it here rather than at publish. Optional for
   * snapshot compatibility (audits recorded before R3 lack it).
   *
   * coverageFindings carries the thin-image-coverage audit's findings
   * (a marketing page with fewer than three distinct existing raster
   * photos). Unlike placeholderRefs/brokenRefs these do NOT block the
   * TEST stage's passability: they are a verdict-level blocker recorded
   * by finalizeQualityLoop, so the ordered stage sweep can still file
   * later-stage evidence (deploy/verify) instead of deadlocking on an
   * unrepairable-by-ref count. Optional for snapshot compatibility.
   */
  visualAudit?: {
    placeholderRefs: string[];
    brokenRefs?: string[];
    coverageFindings?: string[];
    /**
     * Run-6 settlement (2026-12-20): thin-coverage findings that are
     * FLAGS, not blockers — a page with 1–2 distinct real photos, or
     * any coverage gap on a page this run did not create (an edit run
     * inherits the page's gaps; they pre-date it). They ride the
     * closing text as a named gap and never touch the verdict. Only
     * a zero-photo page this run is responsible for stays in
     * coverageFindings. Optional for snapshot compatibility.
     */
    coverageWarnings?: string[];
  };
  startedAt: string;
  updatedAt: string;
}

export const QUALITY_LOOP_VERSION = 1;

/** Maximum automatic DESIGN passes after a below-threshold critique. */
export const MAX_DESIGN_PASSES = 2;

// ─── Errors ───────────────────────────────────────────────────────

export class StageGateError extends Error {
  constructor(
    public readonly stage: QualityStage,
    message: string,
  ) {
    super(message);
    this.name = "StageGateError";
  }
}

// ─── Construction ─────────────────────────────────────────────────

function emptyStage(stage: QualityStage): StageState {
  return { stage, status: "pending", evidence: [] };
}

export function createQualityLoop(opts: {
  runId: string;
  projectId: string;
  userId: string;
}): QualityLoopState {
  const stages = {} as Record<QualityStage, StageState>;
  for (const stage of QUALITY_STAGES) {
    stages[stage] = emptyStage(stage);
  }
  const now = new Date().toISOString();
  return {
    runId: opts.runId,
    projectId: opts.projectId,
    userId: opts.userId,
    version: QUALITY_LOOP_VERSION,
    stages,
    designPasses: 0,
    startedAt: now,
    updatedAt: now,
  };
}

function touch(state: QualityLoopState): void {
  state.updatedAt = new Date().toISOString();
}

/** The stage the loop is currently working on (first non-terminal stage). */
export function currentStage(state: QualityLoopState): QualityStage | null {
  for (const stage of QUALITY_STAGES) {
    const status = state.stages[stage].status;
    if (status === "pending" || status === "active") return stage;
  }
  return null;
}

// ─── Transitions ──────────────────────────────────────────────────

/** Mark a stage active. Stages must activate in order. */
export function beginStage(state: QualityLoopState, stage: QualityStage): void {
  const current = currentStage(state);
  if (current !== stage) {
    throw new StageGateError(
      stage,
      `Cannot begin stage "${stage}" while stage "${current ?? "none"}" is current. Stages run in order.`,
    );
  }
  state.stages[stage].status = "active";
  touch(state);
}

/** Record evidence for a stage. Evidence may be recorded for the current
 *  stage or any earlier stage (late evidence is allowed); never for a
 *  future stage. */
export function recordEvidence(
  state: QualityLoopState,
  stage: QualityStage,
  evidence: Omit<StageEvidence, "at"> & { at?: string },
): void {
  const stageIndex = QUALITY_STAGES.indexOf(stage);
  const current = currentStage(state);
  const currentIndex = current ? QUALITY_STAGES.indexOf(current) : QUALITY_STAGES.length;
  if (stageIndex > currentIndex) {
    throw new StageGateError(
      stage,
      `Cannot record evidence for future stage "${stage}" (current: "${current ?? "none"}").`,
    );
  }
  const record: StageEvidence = {
    ...evidence,
    at: evidence.at ?? new Date().toISOString(),
  };
  state.stages[stage].evidence.push(record);
  if (state.stages[stage].status === "pending") {
    state.stages[stage].status = "active";
  }
  touch(state);
}

/** Mark a stage passed. Requires at least one evidence record. */
export function passStage(state: QualityLoopState, stage: QualityStage): void {
  const current = currentStage(state);
  if (current !== stage) {
    throw new StageGateError(
      stage,
      `Cannot pass stage "${stage}" while stage "${current ?? "none"}" is current.`,
    );
  }
  const s = state.stages[stage];
  if (s.evidence.length === 0) {
    throw new StageGateError(
      stage,
      `Stage "${stage}" cannot pass without evidence. Required: ${STAGE_REQUIREMENTS[stage].evidence}`,
    );
  }
  s.status = "passed";
  touch(state);
}

/**
 * Mark a stage skipped with an explicit reason. Only stages whose
 * requirement is skippable may be skipped. Skipping is a recorded
 * decision, never a silent omission.
 */
export function skipStage(state: QualityLoopState, stage: QualityStage, reason: string): void {
  const current = currentStage(state);
  if (current !== stage) {
    throw new StageGateError(
      stage,
      `Cannot skip stage "${stage}" while stage "${current ?? "none"}" is current.`,
    );
  }
  if (!STAGE_REQUIREMENTS[stage].skippable) {
    throw new StageGateError(
      stage,
      `Stage "${stage}" is not skippable. It must pass with evidence: ${STAGE_REQUIREMENTS[stage].evidence}`,
    );
  }
  if (!reason.trim()) {
    throw new StageGateError(stage, `Skipping stage "${stage}" requires an explicit reason.`);
  }
  const s = state.stages[stage];
  s.status = "skipped";
  s.skipReason = reason;
  touch(state);
}

/**
 * Skip the current stage because it does not apply to the task's scope
 * (e.g. UNDERSTAND for a trivial typo fix). Unlike skipStage, this is not
 * limited to statically-skippable stages — but it REFUSES to skip a stage
 * the scope requires, so scope can never excuse required work. The skip
 * is recorded with an explicit reason and stays visible in the ledger.
 */
export function skipStageOutOfScope(
  state: QualityLoopState,
  stage: QualityStage,
  taskScope: QualityTaskScope,
  reason: string,
  requiredStages?: readonly QualityStage[],
): void {
  const current = currentStage(state);
  if (current !== stage) {
    throw new StageGateError(
      stage,
      `Cannot skip stage "${stage}" while stage "${current ?? "none"}" is current.`,
    );
  }
  if ((requiredStages ?? requiredStagesFor(taskScope, state)).includes(stage)) {
    throw new StageGateError(
      stage,
      `Stage "${stage}" is required for ${taskScope}-scope tasks and cannot be skipped as out of scope.`,
    );
  }
  if (!reason.trim()) {
    throw new StageGateError(stage, `Skipping stage "${stage}" requires an explicit reason.`);
  }
  const s = state.stages[stage];
  s.status = "skipped";
  s.skipReason = reason;
  touch(state);
}

/** Mark the current stage failed with a reason. A failed stage ends the loop. */
export function failStage(state: QualityLoopState, stage: QualityStage, reason: string): void {
  const current = currentStage(state);
  if (current !== stage) {
    throw new StageGateError(
      stage,
      `Cannot fail stage "${stage}" while stage "${current ?? "none"}" is current.`,
    );
  }
  const s = state.stages[stage];
  s.status = "failed";
  s.failureReason = reason;
  touch(state);
}

// ─── Success declaration ──────────────────────────────────────────

export interface SuccessVerdict {
  ok: boolean;
  /** Stages that must pass but have not (or failed). Empty when ok. */
  missing: QualityStage[];
  /** Human-readable justification. */
  reason: string;
}

/**
 * The hard product rule: success may be declared only when every stage
 * required by the task's scope has passed with evidence AND no stage has
 * failed. Deploy/verify are required only when a deployment was requested —
 * otherwise they may remain pending (e.g. paused for user approval).
 * When a deployment WAS requested, deploy/verify must have passed with
 * evidence: skipping shipment is not an option.
 *
 * The task scope (trivial | standard | full) is system-determined from the
 * user's request. A narrower scope means fewer stages apply — but the
 * stages that remain still demand real evidence, and a failed stage always
 * blocks regardless of scope. Scope can never be used to bypass the gate.
 *
 * @param deployRequested — true when the run was asked to ship/publish.
 * @param taskScope — which stages apply; defaults to "full" (previous behavior).
 */
export function declareSuccess(
  state: QualityLoopState,
  opts: { deployRequested: boolean; taskScope?: QualityTaskScope },
): SuccessVerdict {
  const taskScope: QualityTaskScope = opts.taskScope ?? "full";
  const required = new Set<QualityStage>(requiredStagesFor(taskScope, state));
  const missing: QualityStage[] = [];

  for (const stage of QUALITY_STAGES) {
    const s = state.stages[stage];
    if (s.status === "failed") {
      missing.push(stage);
      continue;
    }
    // Deploy/verify bind to the deploy request, not to every build.
    // When a deployment was requested they are mandatory regardless of
    // their skippable flag — a skip is not a shipment.
    if (stage === "deploy" || stage === "verify") {
      if (!opts.deployRequested) continue;
      if (s.status !== "passed") missing.push(stage);
      continue;
    }
    // Stages outside the task's scope never block completion.
    if (!required.has(stage)) continue;
    if (s.status !== "passed") missing.push(stage);
  }

  if (missing.length === 0) {
    return {
      ok: true,
      missing: [],
      reason: `All required quality-loop stages passed with recorded evidence (task scope: ${taskScope}).`,
    };
  }

  return {
    ok: false,
    missing,
    reason:
      `Cannot declare success (task scope: ${taskScope}): ${missing.length} required stage(s) lack evidence: ` +
      missing.map((s) => `"${s}" (${state.stages[s].status})`).join(", ") +
      ".",
  };
}

/** Compact summary of the loop for progress events and final reports. */
export function summarizeLoop(state: QualityLoopState): Array<{
  stage: QualityStage;
  status: StageStatus;
  evidenceCount: number;
}> {
  return QUALITY_STAGES.map((stage) => ({
    stage,
    status: state.stages[stage].status,
    evidenceCount: state.stages[stage].evidence.length,
  }));
}
