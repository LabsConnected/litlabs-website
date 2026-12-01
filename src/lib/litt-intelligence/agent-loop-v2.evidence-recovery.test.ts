// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

/**
 * Regression suite for the 2026-12-01 production incident: the turn
 * "When was the Grand Haven lighthouse built?" ran ~15 minutes and
 * 150+ web searches, then CANCELLED on the repeated-call watchdog
 * despite holding good search results. Required behavior: duplicates
 * are blocked and inform the model (never kill the turn), research
 * is hard-capped per run, the total executed-call cap backstops any
 * variation, and at any cap the turn settles with ONE tool-free
 * synthesis call — or a deterministic grounded partial with
 * citations — never a bare cancellation while evidence exists.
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
import {
  EVIDENCE_ROUND_LIMIT,
  TOTAL_TOOL_CALL_LIMIT,
  countExecutedToolCalls,
  detectEquivalentRepeats,
  hashEquivalentInputs,
  normalizeQueryText,
  runAgentLoopV2,
  type AgentLoopConfig,
} from "./agent-loop-v2";
import { toolRegistry } from "./tool-registry";
import type { WorkspaceTransport } from "./workspace-transport";

/** The loop's tool-call ledger record type (not exported — derived). */
type ToolCallRecord = Parameters<typeof countExecutedToolCalls>[0][number];

const LIGHTHOUSE_SOURCE = {
  title: "Grand Haven South Pierhead Lighthouse",
  url: "https://example.org/grand-haven-lighthouse",
  snippet: "The Grand Haven South Pierhead Lighthouse was built in 1839.",
};

/** The Brave-shaped envelope the real web.search handler returns. */
function searchEnvelope() {
  return {
    ok: true,
    result: {
      query: "when was the grand haven lighthouse built",
      answer: null,
      abstract: null,
      abstractSource: null,
      abstractUrl: null,
      relatedTopics: [],
      results: [LIGHTHOUSE_SOURCE],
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

describe("evidence recovery — duplicate search with prior results (incident 2026-12-01)", () => {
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

  it("answers from evidence instead of cancelling when the model repeats the same search", async () => {
    const { transport } = makeTransport();
    let step = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async (...args: unknown[]) => {
      if (isSynthesisCall(args)) {
        return textReply(
          "The Grand Haven lighthouse was built in 1839. (Source: Grand Haven South Pierhead Lighthouse)",
        );
      }
      step += 1;
      return searchReply(`dup-${step}`, "When was the Grand Haven lighthouse built?");
    });

    const result = await runAgentLoopV2(
      "When was the Grand Haven lighthouse built?",
      transport,
      config,
    );

    // 3 real executions (the identical-call bound), then nudges,
    // then evidence recovery — the duplicate never kept re-running.
    expect(searchExecutions).toBe(3);
    expect(result.cancelled).toBe(false);
    expect(result.finalText ?? "").toContain("1839");
    expect(result.finalText ?? "").not.toContain("Repeated tool call");
  }, 30_000);

  it("falls back to a deterministic grounded partial with citations when synthesis fails", async () => {
    const { transport } = makeTransport();
    let step = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async (...args: unknown[]) => {
      if (isSynthesisCall(args)) {
        throw new Error("synthesis route unavailable");
      }
      step += 1;
      return searchReply(`dup-fail-${step}`, "When was the Grand Haven lighthouse built?");
    });

    const result = await runAgentLoopV2(
      "When was the Grand Haven lighthouse built?",
      transport,
      config,
    );

    expect(result.cancelled).toBe(false);
    expect(result.finalText ?? "").toContain("Grand Haven South Pierhead Lighthouse");
    expect(result.finalText ?? "").toContain("https://example.org/grand-haven-lighthouse");
    expect(result.finalText ?? "").toContain("1839");
  }, 30_000);

  it("blocks near-duplicate rephrased queries and still answers from the first searches", async () => {
    const { transport } = makeTransport();
    const variants = [
      "When was the Grand Haven lighthouse built?",
      "grand haven lighthouse built when",
      "WHEN was the Grand Haven Lighthouse built!",
      "the grand haven lighthouse was built when",
    ];
    let step = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async (...args: unknown[]) => {
      if (isSynthesisCall(args)) {
        return textReply("Built in 1839, per the gathered sources.");
      }
      const query = variants[Math.min(step, variants.length - 1)];
      step += 1;
      return searchReply(`near-${step}`, query);
    });

    const result = await runAgentLoopV2(
      "When was the Grand Haven lighthouse built?",
      transport,
      config,
    );

    // The rephrasings were blocked by equivalence detection — at
    // most the identical-call bound of real executions happened.
    expect(searchExecutions).toBeLessThanOrEqual(3);
    expect(result.cancelled).toBe(false);
    expect(result.finalText ?? "").toContain("1839");
  }, 30_000);

  it("a looping model emitting ever-varying searches stops at the research cap and answers", async () => {
    const { transport } = makeTransport();
    let step = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async (...args: unknown[]) => {
      if (isSynthesisCall(args)) {
        return textReply("Answer synthesized from the gathered evidence: 1839.");
      }
      step += 1;
      // Every query distinct — duplicate detection can never trip;
      // only the hard caps can stop this model.
      return searchReply(`vary-${step}`, `lighthouse construction history angle number ${step}`);
    });

    const result = await runAgentLoopV2(
      "When was the Grand Haven lighthouse built?",
      transport,
      config,
    );

    expect(searchExecutions).toBe(EVIDENCE_ROUND_LIMIT);
    expect(result.cancelled).toBe(false);
    expect(result.finalText ?? "").toContain("1839");
    // Bounded model calls: one per executed search, one more whose
    // over-cap request the guard refuses, plus the single tool-free
    // synthesis call.
    expect(vi.mocked(callLLMWithTools).mock.calls.length).toBe(EVIDENCE_ROUND_LIMIT + 2);
  }, 30_000);

  it("still cancels honestly when the searches never produced evidence", async () => {
    const { transport } = makeTransport();
    executeSpy.mockRestore();
    executeSpy = vi.spyOn(toolRegistry, "execute").mockImplementation((async (
      toolId: string,
    ) => {
      if (toolId === "web.search") {
        searchExecutions += 1;
        throw new Error("search provider down");
      }
      throw new Error(`unexpected tool ${toolId}`);
    }) as typeof toolRegistry.execute);
    let step = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async () => {
      step += 1;
      return searchReply(`fail-${step}`, "When was the Grand Haven lighthouse built?");
    });

    const result = await runAgentLoopV2(
      "When was the Grand Haven lighthouse built?",
      transport,
      config,
    );

    expect(result.cancelled).toBe(true);
    expect(result.cancelReason ?? "").toContain("Repeated tool call");
    expect(searchExecutions).toBeLessThanOrEqual(3);
  }, 30_000);
});

