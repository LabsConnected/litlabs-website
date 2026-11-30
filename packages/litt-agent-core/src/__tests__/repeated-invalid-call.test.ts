/**
 * Repeated-invalid-tool-call hard stop.
 *
 * Phase-2 POCKETOS: a weak AGENT model can get stuck emitting the SAME
 * invalid tool call every round (same tool, same args, same validation
 * error) — e.g. litt-tools:4k missing a required argument and retrying
 * identically. Before this change the loop only *warned* via the
 * escalation suffix and burned the whole round budget; the run ended
 * as max_rounds minutes later.
 *
 * Now MAX_IDENTICAL_INVALID_CALLS identical invalid signatures
 * terminate the run as "failed" with a truthful message. The counter is
 * per-SIGNATURE: different tools, different args, or different
 * validation errors do not combine, and a valid call is never blocked.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  runAgentLoop,
  MAX_IDENTICAL_INVALID_CALLS,
} from "../agent-loop.js";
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

function makeTool(id: string, required: string[]): {
  definition: ToolDefinition;
  metadata: ToolMetadata;
  handler: () => Promise<ToolResult>;
} {
  return {
    definition: {
      id,
      name: id,
      description: `Mock tool ${id}`,
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(required.map((r) => [r, { type: "string" }])),
        required,
      },
      readOnly: id === "project.read_file",
    },
    metadata: { projectScoped: false, mutating: id !== "project.read_file", readOnly: id === "project.read_file" },
    handler: async () => ({ status: "success", success: true, message: "ok", data: {} }),
  };
}

function makeRegistry(failHandler = false): ToolRegistry {
  const reg = new ToolRegistry();
  for (const t of [
    makeTool("project.read_file", ["path"]),
    makeTool("project.write_file", ["path", "content"]),
  ]) {
    if (failHandler) {
      t.handler = async () => ({
        status: "failed", success: false,
        message: "No package.json found", data: {},
      });
    }
    reg.register({ definition: t.definition, handler: t.handler, metadata: t.metadata });
  }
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

const INVALID_READ = fence("project.read_file", "{}");
const INVALID_WRITE = fence("project.write_file", '{"path":"x.txt"}'); // missing content
const VALID_READ = fence("project.read_file", '{"path":"x.txt"}');

// Non-evidence prompt so the deterministic project.status acquisition
// does not consume rounds; the model's own tool calls still dispatch.
const PROMPT = "please help me with something";

describe("repeated invalid tool calls", () => {
  it("terminates as failed after MAX_IDENTICAL_INVALID_CALLS repeats", async () => {
    const model = scriptedModel([INVALID_READ]);
    const result = await runAgentLoop(PROMPT, {
      model,
      tools: makeRegistry(),
      shell: null as unknown as any,
      cwd: process.cwd(),
      userId: "test",
      mode: "act",
      maxRounds: 12,
    });
    assert.equal(result.termination, "failed");
    assert.match(result.content, /repeated the same invalid project\.read_file call/);
    assert.equal(model.calls, MAX_IDENTICAL_INVALID_CALLS);
    assert.equal(result.toolCalls.length, MAX_IDENTICAL_INVALID_CALLS);
    assert.ok(result.toolCalls.every((tc) => !tc.result.success));
  });

  it("counts per signature — distinct invalid calls never combine", async () => {
    // Two DIFFERENT invalid signatures, each below the bound, then a
    // valid call and an acknowledging final answer → normal completion.
    const model = scriptedModel([
      INVALID_READ,
      INVALID_WRITE,
      INVALID_READ,
      INVALID_WRITE,
      VALID_READ,
      "Done — the earlier invalid calls failed validation, but the read succeeded.",
    ]);
    const result = await runAgentLoop(PROMPT, {
      model,
      tools: makeRegistry(),
      shell: null as unknown as any,
      cwd: process.cwd(),
      userId: "test",
      mode: "act",
      maxRounds: 10,
    });
    assert.equal(result.termination, "complete");
    assert.doesNotMatch(result.content, /repeated the same invalid/);
    assert.equal(result.toolCalls.filter((tc) => tc.result.success).length, 1);
  });

  it("terminates as failed after MAX_IDENTICAL_INVALID_CALLS identical failing executions", async () => {
    // Valid arguments, but the handler fails identically every time —
    // the live litt-tools:4k inspect_package retry loop.
    const model = scriptedModel([VALID_READ]);
    const result = await runAgentLoop(PROMPT, {
      model,
      tools: makeRegistry(true),
      shell: null as unknown as any,
      cwd: process.cwd(),
      userId: "test",
      mode: "act",
      maxRounds: 12,
    });
    assert.equal(result.termination, "failed");
    assert.match(result.content, /repeated the same failing project\.read_file call/);
    assert.equal(model.calls, MAX_IDENTICAL_INVALID_CALLS);
  });
});
