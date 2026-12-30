// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { WorkspaceTransport } from "./workspace-transport";

/**
 * Regression test for the ACT-mode approval-resume execution gap (P0).
 *
 * Production defect (2026-09-16): a build run pauses at an approval gate
 * ("Mutation requires approval in ACT mode" — files.mkdir), the user clicks
 * Approve, the gate resolves — and the run goes Idle WITHOUT executing the
 * approved mutation. No files are created; a later "continue" starts a new
 * run that re-plans and hits the same gate again (infinite loop).
 *
 * These tests verify the core resume contract of resumeAgentLoopV2:
 *   - approved → the frozen tool executes EXACTLY once with the frozen
 *     inputs, the result is injected into the conversation, and the loop
 *     continues (no new approval gate for the same call)
 *   - rejected → the tool does NOT execute; a rejection result is injected
 */

vi.mock("./llm-tool-calling", async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  callLLMWithTools: vi.fn(),
}));
vi.mock("@/lib/action-runtime/tool-runtime", async (original) => ({
  ...(await original() as Record<string, unknown>),
  recordActionToolStarted: vi.fn(async () => ({})),
  recordActionToolCompleted: vi.fn(async () => ({})),
  recordActionToolFailed: vi.fn(async () => ({})),
  markActionToolRunPersistenceDegraded: vi.fn(async () => undefined),
}));

import { resumeAgentLoopV2, type ResumeInput } from "./agent-loop-v2";
import { buildAssistantToolCallMessage, type LLMMessage } from "./llm-tool-calling";
import { callLLMWithTools } from "./llm-tool-calling";

const MKDIR_PATH = "src/app/(marketing)/roofing";

function makeTransport() {
  const mkdirCalls: string[] = [];
  const transport = {
    workspaceId: "ws-test",
    userId: "u-test",
    workspaceRoot: "/tmp/test",
    projectId: "p-test",
    mkdir: vi.fn(async (path: string) => {
      mkdirCalls.push(path);
      return { created: true };
    }),
    createCheckpointBeforeMutation: vi.fn(async () => null),
  } as unknown as WorkspaceTransport;
  return { transport, mkdirCalls };
}

/** Faithful paused state: assistant emitted files.mkdir, run paused before execution. */
function makePausedInput(overrides?: Partial<ResumeInput>): ResumeInput {
  const assistantMsg: LLMMessage = buildAssistantToolCallMessage(
    [{ toolId: "files.mkdir", toolCallId: "tc-mkdir-1", inputs: { path: MKDIR_PATH } }],
    "Creating the roofing directory.",
    undefined,
  );
  const pausedMessages: LLMMessage[] = [
    { role: "user", content: "Build a roofing site" },
    assistantMsg,
  ];
  return {
    pausedMessages,
    toolId: "files.mkdir",
    toolCallId: "tc-mkdir-1",
    inputs: { path: MKDIR_PATH },
    decision: "approved",
    config: {
      systemPrompt: "You are LiTT.",
      executionMode: "act",
      enableBuildFix: false,
    },
    stepsUsedBeforePause: 2,
    hadInterveningMutation: false,
    ...overrides,
  };
}

