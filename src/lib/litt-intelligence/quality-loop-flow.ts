/**
 * LiTT Quality Loop — run-flow orchestrator.
 *
 * This is the bridge between the pure gated stage machine
 * (quality-loop.ts) and the live agent execution loop (agent-loop-v2.ts).
 *
 * How it works:
 * - A run opts in via AgentLoopConfig.qualityLoop. The session records
 *   evidence from two sources:
 *     1. SYSTEM observations — mutating tool calls (BUILD), preview reaching
 *        ready (RUN), build-fix results (TEST), completed deployments
 *        (DEPLOY), live-URL verification (VERIFY), and the visual judge
 *        (INSPECT/CRITIQUE). These are machine-verified facts.
 *     2. AGENT markers — the agent declares cognitive-stage completion by
 *        emitting lines like `QUALITY: design — <summary>` in its messages.
 *        These are recorded with source "agent" and are visible in the
 *        evidence ledger, so self-reporting is auditable, not silent.
 * - Stages advance by implication: when a later stage has evidence, earlier
 *   evidenced stages are passed. Skippable stages with no evidence are
 *   skipped with a recorded reason. Non-skippable stages with no evidence
 *   stay open — and the final verdict honestly refuses success.
 * - After the agent produces its final answer, the visual judge inspects the
 *   live preview once. A below-threshold scorecard forces a bounded return
 *   to DESIGN with the critique attached (max MAX_DESIGN_PASSES passes).
 * - The loop itself never throws mid-run: every hook degrades to recorded
 *   "unavailable" outcomes. The gate bites at finalize() time, where
 *   declareSuccess() decides whether success may be claimed.
 */

import "server-only";

import {
  MAX_DESIGN_PASSES,
  QUALITY_STAGES,
  STAGE_REQUIREMENTS,
  classifyTaskScope,
  createQualityLoop,
  currentStage,
  declareSuccess,
  passStage,
  recordEvidence,
  requiredStagesFor,
  skipStage,
  skipStageOutOfScope,
  summarizeLoop,
  type EvidenceSource,
  type QualityLoopState,
  type QualityStage,
  type QualityTaskScope,
  type StageEvidence,
  type SuccessVerdict,
} from "./quality-loop";
import {
  defaultScreenshotCapturer,
  defaultViewportScreenshotCapturer,
  runVisualJudge,
  type JudgeOutcome,
  type ViewportScreenshotCapturer,
} from "./visual-judge";
import { buildPreviewProxyUrl } from "@/lib/terminal-internal-client";
import { verifyProductionUrl } from "./deploy";
import type { LLMMessage } from "./llm-tool-calling";

// ─── Session ──────────────────────────────────────────────────────

export interface QualityLoopSession {
  state: QualityLoopState;
  /** The user's original request — judge context + brief fallback. */
  userRequest: string;
  /**
   * System-determined task scope (trivial | standard | full): which stages
   * apply to this run. Set at session start from the user's request; never
   * agent-declared. Survives approval-pause via the snapshot.
   */
  taskScope: QualityTaskScope;
  /** Set once the preview reaches ready. */
  previewUrl?: string;
  /** Set once a deployment completes. */
  deployedUrl?: string;
  /** True once the post-answer visual inspection has run. */
  inspectionRan: boolean;
  inspectionResult?: InspectionResult;
  /** Why INSPECT/CRITIQUE were skipped, when they were. */
  inspectionNote?: string;
  /** True after a below-threshold critique — next mutations count as fixes. */
  critiqueFailed: boolean;
  /**
   * Whether the project already had a built page when this run
   * started (run-scope-diff.ts run-start snapshot): the
   * placement-scope classifier's project-state input — an
   * existing project defaults to targeted edits (independent
   * review of round 3, item 3). Set by the loop from the
   * snapshot; absent → the classifier decides from request text
   * alone.
   */
  hadBuiltPageAtStart?: boolean;
  /** Machine observations not yet filed into the stage machine. */
  observations: QualityLoopObservation[];
  /** True once any mutating tool succeeded — gates read-back evidence. */
  mutationSeen?: boolean;
  /** Bounded reprompts spent asking the agent to declare missing stages. */
  markerRepromptsUsed?: number;
}

export interface QualityLoopObservation {
  stage: QualityStage;
  evidence: Omit<StageEvidence, "at"> & { at?: string };
}

/**
 * JSON-safe quality state carried across an approval pause.  The quality
 * ledger is deliberately persisted as data, rather than reconstructed from
 * assistant prose after resume.
 */
export interface QualityLoopSnapshot {
  state: QualityLoopState;
  userRequest: string;
  /** System-determined task scope; absent in pre-scope snapshots. */
  taskScope?: QualityTaskScope;
  previewUrl?: string;
  deployedUrl?: string;
  inspectionRan: boolean;
  inspectionResult?: InspectionResult;
  inspectionNote?: string;
  critiqueFailed: boolean;
  /** Run-start project state; carried across the approval pause
   *  with the session (see QualityLoopSession). */
  hadBuiltPageAtStart?: boolean;
  observations: QualityLoopObservation[];
  mutationSeen?: boolean;
  markerRepromptsUsed?: number;
}

export function snapshotQualityLoopSession(session: QualityLoopSession): QualityLoopSnapshot {
  return JSON.parse(JSON.stringify(session)) as QualityLoopSnapshot;
}

export function restoreQualityLoopSession(snapshot: QualityLoopSnapshot): QualityLoopSession {
  const session = JSON.parse(JSON.stringify(snapshot)) as QualityLoopSession;
  // Snapshots predating task scopes carry no scope: classify deterministically
  // from the stored request. The scope is system-computed either way.
  if (!session.taskScope) session.taskScope = classifyTaskScope(session.userRequest ?? "");
  return session;
}

export function startQualityLoopSession(opts: {
  runId: string;
  projectId: string;
  userId: string;
  userRequest: string;
  snapshot?: QualityLoopSnapshot;
  /** Static (gitless) workspace — narrows the required stage set. */
  isStaticWorkspace?: boolean;
  /**
   * System-determined scope override from the kernel's classification
   * (taskKind "inspection" → "inspection", taskKind "media" →
   * "media"). When set it replaces the
   * prose-derived classifyTaskScope result — the kernel already
   * classified the turn, and re-deriving a scope from the same text is
   * what gated read-only runs on build/test evidence. Only the kernel
   * signal may set this; the agent never can. A resume ignores it: the
   * snapshot carries the scope the run started with.
   */
  taskScope?: QualityTaskScope;
}): QualityLoopSession {
  if (
    opts.snapshot &&
    opts.snapshot.state.projectId === opts.projectId &&
    opts.snapshot.state.userId === opts.userId
  ) {
    // A resume never loosens the gate — the snapshot carries its scope
    // and its workspace-capability flag.
    const restored = restoreQualityLoopSession(opts.snapshot);
    // Snapshots written before the static flag existed (in-flight paused
    // runs) resume without it; the server re-derives the workspace kind on
    // every resume, so a missing flag can be healed, never the reverse.
    if (restored.state.isStaticWorkspace !== true && opts.isStaticWorkspace === true) {
      restored.state.isStaticWorkspace = true;
      restored.inspectionNote ??=
        "Static (gitless) workspace: the browser-inspection/judge path does " +
        "not apply in the static lane. Verification is the served static " +
        "preview plus verified read-back evidence.";
    }
    return restored;
  }

  const session: QualityLoopSession = {
    state: createQualityLoop({
      runId: opts.runId,
      projectId: opts.projectId,
      userId: opts.userId,
    }),
    userRequest: opts.userRequest,
    // System-determined — never agent-declared. The kernel's task-kind
    // signal wins when present; otherwise the scope is derived from
    // the request text, exactly as before.
    taskScope: opts.taskScope ?? classifyTaskScope(opts.userRequest),
    inspectionRan: false,
    critiqueFailed: false,
    observations: [],
    mutationSeen: false,
    markerRepromptsUsed: 0,
  };
  // Workspace capability is recorded on the persisted state so the
  // required-stage set (requiredStagesFor) survives an approval resume.
  if (opts.isStaticWorkspace === true) {
    session.state.isStaticWorkspace = true;
    // Recorded up front so the finalize sweep and any inspection skip
    // carry an explicit reason — never a silent omission.
    session.inspectionNote =
      "Static (gitless) workspace: the browser-inspection/judge path does " +
      "not apply in the static lane. Verification is the served static " +
      "preview plus verified read-back evidence.";
  }

  // UNDERSTAND for targeted work is established by the request itself:
  // the system records it instead of demanding a written brief. A full
  // build still needs the agent's structured brief (audience, goals…).
  if (session.taskScope !== "full" && opts.userRequest.trim()) {
    fileObservation(session, "understand", {
      summary: `Request captured (${session.taskScope} task): ${opts.userRequest.trim().slice(0, 300)}`,
      by: "system",
      detail: { taskScope: session.taskScope },
    });
    // PLAN for targeted work is likewise the system's own: every run is
    // scope-classified and capability-planned before the agent executes,
    // and that plan governs the run. Demanding agent marker prose instead
    // deadlocked the gate — the marker format exists only in the
    // harvester; no prompt ever taught it, so PLAN could never file and
    // every later stage's evidence stayed stuck behind it (Gate B,
    // 2026-10-13: a completed static build reported plan/build/test
    // pending and the agent rewrote its file 26 times until the output
    // budget killed the run). A full build still needs the agent's plan.
    fileObservation(session, "plan", {
      summary: `System run plan (${session.taskScope} task): capability-planned execution for: ${opts.userRequest.trim().slice(0, 300)}`,
      by: "system",
      detail: { taskScope: session.taskScope, systemPlanned: true },
    });
  }
  return session;
}

