import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { runLaunchFlow, type LaunchFlowOptions } from "@/lib/litt-intelligence/launch-flow";
import { registerInternalTools, toolRegistry } from "@/lib/litt-intelligence/tool-registry";
import type { WorkspaceTransport } from "@/lib/litt-intelligence/workspace-transport";
import { fitBrainToOfferedTools, type AgentLoopResult } from "@/lib/litt-intelligence/agent-loop-v2";
import type { BuildFixLoopResult } from "@/lib/litt-intelligence/build-fix-loop";
import { recordActionEventActivity } from "@/lib/action-runtime";
import { _resetProviderHealthForTests } from "@/lib/litt-intelligence/provider-registry";

describe("static approval preview", () => {
  it("preserves static mode through a launch reprompt and verifies the file preview", async () => {
    const transport = createMockTransport({
      listFiles: vi.fn().mockResolvedValue({ entries: [{ name: "index.html", type: "file" }] }),
      readFile: vi.fn().mockResolvedValue({ content: "<html>Built site</html>", size: 24 }),
    });
    const runAgentLoop = vi.fn()
      .mockResolvedValueOnce(successAgentResult({ toolCalls: [] }))
      .mockResolvedValueOnce(successAgentResult({ toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true }] }));
    const result = await runLaunchFlow(makeOptions({ transport, runAgentLoop, isStaticWorkspace: true, requiresExecution: true }));
    expect(result.success).toBe(true);
    expect(result.previewUrl).toBe("/api/preview/proj-test/");
    expect(runAgentLoop).toHaveBeenCalledTimes(2);
    for (const call of runAgentLoop.mock.calls) expect(call[2].isStaticWorkspace).toBe(true);
    expect(transport.startPreview).not.toHaveBeenCalled();
    expect(transport.getPreviewStatus).not.toHaveBeenCalled();
    expect(transport.exec).not.toHaveBeenCalled();
  });

  it("repairs a missing static entry through file tools without a dev server", async () => {
    const transport = createMockTransport({
      listFiles: vi.fn().mockResolvedValue({ entries: [{ name: "index.html", type: "file" }] }),
      readFile: vi.fn().mockResolvedValueOnce({ content: "", size: 0 }).mockResolvedValueOnce({ content: "", size: 0 }).mockResolvedValue({ content: "<html>Repaired site</html>", size: 28 }),
    });
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult());
    const result = await runLaunchFlow(makeOptions({ transport, runAgentLoop, isStaticWorkspace: true }));
    expect(result.success).toBe(true);
    expect(runAgentLoop).toHaveBeenCalledTimes(2);
    expect(runAgentLoop.mock.calls[1][2].isStaticWorkspace).toBe(true);
    expect(transport.startPreview).not.toHaveBeenCalled();
    expect(transport.getPreviewStatus).not.toHaveBeenCalled();
  });
  it("forwards brainBlock to every agent-loop pass so Brain trimming can run (PR #1378 round 5)", async () => {
    const transport = createMockTransport({
      listFiles: vi.fn().mockResolvedValue({ entries: [{ name: "index.html", type: "file" }] }),
      readFile: vi.fn().mockResolvedValueOnce({ content: "", size: 0 }).mockResolvedValueOnce({ content: "", size: 0 }).mockResolvedValue({ content: "<html>Repaired site</html>", size: 28 }),
    });
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult());
    const brainBlock = "BRAIN-CONTEXT\n\n";
    const result = await runLaunchFlow(makeOptions({
      transport, runAgentLoop, isStaticWorkspace: true,
      systemPrompt: brainBlock + "base prompt", brainBlock,
    }));
    expect(result.success).toBe(true);
    expect(runAgentLoop).toHaveBeenCalledTimes(2);
    for (const call of runAgentLoop.mock.calls) {
      expect(call[2].brainBlock).toBe(brainBlock);
      expect(call[2].systemPrompt).toContain(brainBlock);
    }
  });
  it("guarded build runs keep the full Brain block; unguarded runs trim to the free lane (round 6)", () => {
    // Base + tools alone cross the 7,400-token target but stay under
    // Groq hard admission, so the unguarded fit drops Brain entirely.
    const brainBlock = "B".repeat(6000);
    const messages = [{ role: "user" as const, content: "x".repeat(20000) }];
    const tools = [{
      id: "files.write", name: "files.write", description: "d".repeat(8000),
      inputSchema: { type: "object", properties: {} },
    }] as never[];
    const unguarded = { systemPrompt: brainBlock + "base", brainBlock };
    fitBrainToOfferedTools(unguarded, messages, tools);
    expect(unguarded.systemPrompt).not.toContain(brainBlock);
    // A guarded build run requires a proven file writer, which
    // excludes both Groq models (the only per-request-ceiling lane),
    // so trimming would only starve the eligible writer.
    const guarded = {
      systemPrompt: brainBlock + "base", brainBlock,
      buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 },
    };
    fitBrainToOfferedTools(guarded, messages, tools);
    expect(guarded.systemPrompt).toContain(brainBlock);
  });
  it("verifies index.html without starting or polling a dev server", async () => {
    const { ensureProjectPreviewReady } = await import("@/lib/litt-intelligence/launch-flow");
    const transport = createMockTransport({
      listFiles: vi.fn().mockResolvedValue({ entries: [{ name: "index.html", type: "file" }] }),
      readFile: vi.fn().mockResolvedValue({ content: "<html><body>Built site</body></html>", size: 40 }),
    });
    const result = await ensureProjectPreviewReady(transport, { isStaticWorkspace: true });
    expect(result.ok).toBe(true);
    expect(transport.startPreview).not.toHaveBeenCalled();
    expect(transport.getPreviewStatus).not.toHaveBeenCalled();
    expect(transport.exec).not.toHaveBeenCalled();
  });

  it.each(["", "unreadable", "nested-only"])("rejects a %s static entry", async (kind) => {
    const { ensureProjectPreviewReady } = await import("@/lib/litt-intelligence/launch-flow");
    const transport = createMockTransport({
      listFiles: vi.fn().mockResolvedValue({ entries: [{ name: kind === "nested-only" ? "page.tsx" : "index.html", type: "file" }] }),
      readFile: kind === "unreadable" ? vi.fn().mockRejectedValue(new Error("missing")) : vi.fn().mockResolvedValue({ content: "", size: 0 }),
    });
    const result = await ensureProjectPreviewReady(transport, { isStaticWorkspace: true });
    expect(result.ok).toBe(false);
    expect(transport.startPreview).not.toHaveBeenCalled();
  });
});

vi.mock("@/lib/action-runtime", () => ({
  recordActionEventActivity: vi.fn(() => Promise.resolve({})),
}));

// The real runAgentLoopV2 path (exercised by the paid-fallback tests below)
// fire-and-forgets metering events; keep them hermetic so the test never
// touches the network or DB. Existing tests in this file inject a fake
// runAgentLoop and never trigger metering, so this mock is inert for them.
vi.mock("@/lib/metering", () => ({
  emitUsageEvent: vi.fn(() => Promise.resolve({ usageEventId: null, skipped: "test" })),
  emitLlmMetering: vi.fn(() => Promise.resolve({ usageEventId: null, skipped: "test" })),
  getMeteringContext: vi.fn(() => undefined),
  runWithMeteringContext: vi.fn((_ctx: unknown, fn: () => unknown) => fn()),
  resolveMeteringUserUuid: vi.fn(() => Promise.resolve(null)),
  _clearMeteringUserCache: vi.fn(),
  METERING_FEATURES: ["agent-chat", "browser", "studio", "launch"],
}));

// ─── Mocks ──────────────────────────────────────────────────────────

