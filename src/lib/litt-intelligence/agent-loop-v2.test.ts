import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { WorkspaceTransport } from "./workspace-transport";

vi.mock("./llm-tool-calling", async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  callLLMWithTools: vi.fn(),
}));

import { runAgentLoopV2, resumeAgentLoopV2, announcesMoreWork, resolveZeroToolCalls, buildPatchRecoveryForceMessage, MAX_PATCH_RECOVERY_FORCES, type ResumeInput } from "./agent-loop-v2";
import type { ProgressEvent } from "./progress-events";
import { callLLMWithTools, AgentBudgetExhaustedError, AllRoutesFailedError } from "./llm-tool-calling";
import { toolRegistry } from "./tool-registry";

const fakeTransport = {
  workspaceId: "ws-test",
  userId: "u-test",
  workspaceRoot: "/tmp/test",
  projectId: "p-test",
  createCheckpointBeforeMutation: vi.fn().mockResolvedValue(null),
} as unknown as WorkspaceTransport;

describe("runAgentLoopV2 — provider exhaustion", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockRejectedValue(
      new Error("All tool-calling models failed. Attempts: gemini-2.5-flash(timeout, 60000ms)"),
    );
  });

  it("emits model_failed + finished and returns deterministically when every provider fails", async () => {
    const result = await runAgentLoopV2(
      "build a tiny landing page",
      fakeTransport,
      {
        model: "gemini-2.5-flash",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    expect(result.modelFailed).toBeTruthy();
    expect(result.cancelled).toBe(false);
    expect(result.events.some((e) => e.type === "phase" && e.phase === "call_llm")).toBe(true);
    expect(result.events.some((e) => e.type === "status")).toBe(true);
    expect(result.events.some((e) => e.type === "model_failed")).toBe(true);
    expect(result.events.some((e) => e.type === "finished")).toBe(true);
  });
});

// 2026-12-17: live qualification hit a case this never fed back — a
// modify request bounced for using site.compose on an existing page,
// and the model's corrected reply had a tool call but syntactically
// broken JSON. That surfaced as AllRoutesFailedError (the local-only
// lane has no other route to fail over to) and ended the run outright,
// even though every OTHER validation failure in this file already gets
// fed back for a bounded retry. These tests cover the fix.
describe("runAgentLoopV2 — bounded recovery for malformed tool-call JSON", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  const parseFailure = (message = "model emitted text-format tool markup that could not be safely normalized") =>
    new AllRoutesFailedError(
      [{ provider: "ollama", model: "litt-coder:32k", class: "tool_call_parse_failed", latencyMs: 10, message }],
      [],
    );

  it("retries once with a corrective message and succeeds when the next reply parses cleanly", async () => {
    vi.mocked(callLLMWithTools)
      .mockRejectedValueOnce(parseFailure())
      .mockResolvedValueOnce({
        text: "Done.",
        toolCalls: [],
        finishReason: "stop",
        model: "litt-coder:32k",
      });

    const result = await runAgentLoopV2(
      "change the heading",
      fakeTransport,
      {
        model: "litt-coder:32k",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    expect(result.modelFailed).toBeFalsy();
    expect(result.cancelled).toBe(false);
    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(2);
    const secondCallMessages = vi.mocked(callLLMWithTools).mock.calls[1][1];
    const injected = secondCallMessages[secondCallMessages.length - 1];
    expect(injected.role).toBe("user");
    expect(injected.origin).toBe("internal");
    expect(injected.content).toContain("could not be parsed as valid JSON");
  });

  it("stops honestly after the bounded retry limit instead of looping forever", async () => {
    vi.mocked(callLLMWithTools).mockRejectedValue(parseFailure());

    const result = await runAgentLoopV2(
      "change the heading",
      fakeTransport,
      {
        model: "litt-coder:32k",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    expect(result.modelFailed).toBeTruthy();
    expect(result.cancelled).toBe(false);
    // Initial attempt + WRITE_RECOVERY_ATTEMPT_LIMIT (2) retries = 3 calls.
    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(3);
  });

  it("does not retry a mixed failure where not every attempt is a parse failure", async () => {
    vi.mocked(callLLMWithTools).mockRejectedValue(
      new AllRoutesFailedError(
        [
          { provider: "ollama", model: "litt-coder:32k", class: "tool_call_parse_failed", latencyMs: 10, message: "x" },
          { provider: "ollama", model: "litt-coder:32k", class: "timeout", latencyMs: 45000, message: "timed out" },
        ],
        [],
      ),
    );

    const result = await runAgentLoopV2(
      "change the heading",
      fakeTransport,
      {
        model: "litt-coder:32k",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    expect(result.modelFailed).toBeTruthy();
    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(1);
  });
});

describe("runAgentLoopV2 — deadline and abort propagation", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
    vi.mocked(callLLMWithTools).mockResolvedValue({
      text: "Done.",
      toolCalls: [],
      finishReason: "stop",
      model: "google/gemini-2.5-flash",
    });
  });

  it("passes the same absolute deadline and upstream signal to callLLMWithTools", async () => {
    const controller = new AbortController();
    const before = Date.now();

    await runAgentLoopV2(
      "build a tiny landing page",
      fakeTransport,
      {
        model: "gemini-2.5-flash",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
        maxRuntimeMs: 120_000,
        signal: controller.signal,
      },
    );

    const after = Date.now();
    const call = vi.mocked(callLLMWithTools).mock.calls[0];
    const options = call[3] as { deadlineMs: number; signal: AbortSignal } | undefined;

    expect(options).toBeDefined();
    expect(options!.deadlineMs).toBeGreaterThanOrEqual(before + 120_000);
    expect(options!.deadlineMs).toBeLessThanOrEqual(after + 120_000);
    expect(options!.signal).toBe(controller.signal);
  });

  it("resumeAgentLoopV2 reuses the config signal and the absolute runtime deadline", async () => {
    const controller = new AbortController();
    const before = Date.now();

    const resume: ResumeInput = {
      pausedMessages: [{ role: "user" as const, content: "continue" }],
      toolId: "write_file",
      toolCallId: "call_1",
      inputs: { path: "test.txt" },
      decision: "rejected",
      rejectionReason: "user rejected",
      config: {
        model: "gemini-2.5-flash",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        maxRuntimeMs: 90_000,
        signal: controller.signal,
      },
      stepsUsedBeforePause: 1,
      hadInterveningMutation: false,
    };

    await resumeAgentLoopV2(resume, fakeTransport);

    const after = Date.now();
    const call = vi.mocked(callLLMWithTools).mock.calls[0];
    const options = call[3] as { deadlineMs: number; signal: AbortSignal } | undefined;

    expect(options).toBeDefined();
    expect(options!.deadlineMs).toBeGreaterThanOrEqual(before + 90_000);
    expect(options!.deadlineMs).toBeLessThanOrEqual(after + 90_000);
    expect(options!.signal).toBe(controller.signal);
  });

  // 2026-12-16: timing-race regression. deadlineMs used to be ONLY
  // startTime + maxRuntimeMs (the 30-minute run budget) — the route
  // handler's own much shorter per-message execution deadline (90s/300s)
  // fired independently via the shared signal with no budget awareness,
  // so a whole-plan retry could be attempted with far less of THAT
  // deadline left than it needed. executionDeadlineAt merges both into
  // one authoritative deadlineMs (whichever is sooner).
  it("merges cfg.executionDeadlineAt into deadlineMs when it is the sooner deadline", async () => {
    const controller = new AbortController();
    const soonerDeadline = Date.now() + 5_000; // far sooner than maxRuntimeMs

    await runAgentLoopV2(
      "build a tiny landing page",
      fakeTransport,
      {
        model: "gemini-2.5-flash",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
        maxRuntimeMs: 1_800_000, // 30 min — much later than soonerDeadline
        signal: controller.signal,
        executionDeadlineAt: soonerDeadline,
      },
    );

    const call = vi.mocked(callLLMWithTools).mock.calls[0];
    const options = call[3] as { deadlineMs: number } | undefined;
    expect(options).toBeDefined();
    expect(options!.deadlineMs).toBe(soonerDeadline);
  });

  it("ignores executionDeadlineAt when maxRuntimeMs would fire sooner", async () => {
    const controller = new AbortController();
    const before = Date.now();
    const laterDeadline = Date.now() + 1_800_000; // far later than maxRuntimeMs

    await runAgentLoopV2(
      "build a tiny landing page",
      fakeTransport,
      {
        model: "gemini-2.5-flash",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
        maxRuntimeMs: 90_000,
        signal: controller.signal,
        executionDeadlineAt: laterDeadline,
      },
    );

    const after = Date.now();
    const call = vi.mocked(callLLMWithTools).mock.calls[0];
    const options = call[3] as { deadlineMs: number } | undefined;
    expect(options).toBeDefined();
    expect(options!.deadlineMs).toBeGreaterThanOrEqual(before + 90_000);
    expect(options!.deadlineMs).toBeLessThanOrEqual(after + 90_000);
  });
});

describe("runAgentLoopV2 — genuine cancellation vs. a deadline/shutdown abort", () => {
  // Duet defect #3 (2026-12-17): a real user Stop (execution-registry.ts
  // aborts with Error("Cancelled by user")) and the route handler's own
  // turn deadline (aborts with a "hard_timeout_<ms>ms" reason) share the
  // SAME AbortSignal. Both now settle `cancelled: true` — the distinction
  // lives only in cancelReason (abortCancelReason), never in a separate
  // failedHonestly/FAILED path, so a timed-out run is never conflated
  // with a plain model failure.
  it("a genuine user Stop (reason: Cancelled by user) settles cancelled", async () => {
    const controller = new AbortController();
    vi.mocked(callLLMWithTools).mockImplementationOnce(async () => {
      controller.abort(new Error("Cancelled by user"));
      throw new Error("aborted by upstream signal");
    });

    const result = await runAgentLoopV2(
      "build a tiny landing page",
      fakeTransport,
      {
        model: "gemini-2.5-flash",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
        signal: controller.signal,
      },
    );

    expect(result.cancelled).toBe(true);
    expect(result.cancelReason).toBe("Cancelled by user");
    expect(result.failedHonestly).toBeFalsy();
  });

  it("a deadline abort (reason: hard_timeout_90000ms) settles cancelled with a timeout cancelReason, never a plain model failure", async () => {
    const controller = new AbortController();
    vi.mocked(callLLMWithTools).mockImplementationOnce(async () => {
      controller.abort(new Error("hard_timeout_90000ms"));
      throw new Error("aborted by upstream signal");
    });

    const result = await runAgentLoopV2(
      "build a tiny landing page",
      fakeTransport,
      {
        model: "gemini-2.5-flash",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
        signal: controller.signal,
      },
    );

    expect(result.cancelled).toBe(true);
    expect(result.cancelReason).toBe("Timed out at the turn limit");
    expect(result.failedHonestly).toBeFalsy();
  });
});

describe("runAgentLoopV2 — deterministic failure reasons", () => {
  it("emits model_failed with the canonical budget-exhaustion message", async () => {
    vi.mocked(callLLMWithTools).mockRejectedValueOnce(
      new AgentBudgetExhaustedError(0, "test"),
    );

    const result = await runAgentLoopV2(
      "build a tiny landing page",
      fakeTransport,
      {
        model: "gemini-2.5-flash",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    expect(result.modelFailed).toContain("LiTT hit a snag reaching its models");
    expect(result.cancelled).toBe(false);
    expect(result.events.some((e) => e.type === "model_failed")).toBe(true);
    expect(result.events.some((e) => e.type === "finished")).toBe(true);
  });

  it("emits model_failed for an upstream abort and does not report as cancelled", async () => {
    vi.mocked(callLLMWithTools).mockRejectedValueOnce(
      new Error("OpenRouter request aborted by upstream"),
    );

    const result = await runAgentLoopV2(
      "build a tiny landing page",
      fakeTransport,
      {
        model: "gemini-2.5-flash",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    expect(result.modelFailed).toContain("LiTT hit a snag reaching its models");
    expect(result.cancelled).toBe(false);
    expect(result.events.some((e) => e.type === "model_failed")).toBe(true);
    expect(result.events.some((e) => e.type === "finished")).toBe(true);
  });
});

describe("runAgentLoopV2 — invalid apply_patch never reaches the approval gate", () => {
  const transportWithFile = {
    workspaceId: "ws-test",
    userId: "u-test",
    workspaceRoot: "/tmp/test",
    projectId: "p-test",
    readFile: vi.fn(async () => ({
      content: "<footer>Ember Roast · 2024 · Handcrafted coffee.</footer>",
      size: 55,
    })),
    // Required by the WorkspaceTransport contract; the loop creates the
    // pre-mutation checkpoint BEFORE the approval pause.
    createCheckpointBeforeMutation: vi.fn(async () => null),
  } as unknown as WorkspaceTransport;

  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("a patch with an unresolved placeholder becomes a tool error, not an approval pause", async () => {
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{
          toolCallId: "tc-1",
          toolId: "apply_patch",
          inputs: {
            path: "index.html",
            patches: [{
              search: "<footer>[PERSON_NAME] · 2024 · Handcrafted coffee.</footer>",
              replace: "<footer>Ember Roast · Freshly roasted.</footer>",
            }],
          },
        }],
        finishReason: "tool_calls",
        model: "test-model",
      })
      .mockResolvedValueOnce({
        text: "Regenerated the patch with literal text.",
        toolCalls: [],
        finishReason: "stop",
        model: "test-model",
      });

    const result = await runAgentLoopV2(
      "change the footer tagline",
      transportWithFile,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    // No approval gate — the loop continued and the model regenerated.
    expect(result.pendingApproval).toBeUndefined();
    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(2);
    expect(result.finalText).toBe("Regenerated the patch with literal text.");
    expect(result.toolCalls.some((t) => t.toolId === "apply_patch" && !t.success)).toBe(true);
  });

  it("a patch whose search string cannot match becomes a tool error, not an approval pause", async () => {
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{
          toolCallId: "tc-2",
          toolId: "apply_patch",
          inputs: {
            path: "index.html",
            patches: [{
              search: "<footer>Hallucinated content that was never written</footer>",
              replace: "<footer>new</footer>",
            }],
          },
        }],
        finishReason: "tool_calls",
        model: "test-model",
      })
      .mockResolvedValueOnce({
        text: "Fixed the patch after re-reading the file.",
        toolCalls: [],
        finishReason: "stop",
        model: "test-model",
      });

    const result = await runAgentLoopV2(
      "change the footer tagline",
      transportWithFile,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    expect(result.pendingApproval).toBeUndefined();
    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(2);
    expect(result.finalText).toContain("Fixed the patch");
  });

  it("an unknown tool call is recorded as rejected evidence, not silently dropped", async () => {
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{
          toolCallId: "tc-unknown-1",
          toolId: "deploy.publish_now",
          inputs: {},
        }],
        finishReason: "tool_calls",
        model: "test-model",
      })
      .mockResolvedValueOnce({
        text: "Recovered and finished.",
        toolCalls: [],
        finishReason: "stop",
        model: "test-model",
      });

    const result = await runAgentLoopV2(
      "publish the site",
      transportWithFile,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    const rejected = result.toolCalls.find((t) => t.toolId === "deploy.publish_now");
    expect(rejected).toBeDefined();
    expect(rejected?.success).toBe(false);
    expect(rejected?.summary).toContain("Unknown tool");
    expect(rejected?.mutating).toBe(false);
  });

  it("a valid patch still pauses for approval normally", async () => {
    vi.mocked(callLLMWithTools).mockResolvedValueOnce({
      text: "",
      toolCalls: [{
        toolCallId: "tc-3",
        toolId: "apply_patch",
        inputs: {
          path: "index.html",
          patches: [{
            search: "Handcrafted coffee.",
            replace: "Freshly roasted, delivered daily.",
          }],
        },
      }],
      finishReason: "tool_calls",
      model: "test-model",
    });

    const result = await runAgentLoopV2(
      "change the footer tagline",
      transportWithFile,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    expect(result.pendingApproval?.toolId).toBe("apply_patch");
    expect(result.pendingApproval?.toolCallId).toBe("tc-3");
  });

  it("re-reads a rejected patch and safely falls back to files.write", async () => {
    const written = new Map<string, string>();
    const baseReadFile = transportWithFile.readFile;
    const writeFile = vi.fn(async (path: string, content: string) => {
      written.set(path, content);
      return undefined;
    });
    vi.mocked(transportWithFile.readFile).mockClear();
    // handleFilesWrite verifies the write by reading the path back — the
    // mock must round-trip persisted content or the write honestly fails.
    const readFile = vi.fn(async (path: string) => {
      const persisted = written.get(path);
      if (persisted !== undefined) return { content: persisted, size: persisted.length };
      return baseReadFile(path);
    });
    const transport = {
      ...transportWithFile,
      writeFile,
      readFile,
      createCheckpointBeforeMutation: vi.fn().mockResolvedValue(null),
    } as unknown as WorkspaceTransport;
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{
          toolCallId: "tc-recovery-1",
          toolId: "apply_patch",
          inputs: { path: "index.html", patches: [{ search: "stale content", replace: "new content" }] },
        }],
        finishReason: "tool_calls",
        model: "test-model",
      })
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{
          toolCallId: "tc-recovery-2",
          toolId: "files.write",
          inputs: {
            projectId: "p-test",
            path: "index.html",
            content: "<footer>Ember Roast · Freshly roasted.</footer>",
          },
        }],
        finishReason: "tool_calls",
        model: "test-model",
      })
      .mockResolvedValueOnce({ text: "The file was updated safely.", toolCalls: [], finishReason: "stop", model: "test-model" });

    const result = await runAgentLoopV2("change the footer", transport, {
      model: "test-model",
      systemPrompt: "You are LiTT.",
      executionMode: "auto",
      enableBuildFix: false,
    });

    // Reads through the transport: patch validation, recovery re-read,
    // the handler's pre-write enforcement-floor probe, the handler's own
    // post-write persistence check (added 2026-12-17 — a mismatched or
    // unreadable read-back now fails the write at the handler), the
    // loop's pre-approval gate probe, the loop-level post-write
    // read-back, and the run's settlement/verification reads. Reads of
    // index.html after the write resolve from `written`.
    expect(readFile).toHaveBeenCalledTimes(17);
    expect(writeFile).toHaveBeenCalledWith("index.html", "<footer>Ember Roast · Freshly roasted.</footer>");
    expect(result.pendingApproval).toBeUndefined();
    expect(result.finalText).toContain("updated safely");
    expect(result.toolCalls.some((tool) => tool.toolId === "apply_patch" && !tool.success)).toBe(true);
    expect(result.toolCalls.some((tool) => tool.toolId === "files.write" && tool.success)).toBe(true);
  });

  it("stops truthfully when the model repeats the rejected patch", async () => {
    vi.mocked(callLLMWithTools).mockResolvedValue({
      text: "",
      toolCalls: [{
        toolCallId: "tc-repeat",
        toolId: "apply_patch",
        inputs: { path: "index.html", patches: [{ search: "stale content", replace: "new content" }] },
      }],
      finishReason: "tool_calls",
      model: "test-model",
    });

    const result = await runAgentLoopV2("change the footer", transportWithFile, {
      model: "test-model",
      systemPrompt: "You are LiTT.",
      executionMode: "auto",
      enableBuildFix: false,
    });

    // 2026-12-16: exhausted write-recovery is a genuine failure, never a
    // user cancellation (see the matching agent-loop-v2.ts fix) — this
    // repeated-invalid-patch stop now reports failedHonestly, cancelled=false.
    expect(result.cancelled).toBe(false);
    expect(result.failedHonestly).toBeTruthy();
    expect(result.finalText).toContain("No mutation was executed");
    expect(result.toolCalls.filter((tool) => tool.toolId === "apply_patch")).toHaveLength(2);
    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(2);
  });
});

