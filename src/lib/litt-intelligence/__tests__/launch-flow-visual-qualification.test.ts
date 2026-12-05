/**
 * Mandatory visual qualification (2026-12-05 follow-up to Design
 * Intelligence Tranche 1): on the static lane an ATTEMPTED inspection
 * is not a pass. When the visual inspection cannot run — capture
 * unavailable or the judge erroring, both of which settle inside
 * runQualityInspection as ran:false with the reason recorded — the
 * launch must be reported VISUALLY UNVERIFIED and must NOT be
 * qualified (no preview_ready success, no deploy-approval phase).
 * When the inspection actually runs and passes, the static lane's
 * outcome is unchanged. And when the inspection runs, fails, and
 * still demands a redesign after the bounded repair loop exhausts
 * its attempts, the static lane is a quality failure too — the same
 * VISUAL_VERIFICATION_INCOMPLETE refusal the non-static lane makes —
 * with the generated files and the live preview left in place so the
 * user can preview, edit, and retry.
 *
 * The judge is mocked at the visual-judge module seam — the same seam
 * quality-loop-flow's injectable capturers use — so each inspection
 * outcome is deterministic and hermetic.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/action-runtime", () => ({
  recordActionEventActivity: vi.fn(() => Promise.resolve({})),
}));

vi.mock("@/lib/terminal-internal-client", () => ({
  buildPreviewProxyUrl: (workspaceId: string) => `https://preview.test/${workspaceId}`,
}));

vi.mock("../visual-judge", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../visual-judge")>();
  return { ...orig, runVisualJudge: vi.fn() };
});

import { runLaunchFlow, type LaunchFlowOptions } from "@/lib/litt-intelligence/launch-flow";
import { registerInternalTools, toolRegistry } from "@/lib/litt-intelligence/tool-registry";
import type { WorkspaceTransport } from "@/lib/litt-intelligence/workspace-transport";
import type { AgentLoopResult } from "@/lib/litt-intelligence/agent-loop-v2";
import {
  snapshotQualityLoopSession,
  startQualityLoopSession,
  type QualityLoopSnapshot,
} from "@/lib/litt-intelligence/quality-loop-flow";
import {
  JUDGE_DIMENSIONS,
  runVisualJudge,
  type JudgeOutcome,
  type VisualScorecard,
} from "@/lib/litt-intelligence/visual-judge";

// ─── Mocks ──────────────────────────────────────────────────────────

function createMockTransport(overrides: Partial<WorkspaceTransport> = {}): WorkspaceTransport {
  return {
    workspaceId: "ws-test",
    userId: "user-test",
    workspaceRoot: "/workspace/test",
    projectId: "proj-test",
    listFiles: vi.fn().mockResolvedValue({ entries: [{ name: "index.html", type: "file" }] }),
    readFile: vi.fn().mockResolvedValue({ content: "<html>Built site</html>", size: 24 }),
    writeFile: vi.fn().mockResolvedValue({ saved: true }),
    deleteFile: vi.fn().mockResolvedValue({ deleted: true }),
    mkdir: vi.fn().mockResolvedValue({ created: true }),
    rename: vi.fn().mockResolvedValue({ renamed: true }),
    exec: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "ok", stderr: "", durationMs: 100 }),
    gitStatus: vi.fn().mockResolvedValue({
      branch: "main", ahead: 0, behind: 0, staged: [], modified: [], untracked: [], clean: true,
    }),
    gitDiff: vi.fn().mockResolvedValue({ diff: "" }),
    gitLog: vi.fn().mockResolvedValue({ commits: [] }),
    gitCommit: vi.fn().mockResolvedValue({ committed: true, sha: "abc123" }),
    writeBinaryFile: vi.fn().mockResolvedValue({ saved: true }),
    searchCode: vi.fn().mockResolvedValue({ results: [] }),
    discoverPackageInfo: vi.fn().mockResolvedValue({
      packageManager: "pnpm",
      scripts: { build: "next build", dev: "next dev" },
      hasPackageJson: true,
      hasTypecheck: true,
      hasLint: true,
      hasBuild: true,
      hasTest: true,
    }),
    runCheck: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "ok", stderr: "", durationMs: 100 }),
    applyPatch: vi.fn().mockResolvedValue({ applied: true }),
    createCheckpointBeforeMutation: vi.fn().mockResolvedValue({ checkpointId: "cp-1", label: "pre-launch", gitSha: "abc123" }),
    startPreview: vi.fn().mockResolvedValue({
      workspaceId: "ws-test", status: "starting", port: 4101, framework: "static", command: "npx serve", startedAt: Date.now(),
    }),
    getPreviewStatus: vi.fn().mockResolvedValue({
      status: "ready", port: 4101, framework: "static", command: "npx serve", startedAt: Date.now(),
      lastHealthCheck: Date.now(), error: null, errorCode: null, logs: [],
    }),
    stopPreview: vi.fn().mockResolvedValue({ workspaceId: "ws-test", status: "stopped" }),
    ...overrides,
  } as WorkspaceTransport;
}

function successAgentResult(overrides: Partial<AgentLoopResult> = {}): AgentLoopResult {
  return {
    finalText: "Done",
    stepsUsed: 3,
    totalDurationMs: 1000,
    toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true }],
    buildFixResult: {
      allPassed: true,
      results: [
        { check: "typecheck", passed: true, exitCode: 0, stdout: "ok", stderr: "" },
        { check: "lint", passed: true, exitCode: 0, stdout: "ok", stderr: "" },
        { check: "test", passed: true, exitCode: 0, stdout: "ok", stderr: "" },
        { check: "build", passed: true, exitCode: 0, stdout: "ok", stderr: "" },
      ],
      repairAttempts: 0,
      finalState: "passed",
    },
    checkpoint: { checkpointId: "cp-1", label: "pre-launch", gitSha: "abc123" },
    cancelled: false,
    events: [],
    ...overrides,
  };
}

function makeOptions(overrides: Partial<LaunchFlowOptions> = {}): LaunchFlowOptions {
  const transport = createMockTransport();
  return {
    userMessage: "Build a simple site",
    projectId: "proj-test",
    userId: "user-test",
    transport,
    systemPrompt: "",
    enableBuildFix: true,
    enableDeploy: false,
    buildPreviewUrl: () => "https://preview.litlabs.net/preview/ws-test",
    runAgentLoop: vi.fn().mockResolvedValue(successAgentResult()),
    ...overrides,
  };
}

/** A persisted quality session for a static (gitless) workspace. */
function staticQualitySnapshot(): QualityLoopSnapshot {
  const session = startQualityLoopSession({
    runId: "run-vq",
    projectId: "proj-test",
    userId: "user-test",
    userRequest: "Build a simple site",
    isStaticWorkspace: true,
  });
  return snapshotQualityLoopSession(session);
}