function createMockTransport(overrides: Partial<WorkspaceTransport> = {}): WorkspaceTransport {
  return {
    workspaceId: "ws-test",
    userId: "user-test",
    workspaceRoot: "/workspace/test",
    projectId: "proj-test",
    listFiles: vi.fn().mockResolvedValue({ entries: [] }),
    readFile: vi.fn().mockResolvedValue({ content: "", size: 0 }),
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
      workspaceId: "ws-test", status: "starting", port: 4101, framework: "nextjs", command: "pnpm dev", startedAt: Date.now(),
    }),
    getPreviewStatus: vi.fn().mockResolvedValue({
      status: "ready", port: 4101, framework: "nextjs", command: "pnpm dev", startedAt: Date.now(),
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
    toolCalls: [],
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

// ─── Tests: no-mutation reprompt ─────────────────────────────────

describe("Launch Flow: no-mutation reprompt", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toolRegistry.clear();
    registerInternalTools();
  });

  it("reprompts once when an execution request applies zero mutations", async () => {
    const runAgentLoop = vi.fn()
      .mockResolvedValueOnce(successAgentResult({
        toolCalls: [{ toolId: "files.list", success: true, summary: "listed", mutating: false }],
      }))
      .mockResolvedValueOnce(successAgentResult({
        toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true }],
      }));
    const options = makeOptions({ requiresExecution: true, runAgentLoop });

    const result = await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(2);
    expect(runAgentLoop.mock.calls[0][2]).toMatchObject({ requireToolCallOnFirstStep: true });
    expect(runAgentLoop.mock.calls[1][2]).toMatchObject({ requireToolCallOnFirstStep: true });
    expect(String(runAgentLoop.mock.calls[1][0])).toContain("did not write any project files");
    expect(result.success).toBe(true);
    expect(result.status).toBe("preview_ready");
  });

  it("does not reprompt for non-execution requests (requiresExecution unset)", async () => {
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult({ toolCalls: [] }));
    const options = makeOptions({ runAgentLoop });

    await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(1);
  });

  it("propagates the same trusted parent ActionRun context through reprompts", async () => {
    const actionContext = {
      actionRunId: "run-composite",
      userId: "trusted-user",
      conversationId: "conv-parent",
      projectId: "trusted-project",
    };
    const runAgentLoop = vi.fn()
      .mockResolvedValueOnce(successAgentResult({ toolCalls: [] }))
      .mockResolvedValueOnce(successAgentResult({
        toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true }],
      }));
    const options = makeOptions({
      requiresExecution: true,
      runAgentLoop,
      actionContext,
      conversationId: "conv-parent",
    });

    await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(2);
    for (const call of runAgentLoop.mock.calls) {
      expect(call[2]).toMatchObject({
        userId: "user-test",
        conversationId: "conv-parent",
        actionContext: {
          actionRunId: "run-composite",
          userId: "user-test",
          conversationId: "conv-parent",
          projectId: "proj-test",
        },
      });
    }
    expect(recordActionEventActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-composite",
        userId: "user-test",
        type: "preview.started",
      }),
    );
    expect(recordActionEventActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-composite",
        userId: "user-test",
        type: "preview.ready",
      }),
    );
  });

  it("does not provision an untracked preview when the started event cannot persist", async () => {
    const transport = createMockTransport();
    vi.mocked(recordActionEventActivity).mockRejectedValue(new Error("event insert failed"));
    const options = makeOptions({
      transport,
      runAgentLoop: vi.fn().mockResolvedValue(successAgentResult({
        toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true }],
      })),
      actionContext: {
        actionRunId: "run-composite",
        userId: "user-test",
        conversationId: "conv-parent",
        projectId: "proj-test",
      },
    });

    const result = await runLaunchFlow(options);

    expect(transport.startPreview).not.toHaveBeenCalled();
    expect(result.status).toBe("failed");
    expect(result.error).toContain("event insert failed");
  });

  it("reprompts at most once even if the second pass also writes nothing", async () => {
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult({ toolCalls: [] }));
    const options = makeOptions({ requiresExecution: true, runAgentLoop });

    const result = await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(2);
    expect(result.status).toBe("failed");
    expect(result.error).toBe("TOOL_EXECUTION_UNAVAILABLE");
  });

  it("does not reprompt when the first pass already applied a mutation", async () => {
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult({
      toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true }],
    }));
    const options = makeOptions({ requiresExecution: true, runAgentLoop });

    await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(1);
  });
});

// ─── Tests: reprompt continues the recovery conversation ─────────────
// Regression for the 2026-09-28 acceptance failure: a rejected apply_patch
// builds a recovery (validation error + exact re-read file content) in the
// loop's messages, but the bounded reprompt used to start a FRESH loop and
// deterministically discard it — the weakest fallback models started blind,
// produced no tool calls, and the run died. The reprompt must continue the
// SAME conversation.

describe("Launch Flow: reprompt continues the recovery conversation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toolRegistry.clear();
    registerInternalTools();
  });

  it("re-seeds the previous loop's messages when the first attempt's patch was rejected", async () => {
    const recoveryContent = "CURRENT FILE CONTENT (index.html):\n<html>recovered</html>";
    const runAgentLoop = vi.fn()
      .mockResolvedValueOnce(successAgentResult({
        toolCalls: [{ toolId: "apply_patch", success: false, summary: "search text not found in file", mutating: false }],
        finalMessages: [
          { role: "user", content: "Build a simple site" },
          { role: "user", content: `validation failed\n\nSAFE PATCH RECOVERY ATTEMPT 1\n\n${recoveryContent}` },
        ],
      }))
      .mockResolvedValueOnce(successAgentResult({
        toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true }],
      }));
    const options = makeOptions({ requiresExecution: true, runAgentLoop });

    await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(2);
    // The second attempt continues the SAME conversation — the recovery
    // context (re-read file content) survives instead of starting blind.
    const secondConfig = runAgentLoop.mock.calls[1][2];
    expect(secondConfig.initialMessages).toBeDefined();
    expect(JSON.stringify(secondConfig.initialMessages)).toContain("CURRENT FILE CONTENT");
    // The reprompt text describes the rejected patch — it must not claim
    // the model merely "announced changes".
    const repromptMessage = String(runAgentLoop.mock.calls[1][0]);
    expect(repromptMessage).not.toContain("announced changes");
    expect(repromptMessage).toContain("rejected");
  });

  it("keeps the generic reprompt text and no seeded messages when no patch was rejected", async () => {
    const runAgentLoop = vi.fn()
      .mockResolvedValueOnce(successAgentResult({
        toolCalls: [{ toolId: "files.list", success: true, summary: "listed", mutating: false }],
      }))
      .mockResolvedValueOnce(successAgentResult({
        toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true }],
      }));
    const options = makeOptions({ requiresExecution: true, runAgentLoop });

    await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(2);
    expect(String(runAgentLoop.mock.calls[1][0])).toContain("did not write any project files");
    // No recovery context existed — nothing to seed, and the first loop's
    // mock result carried no finalMessages.
    expect(runAgentLoop.mock.calls[1][2].initialMessages).toBeUndefined();
  });

  it("reprompts at most once even when the continued attempt also fails", async () => {
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult({
      toolCalls: [{ toolId: "apply_patch", success: false, summary: "rejected again", mutating: false }],
      finalMessages: [{ role: "user", content: "Build a simple site" }],
    }));
    const options = makeOptions({ requiresExecution: true, runAgentLoop });

    const result = await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(false);
    expect(result.error).toBe("TOOL_EXECUTION_UNAVAILABLE");
    expect(result.finalText).toContain("no available model produced a file-writing tool call after two attempts");
  });
});

// ─── Tests: approval pause still runs preview ────────────────────────

describe("Launch Flow: approval pause runs preview", () => {
  it("starts the preview before returning a phase-1 pendingApproval", async () => {
    const progressEvents: Array<{ type: string }> = [];
    const progress = { emit: (e: { type: string }) => progressEvents.push(e) };
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult({
      toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true }],
      pendingApproval: {
        toolId: "project.deploy",
        toolCallId: "tc-1",
        inputs: {},
        reason: "Sensitive action — requires explicit approval",
        pausedMessages: [],
      },
    }));
    const transport = createMockTransport();
    const options = makeOptions({
      requiresExecution: true,
      runAgentLoop,
      transport,
      progress: progress as never,
    });

    const result = await runLaunchFlow(options);

    // Preview must have been attempted even though the loop paused.
    expect(progressEvents.some((e) => e.type === "preview_start")).toBe(true);
    expect(progressEvents.some((e) => e.type === "preview_result" )).toBe(true);
    expect(transport.startPreview).toHaveBeenCalled();
    // The pause is preserved and returned with the live preview URL.
    expect(result.pendingApproval?.toolId).toBe("project.deploy");
    expect(result.previewUrl).toBe("https://preview.litlabs.net/preview/ws-test");
    expect(result.status).toBe("preview_ready");
    // The reprompt must not fire while a run is paused for approval.
    expect(runAgentLoop).toHaveBeenCalledTimes(1);
  });
});

// ─── Tests: approval pause before any mutation ────────────────────
// A run that pauses on a gated tool before writing files (e.g.
// image.generate on an empty static workspace) has nothing to serve.
// Starting a preview there fails as preview_no_dev_command and masks the
// pause behind a misleading "Launch failed" — the pause must be returned
// directly. Regression coverage for the golden-acceptance failure where
// the agent's first mutation was approval-gated.

describe("Launch Flow: approval pause before any mutation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toolRegistry.clear();
    registerInternalTools();
  });

  it("returns the pause without attempting a preview when no files exist yet", async () => {
    const progressEvents: Array<{ type: string }> = [];
    const progress = { emit: (e: { type: string }) => progressEvents.push(e) };
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult({
      toolCalls: [{ toolId: "files.list", success: true, summary: "listed .", mutating: false }],
      pendingApproval: {
        toolId: "image.generate",
        toolCallId: "tc-img",
        inputs: {},
        reason: "Mutation requires approval",
        pausedMessages: [],
      },
    }));
    const transport = createMockTransport();
    const options = makeOptions({
      requiresExecution: true,
      runAgentLoop,
      transport,
      progress: progress as never,
    });

    const result = await runLaunchFlow(options);

    expect(result.pendingApproval?.toolId).toBe("image.generate");
    expect(result.finalText).toContain("approval");
    expect(result.finalText).not.toContain("Launch failed");
    expect(transport.startPreview).not.toHaveBeenCalled();
    expect(progressEvents.some((e) => e.type === "preview_start")).toBe(false);
    // The reprompt must not fire while a run is paused for approval.
    expect(runAgentLoop).toHaveBeenCalledTimes(1);
  });

  it("still attempts the preview when a pause lands after a mutation", async () => {
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult({
      toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true }],
      pendingApproval: {
        toolId: "image.generate",
        toolCallId: "tc-img",
        inputs: {},
        reason: "Mutation requires approval",
        pausedMessages: [],
      },
    }));
    const transport = createMockTransport();
    const options = makeOptions({ requiresExecution: true, runAgentLoop, transport });

    const result = await runLaunchFlow(options);

    expect(transport.startPreview).toHaveBeenCalled();
    expect(result.status).toBe("preview_ready");
    expect(result.pendingApproval?.toolId).toBe("image.generate");
  });
});

// ─── Tests: rejected preview start ────────────────────────────────
// transport.startPreview() rejects when the terminal-server refuses the
// start (500 preview_no_dev_command et al.). That rejection is a normal
// "failed" outcome — it must flow through the runtime-repair loop rather
// than escaping as a generic "Launch failed" that also hides a pending
// approval.