describe("runAgentLoopV2 — patch rejection recovery forcing (acceptance run #36)", () => {
  // Staging-acceptance run #36, iteration 4: the follow-up's apply_patch
  // was rejected because its search text was not verbatim in the built
  // file, the model's next response contained no tool call, and the loop
  // closed the run as failed — the edit was never attempted again.
  // Iterations 2 and 3 recovered unaided. These tests pin the structural
  // replacement for that voluntary recovery in capability-guarded runs:
  // a bounded corrective step that hands the model the rejection detail
  // and requires a corrected patch or the files.write fallback.
  const FOOTER = "<footer>Ember Roast · 2024 · Handcrafted coffee.</footer>";
  const GUARDED = {
    model: "test-model",
    systemPrompt: "You are LiTT.",
    executionMode: "auto",
    enableBuildFix: false,
    buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 },
  } as const;

  function diskTransport() {
    const disk = new Map<string, string>([["index.html", FOOTER]]);
    const transport = {
      workspaceId: "ws-test",
      userId: "u-test",
      workspaceRoot: "/tmp/test",
      projectId: "p-test",
      readFile: vi.fn(async (path: string) => {
        const content = disk.get(path);
        if (content === undefined) throw new Error(`readFile failed (404): ${path}`);
        return { content, size: content.length };
      }),
      writeFile: vi.fn(async (path: string, content: string) => {
        disk.set(path, content);
      }),
      applyPatch: vi.fn(async (path: string, patches: { search: string; replace: string }[]) => {
        let content = disk.get(path);
        if (content === undefined) throw new Error(`applyPatch failed (404): ${path}`);
        for (const patch of patches) {
          if (!content.includes(patch.search)) throw new Error(`applyPatch search not found in ${path}`);
          content = content.replace(patch.search, patch.replace);
        }
        disk.set(path, content);
        return { applied: true };
      }),
      createCheckpointBeforeMutation: vi.fn(async (label: string) => ({ checkpointId: "cp-1", label, gitSha: "a".repeat(40) })),
      gitStatus: vi.fn(async () => ({
        branch: "main", ahead: 0, behind: 0, staged: [], untracked: [],
        modified: disk.get("index.html") === FOOTER ? [] : ["index.html"],
        clean: disk.get("index.html") === FOOTER,
      })),
    } as unknown as WorkspaceTransport;
    return { transport, disk };
  }

  const badPatchReply = {
    text: "",
    toolCalls: [{
      toolCallId: "tc-bad-patch",
      toolId: "apply_patch",
      inputs: {
        path: "index.html",
        patches: [{ search: "<footer>Hallucinated content that was never written</footer>", replace: "<footer>new</footer>" }],
      },
    }],
    finishReason: "tool_calls",
    model: "test-model",
  };
  const silentReply = (text: string) => ({ text, toolCalls: [], finishReason: "stop", model: "test-model" });
  const correctedPatchReply = {
    text: "",
    toolCalls: [{
      toolCallId: "tc-fixed-patch",
      toolId: "apply_patch",
      inputs: {
        path: "index.html",
        patches: [{ search: "Handcrafted coffee.", replace: "Freshly roasted, delivered daily." }],
      },
    }],
    finishReason: "tool_calls",
    model: "test-model",
  };

  function forcedMessages(result: { finalMessages?: { role: string; content?: unknown }[] }) {
    return (result.finalMessages ?? []).filter(
      (m) => m.role === "user" && typeof m.content === "string" && m.content.includes("was rejected before execution"),
    );
  }

  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("buildPatchRecoveryForceMessage names the path, the rejection detail, and both recovery routes", () => {
    const message = buildPatchRecoveryForceMessage({
      path: "index.html",
      error: "apply_patch search string not found in current content of index.html",
    });
    expect(message).toContain("index.html");
    expect(message).toContain("search string not found in current content");
    expect(message).toContain("apply_patch");
    expect(message).toContain("files.write");
  });

  it("(a) a no-tool-call response after a rejection triggers the corrective step instead of closing the run", async () => {
    const { transport } = diskTransport();
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(badPatchReply)
      .mockResolvedValueOnce(silentReply("The patch did not apply."))
      .mockResolvedValueOnce(correctedPatchReply)
      .mockResolvedValueOnce(silentReply("Footer updated."));

    const result = await runAgentLoopV2("change the footer tagline", transport, { ...GUARDED });

    // Pre-fix behavior (still pinned for non-guarded runs by the tests
    // above): the silent reply after the rejection closed the run at 2
    // model calls. The force must ask again, with the rejection detail
    // and the required recovery action in the conversation.
    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(4);
    const forced = forcedMessages(result);
    expect(forced).toHaveLength(1);
    expect(forced[0].content).toContain("index.html");
    expect(forced[0].content).toContain("files.write");
    expect(result.events.some((e) => e.type === "status" && e.summary.includes("requiring a corrected patch"))).toBe(true);
  });

  it("(b) recovery via a corrected patch succeeds", async () => {
    const { transport, disk } = diskTransport();
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(badPatchReply)
      .mockResolvedValueOnce(silentReply("The patch did not apply."))
      .mockResolvedValueOnce(correctedPatchReply)
      .mockResolvedValueOnce(silentReply("Footer updated."));

    const result = await runAgentLoopV2("change the footer tagline", transport, { ...GUARDED });

    expect(result.cancelled).toBe(false);
    expect(result.failedHonestly).toBeUndefined();
    expect(result.toolCalls.some((t) => t.toolId === "apply_patch" && !t.success)).toBe(true);
    expect(result.toolCalls.some((t) => t.toolId === "apply_patch" && t.success)).toBe(true);
    expect(disk.get("index.html")).toContain("Freshly roasted, delivered daily.");
    expect(result.finalText).toContain("Footer updated.");
  });

  it("(c) recovery via the files.write fallback succeeds", async () => {
    const { transport, disk } = diskTransport();
    const rewritten = "<footer>Ember Roast · 2024 · Golden Acceptance follow-up verified</footer>";
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(badPatchReply)
      .mockResolvedValueOnce(silentReply("The patch did not apply."))
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{
          toolCallId: "tc-fallback-write",
          toolId: "files.write",
          inputs: { projectId: "p-test", path: "index.html", content: rewritten },
        }],
        finishReason: "tool_calls",
        model: "test-model",
      })
      .mockResolvedValueOnce(silentReply("Footer rewritten."));

    const result = await runAgentLoopV2("change the footer tagline", transport, { ...GUARDED });

    expect(result.cancelled).toBe(false);
    expect(result.failedHonestly).toBeUndefined();
    expect(result.toolCalls.some((t) => t.toolId === "files.write" && t.success)).toBe(true);
    expect(disk.get("index.html")).toBe(rewritten);
    expect(result.finalText).toContain("Footer rewritten.");
  });

  it("(d) exhausting the recovery budget still closes the run as failed", async () => {
    const { transport } = diskTransport();
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(badPatchReply)
      .mockResolvedValueOnce(silentReply("Understood."))
      .mockResolvedValueOnce(silentReply("Understood."))
      .mockResolvedValueOnce(silentReply("Understood."));

    const result = await runAgentLoopV2("change the footer tagline", transport, { ...GUARDED });

    // One call for the rejected patch, then one silent reply per force,
    // then the final silent reply the budget no longer rescues: the run
    // closes through the ordinary path and the completion guard reports
    // the honest build failure — never a silent fake-complete.
    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(2 + MAX_PATCH_RECOVERY_FORCES);
    expect(forcedMessages(result)).toHaveLength(MAX_PATCH_RECOVERY_FORCES);
    expect(result.cancelled).toBe(false);
    expect(result.failedHonestly).toBe("The build produced no successful file-writing operation, so it is not complete.");
    expect(result.finalText).toBe("The build produced no successful file-writing operation, so it is not complete.");
  });

  it("(e) the IDENTICAL invalid patch repeated still hits the two-strike cancel in a guarded run", async () => {
    const { transport } = diskTransport();
    vi.mocked(callLLMWithTools).mockResolvedValue({
      text: "",
      toolCalls: [{
        toolCallId: "tc-repeat",
        toolId: "apply_patch",
        inputs: { path: "index.html", patches: [{ search: "stale content", replace: "new content" }] },
      }],
      finishReason: "tool_calls",
      model: "test-model",
    });

    const result = await runAgentLoopV2("change the footer", transport, { ...GUARDED });

    // 2026-12-16: exhausted write-recovery is a genuine failure, never a
    // user cancellation (see the matching agent-loop-v2.ts fix) — this
    // repeated-invalid-patch stop now reports failedHonestly, cancelled=false.
    expect(result.cancelled).toBe(false);
    expect(result.failedHonestly).toBeTruthy();
    expect(result.finalText).toContain("No mutation was executed");
    expect(result.toolCalls.filter((tool) => tool.toolId === "apply_patch")).toHaveLength(2);
    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(2);
    expect(forcedMessages(result)).toHaveLength(0);
  });

  // D-A fix (2026-12-04 staging defect brief): new contract, not just the
  // old one re-asserted. Root cause this covers: a chat edit hard-cancelled
  // after two DIFFERENT invalid patches against the same file in one
  // conversation — the model re-derived each patch from conversation
  // history rather than the just-re-read disk bytes, so two genuinely
  // different (both wrong) attempts cancelled the run as if one patch had
  // bounced twice. A novel patch must get its own attempt; only repeating
  // the IDENTICAL rejected patch burns a strike.
  it("(e2) a DIFFERENT invalid patch at the same path does not inherit the prior patch's strike — only repeating it does", async () => {
    const { transport } = diskTransport();
    const patchA = { path: "index.html", patches: [{ search: "stale content A", replace: "new content A" }] };
    const patchB = { path: "index.html", patches: [{ search: "stale content B", replace: "new content B" }] };
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{ toolCallId: "tc-a", toolId: "apply_patch", inputs: patchA }],
        finishReason: "tool_calls",
        model: "test-model",
      })
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{ toolCallId: "tc-b1", toolId: "apply_patch", inputs: patchB }],
        finishReason: "tool_calls",
        model: "test-model",
      })
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{ toolCallId: "tc-b2", toolId: "apply_patch", inputs: patchB }],
        finishReason: "tool_calls",
        model: "test-model",
      });

    const result = await runAgentLoopV2("change the footer", transport, { ...GUARDED });

    // Patch A (attempt 1 for A) bounces, patch B is NOVEL so it gets its
    // own attempt 1 (not inheriting A's strike) and bounces too — the run
    // is still alive after two DIFFERENT bad patches. Only the third call,
    // repeating patch B identically, burns B's second strike and stops.
    // 2026-12-16: that stop is a genuine failure, never a user
    // cancellation (see the matching agent-loop-v2.ts fix).
    expect(result.cancelled).toBe(false);
    expect(result.failedHonestly).toBeTruthy();
    expect(result.finalText).toContain("No mutation was executed");
    expect(result.toolCalls.filter((tool) => tool.toolId === "apply_patch")).toHaveLength(3);
    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(3);
  });
});

describe("runAgentLoopV2 — build guard verdict vs workspace evidence (Step 6 proof, 2026-11-14)", () => {
  // Live proof on the repo-backed project: the marker file LANDED
  // (the project file list gained proof-marker.txt with the exact
  // content) yet the run still closed with "The build produced no
  // successful file-writing operation, so it is not complete." — the
  // write never appeared as a successful file-writing TOOL call, and
  // the work log could only say "could not verify whether files
  // changed". The checkpoint diff is the authority on what landed:
  // when it reports changes, the no-write sentence must not fire.
  // When it reports no changes, the honest failure stands.
  //
  // terminal.execute is only OFFERED to an authenticated terminal
  // owner (tool health, Part F) — without a userId in the owner
  // allowlist the loop drops the tool and the call never executes.
  const originalOwners = process.env.TERMINAL_OWNER_CLERK_IDS;
  beforeEach(() => {
    process.env.TERMINAL_OWNER_CLERK_IDS = "u-test";
  });
  afterEach(() => {
    if (originalOwners === undefined) delete process.env.TERMINAL_OWNER_CLERK_IDS;
    else process.env.TERMINAL_OWNER_CLERK_IDS = originalOwners;
  });

  const GUARDED = {
    model: "test-model",
    systemPrompt: "You are LiTT.",
    userId: "u-test",
    executionMode: "auto",
    enableBuildFix: false,
    buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 },
  } as const;

  const SHA = "a".repeat(40);

  function shellTransport(changed: boolean) {
    const transport = {
      workspaceId: "ws-test",
      userId: "u-test",
      workspaceRoot: "/tmp/test",
      projectId: "p-test",
      exec: vi.fn(async () => ({
        exitCode: 0,
        stdout: "/workspace\nindex.html\nproof-marker.txt\n",
        stderr: "",
        durationMs: 1,
      })),
      createCheckpointBeforeMutation: vi.fn(async (label: string) => ({
        checkpointId: "cp-1",
        label,
        gitSha: SHA,
      })),
      gitStatus: vi.fn(async () => ({
        branch: "main",
        ahead: 0,
        behind: 0,
        staged: [],
        modified: [],
        untracked: changed ? ["proof-marker.txt"] : [],
        clean: !changed,
      })),
      gitDiff: vi.fn(async (options?: { untracked?: boolean }) => ({
        diff: !changed || options?.untracked
          ? ""
          : "diff --git a/proof-marker.txt b/proof-marker.txt\nnew file mode 100644\n--- /dev/null\n+++ b/proof-marker.txt\n@@ -0,0 +1 @@\n+proof\n",
      })),
    } as unknown as WorkspaceTransport;
    return transport;
  }

  const execReply = {
    text: "",
    toolCalls: [{
      toolCallId: "tc-exec",
      toolId: "terminal.execute",
      inputs: { projectId: "p-test", command: "pwd && ls" },
    }],
    finishReason: "tool_calls",
    model: "test-model",
  };
  const silentReply = (text: string) => ({ text, toolCalls: [], finishReason: "stop", model: "test-model" });

  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("a run whose writes landed (diff reports changed) is NOT failed with the no-write sentence", async () => {
    const transport = shellTransport(true);
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(execReply)
      .mockResolvedValueOnce(silentReply("Done — proof-marker.txt is in the workspace."));

    const result = await runAgentLoopV2("create a marker file in the project", transport, { ...GUARDED });

    expect(result.toolCalls.some((t) => t.toolId === "terminal.execute" && t.success)).toBe(true);
    expect(result.toolCalls.some((t) => t.success && t.toolId === "files.write")).toBe(false);
    expect(result.workspaceChange?.status).toBe("changed");
    expect(result.workspaceChange?.files).toContain("proof-marker.txt");
    expect(result.failedHonestly).toBeUndefined();
    expect(result.finalText).toContain("proof-marker.txt is in the workspace");
  });

  it("a guarded run with a verified-unchanged workspace still fails honestly with the no-write sentence", async () => {
    const transport = shellTransport(false);
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(execReply)
      .mockResolvedValue(silentReply("Done."));

    const result = await runAgentLoopV2("create a marker file in the project", transport, { ...GUARDED });

    expect(result.workspaceChange?.status).toBe("unchanged");
    expect(result.failedHonestly).toContain("no files were changed");
    expect(result.finalText).toBe(result.failedHonestly);
  });

  it("does not complete a BUILD when a successful write reports no workspace change", async () => {
    const transport = {
      ...shellTransport(false),
      writeFile: vi.fn(async () => undefined),
      readFile: vi.fn(async () => ({ content: "old content", size: 11 })),
    } as unknown as WorkspaceTransport;
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "", toolCalls: [{ toolCallId: "write", toolId: "files.write",
          inputs: { projectId: "p-test", path: "index.html", content: "new content" } }],
        finishReason: "tool_calls", model: "test-model",
      })
      // The failed write feeds the bounded write-recovery path, which can
      // spend an extra model call before the run settles — keep answering
      // "Done." for any number of follow-up steps.
      .mockResolvedValue(silentReply("Done."));

    const result = await runAgentLoopV2("Build and save index.html", transport, { ...GUARDED });

    // 2026-12-17: handleFilesWrite now reads the path back before reporting
    // success, so a write that persists nothing fails at the handler rather
    // than surfacing as success + persisted:false. The run must still fail
    // honestly — the build guard sees no verified write either way.
    const writeCall = result.toolCalls.find((call) => call.toolId === "files.write");
    expect(writeCall?.success).toBe(false);
    expect(result.workspaceChange?.status).toBe("unchanged");
    expect(result.failedHonestly).toContain("no files were changed");
    expect(result.finalText).toBe(result.failedHonestly);
    expect(result.runObservability?.outcome).toBe("failed");
  });
});

