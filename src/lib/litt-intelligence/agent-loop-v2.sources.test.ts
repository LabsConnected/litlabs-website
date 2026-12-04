// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

/**
 * Sources channel — agent lane (Round 2 diagnosis, defect 2, 2026-12-03).
 *
 * Studio chat answered factual questions correctly but showed NO
 * sources: the loop extracted grounded evidence from web.search tool
 * messages (`extractGroundedEvidence`) yet discarded it whenever
 * synthesis succeeded, and `AgentLoopResult` had no sources field at
 * all. These tests pin the fix: a successful run that searched carries
 * the run's sources (cleaned titles, deduped by URL, no empty-URL
 * entries) on the loop result; a run that never searched carries none.
 */

vi.mock("./llm-tool-calling", async (original) => ({
  ...(await (original() as Promise<Record<string, unknown>>)),
  callLLMWithTools: vi.fn(),
}));
vi.mock("@/lib/metering", () => ({
  emitUsageEvent: vi.fn(async () => ({})),
  getMeteringContext: vi.fn(() => null),
  runWithMeteringContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/action-runtime/tool-runtime", async (original) => ({
  ...(await (original() as Promise<Record<string, unknown>>)),
  recordActionToolStarted: vi.fn(async () => ({})),
  recordActionToolCompleted: vi.fn(async () => ({})),
  recordActionToolFailed: vi.fn(async () => ({})),
  markActionToolRunPersistenceDegraded: vi.fn(async () => undefined),
}));

import { callLLMWithTools } from "./llm-tool-calling";
import { runAgentLoopV2, type AgentLoopConfig } from "./agent-loop-v2";
import { toolRegistry } from "./tool-registry";
import type { WorkspaceTransport } from "./workspace-transport";

/** The Brave-shaped envelope the real web.search handler returns. */
function searchEnvelope() {
  return {
    ok: true,
    result: {
      query: "what is the capital of france",
      answer: null,
      abstract: "Paris is the capital and largest city of France.",
      abstractSource: "Wikipedia",
      abstractUrl: null,
      relatedTopics: [],
      results: [
        {
          // Brave wraps matched terms in <strong>…</strong> — the
          // sources channel must carry the CLEANED title.
          title: "<strong>Paris</strong> — Capital of France",
          url: "https://example.org/paris-capital",
          snippet: "Paris is the capital of France.",
        },
        {
          // Same URL as the first result — deduped out of the channel.
          title: "Paris — duplicate listing",
          url: "https://example.org/paris-capital",
          snippet: "Duplicate of the first result.",
        },
        {
          title: "France country profile",
          url: "https://example.org/france-profile",
          snippet: "France is a country in Western Europe.",
        },
      ],
      via: "brave",
      empty: false,
    },
  };
}

function makeTransport() {
  const files = new Map<string, string>();
  const transport = {
    workspaceId: "ws-1",
    projectId: "project-1",
    userId: "owner",
    workspaceRoot: "/workspace",
    listFiles: vi.fn(async () => ({
      entries: [...files.keys()].map((name) => ({ name, type: "file" as const })),
    })),
    readFile: vi.fn(async (path: string) => {
      const content = files.get(path);
      if (content === undefined) throw new Error("not found");
      return { content, size: content.length };
    }),
    writeFile: vi.fn(async (path: string, content: string) => {
      files.set(path, content);
      return { saved: true };
    }),
    createCheckpointBeforeMutation: vi.fn(async () => null),
    exec: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", durationMs: 1 })),
    gitStatus: vi.fn(async () => ({
      branch: "main", ahead: 0, behind: 0,
      staged: [], modified: [], untracked: [], clean: true,
    })),
    gitDiff: vi.fn(async () => ({ diff: "" })),
  } as unknown as WorkspaceTransport;
  return { transport, files };
}

const config: AgentLoopConfig = {
  maxSteps: 12,
  maxRuntimeMs: 600_000,
  maxOutputChars: 40_000,
  maxRetries: 0,
  executionMode: "act",
  systemPrompt: "test system prompt",
  enableBuildFix: false,
  userId: "owner",
  isStaticWorkspace: true,
  buildScopeApproved: true,
};

function searchReply(toolCallId: string, query: string) {
  return {
    text: "",
    model: "test-model",
    finishReason: "tool_calls",
    toolCalls: [{ toolCallId, toolId: "web.search", inputs: { query } }],
  } as never;
}

function textReply(text: string) {
  return { text, model: "test-model", finishReason: "stop", toolCalls: [] } as never;
}

function isSynthesisCall(args: unknown[]): boolean {
  const options = args[3] as { toolChoice?: string } | undefined;
  return options?.toolChoice === "none";
}

describe("sources channel — agent loop result", () => {
  let executeSpy: MockInstance<typeof toolRegistry.execute>;
  let searchExecutions = 0;

  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
    searchExecutions = 0;
    const original = toolRegistry.execute.bind(toolRegistry);
    executeSpy = vi.spyOn(toolRegistry, "execute").mockImplementation((async (
      toolId: string,
      inputs: Record<string, unknown>,
      ctx: unknown,
    ) => {
      if (toolId === "web.search") {
        searchExecutions += 1;
        return searchEnvelope();
      }
      return original(toolId, inputs, ctx as never);
    }) as typeof toolRegistry.execute);
  });

  afterEach(() => {
    executeSpy.mockRestore();
  });

  it("carries the run's sources on the result when a search succeeds and synthesis answers", async () => {
    const { transport } = makeTransport();
    let step = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async (...args: unknown[]) => {
      if (isSynthesisCall(args)) {
        return textReply("The capital of France is Paris.");
      }
      step += 1;
      if (step === 1) return searchReply("src-1", "What is the capital of France?");
      return textReply("The capital of France is Paris.");
    });

    const result = await runAgentLoopV2(
      "What is the capital of France?",
      transport,
      config,
    );

    expect(searchExecutions).toBe(1);
    expect(result.cancelled).toBe(false);
    expect(result.finalText ?? "").toContain("Paris");
    // Cleaned titles, deduped by URL, abstract (no URL) excluded.
    expect(result.sources).toEqual([
      { title: "Paris — Capital of France", url: "https://example.org/paris-capital" },
      { title: "France country profile", url: "https://example.org/france-profile" },
    ]);
  }, 30_000);

  it("carries no sources when the run never searched", async () => {
    const { transport } = makeTransport();
    vi.mocked(callLLMWithTools).mockImplementation(async () =>
      textReply("Hello! What would you like to build today?"),
    );

    const result = await runAgentLoopV2("hello there", transport, config);

    expect(searchExecutions).toBe(0);
    expect(result.cancelled).toBe(false);
    expect(result.sources).toBeUndefined();
  }, 30_000);
});