describe("resumeAgentLoopV2 — approved mutation executes", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
    // The continuation turn ends the run without further tool calls.
    vi.mocked(callLLMWithTools).mockResolvedValue({
      text: "Directory created. Continuing with the site files.",
      toolCalls: [],
      finishReason: "stop",
      model: "test-model",
    });
  });

  it("does not enter shell-based build checks after a static approval", async () => {
    const { transport, mkdirCalls } = makeTransport();
    transport.discoverPackageInfo = vi.fn(async () => { throw new Error("Gate 1: exec forbidden"); });
    const result = await resumeAgentLoopV2(makePausedInput({
      config: { systemPrompt: "You are LiTT.", executionMode: "act", enableBuildFix: true, isStaticWorkspace: true },
    }), transport);
    expect(mkdirCalls).toEqual([MKDIR_PATH]);
    expect(transport.discoverPackageInfo).not.toHaveBeenCalled();
    expect(result.buildFixResult).toBeUndefined();
    expect(result.cancelled).toBe(false);
  });
  it("does not execute a legacy preview.start approval in a static workspace", async () => {
    const { transport } = makeTransport();
    transport.startPreview = vi.fn(async () => { throw new Error("HOST_EXECUTION_DISABLED"); });
    const result = await resumeAgentLoopV2(makePausedInput({ toolId: "preview.start", inputs: {},
      config: { systemPrompt: "You are LiTT", userId: "u-test", executionMode: "act", enableBuildFix: false, isStaticWorkspace: true },
    }), transport);
    expect(transport.startPreview).not.toHaveBeenCalled();
    expect(result.toolCalls[0].success).toBe(false);
  });
  it("credits an approved code.writeFile delegate as a real file write", async () => {
    const { transport } = makeTransport();
    // A complete saved page: build-output verification re-reads
    // index.html and requires a real <html> document, not a fragment.
    const page =
      "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">" +
      "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
      "<title>Built</title>" +
      "<style>body{font-family:system-ui,sans-serif;background:#ffffff;color:#111111;margin:2rem}</style></head>" +
      "<body><main><h1>Built</h1><p>This page is complete, styled, and ready to preview.</p></main></body></html>";
    transport.writeFile = vi.fn(async () => ({ saved: true }));
    transport.readFile = vi.fn(async () => ({ content: page, size: page.length }));
    transport.gitStatus = vi.fn(async () => ({
      branch: "main", ahead: 0, behind: 0, staged: [], modified: [{ path: "index.html", status: "M" }], untracked: [], clean: false,
    }));
    const result = await resumeAgentLoopV2(makePausedInput({ toolId: "code.writeFile", inputs: { path: "index.html", content: page },
      existingCheckpoint: { checkpointId: "cp-1", label: "Before approved write", gitSha: "a".repeat(40) },
      config: { systemPrompt: "Build the site", userId: "u-test", executionMode: "act", isStaticWorkspace: true, enableBuildFix: false, buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 },
        actionContext: { actionRunId: "run-test", userId: "u-test", projectId: "p-test" },
        qualityLoop: { enabled: true, runId: "quality-test", projectId: "p-test", userId: "u-test", userRequest: "Build a Hello Gate 3 webpage with HTML, CSS, and JavaScript" },
      },
    }), transport);
    expect(result.finalMessages?.filter((message) => message.role === "tool").map((message) => message.content).join("\n")).not.toContain("Error:");
    expect(transport.writeFile).toHaveBeenCalledWith("index.html", page);
    expect(result.failedHonestly).toBeUndefined();
    expect(result.qualityLoopState?.state.stages.test.evidence.some((evidence) => evidence.detail?.via === "static-readback")).toBe(true);
  });

  it("fails a resumed BUILD when an approved write leaves the workspace unchanged", async () => {
    const { transport } = makeTransport();
    transport.writeFile = vi.fn(async () => ({ saved: true }));
    transport.readFile = vi.fn(async () => ({ content: "<h1>Old</h1>", size: 12 }));
    transport.gitStatus = vi.fn(async () => ({
      branch: "main", ahead: 0, behind: 0, staged: [], modified: [], untracked: [], clean: true,
    }));
    const result = await resumeAgentLoopV2(makePausedInput({
      toolId: "code.writeFile",
      inputs: { path: "index.html", content: "<h1>Built</h1>", allowOverwrite: true },
      existingCheckpoint: { checkpointId: "cp-1", label: "Before approved write", gitSha: "a".repeat(40) },
      config: { systemPrompt: "Build the site", userId: "u-test", executionMode: "act", isStaticWorkspace: true,
        enableBuildFix: false, buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 },
        actionContext: { actionRunId: "run-test", userId: "u-test", projectId: "p-test" } },
    }), transport);

    expect(transport.writeFile).toHaveBeenCalledTimes(1);
    expect(result.workspaceChange?.status).toBe("unchanged");
    expect(result.failedHonestly).toContain("no files were changed");
    expect(result.finalText).toBe(result.failedHonestly);
    expect(result.runObservability?.outcome).toBe("failed");
  });

  it("executes the approved files.mkdir exactly once with the frozen inputs", async () => {
    const { transport, mkdirCalls } = makeTransport();

    const result = await resumeAgentLoopV2(makePausedInput(), transport);

    expect(mkdirCalls).toEqual([MKDIR_PATH]);
    const mkdirLog = result.toolCalls.filter((c) => c.toolId === "files.mkdir");
    expect(mkdirLog).toHaveLength(1);
    expect(mkdirLog[0].success).toBe(true);
    expect(mkdirLog[0].mutating).toBe(true);
    expect(result.cancelled).toBe(false);
    expect(result.pendingApproval).toBeUndefined();
  });

  it("does NOT execute the tool when the decision is rejected", async () => {
    const { transport, mkdirCalls } = makeTransport();

    const result = await resumeAgentLoopV2(
      makePausedInput({ decision: "rejected", rejectionReason: "not now" }),
      transport,
    );

    expect(mkdirCalls).toEqual([]);
    expect(result.toolCalls.some((c) => c.toolId === "files.mkdir" && c.success)).toBe(false);
  });

  it("injects the approved tool result into the resumed conversation", async () => {
    const { transport } = makeTransport();

    await resumeAgentLoopV2(makePausedInput(), transport);

    const [, messages] = vi.mocked(callLLMWithTools).mock.calls[0];
    const toolMsg = (messages as LLMMessage[]).find((m) => m.role === "tool");
    expect(toolMsg).toBeDefined();
    expect(toolMsg?.tool_call_id).toBe("tc-mkdir-1");
    expect(toolMsg?.content).toContain(MKDIR_PATH);
  });

  it("pauses a nested approval gate in AUTO mode instead of dead-ending", async () => {
    // Production 2026-09-18: an AUTO run resumed after an approved
    // image.generate tried to save the asset via project.insert_asset —
    // a gated mutation outside the AUTO safe set. The resumed loop fed
    // the model an "approval required" tool error instead of pausing, so
    // the run completed with text asking for an approval that had no
    // button — a dead end the user could never answer.
    const { transport } = makeTransport();
    vi.mocked(callLLMWithTools).mockResolvedValue({
      text: "Saving the image into the project.",
      toolCalls: [
        {
          toolId: "project.insert_asset",
          toolCallId: "tc-insert-1",
          inputs: { projectId: "p-test", url: "https://example.com/a.png" },
        },
      ],
      finishReason: "tool_calls",
      model: "test-model",
    });

    const result = await resumeAgentLoopV2(
      makePausedInput({
        config: {
          systemPrompt: "You are LiTT.",
          executionMode: "auto",
          enableBuildFix: false,
        },
      }),
      transport,
    );

    expect(result.pendingApproval).toBeDefined();
    expect(result.pendingApproval?.toolId).toBe("project.insert_asset");
    expect(result.pendingApproval?.toolCallId).toBe("tc-insert-1");
    expect(result.pendingApproval?.inputs).toEqual({ projectId: "p-test", url: "https://example.com/a.png" });
    expect(result.cancelled).toBe(false);
    expect(result.finalText).toContain("project.insert_asset");
  });

  it("records a handler-level failure ({success:false}) as a failed call, not a mutation", async () => {
    // The workspace transport is unreachable: the handler catches the
    // throw and returns { success: false, error } as a normal value.
    // Production 2026-09-16: this was recorded as success:true, the run
    // completed "successfully" with nothing created, and the user saw Idle.
    const mkdirCalls: string[] = [];
    const runCheck = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    const transport = {
      workspaceId: "ws-test",
      userId: "u-test",
      workspaceRoot: "/tmp/test",
      projectId: "p-test",
      mkdir: vi.fn(async (path: string) => {
        mkdirCalls.push(path);
        throw new Error("mkdir failed (ECONNREFUSED): terminal server unreachable");
      }),
      createCheckpointBeforeMutation: vi.fn(async () => null),
      discoverPackageInfo: vi.fn(async () => ({ packageManager: "npm" })),
      runCheck,
    } as unknown as WorkspaceTransport;

    const result = await resumeAgentLoopV2(
      makePausedInput({
        config: {
          systemPrompt: "You are LiTT.",
          executionMode: "act",
          enableBuildFix: true,
        },
      }),
      transport,
    );

    expect(mkdirCalls).toEqual([MKDIR_PATH]);
    const mkdirLog = result.toolCalls.filter((c) => c.toolId === "files.mkdir");
    expect(mkdirLog).toHaveLength(1);
    expect(mkdirLog[0].success).toBe(false);
    // The failed call must be visible to the model as an error…
    const [, messages] = vi.mocked(callLLMWithTools).mock.calls[0];
    const toolMsg = (messages as LLMMessage[]).find((m) => m.role === "tool");
    expect(toolMsg?.content).toMatch(/^Error:/);
    expect(toolMsg?.content).toContain("unreachable");
    // …and must not count as an intervening mutation (no build-fix run
    // triggered by a mutation that never happened).
    expect(runCheck).not.toHaveBeenCalled();
  });
});