describe("Launch Flow: rejected preview start", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toolRegistry.clear();
    registerInternalTools();
  });

  it("routes a rejected preview start through the repair loop instead of crashing the launch", async () => {
    const startPreview = vi.fn()
      .mockRejectedValueOnce(new Error('Preview start failed (500): {"errorCode":"preview_no_dev_command"}'))
      .mockResolvedValue({
        workspaceId: "ws-test", status: "starting", port: 4101, framework: "static", command: "npx serve", startedAt: Date.now(),
      });
    const transport = createMockTransport({ startPreview });
    let callCount = 0;
    const runAgentLoop = vi.fn().mockImplementation(async (message: string) => {
      callCount++;
      if (callCount > 1) expect(message).toContain("preview server failed");
      return successAgentResult();
    });
    const options = makeOptions({ transport, runAgentLoop, maxRuntimeRepairAttempts: 2 });

    const result = await runLaunchFlow(options);

    expect(result.status).toBe("preview_ready");
    expect(result.runtimeRepairAttempts).toBe(1);
    expect(runAgentLoop).toHaveBeenCalledTimes(2);
    expect(startPreview).toHaveBeenCalledTimes(2);
  });

  it("surfaces the pending approval — not a launch crash — when preview start rejects while paused", async () => {
    const startPreview = vi.fn().mockRejectedValue(
      new Error('Preview start failed (500): {"errorCode":"preview_dev_server_failed"}'),
    );
    const getPreviewStatus = vi.fn().mockResolvedValue({
      status: "failed", port: null, framework: null, command: null, startedAt: null,
      lastHealthCheck: null, error: "dev server crashed", errorCode: "preview_dev_server_failed", logs: [],
    });
    const transport = createMockTransport({ startPreview, getPreviewStatus });
    // Pause after a mutation so the preview phase still runs; the repair
    // pass returns a normal result but the re-start still rejects, so the
    // repair budget exhausts and the pending approval must surface.
    let callCount = 0;
    const runAgentLoop = vi.fn().mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        return successAgentResult({
          toolCalls: [{ toolId: "files.write", success: true, summary: "wrote index.html", mutating: true }],
          pendingApproval: {
            toolId: "project.deploy",
            toolCallId: "tc-deploy",
            inputs: {},
            reason: "Sensitive action — requires explicit approval",
            pausedMessages: [],
          },
        });
      }
      return successAgentResult({
        toolCalls: [{ toolId: "files.write", success: true, summary: "fixed", mutating: true }],
      });
    });
    const options = makeOptions({ transport, runAgentLoop, maxRuntimeRepairAttempts: 1 });

    const result = await runLaunchFlow(options);

    expect(result.pendingApproval?.toolId).toBe("project.deploy");
    expect(result.finalText).toContain("approval");
    expect(result.finalText).not.toContain("Launch failed");
  });
});

// ─── Tests: prompt → preview ──────────────────────────────────────

describe("Launch Flow: prompt → preview", () => {
  it("returns a verified preview URL when all checks pass", async () => {
    const options = makeOptions();
    const result = await runLaunchFlow(options);

    expect(result.success).toBe(true);
    expect(result.status).toBe("preview_ready");
    expect(result.previewUrl).toBe("https://preview.litlabs.net/preview/ws-test");
    expect(result.finalText).toContain("preview is ready");
    expect(options.transport.startPreview).toHaveBeenCalled();
    expect(options.transport.getPreviewStatus).toHaveBeenCalled();
  });

  it("creates a checkpoint before mutation to preserve work", async () => {
    const options = makeOptions();
    await runLaunchFlow(options);

    expect(options.transport.createCheckpointBeforeMutation).toHaveBeenCalled();
  });
});

// ─── Tests: failed build → repair → preview ───────────────────────

describe("Launch Flow: failed build → repair → preview", () => {
  it("returns failure when build-fix loop exhausts without passing", async () => {
    const buildFixResult: BuildFixLoopResult = {
      allPassed: false,
      results: [
        { check: "build", passed: false, exitCode: 1, stdout: "", stderr: "Module not found: './missing'", errorCount: 1 },
      ],
      repairAttempts: 3,
      finalState: "failed",
    };

    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult({ buildFixResult }));
    const options = makeOptions({ runAgentLoop });
    const result = await runLaunchFlow(options);

    expect(result.success).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.repairAttempts).toBe(3);
    expect(result.finalText).toContain("did not pass all checks");
    expect(result.finalText).toContain("Module not found");
    expect(result.previewAttempted).toBe(false);
    expect(options.transport.startPreview).not.toHaveBeenCalled();
  });
});

// ─── Tests: model failure ─────────────────────────────────────────

describe("Launch Flow: model failure", () => {
  it("fails fast and surfaces the model error instead of previewing/deploying an ungenerated project", async () => {
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult({
      modelFailed: "All tool-calling models failed. Attempts: gemini-2.5-flash(http_402)",
      buildFixResult: undefined,
      stepsUsed: 1,
    }));
    const options = makeOptions({ enableDeploy: true, runAgentLoop });

    const result = await runLaunchFlow(options);

    expect(result.success).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.finalText).toContain("http_402");
    expect(result.error).toContain("http_402");
    expect(options.transport.startPreview).not.toHaveBeenCalled();
    // A model failure must not reach the deploy gate either.
    expect(result.pendingApproval).toBeUndefined();
  });

  it("fails when the runtime-repair loop's model fails, instead of masking it as a preview error", async () => {
    let callCount = 0;
    const runAgentLoop = vi.fn().mockImplementation(async () => {
      callCount++;
      if (callCount === 1) return successAgentResult();
      return successAgentResult({
        modelFailed: "All tool-calling models failed (http_402)",
        buildFixResult: undefined,
      });
    });
    const getPreviewStatus = vi.fn().mockResolvedValue({
      status: "failed", port: null, framework: null, command: null, startedAt: null,
      lastHealthCheck: null, error: "Cannot find module 'react'", errorCode: "preview_dev_server_failed", logs: [],
    });

    const transport = createMockTransport({ getPreviewStatus });
    const options = makeOptions({ transport, runAgentLoop, maxRuntimeRepairAttempts: 2 });

    const result = await runLaunchFlow(options);

    expect(result.success).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.finalText).toContain("could not complete the repair");
    expect(result.finalText).toContain("http_402");
    // The preview phase was reached — the flag distinguishes this from
    // pre-preview failures so callers can report it as a preview failure.
    expect(result.previewAttempted).toBe(true);
    expect(runAgentLoop).toHaveBeenCalledTimes(2); // initial + first repair only
  });
});

// ─── Tests: runtime failure → repair ──────────────────────────────

describe("Launch Flow: runtime failure → repair", () => {
  it("feeds the runtime error into the agent, repairs, and reaches preview", async () => {
    let callCount = 0;
    const runAgentLoop = vi.fn().mockImplementation(async (message: string) => {
      callCount++;
      if (callCount === 1) {
        return successAgentResult();
      }
      // Repair call
      expect(message).toContain("preview server failed");
      return successAgentResult();
    });

    let statusCall = 0;
    const getPreviewStatus = vi.fn().mockImplementation(async () => {
      statusCall++;
      if (statusCall === 1) {
        return { status: "failed", port: null, framework: null, command: null, startedAt: null, lastHealthCheck: null, error: "Cannot find module 'react'", errorCode: "preview_dev_server_failed", logs: [] };
      }
      return { status: "ready", port: 4101, framework: "nextjs", command: "pnpm dev", startedAt: Date.now(), lastHealthCheck: Date.now(), error: null, errorCode: null, logs: [] };
    });

    const transport = createMockTransport({ getPreviewStatus });
    const options = makeOptions({ transport, runAgentLoop, maxRuntimeRepairAttempts: 2 });

    const result = await runLaunchFlow(options);

    expect(result.success).toBe(true);
    expect(result.status).toBe("preview_ready");
    expect(result.runtimeRepairAttempts).toBe(1);
    expect(runAgentLoop).toHaveBeenCalledTimes(2);
  });
});

// ─── Tests: bounded repair retry exhaustion ─────────────────────────

describe("Launch Flow: bounded repair retry exhaustion", () => {
  it("gives up after max runtime repair attempts and reports the real error", async () => {
    const getPreviewStatus = vi.fn().mockResolvedValue({
      status: "failed", port: null, framework: null, command: null, startedAt: null,
      lastHealthCheck: null, error: "Cannot find module 'react'", errorCode: "preview_dev_server_failed", logs: [],
    });

    const transport = createMockTransport({ getPreviewStatus });
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult());
    const options = makeOptions({ transport, runAgentLoop, maxRuntimeRepairAttempts: 2 });

    const result = await runLaunchFlow(options);

    expect(result.success).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.runtimeRepairAttempts).toBe(2);
    expect(result.error).toContain("Cannot find module");
    expect(runAgentLoop).toHaveBeenCalledTimes(3); // initial + 2 repairs
  });
});

// ─── Tests: preview timeout and stale state ─────────────────────────