/**
 * Whether a run should be quality-gated. ACT and AUTO modes opt in when
 * there is a project to gate; PLAN mode is read-only inspection and never
 * gates. The agent loop itself is mode-agnostic — this predicate is the
 * single place the mode decision lives, shared by the initial-run and
 * approval-resume entry points.
 */
export function shouldEnableQualityLoop(
  executionMode: string | undefined,
  projectId: string | null | undefined,
): projectId is string {
  return (executionMode === "act" || executionMode === "auto") && !!projectId;
}

/**
 * Stages whose gate demands machine-verified evidence. An agent's
 * self-report ("QUALITY: deploy — shipped it") can never satisfy these:
 * a public deployment claim must be backed by the deployment system
 * (noteDeployment) and the live-URL check (verifyLiveUrl), never by the
 * agent's word. This is what keeps the loop from ever auto-approving a
 * deploy — especially in AUTO mode, where no human is watching.
 */
const MACHINE_EVIDENCE_STAGES: ReadonlySet<QualityStage> = new Set([
  "build",
  "run",
  "inspect",
  "critique",
  "test",
  "deploy",
  "verify",
]);

function hasMachineEvidence(
  state: QualityLoopState,
  stage: QualityStage,
  predicate?: (detail: Record<string, unknown> | undefined) => boolean,
): boolean {
  return state.stages[stage].evidence.some((e) => {
    if (e.by === "agent") return false;
    return predicate ? predicate(e.detail) : true;
  });
}

/**
 * Whether a stage with evidence may be passed. Deploy/verify additionally
 * require at least one non-agent evidence record — agent self-report
 * alone leaves the stage open and the gate holds.
 *
 * Trivial-scope exception: for a trivial task the build IS the mutation,
 * so a system-recorded successful mutation is machine evidence for BUILD.
 * There is no "runnable entry artifact" to inspect for a one-line edit,
 * and demanding one would stall every trivial task forever. The agent's
 * word alone still never suffices (by !== "agent" is required).
 */
function stagePassable(
  state: QualityLoopState,
  stage: QualityStage,
  taskScope: QualityTaskScope = "full",
): boolean {
  const s = state.stages[stage];
  if (s.evidence.length === 0) return false;
  // Placeholder gate: while the latest static visual audit still names
  // unresolved placeholder image references, TEST cannot pass — no
  // matter what other evidence exists or in what order it was filed.
  // The block lives on the loop state (not on any single evidence
  // record) precisely so a passing read-back filed before OR after the
  // audit can never mask it; a later clean audit clears it.
  // P0 R3: broken (referenced-but-missing) asset references gate TEST
  // identically — the audit's other half, previously never fed here.
  if (
    stage === "test" &&
    ((state.visualAudit?.placeholderRefs.length ?? 0) > 0 ||
      (state.visualAudit?.brokenRefs?.length ?? 0) > 0)
  ) {
    return false;
  }
  if (blockedReason(state, stage)) return false;
  if (taskScope === "trivial" && stage === "build") {
    return s.evidence.some((e) => e.by !== "agent");
  }
  if (MACHINE_EVIDENCE_STAGES.has(stage)) {
    // Targeted work (trivial/standard scope) is verified at the scale of the
    // change: a successful mutation is the build, and reading the changed
    // file back is an inspection. A full build keeps the strict proofs.
    const targeted = taskScope !== "full";
    const predicates: Partial<Record<QualityStage, (detail: Record<string, unknown> | undefined) => boolean>> = {
      build: (detail) => detail?.artifactVerified === true || (targeted && detail?.mutationVerified === true),
      run: (detail) => detail?.reachable === true,
      inspect: (detail) =>
        (detail?.browserInspected === true && detail?.styleHealthy === true && detail?.consoleClean === true) ||
        (targeted && detail?.readBackVerified === true),
      critique: (detail) => detail?.visualVerified === true && detail?.passed === true && detail?.consoleClean === true,
      test: (detail) => detail?.executedChecks === true && detail?.passed === true,
      deploy: (detail) => detail?.deploymentVerified === true,
      verify: (detail) => detail?.passed === true && detail?.httpStatus === 200,
    };
    if (!hasMachineEvidence(state, stage, predicates[stage])) return false;
  }
  return true;
}

// ─── Agent stage markers ──────────────────────────────────────────

/**
 * Lines like `QUALITY: design — Chose a two-column layout…` in assistant
 * text declare cognitive-stage completion. Recorded with source "agent"
 * so the ledger shows exactly what the agent claimed.
 */
export const QUALITY_MARKER_PATTERN =
  /^\s*QUALITY\s*:\s*([a-z_]+)\s*[—–\-:]\s*(.+?)\s*$/gim;

function isQualityStage(s: string): s is QualityStage {
  return (QUALITY_STAGES as readonly string[]).includes(s);
}

/**
 * Scan assistant messages for QUALITY markers and file them as
 * agent-sourced evidence. Idempotent: the same (stage, summary) pair is
 * never recorded twice. Returns the number of new evidence records.
 */
export function harvestStageMarkers(
  session: QualityLoopSession,
  messages: Array<Pick<LLMMessage, "role" | "content">>,
): number {
  let recorded = 0;
  for (const m of messages) {
    if (m.role !== "assistant" || !m.content) continue;
    QUALITY_MARKER_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = QUALITY_MARKER_PATTERN.exec(m.content)) !== null) {
      const stage = match[1].toLowerCase();
      const summary = match[2].trim().slice(0, 500);
      if (!isQualityStage(stage) || !summary) continue;
      const alreadyFiled = session.state.stages[stage].evidence.some(
        (e) => e.by === "agent" && e.summary === summary,
      );
      const alreadyPending = session.observations.some(
        (o) => o.stage === stage && o.evidence.by === "agent" && o.evidence.summary === summary,
      );
      if (alreadyFiled || alreadyPending) continue;
      fileObservation(session, stage, {
        summary,
        by: "agent",
      });
      recorded++;
    }
  }
  return recorded;
}

/**
 * Remove harvested QUALITY stage-declaration lines from the text the
 * USER sees. The markers are a machine-readable evidence convention —
 * {@link harvestStageMarkers} files them into the quality ledger from
 * the raw model text — but the same raw text used to flow straight into
 * the persisted assistant message, so docked chat and the Global overlay
 * rendered "QUALITY: understand — … / QUALITY: plan — …" as the visible
 * reply prefix (production battery, 2026-11-11).
 *
 * This runs at the agent loop's final-text composition, AFTER the final
 * harvest — never as a chat-render filter — so the ledger keeps its
 * evidence and only the user-visible copy loses the declarations. Only
 * lines the harvester itself would file are removed (valid stage,
 * non-empty summary, whole line): a marker mentioned in prose, or an
 * unknown stage, is ordinary text and is preserved verbatim.
 */
const QUALITY_MARKER_LINE_RE =
  /^\s*QUALITY\s*:\s*([a-z_]+)\s*[—–\-:]\s*(.+?)\s*$/i;

export function stripQualityStageMarkers(text: string): string {
  if (!text || !/quality/i.test(text)) return text;
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    const m = QUALITY_MARKER_LINE_RE.exec(line);
    if (m && isQualityStage(m[1].toLowerCase()) && m[2].trim()) continue;
    kept.push(line);
  }
  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");
}

// ─── Reply-content guard ─────────────────────────────────────────────

/** A file written during the run being finalized, with its content. */
export interface WrittenFileContent {
  path: string;
  content: string;
}

/**
 * A verbatim match must be at least this long before a reply span is
 * treated as a file dump — shorter overlaps are ordinary snippets or
 * quoted fragments and are always preserved.
 */
const FILE_DUMP_MIN_VERBATIM_CHARS = 120;
/**
 * A run of at least this many consecutive content lines shared with a
 * written file marks the span as a dump, fenced or not.
 */
const FILE_DUMP_MIN_LINE_RUN = 8;
/**
 * A single fenced block longer than this in a build run's closing
 * reply is collapsed even when it matches nothing the run wrote —
 * closing replies summarize; they are never a code channel.
 */
const FILE_DUMP_MAX_FENCED_LINES = 40;

/**
 * Conservative explicit-ask detection: the guard stands down ONLY
 * when the user's message plainly asks for file content or code to be
 * shown in chat. Ordinary build/chat phrasing ("show me the preview",
 * "show the hours") must not match — the patterns require a display
 * verb tied to a content noun, or a direct "what's in the file".
 */