describe("runAgentLoopV2 — files.write placeholder content never reaches the approval gate", () => {
  // Production defect: a full-file rewrite of index.html shipped
  // `<title>[PERSON_NAME] — Premium Coffee Roasters</title>` — the model
  // substituted a template slot for the literal brand name, and the
  // placeholder guard only covered apply_patch, so files.write persisted
  // the token verbatim.
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("a write containing an unresolved placeholder becomes a tool error, not an approval pause", async () => {
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{
          toolCallId: "tc-w1",
          toolId: "files.write",
          inputs: {
            projectId: "p-test",
            path: "index.html",
            content: "<html><title>[PERSON_NAME] — Premium Coffee Roasters</title></html>",
          },
        }],
        finishReason: "tool_calls",
        model: "test-model",
      })
      .mockResolvedValueOnce({
        text: "Rewrote the file with the literal brand name.",
        toolCalls: [],
        finishReason: "stop",
        model: "test-model",
      });

    const result = await runAgentLoopV2(
      "rewrite index.html for Ember Roast",
      fakeTransport,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    expect(result.pendingApproval).toBeUndefined();
    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(2);
    expect(result.finalText).toContain("literal brand name");
    expect(result.toolCalls.some((t) => t.toolId === "files.write" && !t.success)).toBe(true);
  });

  it("a clean files.write still pauses for approval normally", async () => {
    vi.mocked(callLLMWithTools).mockResolvedValueOnce({
      text: "",
      toolCalls: [{
        toolCallId: "tc-w2",
        toolId: "files.write",
        inputs: {
          projectId: "p-test",
          path: "index.html",
          content: "<html><title>Ember Roast — Premium Coffee Roasters</title></html>",
        },
      }],
      finishReason: "tool_calls",
      model: "test-model",
    });

    const result = await runAgentLoopV2(
      "rewrite index.html for Ember Roast",
      fakeTransport,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    expect(result.pendingApproval?.toolId).toBe("files.write");
    expect(result.pendingApproval?.toolCallId).toBe("tc-w2");
  });

  // 2026-12-17: litt-coder:32k copied the LOCAL_SMALL_LANE_PROMPT's own
  // few-shot example verbatim when it bypassed site.compose and
  // hand-wrote a full page via files.write directly (confirmed live,
  // qualification attempt 3 — the example then used a plausible real
  // business name, "Ember Roast"). Fixed at the source: the few-shot now
  // uses bracketed placeholder tokens, which a verbatim copy carries into
  // the output and which the existing unresolved-placeholder guard
  // (shared with apply_patch) already rejects — this just confirms the
  // files.write path is covered by that same generic mechanism.
  it("a files.write copying the few-shot's placeholder tokens verbatim becomes a tool error, not an approval pause", async () => {
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{
          toolCallId: "tc-w3",
          toolId: "files.write",
          inputs: {
            projectId: "p-test",
            path: "index.html",
            content:
              "<html><title>[EXAMPLE_BUSINESS_NAME]</title><body><h2>[EXAMPLE_SECTION_HEADING]</h2>" +
              "<p>[EXAMPLE_ITEM_TEXT]</p><footer>[EXAMPLE_FOOTER_TEXT]</footer></body></html>",
          },
        }],
        finishReason: "tool_calls",
        model: "test-model",
      })
      .mockResolvedValueOnce({
        text: "Rewrote the file with a real name and copy for this business.",
        toolCalls: [],
        finishReason: "stop",
        model: "test-model",
      });

    const result = await runAgentLoopV2(
      "build a website for a bakery called Golden Crust",
      fakeTransport,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    expect(result.pendingApproval).toBeUndefined();
    expect(result.toolCalls.some((t) => t.toolId === "files.write" && !t.success)).toBe(true);
  });

  it("a files.write that only contains 'Ember Roast' as a plausible real name still pauses for approval", async () => {
    vi.mocked(callLLMWithTools).mockResolvedValueOnce({
      text: "",
      toolCalls: [{
        toolCallId: "tc-w4",
        toolId: "files.write",
        inputs: {
          projectId: "p-test",
          path: "index.html",
          content: "<html><title>Ember Roast — Premium Coffee Roasters</title></html>",
        },
      }],
      finishReason: "tool_calls",
      model: "test-model",
    });

    const result = await runAgentLoopV2(
      "rewrite index.html for Ember Roast",
      fakeTransport,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    expect(result.pendingApproval?.toolId).toBe("files.write");
    expect(result.pendingApproval?.toolCallId).toBe("tc-w4");
  });

  // 2026-12-17: litt-coder:32k twice bypassed site.compose for a vague
  // request and hand-wrote the home page to a hallucinated nested path
  // ("public/index.html", "src/pages/index.html") instead of the
  // project's actual root index.html. The write SUCCEEDED (so no prior
  // guard caught it), but the build then settled "blank starter screen"
  // because the real entry path was never touched — confirmed live,
  // qualification attempt 8.
  it("a full-page files.write to a nested index.html becomes a tool error, not an approval pause", async () => {
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{
          toolCallId: "tc-w5",
          toolId: "files.write",
          inputs: {
            projectId: "p-test",
            path: "src/pages/index.html",
            content: "<!doctype html><html><body><h1>Real content for this request</h1></body></html>",
          },
        }],
        finishReason: "tool_calls",
        model: "test-model",
      })
      .mockResolvedValueOnce({
        text: "Rewrote the file at the project root.",
        toolCalls: [],
        finishReason: "stop",
        model: "test-model",
      });

    const result = await runAgentLoopV2(
      "Build a modern responsive website.",
      fakeTransport,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    expect(result.pendingApproval).toBeUndefined();
    expect(result.toolCalls.some((t) => t.toolId === "files.write" && !t.success)).toBe(true);
  });

  it("a full-page files.write to a DIFFERENT named root page (multi-page site) still pauses for approval", async () => {
    vi.mocked(callLLMWithTools).mockResolvedValueOnce({
      text: "",
      toolCalls: [{
        toolCallId: "tc-w6",
        toolId: "files.write",
        inputs: {
          projectId: "p-test",
          path: "about.html",
          content: "<!doctype html><html><body><h1>About this business</h1></body></html>",
        },
      }],
      finishReason: "tool_calls",
      model: "test-model",
    });

    const result = await runAgentLoopV2(
      "add an about page",
      fakeTransport,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    expect(result.pendingApproval?.toolId).toBe("files.write");
    expect(result.pendingApproval?.toolCallId).toBe("tc-w6");
  });

  it("does not report a handler-level write failure as a successful mutation", async () => {
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{
          toolCallId: "tc-w3",
          toolId: "files.write",
          inputs: {
            projectId: "p-test",
            path: "index.html",
            content: "<html><body>Fresh site</body></html>",
          },
        }],
        finishReason: "tool_calls",
        model: "test-model",
      })
      .mockResolvedValueOnce({
        text: "The workspace write failed and the site is not complete.",
        toolCalls: [],
        finishReason: "stop",
        model: "test-model",
      });

    const result = await runAgentLoopV2(
      "Create the website files",
      fakeTransport,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "auto",
        enableBuildFix: false,
      },
    );

    const writeLog = result.toolCalls.find((tool) => tool.toolId === "files.write");
    expect(writeLog?.success).toBe(false);
    expect(writeLog?.mutating).toBe(true);
    expect(result.finalText).toContain("write failed");
  });
});

describe("runAgentLoopV2 — multi-minute run with repeated file patches", () => {
  // Production defect (2026-09-21): a website build ran ~7 minutes into
  // file patch/edit operations, then vanished — "the previous run ended
  // before it produced a result". Tool executions had no deadline, so a
  // single wedged workspace call could strand the run outside every
  // budget check. These tests pin both halves of the fix: a long
  // patch-heavy run completes, and a wedged write fails the TOOL — never
  // the run.
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makePatchTransport(initialContent: string) {
    let fileContent = initialContent;
    const appliedPatches: Array<{ search: string; replace: string }> = [];
    const transport = {
      workspaceId: "ws-test",
      userId: "u-test",
      workspaceRoot: "/tmp/test",
      projectId: "p-test",
      readFile: vi.fn(async () => ({ content: fileContent, size: fileContent.length })),
      applyPatch: vi.fn(async (_path: string, patches: Array<{ search: string; replace: string }>) => {
        for (const p of patches) {
          if (!fileContent.includes(p.search)) {
            throw new Error(`search text not found`);
          }
          fileContent = fileContent.replace(p.search, p.replace);
          appliedPatches.push(p);
        }
        return { applied: true };
      }),
      writeFile: vi.fn(async (_path: string, content: string) => {
        fileContent = content;
        return { saved: true };
      }),
      createCheckpointBeforeMutation: vi.fn(async () => null),
    } as unknown as WorkspaceTransport;
    return { transport, appliedPatches, getContent: () => fileContent };
  }

  it("completes a run that spends minutes issuing sequential apply_patch calls", async () => {
    const { transport, appliedPatches, getContent } = makePatchTransport(
      "<html><body><h1>v0</h1><p>a</p><p>b</p><p>c</p><p>d</p></body></html>",
    );

    // Each model round "takes" a minute of wall clock — the run's own
    // deadline bookkeeping must see real elapsed time, so Date.now is
    // advanced rather than faked wholesale.
    let fakeNow = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    let step = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async () => {
      fakeNow += 60_000;
      step += 1;
      if (step <= 4) {
        return {
          text: "",
          toolCalls: [{
            toolCallId: `tc-patch-${step}`,
            toolId: "apply_patch",
            inputs: {
              path: "index.html",
              patches: [{ search: `<p>${"abcd"[step - 1]}</p>`, replace: `<p>patched-${step}</p>` }],
            },
          }],
          finishReason: "tool_calls",
          model: "test-model",
        };
      }
      return {
        text: "All four patches applied — the site is updated.",
        toolCalls: [],
        finishReason: "stop",
        model: "test-model",
      };
    });

    const result = await runAgentLoopV2(
      "patch the landing page copy",
      transport,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "auto",
        enableBuildFix: false,
      },
    );

    expect(result.pendingApproval).toBeUndefined();
    expect(result.cancelled).toBe(false);
    expect(appliedPatches).toHaveLength(4);
    expect(getContent()).toContain("patched-4");
    expect(result.toolCalls.filter((t) => t.toolId === "apply_patch" && t.success)).toHaveLength(4);
    expect(result.finalText).toContain("All four patches applied");
    // The run simulated >4 minutes of work — inside the runtime budget.
    expect(result.totalDurationMs).toBeGreaterThanOrEqual(4 * 60_000);
  });

  it("a wedged workspace write fails the tool, not the run", async () => {
    // files.write declares timeoutMs — enforce a short bound for the test
    // and restore it so the singleton stays clean for other tests.
    const filesWriteDef = toolRegistry.get("files.write")!;
    const originalTimeout = filesWriteDef.timeoutMs;
    filesWriteDef.timeoutMs = 60;

    const wedgedTransport = {
      workspaceId: "ws-test",
      userId: "u-test",
      workspaceRoot: "/tmp/test",
      projectId: "p-test",
      // The exact production shape: the transport call never settles.
      writeFile: vi.fn(() => new Promise<{ saved: boolean }>(() => {})),
      createCheckpointBeforeMutation: vi.fn(async () => null),
    } as unknown as WorkspaceTransport;

    try {
      vi.mocked(callLLMWithTools)
        .mockResolvedValueOnce({
          text: "",
          toolCalls: [{
            toolCallId: "tc-wedged",
            toolId: "files.write",
            inputs: { projectId: "p-test", path: "index.html", content: "<html>fresh</html>" },
          }],
          finishReason: "tool_calls",
          model: "test-model",
        })
        .mockResolvedValueOnce({
          text: "The write timed out — I retried and finished the site.",
          toolCalls: [],
          finishReason: "stop",
          model: "test-model",
        });

      const result = await runAgentLoopV2(
        "write the landing page",
        wedgedTransport,
        {
          model: "test-model",
          systemPrompt: "You are LiTT.",
          executionMode: "auto",
          enableBuildFix: false,
        },
      );

      const writeCall = result.toolCalls.find((t) => t.toolId === "files.write");
      expect(writeCall?.success).toBe(false);
      expect(
        result.events.some(
          (e) => e.type === "tool_result" && e.toolId === "files.write" && e.success === false,
        ),
      ).toBe(true);
      expect(result.cancelled).toBe(false);
      expect(result.finalText).toContain("retried and finished");
      expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(2);
    } finally {
      filesWriteDef.timeoutMs = originalTimeout;
    }
  });
});

describe("runAgentLoopV2 — mid-build stall recovery", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("detects announced-but-unstarted work in a zero-tool-call reply", () => {
    expect(
      announcesMoreWork(
        "The Contact form component has been created with validation. Now, I'll create the Footer component.",
      ),
    ).toBe(true);
    expect(announcesMoreWork("Services section done. Next, I'll build the testimonials carousel.")).toBe(true);
    expect(announcesMoreWork("Let me generate the hero images.")).toBe(true);
  });

  it("does not treat plain prose as announced work", () => {
    expect(announcesMoreWork("Done — the site is complete.")).toBe(false);
    expect(announcesMoreWork("I did not run any tools and nothing was changed.")).toBe(false);
    expect(announcesMoreWork("")).toBe(false);
  });

  it("detects announced lookups as announced work (Defect A)", () => {
    expect(announcesMoreWork("I'll look up the current GPU prices.")).toBe(true);
    expect(announcesMoreWork("Let me search for the latest release notes.")).toBe(true);
    expect(announcesMoreWork("I'm going to check online for the store hours.")).toBe(true);
    expect(announcesMoreWork("The capital of France is Paris.")).toBe(false);
    expect(announcesMoreWork("Let me check the file you mentioned.")).toBe(false);
  });

  it("bounds the recovery nudges, then reports a stall instead of finishing", () => {
    const text = "Now, I'll create the Footer component.";
    expect(resolveZeroToolCalls(text, 0).action).toBe("nudge");
    expect(resolveZeroToolCalls(text, 1).action).toBe("nudge");
    expect(resolveZeroToolCalls(text, 2).action).toBe("stall");
    expect(resolveZeroToolCalls("Done.", 0).action).toBe("final");
  });

  it("nudges the model when it announces more work but emits no tool calls", async () => {
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "The Contact form component has been created with validation. Now, I'll create the Footer component.",
        toolCalls: [],
        finishReason: "stop",
        model: "test-model",
      })
      .mockResolvedValueOnce({
        text: "Done.",
        toolCalls: [],
        finishReason: "stop",
        model: "test-model",
      });

    const result = await runAgentLoopV2(
      "Build the North Shore Outdoor Co. website",
      fakeTransport,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    // The stall was recovered: the loop asked the model to continue
    // instead of reporting finished with half the build done.
    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(2);
    const secondCallMessages = vi.mocked(callLLMWithTools).mock.calls[1][1] as Array<{
      role: string;
      content: string;
    }>;
    expect(
      secondCallMessages.some((m) => m.role === "user" && m.content.includes("emitted no tool calls")),
    ).toBe(true);
    expect(result.finalText).toBe("Done.");
    expect(result.cancelled).toBe(false);
    expect(
      result.events.some(
        (e) => e.type === "status" && typeof e.summary === "string" && e.summary.includes("asking it to continue"),
      ),
    ).toBe(true);
  });

  it("fails honestly when the model keeps announcing work it never starts", async () => {
    vi.mocked(callLLMWithTools).mockResolvedValue({
      text: "Services section done. Next, I'll build the testimonials carousel.",
      toolCalls: [],
      finishReason: "stop",
      model: "test-model",
    });

    const result = await runAgentLoopV2(
      "Build the North Shore Outdoor Co. website",
      fakeTransport,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
        maxSteps: 10,
      },
    );

    // Bounded nudges (2), then an honest stop — never a silent "finished".
    // 2026-12-17: a stall is a genuine failure, never a user cancellation
    // — see agent-loop-v2.ts's isGenuineUserCancel for the broader fix
    // this generalizes (a live qualification run with no genuine Stop
    // settled "cancelled" from exactly this path).
    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(3);
    expect(result.cancelled).toBe(false);
    expect(result.failedHonestly).toContain("no tool calls");
    expect(result.finalText).toContain("stopped mid-build");
    expect(result.events.some((e) => e.type === "finished")).toBe(true);
  });

  it("still accepts a plain prose reply as the final answer", async () => {
    vi.mocked(callLLMWithTools).mockResolvedValue({
      text: "Done — the site is complete.",
      toolCalls: [],
      finishReason: "stop",
      model: "test-model",
    });

    const result = await runAgentLoopV2(
      "Build the North Shore Outdoor Co. website",
      fakeTransport,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(1);
    expect(result.finalText).toBe("Done — the site is complete.");
    expect(result.cancelled).toBe(false);
  });
});

