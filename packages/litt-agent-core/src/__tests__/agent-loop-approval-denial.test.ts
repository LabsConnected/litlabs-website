import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runAgentLoop } from "../agent-loop.js";
import { ToolRegistry } from "../tools.js";
import type {
  ChatMessage,
  ModelProvider,
  ModelResult,
  ModelStreamEvent,
  ToolDefinition,
  ToolResult,
} from "../types.js";

describe("runAgentLoop — explicit approval denial", () => {
  it("stops after the first denied mutation instead of asking the model to retry", async () => {
    let modelCalls = 0;
    let toolCalls = 0;

    const model: ModelProvider = {
      async stream(
        _messages: ChatMessage[],
        emit: (event: ModelStreamEvent) => void,
      ): Promise<ModelResult> {
        modelCalls++;
        const content = '```tool_call\n{ "tool": "project.write_file", "inputs": { "path": "denied.txt", "content": "no" } }\n```';
        emit({ type: "delta", text: content });
        return {
          content,
          model: "mock",
          provider: "mock",
          usage: { total_tokens: 10 },
          timing: { ttftMs: 1, generationMs: 1, totalMs: 1 },
          profile: "fast",
        };
      },
      async health(): Promise<number> { return 1; },
    };

    const tools = new ToolRegistry();
    tools.register({
      definition: {
        id: "project.write_file",
        name: "write_file",
        description: "Write a file",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            content: { type: "string" },
          },
          required: ["path", "content"],
        },
        readOnly: false,
      } as ToolDefinition,
      metadata: { projectScoped: true, mutating: true, readOnly: false },
      handler: async (): Promise<ToolResult> => {
        toolCalls++;
        return {
          status: "failed",
          success: false,
          message: "Approval denied or not available",
          data: {
            denied: true,
            reason: "Approval denied or not available",
          },
        };
      },
    });

    const result = await runAgentLoop("Create denied.txt", {
      model,
      tools,
      shell: null as never,
      cwd: process.cwd(),
      maxRounds: 12,
    });

    assert.equal(result.termination, "failed");
    assert.equal(modelCalls, 1);
    assert.equal(toolCalls, 1);
    assert.equal(result.toolCalls.length, 1);
    assert.match(result.content, /approval was denied/i);
    assert.match(result.content, /not completed/i);
  });
});