const FILE_CONTENT_ASK_PATTERNS: RegExp[] = [
  /\b(?:show|print|display|paste|output|quote|repeat|dump)\b[^.?!]{0,60}\b(?:files?|contents?|code|html|text|source)\b/i,
  /\bwhat(?:'s| is) in (?:the|my) files?\b/i,
  /\blet me see the\b[^.?!]{0,30}\b(?:files?|code|contents?)\b/i,
];

export function userAskedToSeeFileContents(userText: string): boolean {
  if (!userText) return false;
  return FILE_CONTENT_ASK_PATTERNS.some((re) => re.test(userText));
}

function normalizeBlockText(s: string): string {
  return s.replace(/\r\n/g, "\n").trim();
}

function fileBaseName(path: string): string {
  return path.split("/").pop() ?? path;
}

function fileDumpReference(path: string | null): string {
  return path
    ? `${fileBaseName(path)} — written in this run; open it in Code to view.`
    : "A file written in this run — open it in Code to view.";
}

interface NormalizedWrittenFile {
  path: string;
  normalized: string;
  /** Non-empty trimmed lines, in order — the line-run match space. */
  lines: string[];
}

function normalizeWrittenFile(file: WrittenFileContent): NormalizedWrittenFile {
  const normalized = normalizeBlockText(file.content);
  return {
    path: file.path,
    normalized,
    lines: normalized
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0),
  };
}

/** Longest contiguous run shared by two line arrays (indices into a). */
function longestSharedLineRun(
  a: string[],
  b: string[],
): { start: number; length: number } {
  let bestStart = 0;
  let bestLen = 0;
  // DP over suffix matches, one row at a time.
  let prev = new Array<number>(b.length + 1).fill(0);
  for (let i = a.length - 1; i >= 0; i--) {
    const cur = new Array<number>(b.length + 1).fill(0);
    for (let j = b.length - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        cur[j] = prev[j + 1] + 1;
        if (cur[j] > bestLen) {
          bestLen = cur[j];
          bestStart = i;
        }
      }
    }
    prev = cur;
  }
  return { start: bestStart, length: bestLen };
}

/**
 * Does this text span reproduce the named file? Either a long
 * verbatim overlap (substring, ≥ FILE_DUMP_MIN_VERBATIM_CHARS) or a
 * run of ≥ FILE_DUMP_MIN_LINE_RUN consecutive shared content lines.
 */
function spanMatchesFile(
  spanText: string,
  file: NormalizedWrittenFile,
): boolean {
  const span = normalizeBlockText(spanText);
  if (
    span.length >= FILE_DUMP_MIN_VERBATIM_CHARS &&
    (file.normalized.includes(span) || span.includes(file.normalized))
  ) {
    return true;
  }
  const spanLines = span
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (spanLines.length < FILE_DUMP_MIN_LINE_RUN) return false;
  return (
    longestSharedLineRun(spanLines, file.lines).length >=
    FILE_DUMP_MIN_LINE_RUN
  );
}