describe("resumeAgentLoopV2 — mid-build stall recovery", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("nudges instead of silently finishing when the resumed turn announces work but emits no tool calls", async () => {
    // Production 2026-09-23: after the last file-write approval the
    // resumed model said "The Contact form component has been created...
    // Now, I'll create the Footer component" with zero tool calls. The
    // loop accepted that as the final answer and the run went Idle with
    // half the build done.
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "The Contact form component has been created with validation. Now, I'll create the Footer component.",
        toolCalls: [],
        finishReason: "stop",
        model: "test-model",
      })
      .mockResolvedValueOnce({
        text: "Footer created. Done.",
        toolCalls: [],
        finishReason: "stop",
        model: "test-model",
      });

    const { transport } = makeTransport();
    const result = await resumeAgentLoopV2(makePausedInput(), transport);

    expect(vi.mocked(callLLMWithTools).mock.calls.length).toBeGreaterThanOrEqual(2);
    const nudgeCall = vi.mocked(callLLMWithTools).mock.calls[1];
    const nudgeMessages = nudgeCall[1] as LLMMessage[];
    expect(
      nudgeMessages.some((m) => m.role === "user" && m.content.includes("emitted no tool calls")),
    ).toBe(true);
    expect(result.cancelled).toBe(false);
    expect(result.finalText).toBe("Footer created. Done.");
  });
});