describe("route plan recorder — exclusion changes are re-emitted (2026-12-01)", () => {
  let executeSpy: MockInstance<typeof toolRegistry.execute>;

  beforeEach(() => {
    vi.mocked(callLLMWithTools).mockReset();
    executeSpy = vi.spyOn(toolRegistry, "execute").mockImplementation((async (
      toolId: string,
    ) => {
      if (toolId === "web.search") return searchEnvelope();
      throw new Error(`unexpected tool ${toolId}`);
    }) as typeof toolRegistry.execute);
  });

  afterEach(() => {
    executeSpy.mockRestore();
  });

  it("emits a second route_plan event when a provider drops out mid-run", async () => {
    const { transport } = makeTransport();
    const planA = {
      routes: [{ provider: "gemini", models: ["gemini-flash-latest"] }],
      excluded: [{ provider: "groq", reason: "credential_missing" }],
    };
    const planB = {
      routes: [{ provider: "gemini", models: ["gemini-flash-latest"] }],
      excluded: [
        { provider: "groq", reason: "credential_missing" },
        { provider: "openrouter", reason: "health_cooldown:rate_limited" },
      ],
    };
    let step = 0;
    vi.mocked(callLLMWithTools).mockImplementation(async (...args: unknown[]) => {
      const options = args[3] as { onRoutePlan?: (summary: unknown) => void } | undefined;
      step += 1;
      options?.onRoutePlan?.(step === 1 ? planA : planB);
      if (step === 1) return searchReply("rp-1", "lighthouse history");
      return textReply("Done.");
    });

    const result = await runAgentLoopV2(
      "When was the Grand Haven lighthouse built?",
      transport,
      config,
    );

    const planEvents = result.events.filter((e) => e.type === "route_plan");
    expect(planEvents).toHaveLength(2);
    const second = planEvents[1] as Extract<(typeof planEvents)[number], { type: "route_plan" }>;
    expect(second.excluded).toEqual(planB.excluded);
  }, 30_000);
});

describe("equivalence detection — reference-pattern behaviors", () => {
  it("normalizeQueryText: reordered words and stop words produce the same key", () => {
    expect(normalizeQueryText("When was the Grand Haven lighthouse built?")).toBe(
      normalizeQueryText("grand haven lighthouse built when"),
    );
    expect(normalizeQueryText("WHEN was the Grand Haven Lighthouse built!")).toBe(
      normalizeQueryText("When was the Grand Haven lighthouse built?"),
    );
  });

  it("hashEquivalentInputs: reordered argument keys produce the same hash", () => {
    expect(hashEquivalentInputs({ a: "x", b: { c: 1, d: 2 } })).toBe(
      hashEquivalentInputs({ b: { d: 2, c: 1 }, a: "x" }),
    );
  });

  it("hashEquivalentInputs: genuinely different queries stay different", () => {
    expect(
      hashEquivalentInputs({ query: "grand haven lighthouse built" }, "web.search"),
    ).not.toBe(hashEquivalentInputs({ query: "grand haven lighthouse destroyed" }, "web.search"));
  });

  it("detectEquivalentRepeats trips on the fourth equivalent call", () => {
    const equivHash = hashEquivalentInputs({ query: "When was the lighthouse built?" }, "web.search");
    const record = (step: number): ToolCallRecord => ({
      toolId: "web.search",
      inputsHash: `exact-${step}`,
      inputsEquivHash: equivHash,
      resultHash: "r",
      step,
      success: true,
      mutating: false,
    });
    expect(detectEquivalentRepeats([record(1), record(2)], "web.search", equivHash, false)).toBe(false);
    expect(detectEquivalentRepeats([record(1), record(2), record(3)], "web.search", equivHash, false)).toBe(true);
  });

  it("the total-call counter counts executions only, never bounced calls", () => {
    const records: ToolCallRecord[] = [
      { toolId: "web.search", inputsHash: "a", resultHash: "r", step: 1, success: true, mutating: false },
      { toolId: "web.search", inputsHash: "b", resultHash: "", step: 2, success: false, mutating: false, bounced: true },
      { toolId: "files.write", inputsHash: "c", resultHash: "r", step: 3, success: true, mutating: true },
    ];
    expect(countExecutedToolCalls(records)).toBe(2);
    expect(TOTAL_TOOL_CALL_LIMIT).toBeGreaterThan(0);
  });
});
