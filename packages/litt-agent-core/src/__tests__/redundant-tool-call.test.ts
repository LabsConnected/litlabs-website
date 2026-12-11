/**
 * Regression test for the "final assistant text disappears after a tool
 * call" bug.
 *
 * Observed symptom (reported against the CLI's MISSION/CHAT lanes, which
 * both call runAgentLoop): a read-only request like "show me the last 3
 * git commits and summarize what changed" runs its tool successfully,
 * the run reaches a terminal ✓ Complete state, but the model's actual
 * summary text never renders in the chat transcript.
 *
 * Root cause: local/weaker models sometimes deliver their real final
 * answer as prose in the SAME turn as a reflexive re-call of a tool they
 * already have evidence from (e.g. "double-checking" project.log again
 * right after already summarizing its result). Before this fix, ANY
 * parsed tool call in a turn — including an exact repeat of an
 * already-succeeded call — caused the loop to dispatch it and `continue`
 * to the next round. A round that dispatches a tool call never returns
 * its content to the caller; the prose is pushed into the model's own
 * conversation history but is never surfaced as the loop's result. If a
 * later round doesn't repeat that prose verbatim (the common case — the
 * model considers the question already answered), the user never sees
 * it, even though the run legitimately completes.
 *
 * The fix (filterRedundantToolCalls) drops tool calls that exactly
 * repeat an already-successful {toolId, inputs} pair before deciding
 * whether the turn is "still calling a tool". A turn whose only tool
 * call is redundant is treated as a final answer instead — so the prose
 * survives.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runAgentLoop, filterRedundantToolCalls } from "../agent-loop.js";
import { ToolRegistry } from "../tools.js";
import type {
  ToolResult,
  ModelProvider,
  ChatMessage,
  ModelStreamEvent,
  ModelResult,
  ToolDefinition,
  ToolMetadata,
} from "../types.js";
import type { AgentToolCallRecord, ParsedToolCall } from "../agent-loop.js";

// ─── Mock helpers (mirrors multi-tool.test.ts) ──────────────────────

function makeTool(
  id: string,
  result: ToolResult,
): { definition: ToolDefinition; metadata: ToolMetadata; handler: () => Promise<ToolResult> } {
  return {
    definition: { id, name: id, description: `Mock tool ${id}`, inputSchema: {}, readOnly: true },
    metadata: { projectScoped: false, mutating: false, readOnly: true },
    handler: async () => result,
  };
}

function makeRegistry(
  tools: Array<{ definition: ToolDefinition; metadata: ToolMetadata; handler: () => Promise<ToolResult> }>,
): ToolRegistry {
  const reg = new ToolRegistry();
  for (const t of tools) reg.register({ definition: t.definition, handler: t.handler, metadata: t.metadata });
  return reg;
}

/** A model whose Nth call returns responses[N] (or the last one, repeated). */
function mockModelMultiRound(responses: string[]): ModelProvider {
  let round = 0;
  return {
    async stream(_messages: ChatMessage[], emit: (event: ModelStreamEvent) => void): Promise<ModelResult> {
      const response = responses[round] ?? responses[responses.length - 1];
      round++;
      emit({ type: "delta", text: response });
      return {
        content: response,
        model: "mock",
        provider: "mock",
        usage: { total_tokens: 10 },
        timing: { ttftMs: 1, generationMs: 1, totalMs: 1 },
        profile: "fast",
      };
    },
    async health(): Promise<number> { return 1; },
  };
}

// ─── Unit tests: filterRedundantToolCalls ───────────────────────────