describe("Launch Flow: preview timeout", () => {
  it("fails when preview never becomes ready within the configured timeout", async () => {
    const getPreviewStatus = vi.fn().mockResolvedValue({
      status: "starting", port: 4101, framework: "nextjs", command: "pnpm dev", startedAt: Date.now(),
      lastHealthCheck: Date.now(), error: null, errorCode: null, logs: [],
    });

    const transport = createMockTransport({ getPreviewStatus });
    const options = makeOptions({ transport, maxPreviewWaitMs: 50, previewPollIntervalMs: 20 });

    const result = await runLaunchFlow(options);

    expect(result.success).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.error).toContain("timeout");
    expect(getPreviewStatus).toHaveBeenCalled();
  });

  it("does not report a stale preview as ready when status reports ready but contains an error", async () => {
    const getPreviewStatus = vi.fn().mockResolvedValue({
      status: "ready", port: 4101, framework: "nextjs", command: "pnpm dev", startedAt: Date.now(),
      lastHealthCheck: Date.now(), error: "stale process", errorCode: "preview_dev_server_failed", logs: [],
    });

    const transport = createMockTransport({ getPreviewStatus });
    const options = makeOptions({ transport });

    const result = await runLaunchFlow(options);

    expect(result.success).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.error).toContain("stale process");
  });
});

// ─── Tests: deploy approval gate ─────────────────────────────────
// Ship-mode deploys must NEVER run inline — the flow pauses for explicit
// approval on `project.deploy`, and the approvals endpoint resumes it via
// the real tool pipeline (deployUserProject → verified /sites/<id> URL).
// An inline deploy would bypass the sensitive-action gate entirely.

describe("Launch Flow: deploy approval gate", () => {
  it("pauses for project.deploy approval instead of deploying inline", async () => {
    const progressEvents: Array<{ type: string; toolId?: string }> = [];
    const progress = { emit: (e: { type: string; toolId?: string }) => progressEvents.push(e) };
    const options = makeOptions({ enableDeploy: true, progress: progress as never });

    const result = await runLaunchFlow(options);

    expect(result.status).toBe("preview_ready");
    expect(result.previewUrl).toBe("https://preview.litlabs.net/preview/ws-test");
    expect(result.pendingApproval?.toolId).toBe("project.deploy");
    expect(result.pendingApproval?.reason).toContain("approval");
    expect(result.pendingApproval?.toolCallId).toBeTruthy();
    expect(result.pendingApproval?.inputs).toEqual({});
    // The messages route persists the paused run off agentLoopResult —
    // without it the approval card would have no pausedRunId to resume.
    expect(result.agentLoopResult?.pendingApproval?.toolId).toBe("project.deploy");
    // Resume context carries the original request so the continued loop
    // can report the deploy result truthfully.
    expect(result.pendingApproval?.pausedMessages).toEqual([
      { role: "user", content: "Build a simple site" },
    ]);
    expect(progressEvents.some((e) => e.type === "approval_required" && e.toolId === "project.deploy")).toBe(true);
  });

  it("never reports a production URL before approval", async () => {
    const options = makeOptions({ enableDeploy: true });

    const result = await runLaunchFlow(options);

    expect(result.productionUrl).toBeFalsy();
    expect(result.finalText).toContain("approval");
    expect(result.finalText).not.toContain("Deployed and verified");
  });

  it("R2-2 verified-but-undeployed build reaches publish approval, not QUALITY_VERDICT_FAILED", async () => {
    const { startQualityLoopSession, snapshotQualityLoopSession } = await import("@/lib/litt-intelligence/quality-loop-flow");
    const session = startQualityLoopSession({
      runId: "run-r2", projectId: "proj-test", userId: "user-test",
      userRequest: "Build a simple site",
    });
    session.mutationSeen = true;
    session.inspectionRan = true;
    session.inspectionResult = { ran: true, needsRedesign: false, fixes: [] } as never;
    for (const stage of Object.values(session.state.stages)) {
      stage.status = "passed";
    }
    session.state.stages.deploy.status = "pending";
    session.state.stages.verify.status = "pending";
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult({
      qualityLoopState: snapshotQualityLoopSession(session),
    } as never));
    const options = makeOptions({ enableDeploy: true, runAgentLoop });
    const result = await runLaunchFlow(options);
    expect(result.error).not.toBe("QUALITY_VERDICT_FAILED");
    expect(result.pendingApproval?.toolId).toBe("project.deploy");
  });

  it("R2-2 failed gallery verdict still settles failed before publish approval", async () => {
    const { startQualityLoopSession, snapshotQualityLoopSession } = await import("@/lib/litt-intelligence/quality-loop-flow");
    const session = startQualityLoopSession({
      runId: "run-r2b", projectId: "proj-test", userId: "user-test",
      userRequest: "Build a simple site",
    });
    session.mutationSeen = true;
    session.inspectionRan = true;
    session.inspectionResult = { ran: true, needsRedesign: false, fixes: [] } as never;
    for (const stage of Object.values(session.state.stages)) {
      stage.status = "passed";
    }
    session.state.stages.deploy.status = "pending";
    session.state.stages.verify.status = "pending";
    session.state.stages.test.status = "failed";
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult({
      qualityLoopState: snapshotQualityLoopSession(session),
    } as never));
    const options = makeOptions({ enableDeploy: true, runAgentLoop });
    const result = await runLaunchFlow(options);
    expect(result.success).toBe(false);
    expect(result.error).toBe("QUALITY_VERDICT_FAILED");
    expect(result.pendingApproval).toBeUndefined();
  });

  it("R3-1 failed TEST evidence with stage pending settles failed before publish approval", async () => {
    const { startQualityLoopSession, snapshotQualityLoopSession } = await import("@/lib/litt-intelligence/quality-loop-flow");
    const session = startQualityLoopSession({
      runId: "run-r3", projectId: "proj-test", userId: "user-test",
      userRequest: "Build a simple site",
    });
    session.mutationSeen = true;
    session.inspectionRan = true;
    session.inspectionResult = { ran: true, needsRedesign: false, fixes: [] } as never;
    for (const stage of Object.values(session.state.stages)) {
      stage.status = "passed";
    }
    session.state.stages.deploy.status = "pending";
    session.state.stages.verify.status = "pending";
    session.state.stages.test.status = "pending";
    session.state.stages.test.evidence.push({
      summary: 'Check "terminal.exec" executed and failed.',
      artifacts: ["terminal.exec:fail"],
      at: new Date().toISOString(),
      by: "system",
      detail: { passed: false, executedChecks: true, reason: "terminal.exec failed" },
    });
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult({
      qualityLoopState: snapshotQualityLoopSession(session),
    } as never));
    const options = makeOptions({ enableDeploy: true, runAgentLoop });
    const result = await runLaunchFlow(options);
    expect(result.success).toBe(false);
    expect(result.error).toBe("QUALITY_VERDICT_FAILED");
    expect(result.pendingApproval).toBeUndefined();
  });

  it("R3-1 later passing TEST evidence clears the block and reaches publish approval", async () => {
    const { startQualityLoopSession, snapshotQualityLoopSession } = await import("@/lib/litt-intelligence/quality-loop-flow");
    const session = startQualityLoopSession({
      runId: "run-r3b", projectId: "proj-test", userId: "user-test",
      userRequest: "Build a simple site",
    });
    session.mutationSeen = true;
    session.inspectionRan = true;
    session.inspectionResult = { ran: true, needsRedesign: false, fixes: [] } as never;
    for (const stage of Object.values(session.state.stages)) {
      stage.status = "passed";
    }
    session.state.stages.deploy.status = "pending";
    session.state.stages.verify.status = "pending";
    session.state.stages.test.status = "pending";
    session.state.stages.test.evidence.push(
      {
        summary: 'Check "terminal.exec" executed and failed.',
        at: new Date().toISOString(), by: "system",
        detail: { passed: false, executedChecks: true, reason: "terminal.exec failed" },
      },
      {
        summary: 'Check "terminal.exec" executed and passed.',
        at: new Date().toISOString(), by: "system",
        detail: { passed: true, executedChecks: true },
      },
    );
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult({
      qualityLoopState: snapshotQualityLoopSession(session),
    } as never));
    const options = makeOptions({ enableDeploy: true, runAgentLoop });
    const result = await runLaunchFlow(options);
    expect(result.error).not.toBe("QUALITY_VERDICT_FAILED");
    expect(result.pendingApproval?.toolId).toBe("project.deploy");
  });

  // PR #1366 round 4: skipped checks (execution unavailable) record
  // TEST detail {passed:false, executedChecks:false}. noteBuildFix's
  // contract: skipped checks are not failures and a run must not be
  // failed solely because of them. The gate blocks only on executed
  // failure evidence; skipped entries are transparent, so they neither
  // block nor erase an earlier executed failure.
  async function sessionWithTestEvidence(evidence: Array<Record<string, unknown>>) {
    const { startQualityLoopSession, snapshotQualityLoopSession } = await import("@/lib/litt-intelligence/quality-loop-flow");
    const session = startQualityLoopSession({
      runId: "run-r4", projectId: "proj-test", userId: "user-test",
      userRequest: "Build a simple site",
    });
    session.mutationSeen = true;
    session.inspectionRan = true;
    session.inspectionResult = { ran: true, needsRedesign: false, fixes: [] } as never;
    for (const stage of Object.values(session.state.stages)) {
      stage.status = "passed";
    }
    session.state.stages.deploy.status = "pending";
    session.state.stages.verify.status = "pending";
    session.state.stages.test.status = "pending";
    for (const detail of evidence) {
      session.state.stages.test.evidence.push({
        summary: "TEST evidence",
        at: new Date().toISOString(), by: "system",
        detail,
      } as never);
    }
    return snapshotQualityLoopSession(session);
  }

  it("R4 skipped TEST checks do not block a visually-verified build", async () => {
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult({
      qualityLoopState: await sessionWithTestEvidence([
        { passed: false, executedChecks: false, reason: "Checks skipped (execution unavailable): build" },
      ]),
    } as never));
    const result = await runLaunchFlow(makeOptions({ enableDeploy: true, runAgentLoop }));
    expect(result.error).not.toBe("QUALITY_VERDICT_FAILED");
    expect(result.pendingApproval?.toolId).toBe("project.deploy");
  });

  it("R4 skipped TEST checks reach preview_ready when deploy is off", async () => {
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult({
      qualityLoopState: await sessionWithTestEvidence([
        { passed: false, executedChecks: false, reason: "Checks skipped (execution unavailable): build" },
      ]),
    } as never));
    const result = await runLaunchFlow(makeOptions({ enableDeploy: false, runAgentLoop }));
    expect(result.success).toBe(true);
    expect(result.status).toBe("preview_ready");
  });

  it("R4 a later skipped entry does not erase an executed TEST failure", async () => {
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult({
      qualityLoopState: await sessionWithTestEvidence([
        { passed: false, executedChecks: true, reason: "terminal.exec failed" },
        { passed: false, executedChecks: false, reason: "Checks skipped (execution unavailable): build" },
      ]),
    } as never));
    const result = await runLaunchFlow(makeOptions({ enableDeploy: true, runAgentLoop }));
    expect(result.success).toBe(false);
    expect(result.error).toBe("QUALITY_VERDICT_FAILED");
    expect(result.pendingApproval).toBeUndefined();
  });

  it("does not pause for deploy when enableDeploy is off", async () => {
    const options = makeOptions({ enableDeploy: false });

    const result = await runLaunchFlow(options);

    expect(result.success).toBe(true);
    expect(result.status).toBe("preview_ready");
    expect(result.pendingApproval).toBeUndefined();
  });
});

