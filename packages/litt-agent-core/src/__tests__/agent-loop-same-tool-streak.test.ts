/**
 * Regression test — same tool, different (varying) inputs, every call
 * succeeding, must still trip a breaker. The existing duplicateCallRefusal
 * only catches byte-identical repeats; this is the gap Studio's
 * agent-loop-v2.ts already closed (countSameToolNonWritingStreak,
 * SAME_TOOL_STREAK_LIMIT, commit 513c11ed) but litt-agent-core never got.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  runAgentLoop,
  countSameToolNonWritingStreak,
  SAME_TOOL_STREAK_LIMIT,
} from "../agent-loop.js";
import type { AgentToolCallRecord } from "../agent-loop.js";
import { ToolRegistry } from "../tools.js";
import type {
  ToolResult,
  ModelProvider,
  ChatMessage,
  ModelStreamEvent,
  ModelResult,
  ToolDefinition,
  ToolMetadata,
  ModelProfile,
} from "../types.js";

function record(toolId: string, success: boolean): AgentToolCallRecord {
  return {
    toolId,
    toolName: toolId,
    inputs: {},
    result: { status: success ? "success" : "failed", success, message: "", data: {} },
    durationMs: 1,
  } as AgentToolCallRecord;
}

describe("countSameToolNonWritingStreak", () => {
  it("counts a trailing run of successful calls to the SAME tool regardless of inputs", () => {
    const records = [record("package.inspect", true), record("package.inspect", true), record("package.inspect", true)];
    assert.equal(countSameToolNonWritingStreak(records, "package.inspect"), 3);
    assert.ok(3 >= SAME_TOOL_STREAK_LIMIT);
  });

  it("stops counting at a different tool", () => {
    const records = [record("package.inspect", true), record("project.read_file", true), record("package.inspect", true)];
    assert.equal(countSameToolNonWritingStreak(records, "package.inspect"), 1);
  });

  it("stops counting at a failed call", () => {
    const records = [record("package.inspect", false), record("package.inspect", true)];
    assert.equal(countSameToolNonWritingStreak(records, "package.inspect"), 1);
  });

  it("never counts project.write_file (the designated mutation signal)", () => {
    const records = [record("project.write_file", true), record("project.write_file", true), record("project.write_file", true)];
    assert.equal(countSameToolNonWritingStreak(records, "project.write_file"), 0);
  });
});

// ─── End-to-end: runAgentLoop actually terminates on the streak ──────────
//
// The unit tests above only exercise the pure countSameToolNonWritingStreak
// function. Nothing here drove a real runAgentLoop through the scenario the
// breaker exists for, so a wiring mistake in recordToolOutcome (the actual
// call site, not the dispatchToolCall/parsed shape a brief might assume)
// could pass every test above while never firing in the real loop. This
// mirrors how repeated-invalid-call.test.ts exercises its sibling "invalid"
// and "failing" kinds end to end.

function makeInspectTool(): {
  definition: ToolDefinition;
  metadata: ToolMetadata;
  handler: () => Promise<ToolResult>;
} {
  return {
    definition: {
      id: "package.inspect",
      name: "package.inspect",
      description: "Mock package inspector",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
      readOnly: false,
    },
    metadata: { projectScoped: false, mutating: true, readOnly: false },
    handler: async () => ({ status: "success", success: true, message: "ok", data: {} }),
  };
}

function makeStreakRegistry(): ToolRegistry {
  const reg = new ToolRegistry();
  const t = makeInspectTool();
  reg.register({ definition: t.definition, handler: t.handler, metadata: t.metadata });
  return reg;
}

/** Model that emits the scripted contents in order, then repeats the last. */
function scriptedModel(contents: string[]): ModelProvider & { calls: number } {
  const m = {
    calls: 0,
    async stream(
      _messages: ChatMessage[],
      emit: (event: ModelStreamEvent) => void,
    ): Promise<ModelResult> {
      const content = contents[Math.min(m.calls, contents.length - 1)];
      m.calls++;
      emit({ type: "delta", text: content });
      return {
        content,
        model: "mock",
        provider: "mock",
        usage: { total_tokens: 10 },
        timing: { ttftMs: 1, generationMs: 1, totalMs: 1 },
        profile: "fast" as ModelProfile,
      };
    },
    async health(): Promise<number> {
      return 100;
    },
  };
  return m;
}

const fence = (tool: string, inputs: string) =>
  `\`\`\`tool_call\n{ "tool": "${tool}", "inputs": ${inputs} }\n\`\`\``;

// Non-evidence prompt so the deterministic project.status acquisition does
// not consume rounds; the model's own tool calls still dispatch.
const PROMPT = "please help me with something";

describe("same-tool streak breaker — end to end", () => {
  it("terminates a real runAgentLoop as failed after SAME_TOOL_STREAK_LIMIT varying-input successes", async () => {
    const model = scriptedModel([
      fence("package.inspect", '{"name":"left-pad"}'),
      fence("package.inspect", '{"name":"right-pad"}'),
      fence("package.inspect", '{"name":"up-pad"}'),
    ]);
    const result = await runAgentLoop(PROMPT, {
      model,
      tools: makeStreakRegistry(),
      shell: null as unknown as any,
      cwd: process.cwd(),
      userId: "test",
      mode: "act",
      maxRounds: 12,
    });
    assert.equal(result.termination, "failed");
    assert.match(
      result.content,
      /package\.inspect succeeded 3 times in a row with different inputs/,
    );
    assert.equal(model.calls, SAME_TOOL_STREAK_LIMIT);
    assert.equal(result.toolCalls.length, SAME_TOOL_STREAK_LIMIT);
    assert.ok(result.toolCalls.every((tc) => tc.result.success));
  });
});