const FENCED_BLOCK_RE = /```[^\n`]*\n([\s\S]*?)\n?```/g;
const DUMP_LEAD_IN_RE =
  /\s*here(?:'s| is)\b[^.:\n]*\b(?:content|code|full text|entire file)\b[^.:\n]*[:.]?/i;

/**
 * Replace file dumps in a build run's closing reply with a one-line
 * reference. A span counts as a dump when it reproduces a file THIS
 * run wrote (see {@link spanMatchesFile}), or when it is a single
 * fenced block longer than FILE_DUMP_MAX_FENCED_LINES. Everything
 * else is preserved byte-for-byte: short snippets, replies from runs
 * that wrote nothing, and — when the user explicitly asked to see
 * file contents in chat — the whole reply.
 *
 * This runs at the agent loop's final-text composition, beside
 * {@link stripQualityStageMarkers}: the guarded text is the loop's
 * result, so the persisted message, the done payload, and any
 * reconnect/replay of the conversation all carry the guarded copy.
 */
export function stripWrittenFileDumps(
  text: string,
  writtenFiles: ReadonlyArray<WrittenFileContent>,
  opts?: { userAskedForContents?: boolean },
): string {
  if (!text || opts?.userAskedForContents) return text;
  const files = (writtenFiles ?? [])
    .filter((f) => f && typeof f.content === "string" && f.content.trim())
    .map(normalizeWrittenFile);
  if (files.length === 0) return text;

  let changed = false;

  // 1) Fenced blocks: verbatim dump of a written file, or any single
  //    block past the length cap.
  let result = text.replace(FENCED_BLOCK_RE, (whole, inner: string) => {
    const innerText = String(inner);
    const matched = files.find((f) => spanMatchesFile(innerText, f));
    if (matched) {
      changed = true;
      return fileDumpReference(matched.path);
    }
    const lineCount = innerText.replace(/\n$/, "").split("\n").length;
    if (lineCount > FILE_DUMP_MAX_FENCED_LINES) {
      changed = true;
      return fileDumpReference(null);
    }
    return whole;
  });

  // 2) A "Here's the content of the … file:" lead-in sentence that
  //    introduced a replaced block goes with it — the reference line
  //    now carries the meaning. Other sentences on the line stay.
  if (changed) {
    const lines = result.split("\n");
    const kept: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const isReference = files.some(
        (f) => lines[i] === fileDumpReference(f.path),
      ) || lines[i] === fileDumpReference(null);
      if (isReference && kept.length > 0) {
        // The lead-in may sit a blank line above the replaced block.
        let prevIdx = kept.length - 1;
        while (prevIdx >= 0 && !kept[prevIdx].trim()) prevIdx--;
        if (prevIdx >= 0 && DUMP_LEAD_IN_RE.test(kept[prevIdx])) {
          const cleaned = kept[prevIdx].replace(DUMP_LEAD_IN_RE, "").trim();
          if (cleaned) kept[prevIdx] = cleaned;
          else kept.splice(prevIdx, 1);
        }
      }
      kept.push(lines[i]);
    }
    result = kept.join("\n");
  }

  // 3) Unfenced dumps: a long line run shared with a written file.
  //    Repeat so dumps of two different files are both caught.
  for (let pass = 0; pass < 4; pass++) {
    const lines = result.split("\n");
    const replyLines = lines.map((l) => l.trim());
    // Map non-empty reply lines to their original indices.
    const nonEmptyIdx: number[] = [];
    const nonEmpty: string[] = [];
    replyLines.forEach((l, idx) => {
      if (l) {
        nonEmptyIdx.push(idx);
        nonEmpty.push(l);
      }
    });
    let replaced = false;
    for (const file of files) {
      const run = longestSharedLineRun(nonEmpty, file.lines);
      if (run.length >= FILE_DUMP_MIN_LINE_RUN) {
        const startLine = nonEmptyIdx[run.start];
        const endLine = nonEmptyIdx[run.start + run.length - 1];
        lines.splice(
          startLine,
          endLine - startLine + 1,
          fileDumpReference(file.path),
        );
        result = lines.join("\n");
        changed = true;
        replaced = true;
        break;
      }
    }
    if (!replaced) break;
  }

  if (!changed) return text;
  return result
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");
}

/** Bounded reprompts spent asking the agent to declare missing stages. */
export const MAX_MARKER_REPROMPTS = 1;

/**
 * Cognitive stages whose evidence is an agent declaration — the only
 * stages a marker reprompt can fill. System-evidenced stages (build/run/
 * test/deploy/verify) are excluded: asking the model to "declare" them
 * would accept claims over machine proof. Research/polish are skippable
 * and never block — a reprompt about them would be noise.
 */
const DECLARABLE_STAGES: ReadonlySet<QualityStage> = new Set([
  "understand",
  "plan",
  "design",
]);

/**
 * Required stages still open whose only path to evidence is an agent
 * QUALITY-marker declaration. Used to drive ONE bounded reprompt before
 * the verdict holds: for full-scope builds understand/plan/design are
 * intentionally NOT system-filed (a real build needs the agent's brief,
 * plan and design intent), and a model that does the work without
 * declaring the stages deadlocks the gate at finalize — observed in prod
 * golden run 41505296694 where a complete static build + verified preview
 * still failed the quality verdict because only QUALITY: BUILD was emitted.
 */
export function missingDeclarableStages(session: QualityLoopSession): QualityStage[] {
  const state = session.state;
  const required = new Set<QualityStage>(requiredStagesFor(session.taskScope, state));
  const missing: QualityStage[] = [];
  for (const stage of QUALITY_STAGES) {
    if (!required.has(stage) || !DECLARABLE_STAGES.has(stage)) continue;
    const s = state.stages[stage];
    if (s.status !== "pending") continue;
    // Evidence may be observed but not yet filed (filed in stage order);
    // either form satisfies the stage — check both ledgers.
    const hasEvidence =
      s.evidence.length > 0 || session.observations.some((o) => o.stage === stage);
    if (!hasEvidence) missing.push(stage);
  }
  return missing;
}

/**
 * System-recorded fallback for required cognitive-stage declarations.
 *
 * The reprompt gives the model one bounded chance to emit its QUALITY
 * markers; when that chance is spent and understand/plan/design are still
 * empty, every machine-verified observation (build artifact, live
 * preview, passing checks, deployment) queues behind the earliest
 * pending stage and the ledger reports all stages pending — the
 * production deadlock behind goldens 41505296694 and 41845294148, where
 * a completed, verified, approved static site could not publish.
 *
 * The fallback files honest system-sourced evidence grounded in recorded
 * facts (the user's request, the system's own capability plan, the
 * verified artifact) — never an agent claim. It fires only once a real
 * workspace mutation is on record: it documents a build that provably
 * happened, it cannot invent one. Stages the agent already declared are
 * untouched, and machine-evidenced stages (build/run/test/deploy/verify)
 * remain strictly gated.
 */
export function fileSystemRecordedDeclarations(session: QualityLoopSession): QualityStage[] {
  if (session.mutationSeen !== true) return [];
  const filed: QualityStage[] = [];
  const request = session.userRequest.trim().slice(0, 300);
  const summaries: Partial<Record<QualityStage, string>> = {
    understand: `Request brief (system-recorded): ${request}`,
    plan: `System run plan (${session.taskScope} task): capability-planned execution for: ${request}`,
    design:
      "Design embodied in the verified workspace artifact (system-recorded): " +
      "the built site carries the typography, spacing, and component choices.",
  };
  for (const stage of missingDeclarableStages(session)) {
    const summary = summaries[stage];
    if (!summary) continue;
    fileObservation(session, stage, {
      summary,
      by: "system",
      detail: { systemRecorded: true },
    });
    filed.push(stage);
  }
  return filed;
}

/** Reprompt injected once when required stage declarations are missing. */
export function buildMissingStageDeclarationPrompt(missing: QualityStage[]): string {
  const names = missing.join(", ");
  const stageHints: Record<string, string> = {
    understand: "audience, business goal, conversion goal, brand, constraints",
    plan: "information architecture, user journeys, build steps, mobile behavior",
    design: "typography, spacing system, visual hierarchy, component language, responsive layout",
  };
  const hints = missing
    .map((s) => `- QUALITY: ${s} — <${stageHints[s] ?? "one-line summary"}>`)
    .join("\n");
  return (
    `The quality ledger is still missing required stage declarations: ${names}. ` +
    `Declare each completed stage with a QUALITY marker line now — one line per stage ` +
    `summarizing what you actually did (the work already done is the truth; do NOT ` +
    `rebuild or repeat it):\n${hints}\n` +
    `Then continue: if deployment or preview work remains, emit those tool calls ` +
    `on the next step; if the work is complete, restate the final answer after the markers.`
  );
}

// ─── Machine observations ─────────────────────────────────────────

function fileObservation(
  session: QualityLoopSession,
  stage: QualityStage,
  evidence: Omit<StageEvidence, "at"> & { at?: string },
): void {
  session.observations.push({ stage, evidence });
  reconcile(session);
}

/** Record a build only after the workspace has been inspected for an actual
 * runnable entry artifact. Tool success alone is intentionally insufficient. */
export function noteBuildArtifacts(session: QualityLoopSession, files: string[]): void {
  try {
    if (files.length === 0) return;
    fileObservation(session, "build", {
      summary: `Runnable build artifact verified in the workspace (${files.length} files found).`,
      artifacts: files.slice(0, 100),
      by: "system",
      detail: { artifactVerified: true },
    });
  } catch {
    // Evidence recording must never break the run.
  }
}

/** Record preview evidence only after the runtime reports ready and the
 * caller has confirmed it is reachable. */
export function notePreviewReady(session: QualityLoopSession, previewUrl: string): void {
  try {
    if (!previewUrl.trim()) return;
    session.previewUrl = previewUrl;
    fileObservation(session, "run", {
      summary: `Preview server reached ready status: ${previewUrl}`,
      artifacts: [previewUrl],
      by: "system",
      detail: { reachable: true },
    });
  } catch {
    // Evidence recording must never break the run.
  }
}

/**
 * Skippable stages the agent itself can render moot by moving on.
 * inspect/critique/fix are system-driven (the visual judge) and deploy is
 * deployment-driven — those are only ever skipped in the finalize sweep,
 * never by implication, so the judge always gets its chance to run.
 */
/** Re-exported so the agent loop can bound re-inspection after redesigns. */
export { MAX_DESIGN_PASSES };

const IMPLICATION_SKIPPABLE: ReadonlySet<QualityStage> = new Set(["research", "polish"]);

/**
 * Move pending observations for the current-or-earlier stages into the
 * evidence ledger. Returns true when anything was filed.
 */
function fileDueObservations(session: QualityLoopSession): boolean {
  const state = session.state;
  const current = currentStage(state);
  const currentIdx = current ? QUALITY_STAGES.indexOf(current) : QUALITY_STAGES.length;
  let filed = false;
  for (let i = session.observations.length - 1; i >= 0; i--) {
    const obs = session.observations[i];
    if (QUALITY_STAGES.indexOf(obs.stage) <= currentIdx) {
      try {
        recordEvidence(state, obs.stage, obs.evidence);
      } catch {
        // Engine rejected it (shouldn't happen for current-or-earlier,
        // but never let the gate crash the run).
        continue;
      }
      session.observations.splice(i, 1);
      filed = true;
    }
  }
  return filed;
}

/**
 * A stage is blocked when its latest evidence explicitly reports failure
 * (detail.passed === false — recorded by verifyLiveUrl and noteBuildFix).
 * Failed evidence must never be "passed" by implication or by the
 * finalize sweep: only a later passing observation clears the block.
 */
function blockedReason(state: QualityLoopState, stage: QualityStage): string | null {
  const evidence = state.stages[stage].evidence;
  if (evidence.length === 0) return null;
  const latest = evidence[evidence.length - 1];
  const detail = latest.detail as { passed?: boolean; reason?: string } | undefined;
  if (detail && detail.passed === false) {
    return detail.reason ?? `${stage} evidence reports failure`;
  }
  return null;
}

function reconcile(session: QualityLoopSession): void {
  const state = session.state;
  const requiredStages = requiredStagesFor(session.taskScope, state);
  const required = new Set<QualityStage>(requiredStages);
  let progressed = true;
  while (progressed) {
    progressed = false;

    // 1. File observations for current-or-earlier stages.
    if (fileDueObservations(session)) progressed = true;

    // 2. Implied advancement from the current stage.
    const c = currentStage(state);
    if (c) {
      const s = state.stages[c];
      const cIdx = QUALITY_STAGES.indexOf(c);
      const laterHasEvidence = QUALITY_STAGES.slice(cIdx + 1).some(
        (st) =>
          state.stages[st].evidence.length > 0 ||
          session.observations.some((o) => o.stage === st),
      );
      // Stages outside the task's scope never block: skip them with a
      // recorded reason once later-stage work proves the run moved on.
      // Deploy/verify keep their own rules (they bind to the deploy
      // request, not to the task scope).
      const scopeSkippable =
        c !== "deploy" && c !== "verify" && !required.has(c);
      if (
        s.evidence.length > 0 &&
        stagePassable(state, c, session.taskScope) &&
        laterHasEvidence &&
        (s.status === "pending" || s.status === "active")
      ) {
        try {
          passStage(state, c);
          progressed = true;
        } catch {
          // Strict engine refused; leave the stage open.
        }
      } else if (
        // A stage outside the applicable set must never pin the machine.
        // In the static lane that includes stages that hold evidence which
        // cannot pass there (e.g. read-back INSPECT evidence predating the
        // static-lane gate).
        (s.evidence.length === 0 ||
          (state.isStaticWorkspace === true && scopeSkippable)) &&
        laterHasEvidence &&
        (IMPLICATION_SKIPPABLE.has(c) || scopeSkippable) &&
        (s.status === "pending" || s.status === "active")
      ) {
        try {
          if (IMPLICATION_SKIPPABLE.has(c)) {
            skipStage(
              state,
              c,
              "No evidence recorded; advanced by implication from later-stage work.",
            );
          } else {
            // Reachable only when scopeSkippable (see the branch condition).
            skipStageOutOfScope(
              state,
              c,
              session.taskScope,
              (c === "inspect" || c === "critique") && state.isStaticWorkspace
                ? `Stage does not apply in a static (gitless) workspace: no browser ` +
                  `inspection path exists there; verification is the served static ` +
                  `preview plus read-back evidence.`
                : `Stage does not apply to the ${session.taskScope} task scope (system-determined).`,
              requiredStages,
            );
          }
          progressed = true;
        } catch {
          // Leave open.
        }
      }
    }
  }
}

export interface ToolResultEvidence {
  success: boolean;
  /** Raw tool handler result (may carry status/url fields). */
  result: unknown;
  mutating: boolean;
  summary: string;
}

/**
 * Record machine evidence from a tool execution. Never throws.
 * - Successful mutating tool call → BUILD evidence.
 * - preview.status "ready" / preview.start success → RUN evidence + URL.
 */
export function noteToolResult(
  session: QualityLoopSession,
  toolId: string,
  tool: ToolResultEvidence,
  workspaceId: string,
): void {
  try {
    if (tool.success && tool.mutating) {
      session.mutationSeen = true;
      fileObservation(session, "build", {
        summary: `Mutating tool "${toolId}" succeeded: ${tool.summary.slice(0, 300)}`,
        artifacts: [toolId],
        by: "system",
        detail: { mutationVerified: true },
      });
      if (session.critiqueFailed) {
        fileObservation(session, "fix", {
          summary: `Fix applied after below-threshold visual critique ("${toolId}": ${tool.summary.slice(0, 200)})`,
          artifacts: [toolId],
          by: "system",
        });
      }
    }

    const payload =
      tool.result && typeof tool.result === "object"
        ? (tool.result as Record<string, unknown>)
        : null;

    // Check tools executed through the workspace are TEST evidence the
    // moment they run — no need to wait for the post-run build-fix loop.
    if (CHECK_TOOL_IDS.has(toolId)) {
      const exitCode = typeof payload?.exitCode === "number" ? payload.exitCode : null;
      const passed = tool.success && payload?.success !== false && (exitCode === null || exitCode === 0);
      fileObservation(session, "test", {
        summary: passed
          ? `Check "${toolId}" executed and passed.`
          : `Check "${toolId}" executed and failed${exitCode !== null ? ` (exit ${exitCode})` : ""}.`,
        artifacts: [`${toolId}:${passed ? "pass" : "fail"}`],
        by: "system",
        detail: passed
          ? { passed: true, executedChecks: true }
          : { passed: false, executedChecks: true, reason: `${toolId} failed` },
      });
    }
    const previewReady =
      tool.success &&
      ((toolId === "preview.status" && payload?.status === "ready") ||
        (toolId === "preview.start" && payload?.success !== false));
    if (previewReady) {
      const url = buildPreviewProxyUrl(workspaceId, {
        userId: session.state.userId,
        projectId: session.state.projectId,
      });
      notePreviewReady(session, url);
    }
  } catch {
    // Evidence recording must never break the run.
  }
}

/** Workspace check tools whose results are TEST evidence. */
const CHECK_TOOL_IDS: ReadonlySet<string> = new Set([
  "test.run",
  "build.run",
  "typecheck.run",
  "lint.run",
]);

/**
 * Record that a file changed by this run was read back from the workspace
 * and holds what the run wrote — INSPECT evidence at the scale of a
 * targeted edit. Only counts after a successful mutation, and only when
 * the caller actually re-read the file from the workspace.
 */
export function noteMutationReadBack(
  session: QualityLoopSession,
  check: { path: string; readable: boolean; contentMatches: boolean | null },
): void {
  try {
    if (!session.mutationSeen) return;
    // In the static lane INSPECT is not an applicable stage — filing
    // evidence here would pin the stage machine on a stage that can never
    // pass (a successful files.write always produces this observation).
    // The read-back's role there is TEST evidence, which the caller files
    // separately via noteStaticArtifactCheck.
    if (session.state.isStaticWorkspace === true) return;
    const ok = check.readable && check.contentMatches !== false;
    fileObservation(session, "inspect", {
      summary: ok
        ? `Changed file read back from the workspace: ${check.path}` +
          (check.contentMatches === true ? " (content matches the edit)." : ".")
        : `Read-back of ${check.path} did not confirm the edit.`,
      artifacts: [check.path],
      by: "system",
      detail: ok
        ? { readBackVerified: true, contentMatches: check.contentMatches }
        : { readBackVerified: false, passed: false, reason: `Read-back of ${check.path} did not confirm the edit` },
    });
  } catch {
    // Never break the run.
  }
}

/**
 * Record the static-lane artifact check as TEST evidence. The command
 * checks (test.run / build.run / typecheck.run / lint.run) execute on the
 * host and are Gate-1 blocked in static workspaces, so the check that can
 * actually run there is the read-back verification the loop already
 * performs: the written file is re-read from the workspace and its bytes
 * compared against what the run wrote. Only a verified match is recorded —
 * a mismatch files nothing here (the failed read-back is already recorded
 * honestly by noteMutationReadBack), so TEST can never be satisfied by an
 * unverified write. Callers gate this on the workspace being static.
 */
export function noteStaticArtifactCheck(
  session: QualityLoopSession,
  check: { path: string; contentMatches: boolean | null },
): void {
  try {
    if (!session.mutationSeen) return;
    if (check.contentMatches !== true) return;
    fileObservation(session, "test", {
      summary: `Static artifact check passed: ${check.path} was read back from the workspace and its content matches the written file.`,
      artifacts: [check.path],
      by: "system",
      detail: { passed: true, executedChecks: true, via: "static-readback" },
    });
  } catch {
    // Never break the run.
  }
}

/**
 * Record the static-lane visual audit as TEST evidence and as the
 * loop's placeholder gate state.
 *
 * The enrichment pass audits the built page after every mutation; this
 * is the only caller. While the audit names surviving placeholder image
 * references (slots that fell back to the local SVG, model-authored
 * placeholder refs that could not be repaired), the run must not earn a
 * clean quality pass: the refs are recorded on the loop state (where
 * stagePassable consults them order-independently) AND as failing TEST
 * evidence naming them, so the verdict says exactly what is incomplete.
 * A later audit with no placeholders clears the block and files the
 * clearing record, so a fix-then-pass flow recovers.
 *
 * Scope: mutating static BUILD runs only. Non-static sessions have no
 * enrichment pass; inspection-scope sessions are read-only and stay
 * light (PR #907 taskKind scoping) — both are untouched.
 */
export function noteStaticVisualAudit(
  session: QualityLoopSession,
  placeholderRefs: string[],
  brokenRefs: string[] = [],
  coverageFindings: string[] = [],
  coverageWarnings: string[] = [],
): void {
  try {
    if (session.state.isStaticWorkspace !== true) return;
    if (session.taskScope === "inspection") return;
    const refs = [
      ...new Set(
        (placeholderRefs ?? []).filter(
          (r): r is string => typeof r === "string" && r.length > 0,
        ),
      ),
    ];
    // P0 R3: the audit's broken references (local assets the page
    // references that do not exist) are recorded alongside the
    // placeholders — before R3 only the placeholder half ever reached
    // the gate, so a page pointing at never-written files passed.
    const broken = [
      ...new Set(
        (brokenRefs ?? []).filter(
          (r): r is string => typeof r === "string" && r.length > 0,
        ),
      ),
    ];
    const coverage = [
      ...new Set(
        (coverageFindings ?? []).filter(
          (r): r is string => typeof r === "string" && r.length > 0,
        ),
      ),
    ];
    // Run-6 settlement: coverage WARNINGS (1–2 distinct photos, or a
    // gap on a page this run did not create) are recorded beside the
    // blocking findings but never join them — the finale surfaces
    // them as a closing-text flag and the verdict ignores them.
    const coverageWarn = [
      ...new Set(
        (coverageWarnings ?? []).filter(
          (r): r is string => typeof r === "string" && r.length > 0,
        ),
      ),
    ];
    session.state.visualAudit = {
      placeholderRefs: refs,
      brokenRefs: broken,
      coverageFindings: coverage,
      // Coverage WARNINGS accumulate across the run's audits instead
      // of overwriting: they record facts that stay true once they
      // happen (run 7: enrichment removed an empty gallery section
      // mid-run; the finale's own audit, run after the removal, can
      // no longer see that section, and its overwrite would silently
      // drop the flag before the closing text could carry it).
      // Blocking state (placeholders, broken refs, findings) keeps
      // the overwrite semantics — a later clean audit clears it.
      coverageWarnings: [
        ...new Set([
          ...(session.state.visualAudit?.coverageWarnings ?? []),
          ...coverageWarn,
        ]),
      ],
    };
    if (refs.length > 0 || broken.length > 0) {
      const problems: string[] = [];
      if (refs.length > 0) {
        problems.push(
          `${refs.length} unresolved placeholder image reference(s): ${refs.join(", ")}`,
        );
      }
      if (broken.length > 0) {
        problems.push(
          `${broken.length} broken asset reference(s) — files the page references ` +
            `that do not exist in the project: ${broken.join(", ")}`,
        );
      }
      fileObservation(session, "test", {
        summary: `Static visual audit: ${problems.join("; ")}.`,
        artifacts: [...refs, ...broken].slice(0, 20),
        by: "system",
        detail: {
          via: "static-visual-audit",
          passed: false,
          executedChecks: true,
          reason:
            problems.join("; ") +
            ` — the page is not complete: placeholder imagery ships instead of real ` +
            `photos, and/or referenced files were never written.`,
        },
      });
    } else {
      fileObservation(session, "test", {
        summary:
          "Static visual audit: no placeholder or broken asset references remain in the built page.",
        by: "system",
        // The clearing record supersedes any earlier failing audit
        // record as the stage's latest evidence. It deliberately does
        // NOT carry executedChecks: TEST's machine-evidence bar stays
        // the read-back / executed checks — the audit clears its own
        // block, it does not substitute for them.
        detail: { via: "static-visual-audit", passed: true },
      });
    }
  } catch {
    // Evidence recording must never break the run.
  }
}

/** Record build-fix (typecheck/lint/test) results as TEST evidence. */
export function noteBuildFix(
  session: QualityLoopSession,
  result: {
    allPassed: boolean;
    finalState?: "passed" | "failed" | "skipped";
    results?: Array<{ check: string; passed: boolean; skipped?: boolean }>;
  },
): void {
  try {
    const checks = result.results ?? [];
    // Skipped checks never ran (static workspace, execution channel
    // unavailable): they are not failures, and they are not executed
    // evidence either — the TEST gate must not be satisfied by them,
    // and a run must not be failed solely because of them.
    const skipped = checks.filter((c) => c.skipped).map((c) => c.check);
    const executed = checks.filter((c) => !c.skipped);
    const failed = executed.filter((c) => !c.passed).map((c) => c.check);
    const executedChecks = executed.length > 0;
    const allSkipped = result.finalState === "skipped" || (checks.length > 0 && executed.length === 0);
    const passed = result.allPassed && executedChecks && failed.length === 0;
    fileObservation(session, "test", {
      summary: passed
        ? `Build/typecheck/test checks all passed (${executed.length} checks).`
        : allSkipped
          ? `Build checks were skipped — command execution is unavailable for this workspace, so no checks ran.`
          : `Build-fix loop finished with failing checks after repair attempts.`,
      artifacts: checks.map((c) =>
        c.skipped ? `${c.check}:skipped` : `${c.check}:${c.passed ? "pass" : "fail"}`,
      ),
      by: "system" as EvidenceSource,
      // Failing checks must NOT satisfy the TEST gate — same convention
      // as verifyLiveUrl: detail.passed === false blocks the finalize sweep.
      detail: passed
        ? { passed: true, executedChecks: true }
        : {
            passed: false,
            executedChecks,
            reason: failed.length > 0
              ? `Failing checks: ${failed.join(", ")}`
              : allSkipped
                ? `Checks skipped (execution unavailable): ${skipped.join(", ")}`
                : "No checks were executed",
          },
    });
  } catch {
    // Never break the run.
  }
}

/** Record a completed deployment as DEPLOY evidence. */
export function noteDeployment(session: QualityLoopSession, publicUrl: string): void {
  try {
    session.deployedUrl = publicUrl;
    fileObservation(session, "deploy", {
      summary: `Deployment completed with live public URL: ${publicUrl}`,
      artifacts: [publicUrl],
      by: "system",
      detail: { deploymentVerified: true },
    });
  } catch {
    // Never break the run.
  }
}

/**
 * Fetch the live deployment URL and record VERIFY evidence. Uses the
 * existing deploy verification (HTTP fetch + content check). Any failure
 * is recorded honestly as unavailable — never a fabricated pass.
 */
export async function verifyLiveUrl(
  session: QualityLoopSession,
  publicUrl: string,
): Promise<void> {
  try {
    const result = await verifyProductionUrl(publicUrl, { timeoutMs: 30_000 });
    const statusMatch = result.detail.match(/\bHTTP\s+(\d{3})\b|\b(\d{3})\b/i);
    const httpStatus = Number(statusMatch?.[1] ?? statusMatch?.[2]);
    if (result.success && httpStatus === 200) {
      fileObservation(session, "verify", {
        summary: `Live URL verified serving expected content: ${result.detail.slice(0, 200)}`,
        artifacts: [publicUrl],
        by: "system",
        detail: { passed: true, httpStatus, detail: result.detail },
      });
    } else {
      fileObservation(session, "verify", {
        summary: `Live URL verification did not pass: ${result.detail.slice(0, 200)}`,
        artifacts: [publicUrl],
        by: "system",
        // A failed verification must NOT satisfy the VERIFY gate: the
        // finalize sweep treats evidence with detail.passed === false as
        // blocking, so a broken deploy can never read as shipped.
        detail: { passed: false, reason: result.detail.slice(0, 500) },
      });
    }
  } catch (err) {
    // Verification itself failed — record the attempt, not a pass.
    try {
      fileObservation(session, "verify", {
        summary: `Live URL verification could not run: ${err instanceof Error ? err.message : String(err)}.`,
        artifacts: [publicUrl],
        by: "system",
        detail: { passed: false, reason: err instanceof Error ? err.message : String(err) },
      });
    } catch {
      // Never break the run.
    }
  }
}

// ─── Visual inspection ────────────────────────────────────────────

export interface InspectionResult {
  ran: boolean;
  needsRedesign: boolean;
  fixes: string[];
  reason: string;
  score?: number;
}

function sessionBrief(session: QualityLoopSession): string | undefined {
  const e = session.state.stages.understand.evidence;
  return e.length > 0 ? e[e.length - 1].summary : undefined;
}

function sessionDesignIntent(session: QualityLoopSession): string | undefined {
  const e = session.state.stages.design.evidence;
  return e.length > 0 ? e[e.length - 1].summary : undefined;
}

/**
 * Run the visual-quality judge against the live preview. Called once, at
 * the point the agent produces its final answer. A below-threshold
 * scorecard forces a bounded return to DESIGN (needsRedesign), with the
 * critique attached. Never throws: every failure mode degrades to a
 * recorded "unavailable" outcome.
 */
export async function runQualityInspection(
  session: QualityLoopSession,
  opts?: {
    judgeCall?: (
      prompt: string,
      imageDataUrl: string,
    ) => Promise<{ text: string; model: string }>;
    /** Injectable for tests. Defaults to the real multi-viewport capturer. */
    captureViewports?: ViewportScreenshotCapturer;
  },
): Promise<InspectionResult> {
  if (session.inspectionRan) {
    return session.inspectionResult ?? { ran: false, needsRedesign: false, fixes: [], reason: "No persisted visual inspection result is available." };
  }

  const url = session.previewUrl;
  if (!url) {
    session.inspectionNote =
      "No preview URL was available, so the visual inspection could not run. No score was fabricated.";
    return { ran: false, needsRedesign: false, fixes: [], reason: session.inspectionNote };
  }

  session.inspectionRan = true;
  const remember = (result: InspectionResult): InspectionResult => {
    session.inspectionResult = result;
    return result;
  };

  let outcome: JudgeOutcome;
  try {
    outcome = await runVisualJudge({
      screenshot: null,
      capture: defaultScreenshotCapturer,
      captureViewports: opts?.captureViewports ?? defaultViewportScreenshotCapturer,
      context: {
        userRequest: session.userRequest,
        brief: sessionBrief(session),
        designIntent: sessionDesignIntent(session),
        previewUrl: url,
      },
      judgeCall: opts?.judgeCall,
    });
  } catch (err) {
    outcome = {
      status: "unavailable",
      reason: `Visual inspection failed unexpectedly: ${err instanceof Error ? err.message : String(err)}. No score was fabricated.`,
    };
  }

  if (outcome.browserInspected && outcome.styleHealthy === false) {
    const reason = outcome.reason ?? "Preview styling failed to apply.";
    session.inspectionNote = reason;
    fileObservation(session, "inspect", {
      summary: reason,
      artifacts: [url],
      by: "system",
      detail: {
        browserInspected: true,
        styleHealthy: false,
        consoleClean: outcome.consoleClean === true,
        passed: false,
        styleProbe: outcome.styleProbe,
        reason,
      },
    });
    session.critiqueFailed = true;
    return remember({
      ran: true,
      needsRedesign: true,
      fixes: ["Inspect the preview CSS/Tailwind setup and repair the styling root cause before reloading the preview."],
      reason,
    });
  }

  if (outcome.status === "unavailable" || !outcome.scorecard || !outcome.verdict) {
    session.inspectionNote = outcome.reason ?? "Verification unavailable: visual inspection could not run.";
    return remember({ ran: false, needsRedesign: false, fixes: [], reason: session.inspectionNote });
  }

  const card = outcome.scorecard;
  const verdict = outcome.verdict;

  // Multi-viewport overflow (Tranche 1): horizontal overflow at any
  // judged viewport is a machine-proven layout defect, independent of
  // the scorecard — it joins the fix list and can force a design pass
  // even when the judge's score passes.
  const overflowViewports = outcome.viewportOverflow ?? [];
  const overflowFixes = overflowViewports.map(
    (name) =>
      `Fix horizontal overflow at the ${name} viewport: the page is wider than the screen there, forcing sideways scrolling. ` +
      `Stack or shrink the overflowing elements and keep every section inside the viewport width.`,
  );
  if (overflowViewports.length > 0) {
    fileObservation(session, "inspect", {
      summary: `Viewport check: horizontal overflow detected at ${overflowViewports.join(", ")} — the page scrolls sideways at those widths.`,
      artifacts: [url],
      by: "system",
      detail: {
        via: "viewport-overflow",
        passed: false,
        viewports: outcome.viewports,
        reason: `Horizontal overflow at: ${overflowViewports.join(", ")}`,
      },
    });
  }

  fileObservation(session, "inspect", {
    summary: `Screenshot of the running preview captured for review: ${url}`,
    artifacts: [url],
    by: "system",
    detail: {
      browserInspected: outcome.browserInspected === true,
      styleHealthy: outcome.styleHealthy === true,
      consoleClean: outcome.consoleClean === true,
      passed: outcome.browserInspected === true && outcome.styleHealthy === true && outcome.consoleClean === true,
      styleProbe: outcome.styleProbe,
      viewports: outcome.viewports,
    },
  });
  fileObservation(session, "critique", {
    summary:
      `Visual-quality scorecard: ${card.overall.toFixed(1)}/10 — ` +
      (verdict.passed ? `passed threshold. ${card.summary}` : `below threshold. ${verdict.reason}`),
    artifacts: [url],
    by: "judge",
    detail: {
      overall: card.overall,
      passed: verdict.passed,
      visualVerified: outcome.browserInspected === true && outcome.styleHealthy === true && outcome.consoleClean === true && verdict.passed,
      consoleClean: outcome.consoleClean === true,
    },
  });

  if (!verdict.passed) {
    session.critiqueFailed = true;
    if (session.state.designPasses < MAX_DESIGN_PASSES) {
      session.state.designPasses += 1;
      return remember({
        ran: true,
        needsRedesign: true,
        fixes: [...overflowFixes, ...card.prioritizedFixes],
        reason: verdict.reason,
        score: card.overall,
      });
    }
    fileObservation(session, "fix", {
      summary:
        `Below-threshold critique stands after ${MAX_DESIGN_PASSES} automatic design passes; ` +
        `shipping with known design debt.`,
      artifacts: [url],
      by: "system",
    });
    return remember({
      ran: true,
      needsRedesign: false,
      fixes: [...overflowFixes, ...card.prioritizedFixes],
      reason: `${verdict.reason} (automatic design passes exhausted)`,
      score: card.overall,
    });
  }

  if (overflowFixes.length > 0) {
    // Scorecard passed, but the page physically overflows at a
    // judged viewport — that is a defect, not a taste call, so it
    // earns the same bounded design pass a low score would.
    session.critiqueFailed = true;
    if (session.state.designPasses < MAX_DESIGN_PASSES) {
      session.state.designPasses += 1;
      return remember({
        ran: true,
        needsRedesign: true,
        fixes: overflowFixes,
        reason: `Horizontal overflow at ${overflowViewports.join(", ")} — the page must fit every judged viewport without sideways scrolling.`,
        score: card.overall,
      });
    }
    fileObservation(session, "fix", {
      summary:
        `Horizontal overflow at ${overflowViewports.join(", ")} stands after ${MAX_DESIGN_PASSES} automatic design passes; ` +
        `shipping with known layout debt.`,
      artifacts: [url],
      by: "system",
    });
    return remember({
      ran: true,
      needsRedesign: false,
      fixes: overflowFixes,
      reason: `Horizontal overflow at ${overflowViewports.join(", ")} (automatic design passes exhausted)`,
      score: card.overall,
    });
  }

  session.critiqueFailed = false;
  fileObservation(session, "fix", {
    summary: "Visual critique passed the quality threshold; no design fixes required.",
    artifacts: [url],
    by: "judge",
  });
  return remember({ ran: true, needsRedesign: false, fixes: [], reason: verdict.reason, score: card.overall });
}

/** The follow-up prompt injected when the judge demands another design pass. */
export function buildRedesignPrompt(inspection: InspectionResult, passNumber: number): string {
  const fixes = inspection.fixes.map((f, i) => `${i + 1}. ${f}`).join("\n");
  return [
    `The visual-quality judge scored the preview ${inspection.score?.toFixed(1) ?? "below"} / 10, under the ${"7.0"} threshold: ${inspection.reason}`,
    "",
    "This is automatic design pass " + passNumber + " of " + MAX_DESIGN_PASSES + ". Address the prioritized fixes below, then verify the result in the preview:",
    fixes,
    "",
    "QUALITY: design — <one-line summary of what this pass changed>",
    "Emit QUALITY markers as you complete each stage, as usual.",
  ].join("\n");
}

// ─── Finalize ─────────────────────────────────────────────────────

export interface QualityFinale {
  verdict: SuccessVerdict;
  stages: ReturnType<typeof summarizeLoop>;
  designPasses: number;
  /** Observations that could never be filed (future stages stayed open). */
  unfiledObservations: number;
  /**
   * Run-6 settlement: thin-coverage findings settled as flags (the
   * run completed; the gap is named in the closing text). Never a
   * verdict input — present so the caller can word the flag.
   */
  coverageWarnings: string[];
}

/**
 * Close out the loop and decide whether success may be declared.
 * The hard product rule lives here: every stage required by the task's
 * scope must have passed with evidence (deploy/verify bind to
 * deployRequested), no stage may have failed, and the verdict says so
 * explicitly. Stages outside the task's scope are skipped with a recorded
 * reason — they never block completion.
 */
export function finalizeQualityLoop(
  session: QualityLoopSession,
  opts: { deployRequested: boolean },
): QualityFinale {
  const state = session.state;
  const requiredStages = requiredStagesFor(session.taskScope, state);
  const required = new Set<QualityStage>(requiredStages);

  // A verified build whose agent never emitted QUALITY declarations must
  // not deadlock the gate on process bookkeeping: the reprompt already
  // ran upstream, so record the cognitive stages now — system-sourced,
  // grounded in facts, and only once a real mutation is on record.
  fileSystemRecordedDeclarations(session);

  // Final sweep: file what became due, then pass or skip whatever is still
  // open, in order. Observations must be filed as the current stage moves
  // forward, otherwise evidence for later stages would get stuck behind a
  // stage the sweep just skipped (e.g. TEST evidence waiting on INSPECT).
  for (;;) {
    fileDueObservations(session);
    const c = currentStage(state);
    if (!c) break;
    const s = state.stages[c];
    // Stages outside the task's scope never block: skip with a recorded
    // reason. Deploy/verify keep their own rules (deploy request, not scope).
    const scopeSkippable =
      c !== "deploy" && c !== "verify" && !required.has(c);
    try {
      if (stagePassable(state, c, session.taskScope)) {
        passStage(state, c);
      } else if (s.evidence.length === 0 && STAGE_REQUIREMENTS[c].skippable) {
        const reason =
          (c === "inspect" || c === "critique") && session.inspectionNote
            ? session.inspectionNote
            : "Stage produced no evidence during the run.";
        skipStage(state, c, reason);
      } else if (
        (s.evidence.length === 0 || state.isStaticWorkspace === true) &&
        scopeSkippable
      ) {
        skipStageOutOfScope(
          state,
          c,
          session.taskScope,
          (c === "inspect" || c === "critique") && state.isStaticWorkspace
            ? `Stage does not apply in a static (gitless) workspace: no browser ` +
              `inspection path exists there; verification is the served static ` +
              `preview plus read-back evidence.`
            : `Stage does not apply to the ${session.taskScope} task scope (system-determined).`,
          requiredStages,
        );
      } else {
        // Either no evidence on a required stage (gate holds), or the
        // latest evidence reports failure (gate holds harder).
        break;
      }
    } catch {
      break;
    }
  }

  const rawVerdict = declareSuccess(state, {
    deployRequested: opts.deployRequested,
    taskScope: session.taskScope,
  });
  // Surface blocking failure reasons honestly: the verdict names the
  // stages, and the reason names why they are stuck.
  const blocked = QUALITY_STAGES.flatMap((stage) => {
    const reason = blockedReason(state, stage);
    return reason ? [`${stage}: ${reason}`] : [];
  });
  const blockedVerdict: SuccessVerdict =
    blocked.length > 0 && !rawVerdict.ok
      ? { ...rawVerdict, reason: `${rawVerdict.reason} Blocked: ${blocked.join("; ")}` }
      : rawVerdict;
  // Placeholder gate, enforced at the verdict itself: while the latest
  // static visual audit names unresolved placeholder references, success
  // may not be declared and TEST is named as the lacking stage — even
  // if every stage was swept to passed before the audit landed. The
  // verdict reason names the surviving refs.
  // P0 R3: broken asset references (files the page references that do
  // not exist) hold the verdict identically.
  const unresolvedPlaceholders = state.visualAudit?.placeholderRefs ?? [];
  const brokenAssetRefs = state.visualAudit?.brokenRefs ?? [];
  const auditBlockers: string[] = [];
  if (unresolvedPlaceholders.length > 0) {
    auditBlockers.push(
      `Unresolved placeholder image reference(s) survive in the built page: ` +
        `${unresolvedPlaceholders.join(", ")} — the build is not visually complete.`,
    );
  }
  if (brokenAssetRefs.length > 0) {
    auditBlockers.push(
      `Broken asset reference(s) in the built page — files that do not exist ` +
        `in the project: ${brokenAssetRefs.join(", ")} — the build references ` +
        `assets that were never written.`,
    );
  }
  // Thin image coverage is a verdict-level blocker, deliberately NOT a
  // stagePassable block: it is a count deficiency no single ref repair
  // can clear, so blocking TEST here would stall the ordered sweep
  // before deploy/verify evidence could be filed — a verified publish
  // then read as "deploy pending" in the verdict (staging golden runs
  // 2026-11-30). The sweep completes, the stages record what actually
  // happened, and the verdict still refuses success honestly.
  const coverageFindings = state.visualAudit?.coverageFindings ?? [];
  if (coverageFindings.length > 0) {
    auditBlockers.push(
      `Thin image coverage in the built page: ${coverageFindings.join(", ")} — ` +
        `a visual marketing page needs at least three distinct photographs.`,
    );
  }
  const verdict: SuccessVerdict =
    auditBlockers.length > 0
      ? {
          ok: false,
          missing: blockedVerdict.missing.includes("test")
            ? blockedVerdict.missing
            : [...blockedVerdict.missing, "test"],
          reason: auditBlockers.some((b) => blockedVerdict.reason.includes(b))
            ? blockedVerdict.reason
            : `${blockedVerdict.reason} ${auditBlockers.join(" ")}`,
        }
      : blockedVerdict;
  return {
    verdict,
    stages: summarizeLoop(state),
    designPasses: state.designPasses,
    unfiledObservations: session.observations.length,
    // Run-6 settlement: warnings ride OUT of the finale as a flag for
    // the closing text — they are not in the verdict, by design.
    coverageWarnings: state.visualAudit?.coverageWarnings ?? [],
  };
}

// ─── Verdict text block ───────────────────────────────────────────

/**
 * Format the appended quality verdict as a compact collapsed markdown
 * checklist (one line per stage, ✓/✗/○). The leading "Quality check — "
 * marker line is part of the contract: the approval-resume path strips
 * the whole trailing block via {@link stripQualityVerdictSuffix}, and the
 * chat renderer collapses the ```quality-checklist fenced block.
 * Format-only: the verdict content (reason + per-stage statuses) is
 * unchanged.
 */