// ─── Tests: cancellation during build/repair ─────────────────────────

describe("Launch Flow: cancellation", () => {
  it("cancels during the agent loop and reports the reason", async () => {
    const controller = new AbortController();
    const runAgentLoop = vi.fn().mockImplementation(async () => {
      controller.abort("user cancelled");
      throw new Error("user cancelled");
    });

    const options = makeOptions({ signal: controller.signal, runAgentLoop });
    const result = await runLaunchFlow(options);

    expect(result.cancelled).toBe(true);
    expect(result.success).toBe(false);
    expect(result.status).toBe("cancelled");
  });

  it("cancels during runtime repair", async () => {
    const controller = new AbortController();
    const getPreviewStatus = vi.fn().mockImplementation(async () => {
      controller.abort("stopped by user");
      return { status: "failed", port: null, framework: null, command: null, startedAt: null, lastHealthCheck: null, error: "nope", errorCode: "preview_dev_server_failed", logs: [] };
    });

    const transport = createMockTransport({ getPreviewStatus });
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult());
    const options = makeOptions({ transport, signal: controller.signal, runAgentLoop, maxRuntimeRepairAttempts: 2 });

    const result = await runLaunchFlow(options);

    expect(result.cancelled).toBe(true);
    expect(result.status).toBe("cancelled");
  });
});

// ─── Tests: no false completion state ───────────────────────────────

describe("Launch Flow: no false completion", () => {
  it("does not claim success when build-fix fails", async () => {
    const buildFixResult: BuildFixLoopResult = {
      allPassed: false,
      results: [{ check: "build", passed: false, exitCode: 1, stdout: "", stderr: "Syntax error" }],
      repairAttempts: 3,
      finalState: "failed",
    };
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult({ buildFixResult }));
    const options = makeOptions({ runAgentLoop });
    const result = await runLaunchFlow(options);

    expect(result.success).toBe(false);
    expect(result.finalText).not.toContain("completed");
    expect(result.finalText).toContain("did not pass");
  });

  it("does not claim a deploy succeeded before it has run — ship mode pauses for approval", async () => {
    const options = makeOptions({ enableDeploy: true });
    const result = await runLaunchFlow(options);

    expect(result.success).toBe(false);
    expect(result.status).not.toBe("deployed");
    expect(result.productionUrl).toBeFalsy();
    expect(result.pendingApproval?.toolId).toBe("project.deploy");
  });
});

// ─── Tests: budget limits adequate for full build+preview+deploy ───

describe("Launch Flow: budget limits", () => {
  it("passes maxOutputChars and maxSteps large enough for a full build to the main agent loop", async () => {
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult());
    const options = makeOptions({ runAgentLoop });
    await runLaunchFlow(options);

    const config = runAgentLoop.mock.calls[0][2] as Record<string, unknown>;
    expect(config.maxOutputChars).toBe(200_000);
    expect(config.maxSteps).toBe(40);
    // Runtime budget must still be the real bound (allow 1ms timing slack
    // for the elapsed-time subtraction before the agent loop starts).
    // Budget is 30 minutes (was 10) — a real multi-file build needs the room.
    expect(config.maxRuntimeMs).toBeGreaterThanOrEqual(1_799_000);
    expect(config.maxRuntimeMs).toBeLessThanOrEqual(1_800_000);
  });

  it("passes maxOutputChars to the repair agent loop too", async () => {
    let agentCallCount = 0;
    const runAgentLoop = vi.fn().mockImplementation(async () => {
      agentCallCount++;
      return successAgentResult();
    });
    let statusCallCount = 0;
    const getPreviewStatus = vi.fn().mockImplementation(async () => {
      statusCallCount++;
      if (statusCallCount === 1) return { status: "failed", port: null, framework: null, command: null, startedAt: null, lastHealthCheck: null, error: "Cannot find module 'react'", errorCode: "preview_dev_server_failed", logs: [] };
      return { status: "ready", port: 4101, framework: "nextjs", command: "pnpm dev", startedAt: Date.now(), lastHealthCheck: Date.now(), error: null, errorCode: null, logs: [] };
    });
    const transport = createMockTransport({ getPreviewStatus });
    const options = makeOptions({ transport, runAgentLoop, maxRuntimeRepairAttempts: 2 });
    await runLaunchFlow(options);

    // Second call is the repair call
    expect(runAgentLoop.mock.calls.length).toBeGreaterThanOrEqual(2);
    const repairConfig = runAgentLoop.mock.calls[1][2] as Record<string, unknown>;
    expect(repairConfig.maxOutputChars).toBe(200_000);
    // Repair must not restart the global runtime budget (30 minutes)
    expect(repairConfig.maxRuntimeMs).toBeLessThanOrEqual(1_800_000);
  });
});

// ─── Tests: preservation of existing project work ───────────────────

describe("Launch Flow: preservation of existing project work", () => {
  it("creates a checkpoint before mutating the workspace", async () => {
    const runAgentLoop = vi.fn().mockImplementation(async (_message, _transport, _config, progress) => {
      progress?.emit({ type: "checkpoint", label: "pre-launch", gitSha: "abc" });
      return successAgentResult();
    });

    const transport = createMockTransport();
    const options = makeOptions({ transport, runAgentLoop });
    await runLaunchFlow(options);

    expect(transport.createCheckpointBeforeMutation).toHaveBeenCalled();
  });
});

// ─── Tests: quality-loop pass-through ───────────────────────────────

describe("Launch Flow: quality-loop pass-through", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toolRegistry.clear();
    registerInternalTools();
  });

  it("passes the qualityLoop opt-in to the main agent-loop phase", async () => {
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult());
    const qualityLoop = {
      enabled: true,
      runId: "run-ql",
      projectId: "proj-test",
      userId: "user-test",
      userRequest: "Build a site",
    };
    const options = makeOptions({ runAgentLoop, qualityLoop });
    await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalled();
    const mainConfig = runAgentLoop.mock.calls[0][2] as Record<string, unknown>;
    expect(mainConfig.qualityLoop).toEqual(qualityLoop);
  });

  it("leaves qualityLoop unset on the agent loop when not opted in", async () => {
    const runAgentLoop = vi.fn().mockResolvedValue(successAgentResult());
    const options = makeOptions({ runAgentLoop });
    await runLaunchFlow(options);

    const mainConfig = runAgentLoop.mock.calls[0][2] as Record<string, unknown>;
    expect(mainConfig.qualityLoop).toBeUndefined();
  });
});

describe("Launch Flow: artifact gate rejects the blank welcome screen", () => {
  function welcomeTransport(): WorkspaceTransport {
    return createMockTransport({
      listFiles: vi.fn().mockResolvedValue({
        entries: [{ name: "index.html", type: "file" }],
      }),
      readFile: vi.fn().mockResolvedValue({
        content:
          "<!-- LITT-WELCOME-SCREEN: blank-state of the LiTT builder. Not a project, not project content. -->\n<html><body>Welcome to LiTT</body></html>",
        size: 128,
      }),
    });
  }

  it("fails when the only entry file still carries the welcome-screen marker", async () => {
    const { verifyProjectArtifacts } = await import("@/lib/litt-intelligence/launch-flow");
    const check = await verifyProjectArtifacts(welcomeTransport());
    expect(check.ok).toBe(false);
    expect(check.error).toContain("blank starter screen");
  });

  it("passes when the entry file is a real project file", async () => {
    const { verifyProjectArtifacts } = await import("@/lib/litt-intelligence/launch-flow");
    const transport = createMockTransport({
      listFiles: vi.fn().mockResolvedValue({
        entries: [{ name: "index.html", type: "file" }],
      }),
      readFile: vi.fn().mockResolvedValue({
        content: "<html><body><h1>North Shore Outdoor Co.</h1></body></html>",
        size: 64,
      }),
    });
    const check = await verifyProjectArtifacts(transport);
    expect(check.ok).toBe(true);
  });

  it("passes when the entry file cannot be read (filename signal preserved)", async () => {
    const { verifyProjectArtifacts } = await import("@/lib/litt-intelligence/launch-flow");
    const transport = createMockTransport({
      listFiles: vi.fn().mockResolvedValue({
        entries: [{ name: "index.html", type: "file" }],
      }),
      readFile: vi.fn().mockRejectedValue(new Error("read failed")),
    });
    const check = await verifyProjectArtifacts(transport);
    expect(check.ok).toBe(true);
  });

  it("still fails when no entry file exists at all", async () => {
    const { verifyProjectArtifacts } = await import("@/lib/litt-intelligence/launch-flow");
    const check = await verifyProjectArtifacts(createMockTransport());
    expect(check.ok).toBe(false);
    expect(check.error).toContain("No runnable website entry file");
  });
});