describe("filterRedundantToolCalls", () => {
  const succeeded = (toolId: string, inputs: Record<string, unknown>): AgentToolCallRecord => ({
    toolCallId: "tc_1",
    toolId,
    toolName: toolId,
    inputs,
    result: { status: "success", success: true, message: "ok", data: {} },
    durationMs: 1,
  });

  it("drops a call that exactly repeats an already-successful call", () => {
    const calls: ParsedToolCall[] = [{ toolId: "project.log", inputs: { limit: 10 } }];
    const prior = [succeeded("project.log", { limit: 10 })];
    assert.deepEqual(filterRedundantToolCalls(calls, prior), []);
  });

  it("keeps a call with different inputs from the prior success", () => {
    const calls: ParsedToolCall[] = [{ toolId: "project.log", inputs: { limit: 20 } }];
    const prior = [succeeded("project.log", { limit: 10 })];
    assert.deepEqual(filterRedundantToolCalls(calls, prior), calls);
  });

  // Live gap: a model "re-checking" a file it already read respells the
  // path ("./README.md", "README.md", "readme.md"). Raw-string comparison
  // treated each spelling as new evidence, so the successful read re-ran.
  it("drops a repeat that only respells its path", () => {
    const prior = [succeeded("project.read_file", { path: "README.md" })];
    for (const respelling of ["./README.md", '"README.md"', "README.md/"]) {
      const calls: ParsedToolCall[] = [
        { toolId: "project.read_file", inputs: { path: respelling } },
      ];
      assert.deepEqual(
        filterRedundantToolCalls(calls, prior),
        [],
        `expected ${respelling} to be recognised as the same read`,
      );
    }
  });

  it("keeps a repeat of a call that previously FAILED (not evidence yet)", () => {
    const calls: ParsedToolCall[] = [{ toolId: "project.log", inputs: {} }];
    const prior: AgentToolCallRecord[] = [{
      toolCallId: "tc_1", toolId: "project.log", toolName: "project.log", inputs: {},
      result: { status: "failed", success: false, message: "boom", data: {} }, durationMs: 1,
    }];
    assert.deepEqual(filterRedundantToolCalls(calls, prior), calls);
  });

  it("keeps novel calls and drops only the redundant one in a mixed batch", () => {
    const calls: ParsedToolCall[] = [
      { toolId: "project.log", inputs: {} },
      { toolId: "project.branch", inputs: {} },
    ];
    const prior = [succeeded("project.log", {})];
    assert.deepEqual(filterRedundantToolCalls(calls, prior), [{ toolId: "project.branch", inputs: {} }]);
  });

  // Live multi-step gap: after argv recovery made {"command":"cat f"}
  // executable, the model re-emitted the SAME effective call through
  // different raw shapes and raw-JSON comparison let every variant
  // re-dispatch until maxRounds.
  const RUN_DEF: ToolDefinition = {
    id: "project.run",
    name: "run",
    description: "run",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        args: { type: "array", items: { type: "string" } },
      },
      required: ["command"],
    },
    readOnly: true,
  };

  it("drops raw-shape variants that normalize to the same successful call", () => {
    const prior = [succeeded("project.run", { command: "cat hello.txt" })];
    const variants: ParsedToolCall[] = [
      { toolId: "project.run", inputs: { command: "cat", args: ["hello.txt"] } },
      { toolId: "project.run", inputs: { shell: "cat hello.txt" } },
      { toolId: "project.run", inputs: { command: "cat", args: "hello.txt" } },
    ];
    assert.deepEqual(filterRedundantToolCalls(variants, prior, [RUN_DEF]), []);
  });

  it("keeps a normalized-different call (different argv)", () => {
    const prior = [succeeded("project.run", { command: "cat hello.txt" })];
    const calls: ParsedToolCall[] = [
      { toolId: "project.run", inputs: { command: "cat other.txt" } },
    ];
    assert.deepEqual(filterRedundantToolCalls(calls, prior, [RUN_DEF]), calls);
  });

  // Live repro (2026-12-06): a weak local model emitted the SAME
  // project.write_file proposal (identical path + content) more than once
  // in a SINGLE turn, before either had run or succeeded — the cross-round
  // success filter above does nothing here since neither is in `prior`
  // yet. Each surviving duplicate would otherwise reach the gateway/
  // approval flow separately: redundant approval prompts, or (if all
  // approved) the same mutation applied more than once.
  it("drops an exact duplicate write_file proposal WITHIN the same batch, with no prior history", () => {
    const calls: ParsedToolCall[] = [
      { toolId: "project.write_file", inputs: { path: "calc.js", content: "console.log(2+3)" } },
      { toolId: "project.write_file", inputs: { path: "calc.js", content: "console.log(2+3)" } },
    ];
    assert.deepEqual(filterRedundantToolCalls(calls, []), [calls[0]]);
  });

  it("keeps the first of 3 identical in-batch duplicates and drops the other 2", () => {
    const one: ParsedToolCall = { toolId: "project.write_file", inputs: { path: "a.txt", content: "x" } };
    const calls: ParsedToolCall[] = [one, { ...one }, { ...one }];
    assert.deepEqual(filterRedundantToolCalls(calls, []), [one]);
  });

  it("in-batch dedup does not affect genuinely DIFFERENT calls in the same batch", () => {
    const calls: ParsedToolCall[] = [
      { toolId: "project.write_file", inputs: { path: "a.txt", content: "x" } },
      { toolId: "project.write_file", inputs: { path: "b.txt", content: "y" } },
    ];
    assert.deepEqual(filterRedundantToolCalls(calls, []), calls);
  });

  it("in-batch dedup composes with the cross-round success filter", () => {
    const prior = [succeeded("project.log", {})];
    const calls: ParsedToolCall[] = [
      { toolId: "project.log", inputs: {} }, // redundant vs. prior success
      { toolId: "project.write_file", inputs: { path: "a.txt", content: "x" } },
      { toolId: "project.write_file", inputs: { path: "a.txt", content: "x" } }, // in-batch dup
    ];
    assert.deepEqual(
      filterRedundantToolCalls(calls, prior),
      [{ toolId: "project.write_file", inputs: { path: "a.txt", content: "x" } }],
    );
  });
});