export function formatQualityVerdictBlock(finale: QualityFinale): string {
  const reason = finale.verdict.reason;
  const lowered = reason.charAt(0).toLowerCase() + reason.slice(1);
  const lines = finale.stages.map((s) => {
    const mark =
      s.status === "passed" ? "✓" : s.status === "failed" ? "✗" : "○";
    return `${mark} ${s.stage} — ${s.status}`;
  });
  return (
    `\n\nQuality check — ${lowered}\n` +
    "```quality-checklist\n" +
    lines.join("\n") +
    "\n```"
  );
}

/** Matcher for the trailing verdict block appended by
 * {@link formatQualityVerdictBlock}. Removes the marker line and
 * everything after it; ordinary model output is never touched. */
const QUALITY_VERDICT_SUFFIX_RE = /\n\nQuality check — [\s\S]*$/i;

/**
 * Lead line prepended to a compose success closing when the run's own
 * quality verdict is NOT ok (Run 13, 2026-12-21): the deterministic
 * compose closings ("Done — I built …") are written before the finale
 * computes the verdict, so a gate-failed build's message led with an
 * unqualified success claim and the failure existed only as an
 * appended block below it. The qualification is a separate leading
 * line — never a rewrite of the closing itself — so the approval
 * boundary can remove it mechanically (see
 * {@link stripQualityVerdictSuffix}) when its re-finalized verdict,
 * computed with the preview/read-back evidence the segment lacked,
 * passes.
 */
