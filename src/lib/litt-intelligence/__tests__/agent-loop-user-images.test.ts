/**
 * User image attachments — photo-only studio sends.
 *
 * The messages route forwards a turn's image URLs into the loop as
 * cfg.userImages. The loop must attach them to the current user
 * message and request a vision route (requireVision) for the step
 * call — without that flag the provider serializers silently drop
 * the images. This is the second half of the photo-only-send defect
 * (the route's 400 "message is required" was the first half).
 *
 * `@/lib/metering` and `../llm-tool-calling` are mocked exactly as
 * in agent-loop-metering.test.ts; the loop itself runs for real
 * with a single no-tool-call step.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { emitUsageEventMock, getMeteringContextMock } = vi.hoisted(() => ({
  emitUsageEventMock: vi.fn(),
  getMeteringContextMock: vi.fn(),
}));
const { callLLMWithToolsMock } = vi.hoisted(() => ({
  callLLMWithToolsMock: vi.fn(),
}));

vi.mock("@/lib/metering", () => ({
  emitUsageEvent: emitUsageEventMock,
  getMeteringContext: getMeteringContextMock,
  runWithMeteringContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));

vi.mock("../llm-tool-calling", () => ({
  callLLMWithTools: callLLMWithToolsMock,
  buildToolResultMessage: vi.fn(),
  buildAssistantToolCallMessage: vi.fn(),
  summarizeToolResult: vi.fn(),
  AllRoutesFailedError: class AllRoutesFailedError extends Error {
    userMessage = "all routes failed";
  },
  AgentBudgetExhaustedError: class AgentBudgetExhaustedError extends Error {},
}));

import { runAgentLoopV2, type AgentLoopConfig } from "../agent-loop-v2";
import type { WorkspaceTransport } from "../workspace-transport";

function makeTransport(): WorkspaceTransport {
  const ok = (v: unknown) => vi.fn().mockResolvedValue(v);
  return {
    workspaceId: "ws-test",
    userId: "clerk-test-1",
    workspaceRoot: "/workspace/test",
    projectId: "proj-test",
    readFile: ok({ content: "x", size: 1 }),
    writeFile: ok({ saved: true }),
    exec: ok({ exitCode: 0, stdout: "ok", stderr: "", durationMs: 10 }),
    gitStatus: ok({ branch: "main", ahead: 0, behind: 0, staged: [], modified: [], untracked: [], clean: true }),
    gitCommit: ok({ committed: true, sha: "abc123" }),
    createCheckpointBeforeMutation: ok({ checkpointId: "cp-1", label: "x", gitSha: "abc123" }),
    applyPatch: ok({ applied: true }),
    discoverPackageInfo: ok({ packageManager: "pnpm", scripts: {}, hasPackageJson: false, hasTypecheck: false, hasLint: false, hasBuild: false, hasTest: false }),
    runCheck: ok({ exitCode: 0, stdout: "ok", stderr: "", durationMs: 10 }),
    listFiles: ok({ entries: [] }),
    deleteFile: ok({ deleted: true }),
    mkdir: ok({ created: true }),
    rename: ok({ renamed: true }),
    gitDiff: ok({ diff: "" }),
    gitLog: ok({ commits: [] }),
    searchCode: ok({ results: [] }),
  } as unknown as WorkspaceTransport;
}

function makeConfig(overrides: Partial<AgentLoopConfig> = {}): AgentLoopConfig {
  return {
    maxSteps: 1,
    maxRuntimeMs: 60_000,
    maxOutputChars: 8_000,
    maxRetries: 0,
    executionMode: "act",
    systemPrompt: "test system prompt",
    enableBuildFix: false,
    userId: "clerk-test-1",
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  emitUsageEventMock.mockResolvedValue({ status: "ok", usageEventId: "ue-test" });
  getMeteringContextMock.mockReturnValue(null);
});

describe("agent loop user image attachments", () => {
  it("attaches cfg.userImages to the current user message and requests a vision route", async () => {
    callLLMWithToolsMock.mockResolvedValue({
      text: "The photo shows a red barn.",
      toolCalls: [],
      finishReason: "stop",
      model: "test-model",
      provider: "openrouter",
    });

    // Photo-only turn: the user message text is empty and the image
    // URLs are the entire content of the turn.
    await runAgentLoopV2(
      "",
      makeTransport(),
      makeConfig({ userImages: ["https://example.com/photo.png"] }),
    );

    expect(callLLMWithToolsMock).toHaveBeenCalledTimes(1);
    const [, messages, , options] = callLLMWithToolsMock.mock.calls[0];
    const currentUserMessage = messages[messages.length - 1];
    expect(currentUserMessage.role).toBe("user");
    expect(currentUserMessage.content).toBe("");
    expect(currentUserMessage.images).toEqual(["https://example.com/photo.png"]);
    expect(options.requireVision).toBe(true);
  });

  it("sends no images and no vision request on a text-only turn", async () => {
    callLLMWithToolsMock.mockResolvedValue({
      text: "Done.",
      toolCalls: [],
      finishReason: "stop",
      model: "test-model",
      provider: "openrouter",
    });

    await runAgentLoopV2("build a landing page", makeTransport(), makeConfig());

    expect(callLLMWithToolsMock).toHaveBeenCalledTimes(1);
    const [, messages, , options] = callLLMWithToolsMock.mock.calls[0];
    const currentUserMessage = messages[messages.length - 1];
    expect(currentUserMessage.role).toBe("user");
    expect(currentUserMessage.images).toBeUndefined();
    expect(options.requireVision).toBeUndefined();
  });
});