describe("runAgentLoopV2 — prose approval-ask stall guard", () => {
  // The exact #551 failure: the model asked for approval in prose instead
  // of emitting the approval-gated files.write tool call, and the run
  // settled "Complete" with zero mutations.
  const APPROVAL_ASK =
    "I'm ready to update index.html by adding <!-- marker --> as the very first line of the file. " +
    "Since this requires modifying workspace files, please confirm and give approval to apply the change.";

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("routes a prose approval-ask to the nudge path, not final", () => {
    const r = resolveZeroToolCalls(APPROVAL_ASK, 0);
    expect(r.action).toBe("nudge");
    if (r.action === "nudge") {
      expect(r.nudgeMessage).toContain("files.write");
      expect(r.nudgeMessage).toContain("don't create approval cards");
    }
  });

  it("routes present-continuous work claims to the nudge path", () => {
    expect(
      resolveZeroToolCalls("Thanks for the approval. I'm adding the comment as the first line.", 0).action,
    ).toBe("nudge");
    expect(resolveZeroToolCalls("I'm updating the header styles now.", 0).action).toBe("nudge");
  });

  it("fails honestly — never completes — when nudges are exhausted", () => {
    const r = resolveZeroToolCalls(APPROVAL_ASK, 2);
    expect(r.action).toBe("fail");
    if (r.action === "fail") {
      expect(r.failureMessage).toContain("no approval card was created");
      expect(r.failureMessage).toContain("no files were changed");
    }
  });

  it("still treats plain prose as final", () => {
    expect(resolveZeroToolCalls("Done — the site is complete.", 0).action).toBe("final");
    expect(resolveZeroToolCalls("Which file should I update?", 0).action).toBe("final");
  });

  it("treats conversational check-ins as final on non-execution turns", () => {
    // Greptile P1 on PR #757: the approval phrases also match legitimate
    // final replies and clarification questions. On a turn that was not
    // dispatched as an execution request, they must end the run — a
    // nudge would force a file-change request the user never made, and
    // repeated matches turn a normal conversation into a failed
    // mutation run.
    const finalReplies = [
      "I recommend a dark background. How does that sound?",
      "Here are a few palette directions — sound good?",
      "Want me to proceed with any of these ideas?",
      "If you're ready, we can look at the layout next.",
    ];
    for (const text of finalReplies) {
      expect(resolveZeroToolCalls(text, 0, { executionRequested: false }).action, text).toBe("final");
      expect(resolveZeroToolCalls(text, 2, { executionRequested: false }).action, text).toBe("final");
    }
    // The same wording on an execution turn stays a nudge — the model
    // was asked to mutate and must emit the gated tool call.
    expect(
      resolveZeroToolCalls("Here's the plan for the landing page. Shall I proceed?", 0, {
        executionRequested: true,
      }).action,
    ).toBe("nudge");
    // Ongoing-work claims are lies regardless of turn type.
    expect(
      resolveZeroToolCalls("I'm updating the header styles now.", 0, { executionRequested: false }).action,
    ).toBe("nudge");
  });

  it("routes a prose lookup approval-ask to the search nudge path on ANY turn type (Defect A)", () => {
    // The production incident reply: a narration + "May I proceed?" —
    // web search needs no approval, so the ask is a stall even on a
    // turn that was not dispatched as an execution request.
    const incident =
      "Sure, I'll look up the capital of France with a web search and include the sources. May I proceed?";
    const r = resolveZeroToolCalls(incident, 0, { executionRequested: false });
    expect(r.action).toBe("nudge");
    if (r.action === "nudge") {
      expect(r.nudgeMessage).toContain("web_search");
    }
    expect(resolveZeroToolCalls("Shall I search for the latest prices?", 0).action).toBe("nudge");
    expect(resolveZeroToolCalls("Want me to look it up?", 0, { executionRequested: false }).action).toBe(
      "nudge",
    );
    // Exhausted nudges fail honestly — never a completed narration.
    const exhausted = resolveZeroToolCalls(incident, 2, { executionRequested: false });
    expect(exhausted.action).toBe("fail");
    if (exhausted.action === "fail") {
      expect(exhausted.failureMessage).toContain("no search was performed");
    }
    // A bare proceed ask with NO lookup context stays a final reply on
    // a non-execution turn (plan check-ins are legitimate conversation).
    expect(
      resolveZeroToolCalls("Here's the plan for the landing page. Shall I proceed?", 0, {
        executionRequested: false,
      }).action,
    ).toBe("final");
  });

  it("routes ACT-mode deferral phrasing to the nudge path (explicit build requests)", () => {
    // The 2026-10-30 Studio regression: an explicit "build my website"
    // request got a plan + a prose approval ask ("...then ask for your
    // approval to write it to the project. How does that sound?") — no
    // tool call, no approval card, run settled "Complete" untouched.
    const deferrals = [
      "I can't create the file on this turn, but if you're ready, I'll draft the initial index.html content with these sections and the base styling, then ask for your approval to write it to the project. How does that sound?",
      "Here's the plan for the landing page. Shall I proceed?",
      "I can write index.html for you — want me to go ahead?",
      "Ready when you are — confirm and I'll create the file.",
    ];
    for (const text of deferrals) {
      expect(resolveZeroToolCalls(text, 0).action, text).toBe("nudge");
    }
    // Exhausted nudges still fail honestly, never complete.
    expect(resolveZeroToolCalls(deferrals[0], 2).action).toBe("fail");
  });

  it("fails the run honestly when the model keeps asking for approval in prose", async () => {
    vi.mocked(callLLMWithTools).mockResolvedValue({
      text: APPROVAL_ASK,
      toolCalls: [],
      finishReason: "stop",
      model: "test-model",
    });

    const result = await runAgentLoopV2(
      "Add an HTML comment as the first line of index.html",
      fakeTransport,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
        maxSteps: 10,
        // The kernel dispatches this explicit change request as an
        // execution turn — the prose approval-ask guard only applies
        // there (chat turns can legitimately end on a check-in).
        requireToolCallOnFirstStep: true,
      },
    );

    // 1 initial + 2 nudges, then honest failure — never "completed".
    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(3);
    expect(result.cancelled).toBe(false);
    expect(result.failedHonestly).toContain("no approval card was created");
    expect(result.finalText).toBe(result.failedHonestly);

    // The nudge told the model exactly what to do: emit the tool call.
    const secondCallMessages = vi.mocked(callLLMWithTools).mock.calls[1][1] as Array<{
      role: string;
      content: string;
    }>;
    expect(
      secondCallMessages.some((m) => m.role === "user" && m.content.includes("files.write")),
    ).toBe(true);
  });

  it("accepts a design check-in as the final answer on a non-execution turn", async () => {
    // Full-loop regression for the Greptile P1: a conversational reply
    // must not be nudged into a file-write request when the turn was
    // never an execution request.
    vi.mocked(callLLMWithTools).mockResolvedValue({
      text: "I recommend a dark background. How does that sound?",
      toolCalls: [],
      finishReason: "stop",
      model: "test-model",
    });

    const result = await runAgentLoopV2(
      "Which background color fits a coffee shop site?",
      fakeTransport,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(1);
    expect(result.finalText).toBe("I recommend a dark background. How does that sound?");
    expect(result.cancelled).toBe(false);
    expect(result.failedHonestly).toBeUndefined();
  });
});

describe("runAgentLoopV2 — required first tool call (immediate execution)", () => {
  // Release-blocker regression (2026-10-29): an execution-required Studio
  // build opened with a text-only QUALITY-marker reply and toolCalls:[] —
  // the Gemini adapter never received the "required" tool choice, and the
  // loop accepted the stage declaration as the final answer. The run must
  // hold "required" until a tool call is actually emitted, and a
  // text-only reply before the first call can never resolve "final".
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  const execCfg = {
    model: "gemini-2.5-flash",
    systemPrompt: "You are LiTT.",
    executionMode: "auto" as const,
    enableBuildFix: false,
    requireToolCallOnFirstStep: true,
  };

  function callToolChoice(index: number): string | undefined {
    const opts = vi.mocked(callLLMWithTools).mock.calls[index]?.[3] as
      | { toolChoice?: string }
      | undefined;
    return opts?.toolChoice;
  }

  it("resolveZeroToolCalls: pending required call nudges then fails — never 'final'", () => {
    expect(
      resolveZeroToolCalls("QUALITY: understand — captured the brief.", 0, {
        requiredToolCallPending: true,
      }).action,
    ).toBe("nudge");
    expect(
      resolveZeroToolCalls("Done — the site is complete.", 1, {
        requiredToolCallPending: true,
      }).action,
    ).toBe("nudge");
    const exhausted = resolveZeroToolCalls("Done.", 2, { requiredToolCallPending: true });
    expect(exhausted.action).toBe("fail");
    // Without the flag the same plain prose stays a final answer.
    expect(resolveZeroToolCalls("Done.", 0).action).toBe("final");
    expect(resolveZeroToolCalls("QUALITY: understand — noted.", 0).action).toBe("final");
  });

  it("a text-only QUALITY-marker first reply is nudged back to execution, then a real write lands", async () => {
    const writeFile = vi.fn().mockResolvedValue(undefined);
    const transport = {
      ...fakeTransport,
      writeFile,
      readFile: vi.fn(async () => ({ content: "<html>Built.</html>", size: 18 })),
      createCheckpointBeforeMutation: vi.fn().mockResolvedValue(null),
    } as unknown as WorkspaceTransport;

    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "QUALITY: understand — a landing page for the coffee brand.",
        toolCalls: [],
        finishReason: "stop",
        model: "gemini-2.5-flash",
      })
      .mockResolvedValueOnce({
        text: "QUALITY: build — writing index.html",
        toolCalls: [{
          toolCallId: "tc-exec-1",
          toolId: "files.write",
          inputs: { projectId: "p-test", path: "index.html", content: "<html>Built.</html>" },
        }],
        finishReason: "tool_calls",
        model: "gemini-2.5-flash",
      })
      .mockResolvedValueOnce({
        text: "Built the landing page.",
        toolCalls: [],
        finishReason: "stop",
        model: "gemini-2.5-flash",
      });

    const result = await runAgentLoopV2("build my coffee landing page", transport, execCfg);

    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(3);
    // "required" is held until a tool call is actually emitted, then "auto".
    expect(callToolChoice(0)).toBe("required");
    expect(callToolChoice(1)).toBe("required");
    expect(callToolChoice(2)).toBe("auto");

    // The text-only reply produced a nudge, not a final answer.
    const secondCallMessages = vi.mocked(callLLMWithTools).mock.calls[1][1] as Array<{
      role: string;
      content: string;
    }>;
    expect(
      secondCallMessages.some((m) => m.role === "user" && m.content.includes("emit the tool calls")),
    ).toBe(true);

    // One explicit build prompt → one real file write.
    expect(writeFile).toHaveBeenCalledWith("index.html", "<html>Built.</html>");
    expect(result.toolCalls.some((t) => t.toolId === "files.write" && t.success)).toBe(true);
    expect(result.failedHonestly).toBeUndefined();
    expect(result.finalText).toBe("Built the landing page.");
  });

  it("fails honestly — never 'final' — when the model never emits a tool call", async () => {
    vi.mocked(callLLMWithTools).mockResolvedValue({
      text: "QUALITY: understand — planning the site structure.",
      toolCalls: [],
      finishReason: "stop",
      model: "gemini-2.5-flash",
    });

    const result = await runAgentLoopV2("build my landing page", fakeTransport, {
      ...execCfg,
      maxSteps: 10,
    });

    // 1 initial + 2 bounded nudges, then an honest failure.
    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(3);
    for (let i = 0; i < 3; i++) expect(callToolChoice(i)).toBe("required");
    expect(result.cancelled).toBe(false);
    expect(result.failedHonestly).toContain("no files were changed");
    expect(result.finalText).toBe(result.failedHonestly);
  });

  it("still accepts plain prose as final when the flag is off", async () => {
    vi.mocked(callLLMWithTools).mockResolvedValue({
      text: "Done — the site is complete.",
      toolCalls: [],
      finishReason: "stop",
      model: "test-model",
    });

    const result = await runAgentLoopV2("build a tiny landing page", fakeTransport, {
      model: "test-model",
      systemPrompt: "You are LiTT.",
      executionMode: "act",
      enableBuildFix: false,
    });

    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(1);
    expect(callToolChoice(0)).toBe("auto");
    expect(result.finalText).toBe("Done — the site is complete.");
  });
});

describe("runAgentLoopV2 — user-visible final text (chat beauty, 2026-11-11)", () => {
  // Production defect: a quality-gated run's final answer reached the
  // persisted transcript (and therefore BOTH the docked chat and the
  // Global overlay) with its internal stage declarations still in the
  // text — "QUALITY: understand — … / QUALITY: plan — …" as the visible
  // reply prefix. The markers are machine evidence: they must still be
  // harvested for the gate, but the user-visible finalText must be the
  // answer only.
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("strips QUALITY stage declarations from finalText while the gate still sees them", async () => {
    vi.mocked(callLLMWithTools).mockResolvedValue({
      text:
        "QUALITY: understand — The user wants the project's file list.\n" +
        "QUALITY: plan — Answer from the workspace listing.\n" +
        "\n" +
        "Your project contains index.html and an assets folder.",
      toolCalls: [],
      finishReason: "stop",
      model: "gemini-2.5-flash",
    });

    const result = await runAgentLoopV2(
      "List the files in this project",
      fakeTransport,
      {
        model: "gemini-2.5-flash",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
        isStaticWorkspace: true,
        qualityLoop: {
          enabled: true,
          runId: "quality-visible-text",
          projectId: "p-test",
          userId: "u-test",
          userRequest: "List the files in this project",
          taskScope: "inspection",
        },
      },
    );

    expect(result.finalText).toBe("Your project contains index.html and an assets folder.");
    expect(result.finalText).not.toContain("QUALITY:");
    // The declarations were still harvested as gate evidence — the
    // inspection-scope verdict passes on understand + plan.
    expect(result.qualityLoop?.verdict.ok).toBe(true);
  });
});

describe("runAgentLoopV2 — persistEvent hook (item 5a)", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
    vi.mocked(callLLMWithTools).mockResolvedValue({
      text: "Done.",
      toolCalls: [],
      finishReason: "stop",
      model: "test-model",
    });
  });

  it("offers loop events to persistEvent in emit order", async () => {
    const seen: ProgressEvent[] = [];
    const result = await runAgentLoopV2(
      "build a tiny landing page",
      fakeTransport,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
        persistEvent: async (event) => {
          seen.push(event);
        },
      },
    );

    expect(result.cancelled).toBe(false);
    // The persistence chain drains asynchronously after the loop returns —
    // wait for the final event rather than assuming it already landed.
    const deadline = Date.now() + 10_000;
    while (!seen.some((e) => e.type === "finished") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    // The hook is offered the loop's full event stream in emit order.
    // (Filtering stream noise is the mapping layer's job — see
    // progress-event-persistence.test.ts.)
    expect(seen.map((e) => e.type)).toEqual(result.events.map((e) => e.type));
  });

  it("a rejecting persistEvent never breaks the run", async () => {
    const errors: unknown[] = [];
    const consoleSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args);
    });
    try {
      const result = await runAgentLoopV2(
        "build a tiny landing page",
        fakeTransport,
        {
          model: "test-model",
          systemPrompt: "You are LiTT.",
          executionMode: "act",
          enableBuildFix: false,
          persistEvent: async () => {
            throw new Error("db down");
          },
        },
      );
      expect(result.cancelled).toBe(false);
      expect(result.events.some((e) => e.type === "finished")).toBe(true);
      // The failure was logged, not thrown.
      expect(errors.length).toBeGreaterThan(0);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("is optional — the loop behaves identically without it", async () => {
    const result = await runAgentLoopV2(
      "build a tiny landing page",
      fakeTransport,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );
    expect(result.cancelled).toBe(false);
    expect(result.events.some((e) => e.type === "finished")).toBe(true);
  });
});