export const QUALITY_GATE_UNPASSED_LEAD =
  "Not done yet — this build has not passed its quality gate, so I am not calling it finished.";

/** The deterministic compose closings (initial + resume segments —
 *  "Done — I built …" with an em dash, "Done -- I built …" with two
 *  hyphens). */
const COMPOSE_SUCCESS_LEAD_RE = /^Done\s*[-—]+\s*I built/;

/**
 * Compose a run's final text with its quality verdict: a passing
 * verdict leaves the text untouched; a failing verdict appends the
 * verdict block, and when the text is a compose success closing the
 * unpassed-gate lead is prepended so the message cannot lead with a
 * success claim its own verdict contradicts.
 */
export function applyQualityVerdictToFinalText(
  finalText: string,
  finale: QualityFinale,
): string {
  if (finale.verdict.ok) return finalText;
  const qualified = COMPOSE_SUCCESS_LEAD_RE.test(finalText)
    ? `${QUALITY_GATE_UNPASSED_LEAD}\n\n${finalText}`
    : finalText;
  return `${qualified}${formatQualityVerdictBlock(finale)}`;
}

/** Remove a stale machine-gate verdict suffix from resumed final text. */
export function stripQualityVerdictSuffix(text: string): string {
  const withoutSuffix = text.replace(QUALITY_VERDICT_SUFFIX_RE, "");
  return withoutSuffix.startsWith(`${QUALITY_GATE_UNPASSED_LEAD}\n\n`)
    ? withoutSuffix.slice(QUALITY_GATE_UNPASSED_LEAD.length + 2)
    : withoutSuffix;
}