/** A persisted quality session for a non-static workspace. */
function nonStaticQualitySnapshot(): QualityLoopSnapshot {
  const session = startQualityLoopSession({
    runId: "run-vq-ns",
    projectId: "proj-test",
    userId: "user-test",
    userRequest: "Build a simple site",
    isStaticWorkspace: false,
  });
  return snapshotQualityLoopSession(session);
}

/** A scored inspection whose verdict fails the quality threshold. */
function failingJudgeOutcome(): JudgeOutcome {
  const card: VisualScorecard = {
    dimensions: JUDGE_DIMENSIONS.map((dimension) => ({ dimension, score: 3.4, note: "weak" })),
    overall: 3.4,
    summary: "Cramped, incoherent page.",
    prioritizedFixes: ["Rebuild the layout hierarchy and spacing."],
    at: new Date().toISOString(),
    model: "judge-test",
  };
  return {
    status: "scored",
    browserInspected: true,
    styleHealthy: true,
    consoleClean: true,
    scorecard: card,
    verdict: { passed: false, scorecard: card, reason: "Visual quality is below the threshold." },
    viewports: [
      { viewport: "desktop", width: 1440, horizontalOverflow: false },
      { viewport: "tablet", width: 768, horizontalOverflow: false },
      { viewport: "mobile", width: 390, horizontalOverflow: false },
    ],
    viewportOverflow: [],
  };
}