describe("runAgentLoopV2 — build capability guard", () => {
  const transportWithRead = {
    workspaceId: "ws-test",
    userId: "u-test",
    workspaceRoot: "/tmp/test",
    projectId: "p-test",
    readFile: vi.fn(async () => ({ content: "hello", size: 5 })),
    createCheckpointBeforeMutation: vi.fn(async () => null),
  } as unknown as WorkspaceTransport;

  beforeEach(async () => {
    vi.mocked(callLLMWithTools).mockReset();
    // Reset registry learning so the guard test starts from seed state.
    const { _resetModelRegistryForTests } = await import("./model-registry");
    const { _resetProviderHealthForTests } = await import("./provider-registry");
    _resetModelRegistryForTests();
    _resetProviderHealthForTests();
  });

  function readOnlyStep(model: string, provider: string, n: number) {
    return {
      text: "",
      toolCalls: [{
        toolCallId: `tc-read-${n}`,
        toolId: "files.read",
        inputs: { projectId: "p-test", path: "index.html" },
      }],
      finishReason: "tool_calls",
      model,
      provider,
    };
  }

  function verifiedWriteTransport(writeFile: (path: string, content: string) => Promise<void>, content: () => string) {
    return {
      ...transportWithRead,
      writeFile,
      readFile: vi.fn(async () => ({ content: content(), size: content().length })),
      createCheckpointBeforeMutation: vi.fn(async (label: string) => ({ checkpointId: "cp-1", label, gitSha: "a".repeat(40) })),
      gitStatus: vi.fn(async () => ({
        branch: "main", ahead: 0, behind: 0, staged: [], untracked: [],
        modified: content() === "hello" ? [] : ["index.html"],
        clean: content() === "hello",
      })),
    } as unknown as WorkspaceTransport;
  }

  it("requires a tool call after reads until a build write lands", async () => {
    let saved = "hello";
    const writeFile = vi.fn(async (_path: string, content: string) => { saved = content; });
    const transport = verifiedWriteTransport(writeFile, () => saved);
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(readOnlyStep("nvidia/nemotron-3.5-super-vl:free", "openrouter", 1))
      .mockResolvedValueOnce({
        text: "[]", toolCalls: [], finishReason: "stop",
        model: "@cf/mistralai/mistral-small-3.1-24b-instruct", provider: "cloudflare",
      })
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{
          toolCallId: "tc-write", toolId: "files.write",
          inputs: { projectId: "p-test", path: "index.html", content: "<h1>Updated</h1>" },
        }],
        finishReason: "tool_calls",
        model: "@cf/mistralai/mistral-small-3.1-24b-instruct", provider: "cloudflare",
      })
      .mockResolvedValueOnce({
        text: "Done.", toolCalls: [], finishReason: "stop",
        model: "@cf/mistralai/mistral-small-3.1-24b-instruct", provider: "cloudflare",
      });

    const result = await runAgentLoopV2("Update the existing site footer and save index.html", transport, {
      systemPrompt: "You are LiTT.", executionMode: "auto", enableBuildFix: false,
      isStaticWorkspace: true, maxSteps: 8, requireToolCallOnFirstStep: true,
      buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 },
    });

    expect(vi.mocked(callLLMWithTools).mock.calls[1][3]).toMatchObject({ toolChoice: "required" });
    expect(writeFile).toHaveBeenCalledWith("index.html", "<h1>Updated</h1>");
    expect(result.failedHonestly).toBeUndefined();
  });

  it("keeps a BUILD tool call required after a failed file write", async () => {
    const writeFile = vi.fn(async () => { throw new Error("disk full"); });
    const transport = { ...transportWithRead, writeFile } as unknown as WorkspaceTransport;
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "", toolCalls: [{ toolCallId: "failed-write", toolId: "files.write",
          inputs: { projectId: "p-test", path: "index.html", content: "new" } }],
        finishReason: "tool_calls", model: "gemini-2.5-flash", provider: "gemini",
      })
      .mockResolvedValue({
        text: "Done.", toolCalls: [], finishReason: "stop",
        model: "gemini-2.5-flash", provider: "gemini",
      });

    const result = await runAgentLoopV2("Build and save index.html", transport, {
      systemPrompt: "You are LiTT.", executionMode: "auto", enableBuildFix: false,
      isStaticWorkspace: true, maxSteps: 8, buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 },
    });

    expect(vi.mocked(callLLMWithTools).mock.calls[1][3]).toMatchObject({ toolChoice: "required" });
    expect(result.failedHonestly).toBeDefined();
  });

  it("does not count an unpersisted file write as a completed BUILD", async () => {
    const transport = { ...transportWithRead, writeFile: vi.fn(async () => undefined) } as unknown as WorkspaceTransport;
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "", toolCalls: [{ toolCallId: "false-write", toolId: "files.write",
          inputs: { projectId: "p-test", path: "index.html", content: "new" } }],
        finishReason: "tool_calls", model: "gemini-2.5-flash", provider: "gemini",
      })
      .mockResolvedValue({
        text: "Done.", toolCalls: [], finishReason: "stop",
        model: "gemini-2.5-flash", provider: "gemini",
      });

    const result = await runAgentLoopV2("Build and save index.html", transport, {
      systemPrompt: "You are LiTT.", executionMode: "auto", enableBuildFix: false,
      isStaticWorkspace: true, maxSteps: 8, buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 },
    });

    expect(vi.mocked(callLLMWithTools).mock.calls[1][3]).toMatchObject({ toolChoice: "required" });
    expect(result.failedHonestly).toBeDefined();
  });

  it("still requires a tool call after a failed build write", async () => {
    const writeFile = vi.fn()
      .mockRejectedValueOnce(new Error("disk unavailable"))
      .mockResolvedValueOnce(undefined);
    const transport = { ...transportWithRead, writeFile } as unknown as WorkspaceTransport;
    const writeCall = (id: string) => ({
      text: "",
      toolCalls: [{
        toolCallId: id,
        toolId: "files.write",
        inputs: { projectId: "p-test", path: "index.html", content: "<h1>Recovered</h1>" },
      }],
      finishReason: "tool_calls",
      model: "gemini-2.5-flash",
      provider: "gemini",
    });
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(writeCall("tc-failed-write"))
      .mockResolvedValueOnce({ text: "Done.", toolCalls: [], finishReason: "stop", model: "gemini-2.5-flash", provider: "gemini" })
      .mockResolvedValueOnce(writeCall("tc-recovery-write"))
      .mockResolvedValueOnce({ text: "Done.", toolCalls: [], finishReason: "stop", model: "gemini-2.5-flash", provider: "gemini" });

    const result = await runAgentLoopV2("Build a landing page and save index.html", transport, {
      systemPrompt: "You are LiTT.",
      executionMode: "auto",
      enableBuildFix: false,
      isStaticWorkspace: true,
      maxSteps: 8,
      requireToolCallOnFirstStep: true,
      buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 },
    });

    expect(vi.mocked(callLLMWithTools).mock.calls[1][3]).toMatchObject({ toolChoice: "required" });
    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(result.failedHonestly).toBeUndefined();
  });

  it("rules out a read-only model after 3 zero-write steps and switches the build model", async () => {
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(readOnlyStep("cohere/north-mini-code:free", "openrouter", 1))
      .mockResolvedValueOnce(readOnlyStep("cohere/north-mini-code:free", "openrouter", 2))
      .mockResolvedValueOnce(readOnlyStep("cohere/north-mini-code:free", "openrouter", 3))
      .mockResolvedValue({
        text: "Done — wrote the files.",
        toolCalls: [],
        finishReason: "stop",
        model: "gemini-2.5-flash",
        provider: "gemini",
      });

    const result = await runAgentLoopV2(
      "build a tiny landing page",
      transportWithRead,
      {
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
        maxSteps: 10,
        buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 },
      },
    );

    // Guard fired: structured evidence event naming the incompatible model.
    const incompatible = result.events.filter((e) => e.type === "build_model_incompatible");
    expect(incompatible).toHaveLength(1);
    expect(incompatible[0]).toMatchObject({
      canonicalId: "openrouter-north-mini-code",
      provider: "openrouter",
      stepsObserved: 3,
      zeroWriteSteps: 3,
      reason: "no_file_write_calls_in_window",
    });

    // The 4th step was routed to the next eligible registry build model —
    // the pinned gemini-2.5-flash is the primary build pick (Nov 2026).
    const fourthCall = vi.mocked(callLLMWithTools).mock.calls[3];
    expect(fourthCall[3]).toMatchObject({ model: "gemini-2.5-flash" });

    // A replacement provider's prose-only completion is rejected after a
    // bounded nudge because this build still has no landed write.
    expect(fourthCall[3]).toMatchObject({ toolChoice: "required" });
    expect(result.failedHonestly).toBeDefined();
    expect(result.modelFailed).toBeUndefined();
  });

  it("fails with NO_BUILD_CAPABLE_MODEL when the build-model chain is exhausted", async () => {
    // The mock honors the model hint: whatever the guard switches to, that
    // model serves the next window — still read-only. The guard walks the
    // whole registry build chain until nothing remains.
    // Vary the read path per step: the loop's repeated-tool-call circuit
    // breaker cancels identical calls with no intervening mutation.
    let stepNo = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async (_systemPrompt, _messages, _tools, opts) => {
      const hinted = (opts as { model?: string } | undefined)?.model;
      const model = hinted ?? "cohere/north-mini-code:free";
      const provider = model.startsWith("gemini") ? "gemini" : "openrouter";
      stepNo += 1;
      return {
        text: "",
        toolCalls: [{ toolCallId: `tc-step-${stepNo}`, toolId: "files.read", inputs: { projectId: "p-test", path: `file-${stepNo}.html` } }],
        finishReason: "tool_calls",
        model,
        provider,
      };
    });

    const result = await runAgentLoopV2(
      "build a tiny landing page",
      transportWithRead,
      {
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
        maxSteps: 40,
        buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 },
      },
    );

    expect(result.modelFailed).toBe("NO_BUILD_CAPABLE_MODEL");
    expect(result.modelFailureText).toContain("No build-capable model is available");
    // Chain: north-mini-code → gemini-2.5-flash → gemini-flash →
    // gemini-flash-lite → gemini-3.5-flash-lite →
    // nemotron-3.5-lightning → nemotron-3-super →
    // gemma-4-26b → nemotron-3-ultra → gemma-4-31b → gemini-2.5-pro →
    // exhausted. (gemini-2.5-flash-lite demoted 2026-12-01: its provisional
    // build promotion failed its proof run — deploy-first on an empty
    // workspace — so it no longer enters the build chain. The gemini lite
    // tier joined 2026-12-01 for the production-ineligible 2.5 generation.)
    // 11 windows × 3 steps = 33 calls, bounded far below maxSteps.
    // (qwen3.8-27b:free is tool-capable but not run-proven as a file
    // writer, so it never enters the build chain.)
    expect(vi.mocked(callLLMWithTools).mock.calls.length).toBe(33);
  });

  it("resets the window when the model finally writes", async () => {
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(readOnlyStep("gemini-flash-latest", "gemini", 1))
      .mockResolvedValueOnce(readOnlyStep("gemini-flash-latest", "gemini", 2))
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{
          toolCallId: "tc-write-1",
          toolId: "files.write",
          inputs: { projectId: "p-test", path: "index.html", content: "<h1>hi</h1>" },
        }],
        finishReason: "tool_calls",
        model: "gemini-flash-latest",
        provider: "gemini",
      })
      .mockResolvedValueOnce({
        text: "Done.",
        toolCalls: [],
        finishReason: "stop",
        model: "gemini-flash-latest",
        provider: "gemini",
      });

    let saved = "hello";
    const writeFile = vi.fn(async (_path: string, content: string) => { saved = content; });
    const transport = verifiedWriteTransport(writeFile, () => saved);

    const result = await runAgentLoopV2(
      "build a tiny landing page",
      transport,
      {
        systemPrompt: "You are LiTT.",
        executionMode: "auto",
        enableBuildFix: false,
        maxSteps: 10,
        buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 },
      },
    );

    // Two read-only steps then a write: guard never fired, no model switch.
    expect(result.events.some((e) => e.type === "build_model_incompatible")).toBe(false);
    expect(writeFile).toHaveBeenCalled();
    expect(result.finalText).toBe("Done.");
  });

  it("the switched build model writes files — guard triggers, next model writes, files land", async () => {
    let saved = "hello";
    const writeFile = vi.fn(async (_path: string, content: string) => { saved = content; });
    const transport = verifiedWriteTransport(writeFile, () => saved);

    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(readOnlyStep("cohere/north-mini-code:free", "openrouter", 1))
      .mockResolvedValueOnce(readOnlyStep("cohere/north-mini-code:free", "openrouter", 2))
      .mockResolvedValueOnce(readOnlyStep("cohere/north-mini-code:free", "openrouter", 3))
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{
          toolCallId: "tc-write-1",
          toolId: "files.write",
          inputs: { projectId: "p-test", path: "index.html", content: "<h1>hi</h1>" },
        }],
        finishReason: "tool_calls",
        model: "gemini-2.5-flash",
        provider: "gemini",
      })
      .mockResolvedValue({
        text: "Done.",
        toolCalls: [],
        finishReason: "stop",
        model: "gemini-2.5-flash",
        provider: "gemini",
      });

    const result = await runAgentLoopV2(
      "build a tiny landing page",
      transport,
      {
        systemPrompt: "You are LiTT.",
        executionMode: "auto",
        enableBuildFix: false,
        maxSteps: 10,
        buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 },
      },
    );

    // The guard fired on the read-only model and switched the build model.
    const incompatible = result.events.filter((e) => e.type === "build_model_incompatible");
    expect(incompatible).toHaveLength(1);
    expect(incompatible[0]).toMatchObject({ canonicalId: "openrouter-north-mini-code" });
    const fourthCall = vi.mocked(callLLMWithTools).mock.calls[3];
    expect(fourthCall[3]).toMatchObject({ model: "gemini-2.5-flash" });

    // The switched model emitted a file write and it actually executed.
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(writeFile).toHaveBeenCalledWith("index.html", "<h1>hi</h1>");
    expect(result.toolCalls.some((t) => t.toolId === "files.write" && t.success)).toBe(true);
    expect(result.modelFailed).toBeUndefined();
    expect(result.finalText).toBe("Done.");
  });

  it("NO_BUILD_CAPABLE_MODEL carries per-model evidence for every model tried", async () => {
    // Same hint-honoring mock as the exhaustion test: whatever model the
    // guard switches to serves the next window, still read-only.
    let stepNo = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async (_systemPrompt, _messages, _tools, opts) => {
      const hinted = (opts as { model?: string } | undefined)?.model;
      const model = hinted ?? "cohere/north-mini-code:free";
      const provider = model.startsWith("gemini") ? "gemini" : "openrouter";
      stepNo += 1;
      return {
        text: "",
        toolCalls: [{ toolCallId: `tc-ev-${stepNo}`, toolId: "files.read", inputs: { projectId: "p-test", path: `ev-${stepNo}.html` } }],
        finishReason: "tool_calls",
        model,
        provider,
      };
    });

    const result = await runAgentLoopV2(
      "build a tiny landing page",
      transportWithRead,
      {
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
        maxSteps: 40,
        buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 },
      },
    );

    expect(result.modelFailed).toBe("NO_BUILD_CAPABLE_MODEL");
    // Per-model evidence: every ruled-out model named with its reason —
    // the failure text must not be a bare "no models available".
    for (const id of [
      "openrouter-north-mini-code",
      "gemini-flash",
      "gemini-2.5-flash",
      "openrouter-gemma-4-31b",
    ]) {
      expect(result.modelFailureText).toContain(id);
    }
    expect(result.modelFailureText).toContain("zero file-writing calls");
    // Structured events back the text: one per ruled-out window.
    const incompatible = result.events.filter((e) => e.type === "build_model_incompatible");
    expect(incompatible.length).toBeGreaterThanOrEqual(4);
  });

  it("stands down after a landed write: post-write preview polling never consumes the chain (J3)", async () => {
    // Staging Journey 3 (2026-11-27, DB-corrected): the run WROTE
    // index.html, then polled preview.status 60 times against a
    // never-started preview — every result the byte-identical
    // { success: true, status: "stopped" }. The purely consecutive
    // zero-write streak read the polls as incapability, walked all
    // nine build models, and settled NO_BUILD_CAPABLE_MODEL on a
    // built site. The guard's question — can any model write? — was
    // already answered by the landed write, so it must stand down.
    let saved = "hello";
    const writeFile = vi.fn(async (_path: string, content: string) => { saved = content; });
    const transport = {
      ...verifiedWriteTransport(writeFile, () => saved),
      getPreviewStatus: vi.fn(async () => ({
        status: "stopped" as const,
        port: null,
        framework: null,
        command: null,
        startedAt: null,
        lastHealthCheck: null,
        error: null,
        errorCode: null,
        logs: [] as string[],
      })),
    } as unknown as WorkspaceTransport;

    // Step 1 writes the page; then 30 preview.status polls — the
    // whole 10-window chain's worth of zero-write steps — then prose.
    let step = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async () => {
      step += 1;
      if (step === 1) {
        return {
          text: "",
          toolCalls: [{
            toolCallId: "tc-write-1",
            toolId: "files.write",
            inputs: { projectId: "p-test", path: "index.html", content: "<h1>Rapid Flow Plumbing</h1>" },
          }],
          finishReason: "tool_calls",
          model: "gemini-2.5-flash",
          provider: "gemini",
        };
      }
      if (step <= 31) {
        return {
          text: "",
          toolCalls: [{ toolCallId: `tc-poll-${step}`, toolId: "preview.status", inputs: {} }],
          finishReason: "tool_calls",
          model: "gemini-2.5-flash",
          provider: "gemini",
        };
      }
      return {
        text: "Your plumbing site is ready.",
        toolCalls: [],
        finishReason: "stop",
        model: "gemini-2.5-flash",
        provider: "gemini",
      };
    });

    const result = await runAgentLoopV2(
      "build a tiny landing page",
      transport,
      {
        systemPrompt: "You are LiTT.",
        executionMode: "auto",
        enableBuildFix: false,
        isStaticWorkspace: true,
        maxSteps: 40,
        buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 },
      },
    );

    expect(writeFile).toHaveBeenCalledTimes(1);
    // Every poll executed — the guard never interrupted the run.
    expect(result.toolCalls.filter((t) => t.toolId === "preview.status")).toHaveLength(30);
    // No window tripped after the write: no model was ruled out,
    // charged, or switched, and the exhaustion verdict is unreachable
    // in this shape (which is also why the Rank 2 evidence-aware
    // verdict text cannot be exercised here — the assembly it guards
    // is never reached once a write has landed).
    expect(result.events.some((e) => e.type === "build_model_incompatible")).toBe(false);
    expect(result.events.some((e) => e.type === "status" && e.summary.includes("Switching build model"))).toBe(false);
    expect(result.modelFailed).toBeUndefined();
    expect(result.finalText).toBe("Your plumbing site is ready.");
  });
});