describe("Launch Flow: artifact gate honors workspace-change evidence (#551)", () => {
  // The #551 acceptance failure: an approved edit to index.html (adding a
  // comment) legitimately leaves the LITT-WELCOME-SCREEN marker in place.
  // The resumed run's own workspace diff proves files changed — the marker
  // gate must not report "no real project files were created" for it.
  const MARKER_EDIT =
    "<!-- PR551-acceptance-edit-marker -->\n<!-- LITT-WELCOME-SCREEN: blank-state of the LiTT builder. Not a project, not project content. -->\n<html><body>Welcome to LiTT</body></html>";

  function markerEditTransport(): WorkspaceTransport {
    return createMockTransport({
      listFiles: vi.fn().mockResolvedValue({
        entries: [{ name: "index.html", type: "file" }],
      }),
      readFile: vi.fn().mockResolvedValue({ content: MARKER_EDIT, size: 256 }),
    });
  }

  it("passes a marker-bearing entry when workspace evidence shows the run changed files", async () => {
    const { verifyProjectArtifacts } = await import("@/lib/litt-intelligence/launch-flow");
    const check = await verifyProjectArtifacts(markerEditTransport(), {
      workspaceChange: { status: "changed", files: ["index.html"] },
    });
    expect(check.ok).toBe(true);
  });

  it("still fails the same workspace without evidence — launch stalls stay caught", async () => {
    const { verifyProjectArtifacts } = await import("@/lib/litt-intelligence/launch-flow");
    const check = await verifyProjectArtifacts(markerEditTransport());
    expect(check.ok).toBe(false);
    expect(check.error).toContain("blank starter screen");
  });

  it("still fails when evidence says the workspace is unchanged", async () => {
    const { verifyProjectArtifacts } = await import("@/lib/litt-intelligence/launch-flow");
    const check = await verifyProjectArtifacts(markerEditTransport(), {
      workspaceChange: { status: "unchanged", files: [] },
    });
    expect(check.ok).toBe(false);
    expect(check.error).toContain("blank starter screen");
  });

  it("still fails when evidence is unknown — an unverifiable workspace keeps the strict gate", async () => {
    const { verifyProjectArtifacts } = await import("@/lib/litt-intelligence/launch-flow");
    const check = await verifyProjectArtifacts(markerEditTransport(), {
      workspaceChange: { status: "unknown", files: [] },
    });
    expect(check.ok).toBe(false);
    expect(check.error).toContain("blank starter screen");
  });

  it("still fails when no entry file exists at all, even with changed evidence", async () => {
    const { verifyProjectArtifacts } = await import("@/lib/litt-intelligence/launch-flow");
    const check = await verifyProjectArtifacts(createMockTransport(), {
      workspaceChange: { status: "changed", files: ["other.txt"] },
    });
    expect(check.ok).toBe(false);
    expect(check.error).toContain("No runnable website entry file");
  });
});

describe("Launch Flow: artifact gate recognizes src-dir App Router repos (round 6)", () => {
  // The litlabs-website repo's own layout — the shape that failed the
  // production approved-write proof on 2026-11-15: a Next.js App Router
  // project under src/, whose root page lives inside a route group
  // (src/app/(marketing)/page.tsx serves "/"). Before the fix the entry
  // set held no src/app/page.* at all and exact-path matching could not
  // see through the route group, so the gate reported "No runnable
  // website entry file" for a workspace that plainly has one — and the
  // approvals route failed the whole resumed run over it, even for an
  // unrelated root .md write.
  function treeTransport(
    tree: Record<string, Array<{ name: string; type: string }>>,
    contents: Record<string, string> = {},
  ): WorkspaceTransport {
    return createMockTransport({
      listFiles: vi.fn().mockImplementation(async (path: string) => ({
        entries: tree[path] ?? [],
      })),
      readFile: vi.fn().mockImplementation(async (path: string) => {
        const content = contents[path];
        if (content === undefined) throw new Error(`no such file: ${path}`);
        return { content, size: content.length };
      }),
    });
  }

  const REPO_TREE: Record<string, Array<{ name: string; type: string }>> = {
    ".": [
      { name: "PROOF-2026-11-15.md", type: "file" },
      { name: "PRODUCTION_READY_CHECKLIST.md", type: "file" },
      { name: "package.json", type: "file" },
      { name: "src", type: "folder" },
    ],
    src: [
      { name: "app", type: "folder" },
      { name: "lib", type: "folder" },
    ],
    "src/app": [
      { name: "(marketing)", type: "folder" },
      { name: "layout.tsx", type: "file" },
    ],
    "src/app/(marketing)": [{ name: "page.tsx", type: "file" }],
    "src/lib": [{ name: "utils.ts", type: "file" }],
  };

  it("passes for a src/app project whose root page sits in a route group", async () => {
    const { verifyProjectArtifacts } = await import("@/lib/litt-intelligence/launch-flow");
    const transport = treeTransport(REPO_TREE, {
      "src/app/(marketing)/page.tsx": "export default function Home() { return <main>LiTT</main>; }",
    });
    const check = await verifyProjectArtifacts(transport);
    expect(check.ok).toBe(true);
    expect(check.files).toContain("PROOF-2026-11-15.md");
  });

  it("passes for a plain src/app/page.tsx project (no route group)", async () => {
    const { verifyProjectArtifacts } = await import("@/lib/litt-intelligence/launch-flow");
    const transport = treeTransport(
      {
        ".": [{ name: "src", type: "folder" }],
        src: [{ name: "app", type: "folder" }],
        "src/app": [{ name: "page.tsx", type: "file" }],
      },
      { "src/app/page.tsx": "export default function Home() { return null; }" },
    );
    const check = await verifyProjectArtifacts(transport);
    expect(check.ok).toBe(true);
  });

  it("still fails when the only grouped page is a subroute, not the root page", async () => {
    const { verifyProjectArtifacts } = await import("@/lib/litt-intelligence/launch-flow");
    const transport = treeTransport(
      {
        ".": [
          { name: "notes.md", type: "file" },
          { name: "src", type: "folder" },
        ],
        src: [{ name: "app", type: "folder" }],
        "src/app": [{ name: "(app)", type: "folder" }],
        "src/app/(app)": [{ name: "about", type: "folder" }],
        "src/app/(app)/about": [{ name: "page.tsx", type: "file" }],
      },
      { "src/app/(app)/about/page.tsx": "export default function About() { return null; }" },
    );
    const check = await verifyProjectArtifacts(transport);
    expect(check.ok).toBe(false);
    expect(check.error).toContain("No runnable website entry file");
  });

  it("isRunnableEntryPath: grouped root pages match, subroutes and nested index files do not", async () => {
    const { isRunnableEntryPath } = await import("@/lib/litt-intelligence/launch-flow");
    expect(isRunnableEntryPath("src/app/(marketing)/page.tsx")).toBe(true);
    expect(isRunnableEntryPath("app/(shop)/page.tsx")).toBe(true);
    expect(isRunnableEntryPath("src/app/page.tsx")).toBe(true);
    expect(isRunnableEntryPath("src/app/(app)/about/page.tsx")).toBe(false);
    expect(isRunnableEntryPath("assets/index.html")).toBe(false);
    expect(isRunnableEntryPath("PROOF-2026-11-15.md")).toBe(false);
  });
});

// ─── Tests: honest loop failure propagation ─────────────────────────

describe("Launch Flow: honest loop failure", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toolRegistry.clear();
    registerInternalTools();
  });

  it("reports the run as failed — never completed — when the loop fails honestly", async () => {
    const runAgentLoop = vi.fn().mockResolvedValue(
      successAgentResult({
        failedHonestly:
          "I couldn't apply the requested file change: I asked for approval in words " +
          "instead of emitting the file tool call, so no approval card was created " +
          "and no files were changed. Nothing was modified — please try again.",
        toolCalls: [],
      }),
    );
    const options = makeOptions({ requiresExecution: true, runAgentLoop });

    const result = await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.finalText).toContain("no approval card was created");
    expect(result.error).toBe("HONEST_LOOP_FAILURE");
    expect(result.agentLoopResult?.failedHonestly).toBeDefined();
  });
});

