/**
 * A deferred repair is NOT completion.
 *
 * Measured live 2026-12-11 (litt-hermes:64k, isolated mission):
 *   project.write_file -> greet.js containing bare text, invalid JS
 *   project.run       -> exit 1, real SyntaxError
 *   final message     -> "... contains a syntax error ... I will now create
 *                         a fixed version of the file."
 * The run reported termination "complete" (exit 0) with the broken file
 * still on disk, because the word "error" satisfied the old
 * acknowledgesFailure check. Acknowledging a failure is not recovering
 * from it; a promised action that was never taken leaves the task
 * unfinished. The loop now spends one bounded nudge on the corrective
 * call and otherwise fails honestly.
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
  message: "node greet.js — exit 1 (114ms) SyntaxError: Unexpected identifier 'from'",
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

const DEFERRAL =
  "The script contains a syntax error: \"Unexpected identifier 'from'\" because the line is invalid JavaScript. " +
  "I will now create a fixed version of the file.";

const options = (model: ModelProvider, registry: ToolRegistry) => ({
  model,
  tools: registry,
  shell: new NodeShellExecutor(process.cwd()),
  cwd: process.cwd(),
  maxRounds: 10,
});

describe("deferred repair is not completion", () => {
  it("fails honestly when the last tool call failed and the answer only promises the fix", async () => {
    const registry = new ToolRegistry();
    registry.register(FAILING_RUN);
    const model = scriptedModel([fence("project.run"), DEFERRAL]);

    const result = await runAgentLoop("please help me with something", options(model, registry));

    assert.equal(result.termination, "failed", `termination was ${result.termination}`);
    assert.match(result.content, /NOT completed/);
    assert.match(result.content, /SyntaxError/);
    // One bounded nudge, then the honest failure — not an endless loop.
    assert.equal(model.calls, 3, `model called ${model.calls} times`);
  });

  it("still completes when a deferred failure is actually repaired", async () => {
    const registry = new ToolRegistry();
    registry.register(FAILING_RUN);
    registry.register(tool("project.write_file", async () => ({
      status: "success",
      success: true,
      message: "Wrote 31 bytes to greet.js",
      data: {},
    })));
    registry.register(tool("project.test", async () => ({
      status: "success",
      success: true,
      message: "node --test — exit 0, 1 test passed",
      data: {},
    })));
    const model = scriptedModel([
      fence("project.run"),
      DEFERRAL,
      fence("project.write_file", '{"path":"greet.js","content":"console.log(1)"}'),
      fence("project.test"),
      "The earlier syntax error is fixed; greet.js was rewritten with valid JavaScript.",
    ]);

    const result = await runAgentLoop("please help me with something", options(model, registry));

    assert.equal(
      result.termination,
      "complete",
      `${result.content}\nCALLS ${JSON.stringify(result.toolCalls.map((c) => ({ id: c.toolId, ok: c.result.success, msg: c.result.message })))}`,
    );
    assert.match(result.content, /earlier syntax error is fixed/);
  });
});