function passingJudgeOutcome(): JudgeOutcome {
  const card: VisualScorecard = {
    dimensions: JUDGE_DIMENSIONS.map((dimension) => ({ dimension, score: 8.6, note: "solid" })),
    overall: 8.6,
    summary: "Clean, coherent page.",
    prioritizedFixes: [],
    at: new Date().toISOString(),
    model: "judge-test",
  };
  return {
    status: "scored",
    browserInspected: true,
    styleHealthy: true,
    consoleClean: true,
    scorecard: card,
    verdict: { passed: true, scorecard: card, reason: "Visual quality passed the threshold." },
    viewports: [
      { viewport: "desktop", width: 1440, horizontalOverflow: false },
      { viewport: "tablet", width: 768, horizontalOverflow: false },
      { viewport: "mobile", width: 390, horizontalOverflow: false },
    ],
    viewportOverflow: [],
  };
}

// ─── Tests ──────────────────────────────────────────────────────────

describe("Launch Flow: mandatory visual qualification (static lane)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toolRegistry.clear();
    registerInternalTools();
  });

  it("reports VISUALLY UNVERIFIED and does not qualify the build when inspection is unavailable", async () => {
    vi.mocked(runVisualJudge).mockResolvedValue({
      status: "unavailable",
      reason: "No screenshot could be captured: the inspection browser is unavailable.",
    });
    const runAgentLoop = vi.fn().mockResolvedValue(
      successAgentResult({ qualityLoopState: staticQualitySnapshot() }),
    );
    // enableDeploy on: an unverified build must never reach the
    // deploy-approval phase as a qualified build.
    const options = makeOptions({ runAgentLoop, isStaticWorkspace: true, enableDeploy: true });

    const result = await runLaunchFlow(options);

    expect(result.success).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.error).toBe("VISUALLY_UNVERIFIED");
    expect(result.finalText).toContain("Visually unverified");
    expect(result.finalText).toContain("No screenshot could be captured");
    expect(result.finalText).toContain("not qualified as finished");
    expect(result.finalText).not.toContain("preview is ready");
    expect(result.pendingApproval).toBeUndefined();
    // No redesign loop: an inspection that never ran has no critique
    // to repair against, and no second agent pass may paper over it.
    expect(runAgentLoop).toHaveBeenCalledTimes(1);
  });

  it("reports VISUALLY UNVERIFIED and does not qualify the build when the inspection errors", async () => {
    vi.mocked(runVisualJudge).mockRejectedValue(new Error("judge backend exploded"));
    const runAgentLoop = vi.fn().mockResolvedValue(
      successAgentResult({ qualityLoopState: staticQualitySnapshot() }),
    );
    const options = makeOptions({ runAgentLoop, isStaticWorkspace: true, enableDeploy: true });

    const result = await runLaunchFlow(options);

    expect(result.success).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.error).toBe("VISUALLY_UNVERIFIED");
    expect(result.finalText).toContain("Visually unverified");
    // runQualityInspection converts a judge throw into an honest
    // unavailable outcome — the error text rides the result verbatim.
    expect(result.finalText).toContain("Visual inspection failed unexpectedly");
    expect(result.finalText).toContain("judge backend exploded");
    expect(result.finalText).toContain("No score was fabricated");
    expect(result.pendingApproval).toBeUndefined();
    expect(runAgentLoop).toHaveBeenCalledTimes(1);
  });

  it("fails the build when the static inspection still demands a redesign after the bounded repair attempts", async () => {
    // Every inspection scores below threshold: the bounded repair
    // loop (2 attempts) runs, and the verdict still demands a
    // redesign afterwards. The static lane must refuse the build as
    // a quality failure — the same outcome the non-static lane makes
    // — instead of falling through to a preview_ready success.
    vi.mocked(runVisualJudge).mockResolvedValue(failingJudgeOutcome());
    const runAgentLoop = vi.fn().mockResolvedValue(
      successAgentResult({ qualityLoopState: staticQualitySnapshot() }),
    );
    const transport = createMockTransport();
    // enableDeploy on: an unqualified build must never reach the
    // deploy-approval phase as a qualified build.
    const options = makeOptions({
      runAgentLoop,
      transport,
      isStaticWorkspace: true,
      enableDeploy: true,
    });

    const result = await runLaunchFlow(options);

    expect(result.success).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.error).toBe("VISUAL_VERIFICATION_INCOMPLETE");
    expect(result.finalText).toContain("Visual quality is below the threshold.");
    expect(result.finalText).toContain("The preview is not verified; no completion claim was made.");
    expect(result.finalText).not.toContain("preview is ready");
    expect(result.pendingApproval).toBeUndefined();
    // The bounded loop really ran: initial build + 2 repair passes,
    // each followed by a fresh inspection (3 judge calls in total).
    expect(runAgentLoop).toHaveBeenCalledTimes(3);
    expect(vi.mocked(runVisualJudge)).toHaveBeenCalledTimes(3);
    // Preservation: a failed qualification discards nothing. No file
    // was deleted, the started preview was not stopped, and the
    // result still carries the quality-loop state, so the user can
    // preview the build, edit it, and retry.
    expect(transport.deleteFile).not.toHaveBeenCalled();
    expect(transport.stopPreview).not.toHaveBeenCalled();
    expect(result.agentLoopResult?.qualityLoopState).toBeDefined();
  });

  it("keeps the unchanged pass path when the inspection runs and passes", async () => {
    vi.mocked(runVisualJudge).mockResolvedValue(passingJudgeOutcome());
    const runAgentLoop = vi.fn().mockResolvedValue(
      successAgentResult({ qualityLoopState: staticQualitySnapshot() }),
    );
    const options = makeOptions({ runAgentLoop, isStaticWorkspace: true });

    const result = await runLaunchFlow(options);

    expect(result.success).toBe(true);
    expect(result.status).toBe("preview_ready");
    expect(result.previewUrl).toBe("/api/preview/proj-test/");
    expect(result.error).toBeUndefined();
    expect(result.finalText).toContain("preview is ready");
    expect(runAgentLoop).toHaveBeenCalledTimes(1);
  });
});

describe("Launch Flow: visual qualification parity (non-static lane)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toolRegistry.clear();
    registerInternalTools();
  });

  it("fails the non-static build on the same exhaustion state, with the same error", async () => {
    // Parity lock: the exhaustion outcome the static lane now makes
    // is the non-static lane's long-standing one — same status, same
    // error code, same no-completion-claim wording.
    vi.mocked(runVisualJudge).mockResolvedValue(failingJudgeOutcome());
    const runAgentLoop = vi.fn().mockResolvedValue(
      successAgentResult({ qualityLoopState: nonStaticQualitySnapshot() }),
    );
    const options = makeOptions({ runAgentLoop, enableDeploy: true });

    const result = await runLaunchFlow(options);

    expect(result.success).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.error).toBe("VISUAL_VERIFICATION_INCOMPLETE");
    expect(result.finalText).toContain("Visual quality is below the threshold.");
    expect(result.finalText).toContain("The preview is not verified; no completion claim was made.");
    expect(result.pendingApproval).toBeUndefined();
    expect(runAgentLoop).toHaveBeenCalledTimes(3);
    expect(vi.mocked(runVisualJudge)).toHaveBeenCalledTimes(3);
  });
});
