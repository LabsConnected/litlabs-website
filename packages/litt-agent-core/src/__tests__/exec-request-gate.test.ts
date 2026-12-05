/**
 * Execution-completion gate — "run a command" must mean a command
 * actually ran.
 *
 * Live gap (Windows + Termux, litt-coder:16k): "create hello.txt then
 * run a command that prints its contents" — the model wrote the file,
 * then narrated "This was printed to the terminal: hi" WITHOUT ever
 * dispatching an exec tool. The mutation gate passed on the write and
 * the run reported COMPLETE. Same fake-complete class the mutation
 * gate already covers, one level down: narration is not execution.
 *
 * The gate requires real execution evidence — a numeric exitCode from
 * an exec-capable tool (project.run/test/build/check). A nonzero exit
 * still counts: running the tests and reporting they failed IS the
 * requested work. Advisory framings ("how do I run", "should I run")
 * are excluded — they ask ABOUT execution.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentLoop, detectExecRequest } from "../agent-loop.js";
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

const WRITE_OK: ToolResult = { status: "success", success: true, message: "Wrote 2 bytes", data: {} };
const RUN_OK: ToolResult = {
  status: "success", success: true, message: "cat hello.txt — exit 0",
  data: { command: "cat", args: ["hello.txt"], stdout: "hi\n", stderr: "", exitCode: 0 },
};
const RUN_FAIL: ToolResult = {
  status: "failed", success: false, message: "pnpm test — exit 1",
  data: { command: "pnpm", args: ["test"], stdout: "", stderr: "1 failing", exitCode: 1 },
};

describe("detectExecRequest", () => {
  it("fires on imperative execution requests", () => {
    assert.equal(detectExecRequest("create hello.txt then run a command that prints its contents"), true);
    assert.equal(detectExecRequest("run the tests and report failures"), true);
    assert.equal(detectExecRequest("execute the build script"), true);
    assert.equal(detectExecRequest("run pnpm test in this repo"), true);
    assert.equal(detectExecRequest("then run a terminal command to check"), true);
  });

  it("does not fire on advisory or interrogative framings", () => {
    assert.equal(detectExecRequest("How do I run the tests?"), false);
    assert.equal(detectExecRequest("what command runs the test suite"), false);
    assert.equal(detectExecRequest("should I run the tests before committing"), false);
    assert.equal(detectExecRequest("recommend whether to run the build"), false);
    assert.equal(detectExecRequest("explain how to run the tests"), false);
    assert.equal(detectExecRequest("do not run the tests"), false);
    assert.equal(detectExecRequest("analyze my website and recommend improvements"), false);
  });
});

describe("runAgentLoop — execution completion gate", () => {
  const PROMPT =
    "Create a file called hello.txt containing hi, then run a command " +
    "that prints its contents, then tell me what it printed.";

  it("rejects narrated execution and requires a real exec tool result", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "litt-exec-gate-"));
    writeFileSync(join(cwd, "hello.txt"), "hi"); // artifact-existence gate needs it on disk
    const registry = makeRegistry([
      makeTool("project.write_file", WRITE_OK),
      makeTool("project.run", RUN_OK),
    ]);
    const model = mockModelMultiRound([
      // Round 1: real mutation evidence.
      '```tool_call\n{ "tool": "project.write_file", "inputs": { "path": "hello.txt", "content": "hi" } }\n```',
      // Round 2: claims the run happened — no tool call. The live bug.
      "Done — the file printed `hi` to the terminal.",
      // Round 3 (after the exec gate nudges): actually runs the command.
      '```tool_call\n{ "tool": "project.run", "inputs": { "command": "cat", "args": ["hello.txt"] } }\n```',
      // Round 4: honest final answer with real output.
      "It printed `hi`.",
    ]);
    const result = await runAgentLoop(PROMPT, {
      model, tools: registry, shell: null as unknown as any, cwd, maxRounds: 8,
    });
    assert.equal(result.termination, "complete");
    const runCalls = result.toolCalls.filter((tc) => tc.toolId === "project.run");
    assert.equal(runCalls.length, 1, "project.run must actually execute once");
  });

  it("fails honestly at maxRounds when execution is never dispatched", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "litt-exec-gate-"));
    writeFileSync(join(cwd, "hello.txt"), "hi");
    const registry = makeRegistry([makeTool("project.write_file", WRITE_OK)]);
    const model = mockModelMultiRound([
      '```tool_call\n{ "tool": "project.write_file", "inputs": { "path": "hello.txt", "content": "hi" } }\n```',
      "Done — it printed hi.",
    ]);
    const result = await runAgentLoop(PROMPT, {
      model, tools: registry, shell: null as unknown as any, cwd, maxRounds: 3,
    });
    assert.equal(result.termination, "failed");
    assert.match(result.content, /never actually executed|NOT completed/i);
  });

  it("a command that ran and exited nonzero still satisfies the gate", async () => {
    const registry = makeRegistry([makeTool("project.run", RUN_FAIL)]);
    const model = mockModelMultiRound([
      '```tool_call\n{ "tool": "project.run", "inputs": { "command": "pnpm", "args": ["test"] } }\n```',
      "The command ran and exited 1 — pnpm test failed.",
    ]);
    // "run a command" triggers the exec gate but NOT the project-evidence
    // gate (which keys on run-the-tests/build/typecheck phrasing).
    const result = await runAgentLoop("run a command that runs the test suite, then report the exit code", {
      model, tools: registry, shell: null as unknown as any,
      cwd: mkdtempSync(join(tmpdir(), "litt-exec-gate-")), maxRounds: 5,
    });
    assert.equal(result.termination, "complete");
    assert.match(result.content, /exit|fail/i);
  });

  it("advisory prompts complete without any execution", async () => {
    const registry = makeRegistry([]);
    const model = mockModelMultiRound([
      "Use `pnpm test` from the repo root, or `npm test` if pnpm is unavailable.",
    ]);
    // Advisory framing ("How do I") + no project-evidence phrasing.
    const result = await runAgentLoop("How do I run a command in the terminal?", {
      model, tools: registry, shell: null as unknown as any,
      cwd: process.cwd(), maxRounds: 3,
    });
    assert.equal(result.termination, "complete");
    assert.equal(result.toolCalls.length, 0);
  });
});