describe("BUILD resume completion evidence", () => {
  beforeEach(() => vi.mocked(callLLMWithTools).mockReset());

  function resumeInput(): ResumeInput {
    return {
      pausedMessages: [{ role: "user", content: "Build a site" }],
      toolId: "files.mkdir", toolCallId: "mkdir-1", inputs: { path: "assets" }, decision: "approved",
      stepsUsedBeforePause: 1, hadInterveningMutation: false,
      config: { systemPrompt: "Build the site", userId: "u-test", executionMode: "auto", enableBuildFix: false, isStaticWorkspace: true, buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 } },
    };
  }

  it("does not accept a completion claim after only creating a directory", async () => {
    vi.mocked(callLLMWithTools).mockResolvedValue({ text: "Done.", toolCalls: [], finishReason: "stop", model: "test" });
    const transport = { ...fakeTransport, mkdir: vi.fn(async () => ({ created: true })) } as unknown as WorkspaceTransport;
    const result = await resumeAgentLoopV2(resumeInput(), transport);
    expect(result.failedHonestly).toContain("no files were changed");
  });

  it("bounds a resumed read-only run by the build-model chain, not a 3-step death", async () => {
    // P0 R2 superseded the old contract ("fail the resumed run after
    // 3 write-less steps"): the resumed loop now escapes exactly like
    // the initial loop — each write-less window rules out its serving
    // model and switches. The mock honors the hint, so the guard
    // walks the finite registry chain and the run ends with
    // NO_BUILD_CAPABLE_MODEL instead of the old zero-write failure.
    let step = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async (_systemPrompt, _messages, _tools, opts) => {
      const hinted = (opts as { model?: string } | undefined)?.model;
      const model = hinted ?? "cohere/north-mini-code:free";
      const provider = model.startsWith("gemini") ? "gemini" : "openrouter";
      step += 1;
      return { text: "", toolCalls: [{ toolId: "files.read", toolCallId: `read-${step}`, inputs: { projectId: "p-test", path: `page-${step}.html` } }], finishReason: "tool_calls", model, provider };
    });
    const transport = { ...fakeTransport, mkdir: vi.fn(async () => ({ created: true })), readFile: vi.fn(async () => ({ content: "<html/>", size: 7 })) } as unknown as WorkspaceTransport;
    const result = await resumeAgentLoopV2(resumeInput(), transport);
    expect(result.modelFailed).toBe("NO_BUILD_CAPABLE_MODEL");
    // More than one window was tried (the old behavior stopped at 3
    // calls), and the total stays bounded by the chain.
    expect(step).toBeGreaterThan(3);
    expect(step).toBeLessThanOrEqual(36);
  });
});

describe("resumeAgentLoopV2 — approval-resume execution intent", () => {
  // Greptile P1 on PR #757 (round 2): the approvals route rebuilt the
  // resume config without the execution intent — requireToolCallOnFirstStep
  // is inert on resume (the gated call that caused the pause already
  // satisfied it, and the resumed loop always counts a call as emitted) —
  // so a post-approval reply asking for approval in prose with zero tool
  // calls was accepted as the final answer and the requested work silently
  // stopped. Execution intent now rides its own flag (executionRequested),
  // carried through approval resumes.
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const PROSE_ASK =
    "The next step modifies workspace files, so I need your approval to write the next file. How does that sound?";

  const execTransport = {
    ...fakeTransport,
    writeFile: vi.fn(async () => ({ saved: true })),
    readFile: vi.fn(async () => ({ content: "<html><body>Built site</body></html>", size: 40 })),
    listFiles: vi.fn(async () => ({ entries: [{ name: "index.html", type: "file" }] })),
  } as unknown as WorkspaceTransport;

  function writeResume(config?: Partial<ResumeInput["config"]>): ResumeInput {
    return {
      pausedMessages: [{ role: "user", content: "Build a roofing site" }],
      toolId: "files.write",
      toolCallId: "tc-write-1",
      inputs: { projectId: "p-test", path: "index.html", content: "<html><body>Built site</body></html>" },
      decision: "approved",
      stepsUsedBeforePause: 1,
      hadInterveningMutation: false,
      config: {
        systemPrompt: "You are LiTT.",
        userId: "u-test",
        executionMode: "act",
        enableBuildFix: false,
        isStaticWorkspace: true,
        executionRequested: true,
        ...config,
      },
    };
  }

  it("nudges a post-approval prose approval-ask back to execution — never 'final'", async () => {
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({ text: PROSE_ASK, toolCalls: [], finishReason: "stop", model: "test" })
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{ toolId: "files.read", toolCallId: "read-1", inputs: { projectId: "p-test", path: "index.html" } }],
        finishReason: "tool_calls",
        model: "test",
      })
      .mockResolvedValueOnce({ text: "Done.", toolCalls: [], finishReason: "stop", model: "test" });

    const result = await resumeAgentLoopV2(writeResume(), execTransport);

    // Without the carried intent the first reply resolved "final" and the
    // run ended — the silent-resume bug. Now it nudges, the emitted call
    // executes, and the run completes with the real answer.
    expect(vi.mocked(callLLMWithTools).mock.calls.length).toBeGreaterThanOrEqual(3);
    const nudgedMessages = vi.mocked(callLLMWithTools).mock.calls[1][1] as Array<{
      role: string;
      content: string;
    }>;
    expect(
      nudgedMessages.some((m) => m.role === "user" && m.content.includes("don't create approval cards")),
    ).toBe(true);
    expect(result.finalText).toBe("Done.");
    expect(result.failedHonestly).toBeUndefined();
  });

  it("fails honestly — never completes — when the post-approval model keeps asking in prose", async () => {
    vi.mocked(callLLMWithTools).mockResolvedValue({
      text: PROSE_ASK,
      toolCalls: [],
      finishReason: "stop",
      model: "test",
    });

    const result = await resumeAgentLoopV2(writeResume(), execTransport);

    // 1 initial + 2 bounded nudges, then an honest failure — the run can
    // never report "Complete" for work that stopped on a prose ask.
    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(3);
    expect(result.failedHonestly).toContain("no approval card was created");
    expect(result.finalText).toBe(result.failedHonestly);
  });

  it("keeps the guard on the requireToolCallOnFirstStep fallback path", async () => {
    // Backward compat: callers that set only the legacy flag still get the
    // prose-ask gate — it only ever came from requiresExecution dispatch.
    vi.mocked(callLLMWithTools).mockResolvedValue({
      text: PROSE_ASK,
      toolCalls: [],
      finishReason: "stop",
      model: "test",
    });

    const result = await resumeAgentLoopV2(
      writeResume({ executionRequested: undefined, requireToolCallOnFirstStep: true }),
      execTransport,
    );

    expect(vi.mocked(callLLMWithTools).mock.calls.length).toBeGreaterThan(1);
    expect(result.failedHonestly).toContain("no approval card was created");
  });

  it("keeps conversational check-ins final on a plan-mode resume", async () => {
    vi.mocked(callLLMWithTools).mockResolvedValue({
      text: "Here is the plan for the landing page. How does that sound?",
      toolCalls: [],
      finishReason: "stop",
      model: "test",
    });

    const result = await resumeAgentLoopV2(
      writeResume({ executionMode: "plan" }),
      execTransport,
    );

    // The plan-mode exclusion survives: check-in phrasing is a legitimate
    // final answer, not a missing tool call.
    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(1);
    expect(result.finalText).toBe("Here is the plan for the landing page. How does that sound?");
    expect(result.failedHonestly).toBeUndefined();
  });
});

describe("runAgentLoopV2 — model routing evidence", () => {
  beforeEach(async () => {
    vi.mocked(callLLMWithTools).mockReset();
    vi.unstubAllEnvs();
    const { _resetModelRegistryForTests } = await import("./model-registry");
    const { _resetProviderHealthForTests } = await import("./provider-registry");
    _resetModelRegistryForTests();
    _resetProviderHealthForTests();
    vi.mocked(callLLMWithTools).mockResolvedValue({
      text: "Done.",
      toolCalls: [],
      finishReason: "stop",
      model: "gemini-flash-latest",
      provider: "gemini",
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("emits model_routing with canonicalId + provider and no secret material", async () => {
    vi.stubEnv("GEMINI_API_KEY", "sk-fake-gemini-secret-abc123");

    const result = await runAgentLoopV2(
      "say hi",
      fakeTransport,
      {
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
        maxSteps: 5,
      },
    );

    const routing = result.events.filter((e) => e.type === "model_routing");
    expect(routing).toHaveLength(1);
    expect(routing[0]).toMatchObject({
      provider: "gemini",
      model: "gemini-flash-latest",
      canonicalId: "gemini-flash",
      configSource: "registry",
    });
    expect(typeof (routing[0] as { latencyMs?: unknown }).latencyMs).toBe("number");
    // No secrets in the run evidence payload.
    const payload = JSON.stringify(routing[0]);
    expect(payload).not.toContain("sk-fake-gemini-secret-abc123");
  });
});

/**
 * Persisted-truth read-back coverage for the mutators issue #703 named:
 * files.mkdir, project.insert_asset, image.generate's saved asset, and
 * preview.* — plus the per-claim evidence multi-file builds need. On a
 * gitless (static) workspace this read-back is the ONLY channel that can
 * verify a claimed mutation, so each claim must produce it.
 */
describe("runAgentLoopV2 — mutation read-back coverage (gitless/static workspaces)", () => {
  const PNG_BYTES = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);

  function toolCallReply(toolCallId: string, toolId: string, inputs: Record<string, unknown>) {
    return {
      text: "",
      toolCalls: [{ toolCallId, toolId, inputs }],
      finishReason: "tool_calls",
      model: "test-model",
    };
  }
  const doneReply = { text: "Done.", toolCalls: [], finishReason: "stop", model: "test-model" };

  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("files.mkdir records persisted:true when the directory is really there", async () => {
    const transport = {
      ...fakeTransport,
      mkdir: vi.fn(async () => ({ created: true })),
      listFiles: vi.fn(async (p: string) =>
        p === "." ? { entries: [{ name: "assets", type: "folder" }] } : { entries: [] }),
    } as unknown as WorkspaceTransport;
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(toolCallReply("tc-mkdir", "files.mkdir", { path: "assets" }))
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2("make an assets folder", transport, {
      model: "test-model",
      systemPrompt: "You are LiTT.",
      executionMode: "auto",
      enableBuildFix: false,
    });

    const call = result.toolCalls.find((t) => t.toolId === "files.mkdir");
    expect(call?.success).toBe(true);
    expect(call?.persisted).toBe(true);
    expect(call?.paths).toContain("assets");
  });

  it("files.mkdir records persisted:false when the directory is not there", async () => {
    const transport = {
      ...fakeTransport,
      mkdir: vi.fn(async () => ({ created: true })),
      listFiles: vi.fn(async () => ({ entries: [] })),
    } as unknown as WorkspaceTransport;
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(toolCallReply("tc-mkdir2", "files.mkdir", { path: "assets" }))
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2("make an assets folder", transport, {
      model: "test-model",
      systemPrompt: "You are LiTT.",
      executionMode: "auto",
      enableBuildFix: false,
    });

    expect(result.toolCalls.find((t) => t.toolId === "files.mkdir")?.persisted).toBe(false);
  });


  // project.insert_asset and preview.start sit outside the AUTO
  // auto-approve set — they pause at a gate, then the approved resume
  // executes them (exercising the resume lane's read-back too).
  async function approveGate(
    paused: Awaited<ReturnType<typeof runAgentLoopV2>>,
    transport: WorkspaceTransport,
  ) {
    const gate = paused.pendingApproval;
    expect(gate).toBeDefined();
    return resumeAgentLoopV2({
      pausedMessages: gate!.pausedMessages,
      toolId: gate!.toolId,
      toolCallId: gate!.toolCallId,
      inputs: gate!.inputs,
      decision: "approved",
      config: {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "auto",
        enableBuildFix: false,
      },
      stepsUsedBeforePause: gate!.stepsUsedAtPause ?? 1,
      hadInterveningMutation: gate!.hadInterveningMutationAtPause ?? false,
      priorToolCalls: gate!.priorToolCalls,
    }, transport);
  }

  it("an approval pause carries the pre-pause mutation history into the resumed run's evidence", async () => {
    // files.write auto-approves and runs FIRST; preview.start then pauses.
    // The pre-pause write's read-back evidence must survive the boundary —
    // otherwise a contradicted pre-pause claim can be masked post-resume.
    const disk = new Map<string, string>();
    const transport = {
      ...fakeTransport,
      writeFile: vi.fn(async (path: string, content: string) => {
        disk.set(path, content);
        return { saved: true };
      }),
      readFile: vi.fn(async (path: string) => {
        const content = disk.get(path);
        if (content === undefined) throw new Error("readFile failed (404): not found");
        return { content, size: content.length };
      }),
      startPreview: vi.fn(async () => ({
        workspaceId: "ws-test", status: "ready", port: 3000,
        framework: "static", command: "serve", startedAt: Date.now(),
      })),
      getPreviewStatus: vi.fn(async () => ({
        status: "ready", port: 3000, framework: "static", command: "serve",
        startedAt: Date.now(), lastHealthCheck: Date.now(),
        error: null, errorCode: null, logs: [],
      })),
    } as unknown as WorkspaceTransport;
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(toolCallReply("tc-w", "files.write", { projectId: "p-test", path: "index.html", content: "<html>ok</html>" }))
      .mockResolvedValueOnce(toolCallReply("tc-p", "preview.start", { projectId: "p-test" }))
      .mockResolvedValueOnce(doneReply);

    const paused = await runAgentLoopV2("write the file then start preview", transport, {
      model: "test-model",
      systemPrompt: "You are LiTT.",
      executionMode: "auto",
      enableBuildFix: false,
    });

    // The paused run's own log has the pre-pause write; the gate record
    // must carry it across the boundary for the resumed run.
    expect(paused.toolCalls.some((t) => t.toolId === "files.write" && t.persisted === true)).toBe(true);
    expect(paused.pendingApproval?.priorToolCalls?.some((t) => t.toolId === "files.write")).toBe(true);

    const resumed = await approveGate(paused, transport);

    // The resumed run's evidence covers the WHOLE run — the pre-pause
    // verified write AND the resumed-lane preview claim are both visible.
    expect(resumed.toolCalls.some((t) => t.toolId === "files.write" && t.persisted === true)).toBe(true);
    expect(resumed.toolCalls.some((t) => t.toolId === "preview.start" && t.persisted === true)).toBe(true);
  });

  it("project.insert_asset records persisted:true via the returned asset path — binary-safe", async () => {
    let written = "";
    const transport = {
      ...fakeTransport,
      writeBinaryFile: vi.fn(async (path: string) => {
        written = path;
        return { saved: true };
      }),
      listFiles: vi.fn(async (p: string) => {
        if (p === "assets" && written) {
          return { entries: [{ name: written.slice("assets/".length), type: "file" }] };
        }
        return { entries: [] };
      }),
    } as unknown as WorkspaceTransport;
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(toolCallReply("tc-asset", "project.insert_asset", {
        projectId: "p-test",
        url: `data:image/png;base64,${PNG_BYTES.toString("base64")}`,
        name: "hero",
        directory: "assets",
      }))
      .mockResolvedValueOnce(doneReply);

    const paused = await runAgentLoopV2("put this image in the site", transport, {
      model: "test-model",
      systemPrompt: "You are LiTT.",
      executionMode: "auto",
      enableBuildFix: false,
    });
    const result = await approveGate(paused, transport);

    const call = result.toolCalls.find((t) => t.toolId === "project.insert_asset");
    expect(call?.success).toBe(true);
    expect(written).toMatch(/^assets\/hero-.+\.png$/);
    expect(call?.persisted).toBe(true);
    // The real output path — not just the declared directory — is what
    // the diff attribution can corroborate against.
    expect(call?.paths).toContain(written);
  });

  it("preview.start records persisted:true when the status probe reports ready", async () => {
    const transport = {
      ...fakeTransport,
      startPreview: vi.fn(async () => ({
        workspaceId: "ws-test", status: "ready", port: 3000,
        framework: "static", command: "serve", startedAt: Date.now(),
      })),
      getPreviewStatus: vi.fn(async () => ({
        status: "ready", port: 3000, framework: "static", command: "serve",
        startedAt: Date.now(), lastHealthCheck: Date.now(),
        error: null, errorCode: null, logs: [],
      })),
    } as unknown as WorkspaceTransport;
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(toolCallReply("tc-prev", "preview.start", { projectId: "p-test" }))
      .mockResolvedValueOnce(doneReply);

    const paused = await runAgentLoopV2("start the preview", transport, {
      model: "test-model",
      systemPrompt: "You are LiTT.",
      executionMode: "auto",
      enableBuildFix: false,
    });
    const result = await approveGate(paused, transport);

    const call = result.toolCalls.find((t) => t.toolId === "preview.start");
    expect(call?.success).toBe(true);
    expect(call?.persisted).toBe(true);
  });

  it("preview.start records persisted:false when the status probe reports failed", async () => {
    const transport = {
      ...fakeTransport,
      startPreview: vi.fn(async () => ({
        workspaceId: "ws-test", status: "starting", port: 3000,
        framework: "static", command: "serve", startedAt: Date.now(),
      })),
      getPreviewStatus: vi.fn(async () => ({
        status: "failed", port: null, framework: null, command: null,
        startedAt: null, lastHealthCheck: null,
        error: "port closed", errorCode: null, logs: [],
      })),
    } as unknown as WorkspaceTransport;
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(toolCallReply("tc-prev2", "preview.start", { projectId: "p-test" }))
      .mockResolvedValueOnce(doneReply);

    const paused = await runAgentLoopV2("start the preview", transport, {
      model: "test-model",
      systemPrompt: "You are LiTT.",
      executionMode: "auto",
      enableBuildFix: false,
    });
    const result = await approveGate(paused, transport);

    const call = result.toolCalls.find((t) => t.toolId === "preview.start");
    expect(call?.success).toBe(true);
    expect(call?.persisted).toBe(false);
  });

  it("a multi-file build records per-claim persisted evidence — verified and contradicted independently", async () => {
    const disk = new Map<string, string>([
      ["index.html", "<html>ok</html>"],
      ["style.css", "body{}"],
      // The third write claimed bytes that never landed.
      ["app.js", "stale();"],
    ]);
    const transport = {
      ...fakeTransport,
      writeFile: vi.fn(async (path: string, content: string) => {
        if (path !== "app.js") disk.set(path, content);
        return { saved: true };
      }),
      readFile: vi.fn(async (path: string) => {
        const content = disk.get(path);
        if (content === undefined) throw new Error("readFile failed (404): not found");
        return { content, size: content.length };
      }),
    } as unknown as WorkspaceTransport;
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(toolCallReply("tc-a", "files.write", { projectId: "p-test", path: "index.html", content: "<html>ok</html>" }))
      .mockResolvedValueOnce(toolCallReply("tc-b", "files.write", { projectId: "p-test", path: "style.css", content: "body{}" }))
      .mockResolvedValueOnce(toolCallReply("tc-c", "files.write", { projectId: "p-test", path: "app.js", content: "fresh();" }))
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2("build the three files", transport, {
      model: "test-model",
      systemPrompt: "You are LiTT.",
      executionMode: "auto",
      enableBuildFix: false,
    });

    const writes = result.toolCalls.filter((t) => t.toolId === "files.write");
    expect(writes).toHaveLength(3);
    expect(writes.find((t) => t.paths?.includes("index.html"))?.persisted).toBe(true);
    expect(writes.find((t) => t.paths?.includes("style.css"))?.persisted).toBe(true);
    // app.js never landed — since 2026-12-17 the handler's own read-back
    // fails the write outright, so the contradiction surfaces as an honest
    // tool failure rather than a masked success. It must never record
    // persisted:true.
    const dropped = writes.find((t) => t.paths?.includes("app.js"));
    expect(dropped?.success).toBe(false);
    expect(dropped?.persisted).not.toBe(true);
  });
});

// ─── Read-back regression: replay + sequential patches ─────────────

describe("runAgentLoopV2 — replay carries the original persisted verdict", () => {
  function reply(toolCallId: string, toolId: string, inputs: Record<string, unknown>) {
    return { text: "", toolCalls: [{ toolCallId, toolId, inputs }], finishReason: "tool_calls", model: "test-model" };
  }
  const doneReply = { text: "Done.", toolCalls: [], finishReason: "stop", model: "test-model" };

  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("a failover replay logs persisted:true, not an unverifiable claim", async () => {
    // Gitless (static) workspace: the ONLY evidence a mutation persisted
    // is the post-call read-back — the replayed entry used to carry no
    // persisted flag at all, so the run was saved as failed despite the
    // verified write.
    const disk = new Map<string, string>();
    const transport = {
      ...fakeTransport,
      writeFile: vi.fn(async (path: string, content: string) => {
        disk.set(path, content);
        return { saved: true };
      }),
      readFile: vi.fn(async (path: string) => {
        const content = disk.get(path);
        if (content === undefined) throw new Error("readFile failed (404): not found");
        return { content, size: content.length };
      }),
    } as unknown as WorkspaceTransport;

    const inputs = { projectId: "p-test", path: "index.html", content: "<html>ok</html>" };
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(reply("tc-1", "files.write", inputs))
      // A replacement provider re-emits the identical call after failover.
      .mockResolvedValueOnce(reply("tc-2", "files.write", inputs))
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2("write index.html", transport, {
      model: "test-model",
      systemPrompt: "You are LiTT.",
      executionMode: "auto",
      enableBuildFix: false,
    });

    const writes = result.toolCalls.filter((t) => t.toolId === "files.write");
    expect(writes).toHaveLength(2);
    // The mutation really executed once — the second was a replay.
    expect(transport.writeFile).toHaveBeenCalledTimes(1);
    expect(writes[0].persisted).toBe(true);
    expect(writes[1].summary).toContain("skipped");
    // The replay must carry the original read-back verdict — this was
    // undefined before the fix, leaving a successful mutation unverifiable.
    expect(writes[1].persisted).toBe(true);
    // The replayed message must carry the RESULT PAYLOAD, not the
    // ToolCallResult wrapper (would contain toolCallId/success fields).
    // (Round 11: this asserted the tools payload contained "saved" —
    // a word that only appeared in the image.sendToCanvas station
    // description. That consumer is no longer advertised to the loop
    // (its result-id namespace cannot resolve tool-generated results),
    // so the assertion now names the write tool this replay concerns.)
    const thirdCallMessages = JSON.stringify(vi.mocked(callLLMWithTools).mock.calls[2][2] ?? []);
    expect(thirdCallMessages).toContain("files.write");
    expect(thirdCallMessages).not.toContain("tc-2");
  });
});

describe("runAgentLoopV2 — sequential apply_patch read-back", () => {
  function reply(toolCallId: string, toolId: string, inputs: Record<string, unknown>) {
    return { text: "", toolCalls: [{ toolCallId, toolId, inputs }], finishReason: "tool_calls", model: "test-model" };
  }
  const doneReply = { text: "Done.", toolCalls: [], finishReason: "stop", model: "test-model" };

  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  function patchTransport(finalContent: string) {
    return {
      ...fakeTransport,
      applyPatch: vi.fn(async (path: string) => {
        // The call reports success; finalContent is what ACTUALLY landed.
        disk.set(path, finalContent);
        return { applied: true };
      }),
      readFile: vi.fn(async (path: string) => {
        const content = disk.get(path);
        if (content === undefined) throw new Error("readFile failed (404): not found");
        return { content, size: content.length };
      }),
    } as unknown as WorkspaceTransport;
  }

  let disk: Map<string, string>;
  beforeEach(() => { disk = new Map([["f.txt", "A B"]]); });

  it("verifies A→B, B→C, B→D as persisted when the terminal strings landed", async () => {
    const transport = patchTransport("C D");
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(reply("tc-1", "apply_patch", {
        path: "f.txt",
        patches: [
          { search: "A", replace: "B" },
          { search: "B", replace: "C" },
          { search: "B", replace: "D" },
        ],
      }))
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2("patch f.txt", transport, {
      model: "test-model",
      systemPrompt: "You are LiTT.",
      executionMode: "auto",
      enableBuildFix: false,
    });

    const patch = result.toolCalls.find((t) => t.toolId === "apply_patch");
    expect(patch?.success).toBe(true);
    // Before the fix every intermediate replacement had to survive —
    // "B" is gone from "C D", so a correct patch read back as failed.
    expect(patch?.persisted).toBe(true);
  });

  it("still contradicts a patch whose terminal replacement never landed", async () => {
    const transport = patchTransport("C B"); // the B→D step never persisted
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(reply("tc-1", "apply_patch", {
        path: "f.txt",
        patches: [
          { search: "A", replace: "B" },
          { search: "B", replace: "C" },
          { search: "B", replace: "D" },
        ],
      }))
      .mockResolvedValueOnce(doneReply);

    const result = await runAgentLoopV2("patch f.txt", transport, {
      model: "test-model",
      systemPrompt: "You are LiTT.",
      executionMode: "auto",
      enableBuildFix: false,
    });

    const patch = result.toolCalls.find((t) => t.toolId === "apply_patch");
    expect(patch?.persisted).toBe(false);
  });
});

describe("runAgentLoopV2 — browser interaction without a live session never reaches approval", () => {
  // Regression (e2e-live 2026-10-31): a local model emitted browser.click
  // for a theme edit with no browser session — it surfaced as an approval
  // card, the user approved it, and the call failed at execution, ending
  // the run failed. The no-session error must come back as a tool result
  // instead: no approval card for a call that can never succeed.
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("returns a session-required tool error instead of an approval card", async () => {
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [
          {
            toolCallId: "tc-1",
            toolId: "browser.click",
            inputs: { selector: "#hero" },
          },
        ],
        finishReason: "tool_calls",
        model: "test-model",
      })
      .mockResolvedValueOnce({
        text: "The browser was not needed — no files were changed.",
        toolCalls: [],
        finishReason: "stop",
        model: "test-model",
      });

    const result = await runAgentLoopV2("click the hero", fakeTransport, {
      model: "test-model",
      systemPrompt: "You are LiTT.",
      executionMode: "act",
      enableBuildFix: false,
    });

    // No approval pause — the dead call never becomes a card.
    expect(result.pendingApproval).toBeUndefined();
    // The failure is recorded on the tool log as a non-mutating,
    // session-level error the model can act on.
    const click = result.toolCalls.find((t) => t.toolId === "browser.click");
    expect(click).toBeDefined();
    expect(click!.success).toBe(false);
    expect(click!.mutating).toBe(false);
    expect(click!.summary).toMatch(/browser session/i);
  });
});

// 2026-12-17: the live qualification failure this covers happened on
// RESUME specifically — a modify request bounced site.compose on an
// existing page, and the resumed model's corrective reply had broken
// JSON. The resume loop needs the same bounded recovery as the initial
// loop (same isPureToolCallParseFailure/toolCallParseRecoveryMessage).
describe("resumeAgentLoopV2 — bounded recovery for malformed tool-call JSON", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  const parseFailure = (message = "model emitted text-format tool markup that could not be safely normalized") =>
    new AllRoutesFailedError(
      [{ provider: "ollama", model: "litt-coder:32k", class: "tool_call_parse_failed", latencyMs: 10, message }],
      [],
    );

  const resumeInput: ResumeInput = {
    pausedMessages: [{ role: "user", content: "change the heading to purple" }],
    toolId: "site.compose",
    toolCallId: "tc-compose-1",
    inputs: { projectId: "p-test", title: "T", theme: "warm", sections: [{ kind: "footer", text: "x" }] },
    decision: "approved",
    stepsUsedBeforePause: 1,
    hadInterveningMutation: false,
    config: {
      systemPrompt: "You are LiTT.",
      userId: "u-test",
      executionMode: "act",
      enableBuildFix: false,
      isStaticWorkspace: true,
    },
  };

  it("retries once with a corrective message and succeeds when the next reply parses cleanly", async () => {
    vi.mocked(callLLMWithTools)
      .mockRejectedValueOnce(parseFailure())
      .mockResolvedValueOnce({ text: "Done.", toolCalls: [], finishReason: "stop", model: "litt-coder:32k" });

    const result = await resumeAgentLoopV2(resumeInput, fakeTransport);

    expect(result.modelFailed).toBeFalsy();
    expect(result.cancelled).toBe(false);
    const secondCallMessages = vi.mocked(callLLMWithTools).mock.calls[1][1] as Array<{
      role: string;
      origin?: string;
      content: string;
    }>;
    const injected = secondCallMessages[secondCallMessages.length - 1];
    expect(injected.role).toBe("user");
    expect(injected.origin).toBe("internal");
    expect(injected.content).toContain("could not be parsed as valid JSON");
  });

  it("stops honestly after the bounded retry limit instead of looping forever", async () => {
    vi.mocked(callLLMWithTools).mockRejectedValue(parseFailure());

    const result = await resumeAgentLoopV2(resumeInput, fakeTransport);

    expect(result.modelFailed).toBeTruthy();
    expect(result.cancelled).toBe(false);
  });
});