// ─── Agent prompt section ─────────────────────────────────────────

/**
 * Appended to the system prompt for quality-gated runs. Teaches the agent
 * the stage contract and the QUALITY marker convention.
 */
export const QUALITY_LOOP_PROMPT_SECTION = [
  "",
  "## Quality loop (hard product rule)",
  "",
  "You build products through a gated quality loop. Work the stages in order and declare",
  "each one as you complete it with a line of exactly this form:",
  "",
  "QUALITY: <stage> — <one-line summary of what you established>",
  "",
  "Stages: understand → research → plan → design → build → run → inspect →",
  "critique → fix → polish → test → deploy → verify.",
  "",
  "Marker lines accompany your tool calls or your final answer — a reply that is only",
  "markers and prose executes nothing. Work always happens through tool calls.",
  "",
  "- UNDERSTAND: who this is for, the business goal, the conversion goal, brand and constraints. Never invent a business name or brand the user gave you — use their exact words.",
  "- RESEARCH: competitors, required features, references — or why none was needed.",
  "- PLAN: information architecture, user journeys, build steps, mobile behavior, empty/loading/error states.",
  "- DESIGN: typography, spacing system, visual hierarchy, component language, responsive layout, motion. Aim for distinctive, not generic.",
  "- BUILD: make the changes with tools.",
  "- RUN: start the preview and confirm it is healthy.",
  "- INSPECT / CRITIQUE: look at the running preview yourself; a separate visual judge will also score it.",
  "- FIX: address critique findings.",
  "- POLISH: copy, spacing, motion, feedback, edge cases, consistency.",
  "- TEST: run the checks; fix failures yourself and rerun.",
  "- DEPLOY: only when the user asked to ship.",
  "- VERIFY: open the live URL and confirm it serves what you built.",
  "",
  "You may not claim the work is done unless every stage that applies has its evidence",
  "declared. Your closing summary must report what each stage established — never claim",
  "a result (a deletion, a deployment, a passing check) that did not actually happen.",
].join("\n");

