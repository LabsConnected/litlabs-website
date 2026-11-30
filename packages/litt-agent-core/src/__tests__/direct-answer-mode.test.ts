/**
 * Direct-answer mode (CHAT/CODE lanes) — regression tests.
 *
 * directAnswer=true tells the loop the prompt wants a reply, not project
 * work: no evidence requirement, no mutation-completion tracking, and
 * (with an empty registry) imitated tool-call markup is stripped rather
 * than burning the unknown-tool retry budget.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runAgentLoop } from "../agent-loop.js";
import { ToolRegistry } from "../tools.js";
import { NodeShellExecutor } from "../shell.js";
import { RuntimeStore } from "../state.js";
import type {
  ModelProvider,
  ModelStreamEvent,
  ChatMessage,
  ModelProfile,
  ModelResult,
} from "../types.js";

function makeMockModel(responses: string[]): ModelProvider {
  let callIndex = 0;
  return {
    async stream(
      _messages: ChatMessage[],
      emit: (event: ModelStreamEvent) => void,
    ): Promise<ModelResult> {
      const response = responses[callIndex++] ?? responses[responses.length - 1];
      emit({ type: "meta", provider: "mock", model: "mock-model", profile: "fast" });
      for (const word of response.split(" ")) {
        emit({ type: "delta", text: word + " " });
      }
      emit({
        type: "done",
        model: "mock-model",
        usage: { total_tokens: response.length },
        timing: { ttftMs: 10, generationMs: 20, totalMs: 30 },
      });
      return {
        content: response,
        model: "mock-model",
        provider: "mock",
        usage: { total_tokens: response.length },
        timing: { ttftMs: 10, generationMs: 20, totalMs: 30 },
        profile: "fast" as ModelProfile,
      };
    },
    async health(): Promise<number> {
      return 100;
    },
  };
}

function emptyTools(): ToolRegistry {
  return new ToolRegistry(undefined, { includeDefaults: false });
}

describe("directAnswer mode", () => {
  it("strips imitated tool-call markup and returns the prose", async () => {
    const shell = new NodeShellExecutor(process.cwd());
    const store = new RuntimeStore(() => {});
    const model = makeMockModel([
      'Here is the answer.\n\n```tool_call\n{ "tool": "project.status", "inputs": {} }\n```',
    ]);

    const result = await runAgentLoop("Hello, how are you?", {
      model,
      tools: emptyTools(),
      shell,
      store,
      cwd: process.cwd(),
      directAnswer: true,
      maxRounds: 3,
    });

    assert.equal(result.termination, "complete");
    assert.equal(result.toolCalls.length, 0);
    assert.ok(!result.content.includes("tool_call"), "markup must not leak into the answer");
    assert.ok(result.content.includes("Here is the answer"));
  });

  it("does not demand mutation evidence for a code-in-chat request", async () => {
    const shell = new NodeShellExecutor(process.cwd());
    const store = new RuntimeStore(() => {});
    const model = makeMockModel([
      "def add(a, b):\n    return a + b\n\nA Python function that adds two numbers.",
    ]);

    // "Write a function..." trips detectMutationRequest — without
    // directAnswer the loop would re-prompt for a file edit until
    // max_rounds and report failure. directAnswer completes on prose.
    const result = await runAgentLoop("Write a function to add two numbers", {
      model,
      tools: emptyTools(),
      shell,
      store,
      cwd: process.cwd(),
      directAnswer: true,
      maxRounds: 3,
    });

    assert.equal(result.termination, "complete");
    assert.equal(result.toolCalls.length, 0);
    assert.ok(result.content.includes("def add"));
  });

  it("contrast: the same mutation phrasing WITHOUT directAnswer is not complete", async () => {
    const shell = new NodeShellExecutor(process.cwd());
    const store = new RuntimeStore(() => {});
    const model = makeMockModel([
      "def add(a, b):\n    return a + b",
    ]);

    const result = await runAgentLoop("Write a function to add two numbers", {
      model,
      tools: emptyTools(),
      shell,
      store,
      cwd: process.cwd(),
      maxRounds: 2,
    });

    assert.notEqual(result.termination, "complete");
  });

  it("does not auto-acquire project evidence for evidence-sounding chat", async () => {
    const shell = new NodeShellExecutor(process.cwd());
    const store = new RuntimeStore(() => {});
    // "verify the project" matches requiresProjectEvidence — but in
    // directAnswer mode the runtime must NOT run project.status behind
    // the model's back.
    const model = makeMockModel(["I can't verify project state in chat mode."]);
    const tools = emptyTools();

    const result = await runAgentLoop("verify the project status", {
      model,
      tools,
      shell,
      store,
      cwd: process.cwd(),
      directAnswer: true,
      maxRounds: 3,
    });

    assert.equal(result.toolCalls.length, 0);
    assert.equal(result.termination, "complete");
  });
});