describe("resumeAgentLoopV2 — stall-guard approval accounting", () => {
  /**
   * P1 fix (e9e86189): the resumed-build no-write counter must measure
   * consecutive unproductive MODEL steps across approval cycles — approval
   * pauses and resume transitions are not model steps, a pause FOR a file
   * write is write intent in flight (resets to 0), and writes completed
   * after approval reset accumulated debt. Genuinely stuck runs still die.
   */
  // Test hygiene: reset ONLY the LLM mock between tests. clearAllMocks()
  // does NOT clear the mockResolvedValueOnce queue, so a test that times
  // out (or ends early) leaks its queued answers into the NEXT test —
  // proven twice: the rejected-approval test and "still terminates"
  // both consumed leftovers in CI. mockReset() clears the once-queue.
  // (NOT a blanket resetAllMocks(): that would also wipe the fake
  // transport's writeFile/readFile implementations defined above, and the
  // approved writes would stop returning { saved: true }.)
  // Braces are load-bearing: mockReset() returns the mock itself, and
  // vitest invokes any function a beforeEach hook returns as a cleanup
  // after each test — the arrow form above silently called the mock with
  // no args after every test, consuming a queued answer (proven by the
  // 2026-11-06 repro: it ate the "Done." and turned test 2's count 3→6).
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  // Boundary isolation (CI repro 2026-11-06): a test that times out leaves
  // its resume chain running — vitest does not cancel it — and the chain
  // lands LLM calls on the shared mock during the NEXT test. Every resume
  // in this describe goes through trackedResume; afterEach awaits the ones
  // still pending, BEFORE the next test's mockReset. Bounded: if a chain
  // does not settle within 4000ms the afterEach FAILS loudly (stop and
  // report) — it never silently swallows a hung chain.
  const pendingResumes: Array<Promise<unknown>> = [];
  function trackedResume(input: ResumeInput, transport: WorkspaceTransport) {
    const p = resumeAgentLoopV2(input, transport);
    pendingResumes.push(p);
    void p.then(
      () => {
        const i = pendingResumes.indexOf(p);
        if (i >= 0) pendingResumes.splice(i, 1);
      },
      () => {
        const i = pendingResumes.indexOf(p);
        if (i >= 0) pendingResumes.splice(i, 1);
      },
    );
    return p;
  }
  afterEach(async () => {
    if (pendingResumes.length === 0) return;
    const pending = pendingResumes.splice(0);
    const done = Promise.allSettled(pending);
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error("cleanup: a resumed run did not settle within 4000ms — background work crossed the test boundary")),
        4000,
      ),
    );
    await Promise.race([done, timeout]);
  });

  const writeTransport = {
    ...fakeTransport,
    writeFile: vi.fn(async () => ({ saved: true })),
    readFile: vi.fn(async () => ({ content: "<html/>", size: 7 })),
    listFiles: vi.fn(async () => ({ entries: [{ name: "index.html", type: "file" }] })),
  } as unknown as WorkspaceTransport;

  // P0 F2: pre-approval write validation runs on resume now (parity
  // with the initial segment), so a follow-up write to a path the
  // transport reports as an existing page bounces at the overwrite
  // gate instead of reaching its approval pause — writeTransport
  // reports "<html/>" for EVERY path. Tests whose scenario is a
  // write to a NEW page use this variant: only index.html exists.
  const writeTransportNewPages = {
    ...writeTransport,
    readFile: vi.fn(async (path: string) =>
      path === "index.html" ? { content: "<html/>", size: 7 } : { content: "", size: 0 },
    ),
  } as unknown as WorkspaceTransport;

  function approvedWriteResume(extra?: Partial<ResumeInput>): ResumeInput {
    return {
      pausedMessages: [{ role: "user", content: "Build a site" }],
      toolId: "files.write",
      toolCallId: "tc-w1",
      inputs: { projectId: "p-test", path: "index.html", content: "<html/>" },
      decision: "approved",
      stepsUsedBeforePause: 1,
      hadInterveningMutation: false,
      priorToolCalls: [],
      config: {
        systemPrompt: "You are LiTT.",
        userId: "u-test",
        executionMode: "act",
        enableBuildFix: false,
        isStaticWorkspace: true,
        buildCapabilityGuard: { maxStepsWithoutFileWrite: 3 },
        executionRequested: true,
      },
      ...extra,
    };
  }

  it("pausing FOR a file write stores zeroWriteStepsAtPause=0", async () => {
    // Resumed model emits another gated write → pause → the pause record
    // must carry 0, not whatever the segment accumulated.
    vi.mocked(callLLMWithTools).mockResolvedValueOnce({
      text: "",
      toolCalls: [{ toolId: "files.write", toolCallId: "tc-w2", inputs: { projectId: "p-test", path: "b.html", content: "<b/>" } }],
      finishReason: "tool_calls",
      model: "test",
    });
    const result = await trackedResume(approvedWriteResume(), writeTransportNewPages);
    expect(result.pendingApproval?.toolId).toBe("files.write");
    expect(result.pendingApproval?.zeroWriteStepsAtPause).toBe(0);
  });

  it("a non-write pause carries accumulated no-write steps forward", async () => {
    // read (+1) then a gated non-write mutation pauses → counter persists at 1.
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{ toolId: "files.read", toolCallId: "r1", inputs: { projectId: "p-test", path: "index.html" } }],
        finishReason: "tool_calls",
        model: "test",
      })
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{ toolId: "files.delete", toolCallId: "d1", inputs: { projectId: "p-test", path: "stale.html" } }],
        finishReason: "tool_calls",
        model: "test",
      });
    const result = await trackedResume(approvedWriteResume(), writeTransport);
    expect(result.pendingApproval?.toolId).toBe("files.delete");
    expect(result.pendingApproval?.zeroWriteStepsAtPause).toBe(1);
  });

  it("a write completed after approval resets previously accumulated steps", async () => {
    // Resume carrying debt=2 with an approved files.write: the approved
    // write executes first (verified progress) → counter resets → two
    // subsequent read batches must NOT kill the run (0+1+1 < 3).
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{ toolId: "files.read", toolCallId: "r1", inputs: { projectId: "p-test", path: "a.html" } }],
        finishReason: "tool_calls",
        model: "test",
      })
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{ toolId: "files.read", toolCallId: "r2", inputs: { projectId: "p-test", path: "b.html" } }],
        finishReason: "tool_calls",
        model: "test",
      })
      .mockResolvedValueOnce({ text: "Done.", toolCalls: [], finishReason: "stop", model: "test" });
    const result = await trackedResume(
      approvedWriteResume({ zeroWriteStepsAtPause: 2 }),
      writeTransport,
    );
    expect(result.failedHonestly).toBeUndefined();
    expect(result.finalText).toBe("Done.");
  });

  it("multiple sequential write approvals keep the build alive", async () => {
    // approve write1 → resume emits write2 (pauses, counter 0) → approve
    // → resume emits write3 (pauses) → approve → completes. Without the
    // persisted reset a mid-segment read tail could kill a healthy run.
    // write2/write3 must be DISTINCT calls: an identical re-emission of a
    // call that was just approved and executed is deduped (replayed), not
    // re-gated — that was the repeated-approval defect.
    const second = {
      text: "",
      toolCalls: [{ toolId: "files.write", toolCallId: "tc-w2", inputs: { projectId: "p-test", path: "b.html", content: "<b/>" } }],
      finishReason: "tool_calls" as const,
      model: "test",
    };
    const third = {
      text: "",
      toolCalls: [{ toolId: "files.write", toolCallId: "tc-w3", inputs: { projectId: "p-test", path: "c.html", content: "<c/>" } }],
      finishReason: "tool_calls" as const,
      model: "test",
    };
    vi.mocked(callLLMWithTools)
      .mockResolvedValueOnce(second)
      .mockResolvedValueOnce(third)
      .mockResolvedValueOnce({ text: "Done.", toolCalls: [], finishReason: "stop", model: "test" });
    const r1 = await trackedResume(approvedWriteResume(), writeTransportNewPages);
    expect(r1.pendingApproval?.toolId).toBe("files.write");
    const r2 = await trackedResume(
      approvedWriteResume({
        toolId: r1.pendingApproval!.toolId,
        toolCallId: r1.pendingApproval!.toolCallId,
        inputs: r1.pendingApproval!.inputs,
        pausedMessages: r1.pendingApproval!.pausedMessages,
        priorToolCalls: r1.pendingApproval!.priorToolCalls,
        zeroWriteStepsAtPause: r1.pendingApproval!.zeroWriteStepsAtPause,
      }),
      writeTransportNewPages,
    );
    expect(r2.pendingApproval?.toolId).toBe("files.write");
    expect(r2.pendingApproval?.zeroWriteStepsAtPause).toBe(0);
    const r3 = await trackedResume(
      approvedWriteResume({
        toolId: r2.pendingApproval!.toolId,
        toolCallId: r2.pendingApproval!.toolCallId,
        inputs: r2.pendingApproval!.inputs,
        pausedMessages: r2.pendingApproval!.pausedMessages,
        priorToolCalls: r2.pendingApproval!.priorToolCalls,
        zeroWriteStepsAtPause: r2.pendingApproval!.zeroWriteStepsAtPause,
      }),
      writeTransportNewPages,
    );
    expect(r3.finalText).toBe("Done.");
    expect(r3.failedHonestly).toBeUndefined();
    // Targeted 15s budget (test 1 only, NOT global): three sequential
    // approved-write resumes each await a real-network enrich (up to the
    // 3s deadline) — worst case ~9s, legitimately over the 5s default.
    // Proven by the 2026-11-06 repro (2s sleeps → 6s total → timeout).
  }, 15000);

  it("still terminates a genuinely stuck resumed run", async () => {
    // P0 R2 superseded the old bound (fail after 3 write-less steps):
    // the resumed loop now escapes like the initial loop — each
    // write-less window rules out a build model and switches. The
    // mock's serving model ("test") is not in the registry and ignores
    // the hint, so windows are charged to the requested build model
    // and the finite chain still exhausts: the run terminates with
    // NO_BUILD_CAPABLE_MODEL in bounded steps, never an endless loop
    // and never a silent completion.
    let step = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async () => ({
      text: "",
      toolCalls: [{ toolId: "files.read", toolCallId: `r-${++step}`, inputs: { projectId: "p-test", path: `p-${step}` } }],
      finishReason: "tool_calls",
      model: "test",
    }));
    const result = await trackedResume(approvedWriteResume(), writeTransport);
    expect(result.modelFailed).toBe("NO_BUILD_CAPABLE_MODEL");
    // One unmapped window + the 10-model chain, 3 steps each.
    expect(step).toBeGreaterThan(3);
    expect(step).toBeLessThanOrEqual(33);
  });

  it("a rejected write approval keeps counting — no free progress", async () => {
    // REJECTED write: no execution, no progress. Read steps after the
    // rejection still accumulate — under P0 R2 they drive the guard's
    // model chain to exhaustion instead of the old 3-step failure,
    // and the run still settles FAILED: the rejection earned nothing,
    // and no completion (not even completed-with-warning) is possible
    // because no file-writing operation ever landed.
    let step = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async () => ({
      text: "",
      toolCalls: [{ toolId: "files.read", toolCallId: `r-${++step}`, inputs: { projectId: "p-test", path: `p-${step}` } }],
      finishReason: "tool_calls",
      model: "test",
    }));
    const result = await trackedResume(
      approvedWriteResume({ decision: "rejected", rejectionReason: "not now" }),
      writeTransport,
    );
    expect(result.modelFailed).toBe("NO_BUILD_CAPABLE_MODEL");
    expect(result.completedWithWarning).toBeUndefined();
    expect(step).toBeGreaterThan(3);
    expect(step).toBeLessThanOrEqual(33);
  });

  it("an approved build resume states the remaining work once before the first model step", async () => {
    // Acceptance run 45930737200 iter 4: post-approval the model fetched
    // four images and never wrote — the zero-write guard stopped it.
    // The resume now injects a one-time continuation nudge when the
    // build capability guard is armed and nothing has deployed yet.
    vi.mocked(callLLMWithTools).mockResolvedValueOnce({
      text: "",
      toolCalls: [{ toolId: "files.read", toolCallId: "tc-r1", inputs: { projectId: "p-test", path: "index.html" } }],
      finishReason: "tool_calls",
      model: "test",
    }).mockResolvedValueOnce({ text: "Done.", toolCalls: [], finishReason: "stop", model: "test" });

    const result = await trackedResume(approvedWriteResume(), writeTransport);

    const firstCallMessages = vi.mocked(callLLMWithTools).mock.calls[0][1] as Array<{
      role: string;
      content: string;
    }>;
    const nudges = firstCallMessages.filter(
      (m) => m.role === "user" && m.content.includes("has not deployed yet"),
    );
    expect(nudges).toHaveLength(1);
    expect(result.failedHonestly).toBeUndefined();
  });

  it("a resume without the build guard gets no continuation nudge", async () => {
    vi.mocked(callLLMWithTools).mockResolvedValueOnce({ text: "Done.", toolCalls: [], finishReason: "stop", model: "test" });

    await trackedResume(
      approvedWriteResume({
        config: {
          systemPrompt: "You are LiTT.",
          userId: "u-test",
          executionMode: "act",
          enableBuildFix: false,
          isStaticWorkspace: true,
          executionRequested: true,
        },
      }),
      writeTransport,
    );

    const firstCallMessages = vi.mocked(callLLMWithTools).mock.calls[0][1] as Array<{
      role: string;
      content: string;
    }>;
    expect(
      firstCallMessages.some((m) => m.role === "user" && m.content.includes("has not deployed yet")),
    ).toBe(false);
  });
});