// ─── Integration: runAgentLoop must not swallow prose ───────────────

describe("runAgentLoop — prose attached to a redundant tool call is not swallowed", () => {
  it("returns the model's real answer instead of re-dispatching an already-proven tool call", async () => {
    const logTool = makeTool("project.log", {
      status: "success",
      success: true,
      message: "3 commits",
      data: { commits: ["c3: fix bug", "c2: add feature", "c1: init"] },
    });
    const registry = makeRegistry([logTool]);

    // Round 1: the model calls project.log (real evidence gathering).
    const round1 = '```tool_call\n{ "tool": "project.log", "inputs": {} }\n```';

    // Round 2: the model writes its REAL final answer as prose, but also
    // reflexively re-calls the exact same tool it already has evidence
    // from ("just double-checking"). Before the fix, this made the loop
    // treat the turn as "still calling a tool", dispatch the redundant
    // call, and discard this prose — the user would never see it.
    const finalSummary = "Here are the last 3 commits: c3 fixed a bug, c2 added a feature, c1 was the initial commit.";
    const round2 = `${finalSummary}\n\`\`\`tool_call\n{ "tool": "project.log", "inputs": {} }\n\`\`\``;

    const model = mockModelMultiRound([round1, round2]);

    const result = await runAgentLoop(
      "Show me the last 3 git commits and summarize what changed.",
      { model, tools: registry, shell: null as unknown as any, cwd: process.cwd(), maxRounds: 5 },
    );

    // The real answer must be the content the caller/UI receives.
    assert.equal(result.content, finalSummary);
    assert.equal(result.termination, "complete");
    // project.log ran exactly once — the redundant re-call was dropped,
    // not silently executed a second time.
    assert.equal(result.toolCalls.length, 1);
  });

  // Live gap (2026-12-09): a read-only turn whose model re-emitted ONLY
  // the already-successful call (no prose) kept paying inference rounds
  // until the 3-strike bound — measured ~43 s to answer a question whose
  // evidence had been collected in round 1. The evidence IS the answer,
  // so the loop must stop at the FIRST duplicate refusal.
  it("renders real search hits (title, URL, snippet) when the model repeats a search", async () => {
    const searchTool = makeTool("web.search", {
      status: "success",
      success: true,
      message: "Search results for \"tech news\" (lite, 2 hits)",
      data: {
        results: [
          { title: "Reuters Tech", url: "https://www.reuters.com/technology/", snippet: "Latest technology coverage." },
          { title: "BBC Technology", url: "https://www.bbc.com/news/technology", snippet: "Technology news and analysis." },
        ],
        via: "lite",
        empty: false,
      },
    });
    const registry = makeRegistry([searchTool]);
    const call = '```tool_call\n{ "tool": "web.search", "inputs": { "query": "tech news" } }\n```';
    const model = mockModelMultiRound([call, call]);

    const result = await runAgentLoop(
      "Search the web for technology news and cite sources.",
      { model, tools: registry, shell: null as unknown as any, cwd: process.cwd(), maxRounds: 5 },
    );

    assert.equal(result.termination, "complete");
    assert.match(result.content, /Reuters Tech/);
    assert.match(result.content, /https:\/\/www\.reuters\.com\/technology\//);
    assert.match(result.content, /BBC Technology/);
    assert.match(result.content, /Latest technology coverage/);
  });

  it("allows a different next step after one duplicate refusal (navigate → screenshot)", async () => {
    const nav = makeTool("browser.navigate", {
      status: "success",
      success: true,
      message: "navigated to https://example.com/",
      data: { url: "https://example.com/" },
    });
    const shot = makeTool("browser.screenshot", {
      status: "success",
      success: true,
      message: "screenshot saved to .litt/browser/shot.png",
      data: { path: ".litt/browser/shot.png" },
    });
    // The loop verifies the screenshot artifact through the project tool
    // surface; the fake registry must expose the read used for that check.
    const read = makeTool("project.read_file", {
      status: "success",
      success: true,
      message: "read .litt/browser/shot.png",
      data: { path: ".litt/browser/shot.png", content: "PNG" },
    });
    const registry = makeRegistry([nav, shot, read]);
    const navCall = '```tool_call\n{ "tool": "browser.navigate", "inputs": { "url": "https://example.com" } }\n```';
    const shotCall = '```tool_call\n{ "tool": "browser.screenshot", "inputs": {} }\n```';
    // Models measured live repeat the successful navigate before moving on.
    const model = mockModelMultiRound([navCall, navCall, shotCall, "Screenshot saved to .litt/browser/shot.png."]);

    const result = await runAgentLoop(
      "Open https://example.com and take a screenshot.",
      { model, tools: registry, shell: null as unknown as any, cwd: process.cwd(), maxRounds: 6 },
    );

    assert.equal(result.termination, "complete");
    assert.match(result.content, /Screenshot saved/);
    assert.ok(
      result.toolCalls.some((tc) => tc.toolId === "browser.screenshot" && tc.result.success),
      "the next step must execute after one duplicate refusal",
    );
  });

  it("stops inference after the second duplicate refusal with no new evidence", async () => {
    const listTool = makeTool("project.list_files", {
      status: "success",
      success: true,
      message: "packages, src, tests",
      data: { count: 3 },
    });
    const registry = makeRegistry([listTool]);
    const call = '```tool_call\n{ "tool": "project.list_files", "inputs": { "path": "." } }\n```';
    const model = mockModelMultiRound([call, call, call, call]);

    const result = await runAgentLoop(
      "List the actual directory contents.",
      { model, tools: registry, shell: null as unknown as any, cwd: process.cwd(), maxRounds: 6 },
    );

    // One execution + a nudge refusal + the hard-stop refusal. The nudge
    // exists so a multi-step task can take its next step; without new
    // evidence the second refusal ends the run.
    assert.equal(result.rounds, 3);
    assert.equal(result.termination, "complete");
    assert.match(result.content, /Answered from the real tool result already collected/);
    assert.match(result.content, /packages, src, tests/);
    // Refusal receipts only — the tool never executes a second time.
    assert.equal(result.toolCalls.filter((tc) => tc.result.success).length, 1);
    assert.equal(
      result.toolCalls.filter((tc) => tc.result.data?.code === "DUPLICATE_CALL").length,
      2,
    );
  });
});