/**
 * Scope-specific guidance appended to the quality prompt. The scope is
 * system-determined from the user's request and is stated to the agent as
 * a fact, not a negotiation: it tells the agent which stages apply so it
 * neither performs rituals the task does not need (a preview for a typo
 * fix) nor skips stages the task does need.
 */
const TASK_SCOPE_PROMPT: Record<QualityTaskScope, string[]> = {
  trivial: [
    "",
    "Task scope for this run: TRIVIAL (determined by the system from the request).",
    "This is a single small text/content change. Only the BUILD stage applies: make the",
    "change with tools. The successful mutation is the evidence. Do not start previews,",
    "run design passes, or execute test suites for a one-line edit, and do not emit",
    "QUALITY markers for stages that do not apply.",
  ],
  standard: [
    "",
    "Task scope for this run: STANDARD (determined by the system from the request).",
    "Required stages: understand, plan, build, test. Declare each with a QUALITY marker as",
    "you complete it; run the checks and fix failures yourself. The other stages (design,",
    "run, inspect, critique, polish) are recorded if you do them but do not block completion.",
  ],
  full: [
    "",
    "Task scope for this run: FULL (determined by the system from the request).",
    "This is a product build: work every stage in order and declare each one. The visual",
    "judge will score your preview; a below-threshold score means another design pass.",
    "Deploy only if the user asked to ship.",
  ],
  inspection: [
    "",
    "Task scope for this run: INSPECTION (determined by the system from the request).",
    "This is a read-only inspection: answer the user's question from the workspace read",
    "tools (files.list / files.read / search). Do NOT write, modify, or delete any file,",
    "and do not start previews or run checks. Only the understand and plan stages apply;",
    "the read results are the evidence for your answer.",
  ],
  media: [
    "",
    "Task scope for this run: MEDIA (determined by the system from the request).",
    "This is a media generation: produce the requested media with the generation tools.",
    "Only the understand and plan stages apply; the generated media result is the",
    "evidence for your answer. Do not build or edit site files, start previews, or run",
    "build/test checks for a media-only request, and do not emit QUALITY markers for",
    "stages that do not apply.",
  ],
  deploy: [
    "",
    "Task scope for this run: DEPLOY (determined by the system from the request).",
    "This is a deploy-only request: publish the project's CURRENT files exactly as",
    "they are with the deploy tool. Do NOT write, edit, or rebuild any file — a",
    "deploy transports what exists. Only the understand and plan stages apply;",
    "the deployment result (with its live public URL) is the evidence. Do not emit",
    "QUALITY markers for stages that do not apply.",
  ],
};

/** The quality-loop prompt section tailored to the run's task scope. */
export function buildQualityLoopPrompt(taskScope: QualityTaskScope): string {
  return [QUALITY_LOOP_PROMPT_SECTION, ...TASK_SCOPE_PROMPT[taskScope]].join("\n");
}