describe("runAgentLoopV2 — bounded read-loop recovery (golden follow-up incident 2026-11-05)", () => {
  // Production defect: the golden follow-up run called files.read on the
  // same index.html four times and the watchdog cancelled before any
  // mutation. Recovery must be bounded — the first detections nudge the
  // model to spend the already-read content on a mutation; once the
  // nudge budget is spent the watchdog still cancels honestly.

  function makeEditTransport(initialContent: string) {
    let fileContent = initialContent;
    const appliedPatches: Array<{ search: string; replace: string }> = [];
    const transport = {
      workspaceId: "ws-test",
      userId: "u-test",
      workspaceRoot: "/tmp/test",
      projectId: "p-test",
      readFile: vi.fn(async () => ({ content: fileContent, size: fileContent.length })),
      applyPatch: vi.fn(async (_path: string, patches: Array<{ search: string; replace: string }>) => {
        for (const p of patches) {
          if (!fileContent.includes(p.search)) throw new Error("search text not found");
          fileContent = fileContent.replace(p.search, p.replace);
          appliedPatches.push(p);
        }
        return { applied: true };
      }),
      writeFile: vi.fn(async (_path: string, content: string) => {
        fileContent = content;
        return { saved: true };
      }),
      createCheckpointBeforeMutation: vi.fn(async () => null),
    } as unknown as WorkspaceTransport;
    return { transport, appliedPatches, getContent: () => fileContent };
  }

  const READ_CALL = { toolId: "files.read", inputs: { projectId: "p-test", path: "index.html" } };
  const readResponse = (id: string) => ({
    text: "",
    toolCalls: [{ ...READ_CALL, toolCallId: id }],
    finishReason: "tool_calls",
    model: "test-model",
  });

  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("nudges a repeated identical read into a real mutation instead of cancelling", async () => {
    const { transport, appliedPatches, getContent } = makeEditTransport(
      "<html><body><footer>Ember Roast</footer></body></html>",
    );

    let step = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async () => {
      step += 1;
      if (step <= 4) return readResponse(`tc-read-${step}`);
      if (step === 5) {
        return {
          text: "",
          toolCalls: [{
            toolCallId: "tc-patch",
            toolId: "apply_patch",
            inputs: {
              path: "index.html",
              patches: [{ search: "<footer>Ember Roast</footer>", replace: "<footer>Golden Acceptance follow-up verified</footer>" }],
            },
          }],
          finishReason: "tool_calls",
          model: "test-model",
        };
      }
      return { text: "Done.", toolCalls: [], finishReason: "stop", model: "test-model" };
    });

    const result = await runAgentLoopV2(
      "update the footer to include the verification marker",
      transport,
      { model: "test-model", systemPrompt: "You are LiTT.", executionMode: "auto", enableBuildFix: false },
    );

    // The 4th identical read was NOT executed — it got a corrective
    // tool-result telling the model to mutate instead.
    expect(result.toolCalls.filter((t) => t.toolId === "files.read")).toHaveLength(3);
    const step5Messages = vi.mocked(callLLMWithTools).mock.calls[4][1] as Array<{ content?: string }>;
    expect(step5Messages.some((m) => (m.content ?? "").includes("already executed with identical inputs"))).toBe(true);

    // The nudge converted: a real patch landed and the run finished.
    expect(result.cancelled).toBe(false);
    expect(appliedPatches).toHaveLength(1);
    expect(getContent()).toContain("Golden Acceptance follow-up verified");
    expect(result.finalText).toBe("Done.");
  });

  it("still cancels honestly once the nudge budget is spent", async () => {
    const { transport } = makeEditTransport("<html><body>x</body></html>");

    vi.mocked(callLLMWithTools).mockImplementation(async () => readResponse(`tc-read-${Math.random()}`));

    const result = await runAgentLoopV2(
      "update the footer",
      transport,
      { model: "test-model", systemPrompt: "You are LiTT.", executionMode: "auto", enableBuildFix: false },
    );

    // 3 executed reads + 2 nudged detections, then the watchdog fires.
    expect(result.cancelled).toBe(true);
    expect(result.cancelReason).toContain("Repeated tool call detected");
    expect(transport.readFile).toHaveBeenCalledTimes(3);
    expect(callLLMWithTools).toHaveBeenCalledTimes(6);
  });

  it("cannot be bypassed by rotating signatures — the nudge budget is per-run", async () => {
    // index.html ×4 (nudge 1), then about.html ×4 (nudge 2 — different
    // signature), then index.html again: still 3 recorded identical
    // reads, budget is spent → honest cancel. The recovery must not
    // become an unbounded retry loop by changing one input.
    const { transport } = makeEditTransport("<html><body>x</body></html>");

    let step = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async () => {
      step += 1;
      const path = step <= 4 ? "index.html" : step <= 8 ? "about.html" : "index.html";
      return {
        text: "",
        toolCalls: [{ toolId: "files.read", toolCallId: `tc-${step}`, inputs: { projectId: "p-test", path } }],
        finishReason: "tool_calls",
        model: "test-model",
      };
    });

    const result = await runAgentLoopV2(
      "update the footer",
      transport,
      { model: "test-model", systemPrompt: "You are LiTT.", executionMode: "auto", enableBuildFix: false },
    );

    expect(result.cancelled).toBe(true);
    expect(result.cancelReason).toContain("Repeated tool call detected");
    // Executed: index×3 + about×3; the 4th of each was nudged, the 9th
    // identical index read cancelled.
    expect(callLLMWithTools).toHaveBeenCalledTimes(9);
    expect(result.toolCalls.filter((t) => t.toolId === "files.read")).toHaveLength(6);
  });

  it("repeated MUTATING calls are outside the read-loop watchdog by design", async () => {
    // The watchdog only applies to reads. A model repeating a failing patch
    // is bounded by the step budget instead of a read-loop cancellation.
    const { transport } = makeEditTransport("<html><body><footer>x</footer></body></html>");
    (transport.applyPatch as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("disk full"));

    vi.mocked(callLLMWithTools).mockImplementation(async () => ({
      text: "",
      toolCalls: [{
        toolId: "apply_patch",
        toolCallId: `tc-patch-${Math.random()}`,
        inputs: {
          path: "index.html",
          patches: [{ search: "<footer>x</footer>", replace: "<footer>y</footer>" }],
        },
      }],
      finishReason: "tool_calls",
      model: "test-model",
    }));

    const result = await runAgentLoopV2(
      "change the footer",
      transport,
      { model: "test-model", systemPrompt: "You are LiTT.", executionMode: "auto", enableBuildFix: false, maxSteps: 8 },
    );

    expect(result.cancelReason ?? "").not.toContain("Repeated tool call detected");
    expect(transport.applyPatch).toHaveBeenCalledTimes(8);
  });

  it("does not cancel a read-loop watchdog on a re-read bundled with a write attempt", async () => {
    // Live failure (golden follow-up, staging 2026-12-01): the model
    // re-read index.html past the nudge budget in the SAME batch as an
    // apply_patch — the watchdog cancelled the run on the incidental
    // read and the mutation never landed. A batch carrying a mutating
    // sibling is write intent, not a read loop.
    const { transport, appliedPatches, getContent } = makeEditTransport(
      "<html><body><footer>Ember Roast</footer></body></html>",
    );

    let step = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async () => {
      step += 1;
      const read = { toolId: "files.read", toolCallId: `tc-read-${step}`, inputs: { projectId: "p-test", path: "index.html" } };
      if (step <= 5) return { text: "", toolCalls: [read], finishReason: "tool_calls", model: "test-model" };
      if (step === 6) {
        // Mirror the live batch: a bounced write (missing patches)
        // followed by the repeated read.
        return {
          text: "",
          toolCalls: [
            { toolId: "apply_patch", toolCallId: "tc-patch-bad", inputs: { path: "index.html" } },
            read,
          ],
          finishReason: "tool_calls",
          model: "test-model",
        };
      }
      if (step === 7) {
        return {
          text: "",
          toolCalls: [{
            toolId: "apply_patch",
            toolCallId: "tc-patch-good",
            inputs: {
              path: "index.html",
              patches: [{ search: "<footer>Ember Roast</footer>", replace: "<footer>Golden Acceptance follow-up verified</footer>" }],
            },
          }],
          finishReason: "tool_calls",
          model: "test-model",
        };
      }
      return { text: "Done.", toolCalls: [], finishReason: "stop", model: "test-model" };
    });

    const result = await runAgentLoopV2(
      "update the footer to include the verification marker",
      transport,
      { model: "test-model", systemPrompt: "You are LiTT.", executionMode: "auto", enableBuildFix: false },
    );

    expect(result.cancelled).toBe(false);
    expect(result.cancelReason ?? "").not.toContain("Repeated tool call detected");
    expect(appliedPatches).toHaveLength(1);
    expect(getContent()).toContain("Golden Acceptance follow-up verified");
    expect(result.finalText).toBe("Done.");
  });
});

describe("runAgentLoopV2 — route plan recording (route honesty)", () => {
  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
  });

  it("records the run-start route plan exactly once across a multi-step run", async () => {
    const planSummary = {
      routes: [
        { provider: "gemini", models: ["gemini-2.5-flash"], costClass: "free" },
        { provider: "groq", models: ["openai/gpt-oss-120b"], costClass: "free" },
      ],
      excluded: [
        {
          provider: "groq",
          reason: "request_exceeds_route_token_ceiling:openai/gpt-oss-120b",
        },
        { provider: "cloudflare", reason: "credential_missing" },
      ],
      estimatedRequestTokens: 9_100,
    };
    let call = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async (...args: unknown[]) => {
      const options = args[3] as
        | { onRoutePlan?: (summary: typeof planSummary) => void }
        | undefined;
      // The real router reports the plan on EVERY call; the loop must
      // record only the run-start one.
      options?.onRoutePlan?.(planSummary);
      call++;
      if (call === 1) {
        return {
          text: "",
          toolCalls: [
            {
              toolCallId: "tc-rp1",
              toolId: "files.write",
              inputs: {
                projectId: "p-test",
                path: "index.html",
                content: "<html><title>[PERSON_NAME] — Coffee</title></html>",
              },
            },
          ],
          finishReason: "tool_calls",
          model: "test-model",
        };
      }
      return {
        text: "Done.",
        toolCalls: [],
        finishReason: "stop",
        model: "test-model",
      };
    });

    const result = await runAgentLoopV2(
      "build a tiny landing page",
      fakeTransport,
      {
        model: "test-model",
        systemPrompt: "You are LiTT.",
        executionMode: "act",
        enableBuildFix: false,
      },
    );

    expect(vi.mocked(callLLMWithTools)).toHaveBeenCalledTimes(2);
    const planEvents = result.events.filter((e) => e.type === "route_plan");
    expect(planEvents).toHaveLength(1);
    const planEvent = planEvents[0] as Extract<ProgressEvent, { type: "route_plan" }>;
    expect(planEvent.routes).toEqual([
      { provider: "gemini", models: ["gemini-2.5-flash"] },
      { provider: "groq", models: ["openai/gpt-oss-120b"] },
    ]);
    expect(planEvent.excluded).toEqual(planSummary.excluded);
  });
});