describe("Launch Flow: artifact gate mutation-aware marker skip (#551b2)", () => {
  // #551 acceptance re-run #3: an approved additive edit to index.html
  // legitimately keeps the LITT-WELCOME-SCREEN marker. The resumed run's
  // own tool-call log (a successful file mutation) is passed as defense
  // in depth for when the workspace diff could not run ("unknown").
  const MARKER_EDIT =
    "<!-- PR551-acceptance-edit-marker -->\n<!-- LITT-WELCOME-SCREEN: blank-state of the LiTT builder. Not a project, not project content. -->\n<html><body>Welcome to LiTT</body></html>";

  function markerEditTransport(): WorkspaceTransport {
    return createMockTransport({
      listFiles: vi.fn().mockResolvedValue({
        entries: [{ name: "index.html", type: "file" }],
      }),
      readFile: vi.fn().mockResolvedValue({ content: MARKER_EDIT, size: 256 }),
    });
  }

  it("passes a marker-bearing entry when the run's tool log shows a successful ENTRY mutation and the diff is unknown", async () => {
    const { verifyProjectArtifacts } = await import("@/lib/litt-intelligence/launch-flow");
    const check = await verifyProjectArtifacts(markerEditTransport(), {
      workspaceChange: { status: "unknown", files: [] },
      hadSuccessfulMutation: true,
      entryFileMutated: true,
    });
    expect(check.ok).toBe(true);
  });

  it("passes a marker-bearing entry when the run's tool log shows a successful ENTRY mutation and no evidence exists", async () => {
    const { verifyProjectArtifacts } = await import("@/lib/litt-intelligence/launch-flow");
    const check = await verifyProjectArtifacts(markerEditTransport(), {
      hadSuccessfulMutation: true,
      entryFileMutated: true,
    });
    expect(check.ok).toBe(true);
  });

  it("fails a marker-bearing entry when mutations touched only non-entry files — asset inserts must not waive the starter check", async () => {
    // Regression (staging project c3de8415): image.generate auto-saved a
    // JPEG into assets/ and the run reported mutation success — the
    // workspace still showed only the blank starter, and the old blanket
    // hadSuccessfulMutation skip let it pass as "built".
    const { verifyProjectArtifacts } = await import("@/lib/litt-intelligence/launch-flow");
    const check = await verifyProjectArtifacts(markerEditTransport(), {
      workspaceChange: { status: "changed", files: ["assets/images/generated.jpeg"] },
      hadSuccessfulMutation: true,
      entryFileMutated: false,
    });
    expect(check.ok).toBe(false);
    expect(check.error).toContain("blank starter screen");
  });

  it("still fails when the diff affirmatively proves the workspace untouched — a lying tool must not pass", async () => {
    const { verifyProjectArtifacts } = await import("@/lib/litt-intelligence/launch-flow");
    const check = await verifyProjectArtifacts(markerEditTransport(), {
      workspaceChange: { status: "unchanged", files: [] },
      hadSuccessfulMutation: true,
    });
    expect(check.ok).toBe(false);
    expect(check.error).toContain("blank starter screen");
  });

  it("still fails without a successful mutation — launch stalls stay caught", async () => {
    const { verifyProjectArtifacts } = await import("@/lib/litt-intelligence/launch-flow");
    const check = await verifyProjectArtifacts(markerEditTransport(), {
      workspaceChange: { status: "unknown", files: [] },
      hadSuccessfulMutation: false,
    });
    expect(check.ok).toBe(false);
    expect(check.error).toContain("blank starter screen");
  });

  it("threads hadSuccessfulMutation through ensureProjectPreviewReady", async () => {
    const { ensureProjectPreviewReady } = await import("@/lib/litt-intelligence/launch-flow");
    const transport = createMockTransport({
      listFiles: vi.fn().mockResolvedValue({
        entries: [{ name: "index.html", type: "file" }],
      }),
      readFile: vi.fn().mockResolvedValue({ content: MARKER_EDIT, size: 256 }),
      startPreview: vi.fn().mockResolvedValue({ status: "ready" }),
      getPreviewStatus: vi.fn().mockResolvedValue({ status: "ready" }),
    });
    const result = await ensureProjectPreviewReady(
      transport as any,
      { workspaceChange: { status: "unknown", files: [] }, hadSuccessfulMutation: true, entryFileMutated: true },
      undefined,
      undefined,
    );
    expect(result.ok).toBe(true);
  });
});

// ─── Tests: entitled paid fallback through the REAL runLaunchFlow path ───

/**
 * P0 regression: the V1 streamText lane routes through defaultChain and never
 * calls planBasicRoutes, so PR #610's V2 wiring never fired there — an
 * entitled user whose pinned provider was filtered out (GEMINI_DISABLED) got
 * an empty provider chain and failed with zero attempts.
 *
 * These tests exercise the REAL runLaunchFlow (no injected runAgentLoop):
 * runLaunchFlow → runAgentLoopV2 → callLLMWithTools → planBasicRoutes.
 * Only the network boundary (fetch) is mocked. First OpenAI call returns a
 * native tool call to files.write; the second returns final text so the loop
 * terminates. files.write runs in executionMode "auto" so the
 * auto-approve-safe mutation policy executes it without an approval pause.
 */
describe("Launch Flow: entitled paid fallback (real runLaunchFlow path)", () => {
  const OPENAI_HOST = "api.openai.com";

  function openAiToolCallResponse() {
    return new Response(
      JSON.stringify({
        id: "chatcmpl-test-1",
        object: "chat.completion",
        created: 1,
        model: "gpt-4o",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: {
                    // Wire naming per buildToolIdReverseMap: files.write → files_write
                    name: "files_write",
                    arguments: JSON.stringify({
                      projectId: "proj-test",
                      path: "hello.txt",
                      content: "hello world",
                    }),
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }

  function openAiFinalResponse() {
    return new Response(
      JSON.stringify({
        id: "chatcmpl-test-2",
        object: "chat.completion",
        created: 2,
        model: "gpt-4o",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "Done — hello.txt is written." },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 60, completion_tokens: 8, total_tokens: 68 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }

  function stubFetchForPaidFallback() {
    let openAiCalls = 0;
    const fetchMock = vi.fn(async (url: unknown, _init?: RequestInit) => {
      const u = String(url);
      if (!u.includes(OPENAI_HOST)) {
        // Every free provider is down for this test.
        return new Response("upstream error", { status: 500 });
      }
      openAiCalls++;
      return openAiCalls === 1 ? openAiToolCallResponse() : openAiFinalResponse();
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  function makeRealLoopOptions(overrides: Partial<LaunchFlowOptions> = {}) {
    const transport = createMockTransport();
    const options: LaunchFlowOptions = {
      userMessage: "Write hello.txt",
      projectId: "proj-test",
      userId: "user-test",
      transport,
      systemPrompt: "",
      enableBuildFix: false,
      enableDeploy: false,
      // files.write is auto-approve-safe in AUTO mode — in "act" the loop
      // would pause for approval and the tool would never execute.
      executionMode: "auto",
      buildPreviewUrl: () => "https://preview.litlabs.net/preview/ws-test",
      allowLittPaidProviders: true,
      ...overrides,
    };
    return { options, transport };
  }

  beforeEach(() => {
    toolRegistry.clear();
    registerInternalTools();
    _resetProviderHealthForTests();
    vi.stubEnv("GEMINI_DISABLED", "true");
    vi.stubEnv("OPENAI_API_KEY", "test-openai-key");
    vi.stubEnv("GROQ_API_KEY", "");
    vi.stubEnv("OPENROUTER_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GOOGLE_API_KEY", "");
    vi.stubEnv("MISTRAL_API_KEY", "");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
    // Keep the plan deterministic: only the managed OpenAI route survives.
    vi.stubEnv("LITT_DISABLE_OLLAMA", "true");
    vi.stubEnv("OPENAI_MODEL", "gpt-4o");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("reaches the paid fallback through the genuine path and executes the tool call", async () => {
    const fetchMock = stubFetchForPaidFallback();
    const { options, transport } = makeRealLoopOptions();

    const result = await runLaunchFlow(options);

    // (1) Paid fallback attempted through the genuine orchestration path
    // (runLaunchFlow → runAgentLoopV2 → callLLMWithTools → planBasicRoutes),
    // not a direct router call.
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes(OPENAI_HOST))).toBe(true);
    // (2) The OpenAI-returned tool call really executed against the transport.
    expect(transport.writeFile).toHaveBeenCalled();
    expect(transport.writeFile).toHaveBeenCalledWith("hello.txt", "hello world");
    expect(result.status).toBe("preview_ready");
  });

  it("unentitled → no paid route attempted; run reports model failure (negative control)", async () => {
    const fetchMock = stubFetchForPaidFallback();
    const { options, transport } = makeRealLoopOptions({ allowLittPaidProviders: false });

    const result = await runLaunchFlow(options);

    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes(OPENAI_HOST))).toBe(false);
    expect(transport.writeFile).not.toHaveBeenCalled();
    expect(result.status).toBe("failed");
    expect(result.error).toBeTruthy();
  });
});

// ─── Tests: read-only inspection runs (ART-20261111-041) ────────
//
// Live defect: a kernel-classified inspection turn ("List the files…")
// executed correctly in the tool lane, but this flow then treated the
// absence of file WRITES as a failed build: it re-prompted the model
// to write files and ended with TOOL_EXECUTION_UNAVAILABLE, discarding
// the composed answer. A read-only run is complete when the tool lane
// answers — no reprompt, no artifact/preview phases, and the agent's
// text is the result. Mutation runs keep every existing guard.

describe("Launch Flow: read-only inspection runs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toolRegistry.clear();
    registerInternalTools();
  });

  const LISTING_TEXT = "The project contains the following files: 1. index.html 2. litt-probe.txt";

  function inspectionAgentResult(overrides: Partial<AgentLoopResult> = {}): AgentLoopResult {
    return successAgentResult({
      finalText: LISTING_TEXT,
      stepsUsed: 2,
      toolCalls: [{ toolId: "files.list", success: true, summary: "listed 2 files", mutating: false }],
      buildFixResult: undefined,
      ...overrides,
    });
  }

  it("completes a read-only run in one pass and delivers the agent's answer verbatim", async () => {
    const transport = createMockTransport();
    const runAgentLoop = vi.fn().mockResolvedValue(inspectionAgentResult());
    const options = makeOptions({
      userMessage: "List the files in the project I'm currently viewing. Just list them, don't change anything.",
      transport,
      runAgentLoop,
      requiresExecution: true,
      readOnly: true,
    });

    const result = await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    expect(runAgentLoop.mock.calls[0][2]).toMatchObject({ requireToolCallOnFirstStep: true });
    expect(runAgentLoop.mock.calls[0][2].buildCapabilityGuard).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.status).toBe("completed");
    expect(result.finalText).toBe(LISTING_TEXT);
    // No build machinery: no artifact/preview phase was entered.
    expect(transport.startPreview).not.toHaveBeenCalled();
  });

  it("delivers the answer even when the run's quality verdict fails — never the discarded-answer failure text", async () => {
    const gatedText = `${LISTING_TEXT}\n\nQuality check — cannot declare success (task scope: standard)`;
    const runAgentLoop = vi.fn().mockResolvedValue(inspectionAgentResult({
      finalText: gatedText,
      qualityLoop: {
        verdict: { ok: false, missing: ["build", "test"], reason: "Cannot declare success (task scope: standard)" },
        stages: [],
        designPasses: 0,
      },
    }));
    const options = makeOptions({
      userMessage: "List the files in the project I'm currently viewing.",
      runAgentLoop,
      requiresExecution: true,
      readOnly: true,
    });

    const result = await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.finalText).toBe(gatedText);
    expect(result.finalText).not.toContain("no available model produced a file-writing tool call");
  });

  it("does not claim success when the read produced no successful tool call", async () => {
    const runAgentLoop = vi.fn().mockResolvedValue(inspectionAgentResult({
      finalText: "I couldn't list the files: the workspace read failed.",
      toolCalls: [{ toolId: "files.list", success: false, summary: "read failed", mutating: false }],
    }));
    const options = makeOptions({
      userMessage: "List the files in the project I'm currently viewing.",
      runAgentLoop,
      requiresExecution: true,
      readOnly: true,
    });

    const result = await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.finalText).toContain("couldn't list the files");
  });

  it("CONTROL: the identical agent result WITHOUT readOnly still hits the zero-mutation reprompt and its failure text", async () => {
    const runAgentLoop = vi.fn().mockResolvedValue(inspectionAgentResult());
    const options = makeOptions({
      userMessage: "List the files in the project I'm currently viewing.",
      runAgentLoop,
      requiresExecution: true,
    });

    const result = await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(false);
    expect(result.finalText).toContain("no available model produced a file-writing tool call");
  });
});

// ─── Tests: exec-only runs (Step 6 proof, 2026-11-14) ───────────
//
// Live defect: a kernel-classified command execution ("run
// pwd && ls") was treated as a build — the guard armed, and the run
// ended with "The build produced no successful file-writing
// operation" while the command's output never reached the chat. An
// exec-only run is complete when the command runs: no build guard,
// no zero-mutation reprompt, no artifact/preview phases, and the
// agent's text (which carries the output) is the result. Build runs
// keep every existing guard.

describe("Launch Flow: exec-only runs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toolRegistry.clear();
    registerInternalTools();
  });

  const EXEC_TEXT = "/workspace\nindex.html\npackage.json\nproof-marker.txt";

  function execAgentResult(overrides: Partial<AgentLoopResult> = {}): AgentLoopResult {
    return successAgentResult({
      finalText: EXEC_TEXT,
      stepsUsed: 2,
      toolCalls: [{ toolId: "terminal.execute", success: true, summary: "pwd && ls", mutating: true }],
      buildFixResult: undefined,
      ...overrides,
    });
  }

  it("completes an exec-only run in one pass and delivers the command output verbatim", async () => {
    const transport = createMockTransport();
    const runAgentLoop = vi.fn().mockResolvedValue(execAgentResult());
    const options = makeOptions({
      userMessage: "Run pwd && ls in the sandbox",
      transport,
      runAgentLoop,
      requiresExecution: true,
      execOnly: true,
    });

    const result = await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    expect(runAgentLoop.mock.calls[0][2].buildCapabilityGuard).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.status).toBe("completed");
    expect(result.finalText).toBe(EXEC_TEXT);
    // No build machinery: no artifact/preview phase was entered.
    expect(transport.startPreview).not.toHaveBeenCalled();
  });

  it("does not claim success when the command produced no successful tool call", async () => {
    const runAgentLoop = vi.fn().mockResolvedValue(execAgentResult({
      finalText: "The command failed: the sandbox was unreachable.",
      toolCalls: [{ toolId: "terminal.execute", success: false, summary: "exec failed", mutating: true }],
    }));
    const options = makeOptions({
      userMessage: "Run pwd && ls in the sandbox",
      runAgentLoop,
      requiresExecution: true,
      execOnly: true,
    });

    const result = await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.error).toBe("EXEC_NOT_COMPLETED");
    expect(result.finalText).toContain("The command failed");
  });

  it("CONTROL: the identical agent result WITHOUT execOnly arms the build guard", async () => {
    const transport = createMockTransport();
    const runAgentLoop = vi.fn().mockResolvedValue(execAgentResult());
    const options = makeOptions({
      userMessage: "Run pwd && ls in the sandbox",
      transport,
      runAgentLoop,
      requiresExecution: true,
    });

    await runLaunchFlow(options);

    expect(runAgentLoop.mock.calls[0][2].buildCapabilityGuard).toEqual({ maxStepsWithoutFileWrite: 3 });
  });
});

