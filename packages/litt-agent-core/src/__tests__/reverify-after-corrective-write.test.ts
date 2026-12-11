/**
 * Artifact correctness is not runtime success.
 *
 * Measured 2026-12-11 on the default route (isolated mission):
 *   project.write_file -> greet.js (invalid JS)
 *   project.run       -> exit 1, SyntaxError
 *   project.write_file-> greet.js rewritten
 *   final answer      -> done
 *   termination       -> complete (exit 0), although the corrected file was
 *                        never executed
 *
 * The artifact happened to be correct when run independently, but the runtime
 * never proved it. The same shape can hide a still-broken file. A failed
 * execution followed by a corrective write must be re-executed before the run
 * may claim runtime success; otherwise it ends `verification_failed`, which
 * distinguishes "the file is written" from "the command succeeds".
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runAgentLoop } from "../agent-loop.js";
import { ToolRegistry } from "../tools.js";
import { NodeShellExecutor } from "../shell.js";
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

function tool(
  id: string,
  handler: () => Promise<ToolResult>,
): { definition: ToolDefinition; metadata: ToolMetadata; handler: () => Promise<ToolResult> } {
  return {
    definition: {
      id,
      name: id.split(".")[1] ?? id,
      description: `Mock tool ${id}`,
      inputSchema: { type: "object", properties: {}, required: [] },
      readOnly: false,
    },
    metadata: { projectScoped: true, mutating: true, readOnly: false },
    handler,
  };
}

const FAILING_RUN = tool("project.run", async () => ({
  status: "failed",
  success: false,
  message: "node greet.js — exit 1 (90ms) SyntaxError: Unexpected identifier 'from'",
  data: {},
}));
const WRITE_OK = tool("project.write_file", async () => ({
  status: "success",
  success: true,
  message: "Wrote 31 bytes to greet.js",
  data: {},
}));
const TEST_OK = tool("project.test", async () => ({
  status: "success",
  success: true,
  message: "node --test — exit 0, 1 test passed",
  data: {},
}));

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

const fence = (toolId: string, inputs = "{}") =>
  `\`\`\`tool_call\n{ "tool": "${toolId}", "inputs": ${inputs} }\n\`\`\``;

const options = (model: ModelProvider, registry: ToolRegistry) => ({
  model,
  tools: registry,
  shell: new NodeShellExecutor(process.cwd()),
  cwd: process.cwd(),
  maxRounds: 10,
});

describe("re-verification after a corrective write", () => {
  it("does not report runtime success when the rewritten file was never re-run", async () => {
    const registry = new ToolRegistry();
    registry.register(FAILING_RUN);
    registry.register(WRITE_OK);
    const model = scriptedModel([
      fence("project.run"),
      fence("project.write_file", '{"path":"greet.js","content":"console.log(1)"}'),
      "The earlier failure is fixed by the rewrite.",
    ]);

    const result = await runAgentLoop("please help me with something", options(model, registry));

    assert.equal(result.termination, "verification_failed", `termination was ${result.termination}`);
    assert.match(result.content, /Artifact correctness is NOT runtime success/);
    assert.match(result.content, /SyntaxError/);
    assert.equal(model.calls, 4, `model called ${model.calls} times`);
  });

  it("completes when the corrected artifact is actually re-executed successfully", async () => {
    const registry = new ToolRegistry();
    registry.register(FAILING_RUN);
    registry.register(WRITE_OK);
    registry.register(TEST_OK);
    const model = scriptedModel([
      fence("project.run"),
      fence("project.write_file", '{"path":"greet.js","content":"console.log(1)"}'),
      fence("project.test"),
      "The earlier failure is fixed; the test run exits 0.",
    ]);

    const result = await runAgentLoop("please help me with something", options(model, registry));

    assert.equal(
      result.termination,
      "complete",
      `${result.content}\nCALLS ${JSON.stringify(result.toolCalls.map((c) => ({ id: c.toolId, ok: c.result.success })))}`,
    );
    assert.match(result.content, /earlier failure is fixed/);
  });
});