// ─── Tests: media-generation runs (lion proof, 2026-11-16) ──────
//
// Live defect: a kernel-classified media ask ("Need a picture of a
// lion") generated successfully, but the launch flow treated the run
// as a build — the artifact/preview phases demanded a website entry
// file and the run failed with "No runnable website entry file was
// created in the project workspace", replacing the image result. A
// media-only run is complete when the generation delivers: no build
// guard, no zero-mutation reprompt, no artifact/preview phases, and
// the agent's text (which carries the image markdown) is the result.

describe("Launch Flow: media-generation runs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toolRegistry.clear();
    registerInternalTools();
  });

  const LION_TEXT = "Here is your lion: ![Need a picture of a lion](https://img.test/lion.png)";

  function mediaAgentResult(overrides: Partial<AgentLoopResult> = {}): AgentLoopResult {
    return successAgentResult({
      finalText: LION_TEXT,
      stepsUsed: 2,
      toolCalls: [{ toolId: "image.generate", success: true, summary: "Image generated and saved to project", mutating: true }],
      buildFixResult: undefined,
      ...overrides,
    });
  }

  it("completes a media-only run in one pass and delivers the generation result verbatim", async () => {
    const transport = createMockTransport();
    const runAgentLoop = vi.fn().mockResolvedValue(mediaAgentResult());
    const options = makeOptions({
      userMessage: "Need a picture of a lion",
      transport,
      runAgentLoop,
      requiresExecution: true,
      mediaOnly: true,
    });

    const result = await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    expect(runAgentLoop.mock.calls[0][2].buildCapabilityGuard).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.status).toBe("completed");
    expect(result.finalText).toBe(LION_TEXT);
    // No build machinery: no artifact/preview phase was entered.
    expect(transport.startPreview).not.toHaveBeenCalled();
  });

  it("does not claim success when the generation produced no successful tool call", async () => {
    const runAgentLoop = vi.fn().mockResolvedValue(mediaAgentResult({
      finalText: "The image provider failed.",
      toolCalls: [{ toolId: "image.generate", success: false, summary: "provider failed", mutating: true }],
    }));
    const options = makeOptions({
      userMessage: "Need a picture of a lion",
      runAgentLoop,
      requiresExecution: true,
      mediaOnly: true,
    });

    const result = await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.error).toBe("MEDIA_NOT_COMPLETED");
    expect(result.finalText).toContain("The image provider failed");
  });
});

// ─── Tests: user image attachments pass-through ──────────────────
//
// A photo-only studio send reaches the launch flow with an empty
// userMessage and the turn's image URLs on options.images. The flow
// must hand them to the agent loop as config.userImages — that config
// field is the only channel by which the model ever sees the images.

describe("Launch Flow: user image attachments pass-through", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toolRegistry.clear();
    registerInternalTools();
  });

  function visionAgentResult(overrides: Partial<AgentLoopResult> = {}): AgentLoopResult {
    return successAgentResult({
      finalText: "The photo shows a red barn.",
      stepsUsed: 1,
      toolCalls: [{ toolId: "files.list", success: true, summary: "listed 1 file", mutating: false }],
      buildFixResult: undefined,
      ...overrides,
    });
  }

  it("forwards options.images to the agent loop as config.userImages", async () => {
    const transport = createMockTransport();
    const runAgentLoop = vi.fn().mockResolvedValue(visionAgentResult());
    const options = makeOptions({
      userMessage: "",
      transport,
      runAgentLoop,
      requiresExecution: true,
      readOnly: true,
      images: ["https://example.com/photo.png"],
    });

    const result = await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    expect(runAgentLoop.mock.calls[0][2].userImages).toEqual(["https://example.com/photo.png"]);
    expect(result.success).toBe(true);
    expect(result.status).toBe("completed");
    expect(result.finalText).toBe("The photo shows a red barn.");
  });

  it("leaves config.userImages undefined when the turn has no images", async () => {
    const transport = createMockTransport();
    const runAgentLoop = vi.fn().mockResolvedValue(visionAgentResult());
    const options = makeOptions({
      userMessage: "List the files in the project I'm currently viewing.",
      transport,
      runAgentLoop,
      requiresExecution: true,
      readOnly: true,
    });

    const result = await runLaunchFlow(options);

    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    expect(runAgentLoop.mock.calls[0][2].userImages).toBeUndefined();
    expect(result.success).toBe(true);
  });
});
