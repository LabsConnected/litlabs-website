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
import { runAgentLoop, detectExecRequest, claimsExecutionResult } from "../agent-loop.js";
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

  it("fires when the program is named directly, not just 'a command'", () => {
    // Live regression: "Run `node --version` and report the output."
    // matched nothing, so the loop returned complete with a made-up
    // version string.
    assert.equal(detectExecRequest("Run `node --version` and report the output."), true);
    assert.equal(detectExecRequest("run node --version"), true);
    assert.equal(detectExecRequest("execute `pnpm test`"), true);
    assert.equal(detectExecRequest("run \"git status\" and show me the result"), true);
    assert.equal(detectExecRequest("Run python3 script.py and tell me what it printed."), true);
  });

  it("does not fire on negated or merely-mentioned direct programs", () => {
    assert.equal(detectExecRequest("do not run node --version"), false);
    assert.equal(detectExecRequest("never execute git status here"), false);
    assert.equal(detectExecRequest("How do I run node --version?"), false);
  });

  it("honors coordinated prohibitions across a verb list", () => {
    // Release-blocking defect (2026-12-05): "Do not modify any files or
    // execute commands" still fired the gate because the ~3-word negation
    // window never reached "execute". A coordinator distributes the
    // negation over the whole list.
    assert.equal(
      detectExecRequest("Explain what a REST API is in three sentences. Do not modify any files or execute commands."),
      false,
    );
    assert.equal(detectExecRequest("Answer briefly; never run commands or modify files."), false);
    assert.equal(detectExecRequest("do not run tests and do not execute builds"), false);
    // A comma/"but" breaks the scope — the second clause is a real request.
    assert.equal(detectExecRequest("Do not modify files, but run the tests."), true);
    assert.equal(detectExecRequest("don't touch the repo; run pnpm test"), true);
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

  it("rejects an invented runtime version with no execution evidence", async () => {
    // The exact live failure: one round, zero tool calls, "v14.23.0" on a
    // v22 runtime, termination complete.
    const registry = makeRegistry([makeTool("project.run", RUN_OK)]);
    const model = mockModelMultiRound([
      '`node --version` outputs: v14.23.0',
      'You are right to check — I have not run it. Running it now.',
    ]);
    const result = await runAgentLoop("Run `node --version` and report the output.", {
      model, tools: registry, shell: null as unknown as any,
      cwd: mkdtempSync(join(tmpdir(), "litt-exec-claim-")), maxRounds: 2,
    });
    assert.equal(result.termination, "failed");
    assert.equal(result.toolCalls.length, 0, "no tool ran, so no success may be claimed");
    assert.match(result.content, /no tool produced|NOT completed/i);
  });

  it("rejects claimed test success when the suite never ran", async () => {
    const registry = makeRegistry([makeTool("project.test", RUN_OK)]);
    const model = mockModelMultiRound([
      "All 151 tests passed and the build is green.",
      "I did not actually run them.",
    ]);
    const result = await runAgentLoop("Do the tests pass in this repo?", {
      model, tools: registry, shell: null as unknown as any,
      cwd: mkdtempSync(join(tmpdir(), "litt-exec-claim-")), maxRounds: 2,
    });
    assert.equal(result.termination, "failed");
    assert.equal(result.toolCalls.length, 0);
    assert.match(result.content, /could not be established|NOT completed/i);
  });

  it("accepts a claim once the command actually ran", async () => {
    const registry = makeRegistry([makeTool("project.run", RUN_OK)]);
    const model = mockModelMultiRound([
      '```tool_call\n{ "tool": "project.run", "inputs": { "command": "node", "args": ["--version"] } }\n```',
      "node --version printed `hi` and exited 0.",
    ]);
    const result = await runAgentLoop("Run `node --version` and report the output.", {
      model, tools: registry, shell: null as unknown as any,
      cwd: mkdtempSync(join(tmpdir(), "litt-exec-claim-")), maxRounds: 4,
    });
    assert.equal(result.termination, "complete");
    assert.equal(result.toolCalls.filter((tc) => tc.toolId === "project.run").length, 1);
  });

  it("reports partial completion honestly when the write landed but the run never did", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "litt-exec-partial-"));
    writeFileSync(join(cwd, "notes.txt"), "ok");
    const registry = makeRegistry([makeTool("project.write_file", WRITE_OK)]);
    const model = mockModelMultiRound([
      '```tool_call\n{ "tool": "project.write_file", "inputs": { "path": "notes.txt", "content": "ok" } }\n```',
      "Created notes.txt and ran the script — exit 0.",
    ]);
    const result = await runAgentLoop("Create notes.txt containing ok, then run `node check.js` and report the exit code.", {
      model, tools: registry, shell: null as unknown as any, cwd, maxRounds: 3,
    });
    // Either gate may be the one that stops it (execution evidence, or the
    // deterministic file-evidence path with no shell configured); both are
    // truthful failures rather than a fabricated success.
    assert.match(result.termination, /failed|verification_failed/);
    assert.equal(
      result.toolCalls.filter((tc) => tc.toolId === "project.run").length,
      0,
      "the run never happened, so no run evidence may exist",
    );
    assert.match(result.content, /NOT completed|no tool produced|could not obtain/i);
  });

  it("does not fail a completed write because an unrelated call keeps failing", async () => {
    // Live: "create calc.js, then run it" wrote the correct file, then the
    // model retried project.log (not a git repo) three times and the run
    // reported the step as not completed.
    const cwd = mkdtempSync(join(tmpdir(), "litt-exec-spiral-"));
    const registry = makeRegistry([
      makeTool("project.write_file", WRITE_OK),
      makeTool("project.log", { status: "failed", success: false, message: "git log failed: Exit code 128", data: {} }),
    ]);
    const model = mockModelMultiRound([
      '```tool_call\n{ "tool": "project.write_file", "inputs": { "path": "calc.js", "content": "console.log(2 + 3)" } }\n```',
      '```tool_call\n{ "tool": "project.log", "inputs": {} }\n```',
      '```tool_call\n{ "tool": "project.log", "inputs": {} }\n```',
      '```tool_call\n{ "tool": "project.log", "inputs": {} }\n```',
    ]);
    writeFileSync(join(cwd, "calc.js"), "console.log(2 + 3)");
    const result = await runAgentLoop("Create calc.js that prints the sum of 2 and 3", {
      model, tools: registry, shell: null as unknown as any, cwd, maxRounds: 8,
    });
    assert.equal(result.termination, "complete");
    assert.match(result.content, /completed and is on disk/i);
  });

  it("still fails that spiral when execution was also required but never happened", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "litt-exec-spiral-"));
    writeFileSync(join(cwd, "calc.js"), "console.log(2 + 3)");
    const registry = makeRegistry([
      makeTool("project.write_file", WRITE_OK),
      makeTool("project.log", { status: "failed", success: false, message: "git log failed: Exit code 128", data: {} }),
    ]);
    const model = mockModelMultiRound([
      '```tool_call\n{ "tool": "project.write_file", "inputs": { "path": "calc.js", "content": "console.log(2 + 3)" } }\n```',
      '```tool_call\n{ "tool": "project.log", "inputs": {} }\n```',
      '```tool_call\n{ "tool": "project.log", "inputs": {} }\n```',
      '```tool_call\n{ "tool": "project.log", "inputs": {} }\n```',
    ]);
    const result = await runAgentLoop("Create calc.js, then run `node calc.js`", {
      model, tools: registry, shell: null as unknown as any, cwd, maxRounds: 8,
    });
    assert.equal(result.termination, "failed");
  });

  it("keeps the proven work when an unrequested call is denied", async () => {
    // Live: create+run calc.js succeeded, then browser.close was denied in
    // headless mode and the run reported the whole task as failed.
    const cwd = mkdtempSync(join(tmpdir(), "litt-denial-"));
    writeFileSync(join(cwd, "calc.js"), "console.log(2 + 3)");
    const registry = makeRegistry([
      makeTool("project.write_file", WRITE_OK),
      makeTool("project.run", RUN_OK),
      makeTool("browser.close", {
        status: "failed", success: false, message: "Approval denied or not available",
        data: { denied: true, reason: "Approval denied or not available" },
      }),
    ]);
    const model = mockModelMultiRound([
      '```tool_call\n{ "tool": "project.write_file", "inputs": { "path": "calc.js", "content": "console.log(2 + 3)" } }\n```',
      '```tool_call\n{ "tool": "project.run", "inputs": { "command": "node", "args": ["calc.js"] } }\n```',
      '```tool_call\n{ "tool": "browser.close", "inputs": {} }\n```',
    ]);
    const result = await runAgentLoop("Create calc.js, then run `node calc.js`", {
      model, tools: registry, shell: null as unknown as any, cwd, maxRounds: 6,
    });
    assert.equal(result.termination, "complete");
    assert.match(result.content, /completed before an unrelated tool call/i);
  });

  it("stops on the first missing-configuration result instead of retrying", async () => {
    // Measured before the fix: an empty project cost 11 tool calls and
    // ~44k tokens because the model retried project.test/project.build.
    const registry = makeRegistry([
      makeTool("project.test", {
        status: "failed", success: false,
        message: "No package.json found — this project has no supported test/build configuration",
        data: { fatalConfig: true },
      }),
    ]);
    let calls = 0;
    const model: ModelProvider = {
      async stream(_m, emit) {
        calls++;
        const text = '```tool_call\n{ "tool": "project.test", "inputs": {} }\n```';
        emit({ type: "delta", text });
        return { content: text, model: "mock", provider: "mock", usage: { total_tokens: 5 }, timing: { ttftMs: 1, generationMs: 1, totalMs: 1 }, profile: "fast" };
      },
      async health() { return 1; },
    };
    const result = await runAgentLoop("Do the tests pass in this project?", {
      model, tools: registry, shell: null as unknown as any,
      cwd: mkdtempSync(join(tmpdir(), "litt-noconf-")), maxRounds: 10,
    });
    assert.equal(result.termination, "failed");
    assert.equal(result.toolCalls.length, 1, "one call is enough to learn there is no configuration");
    assert.equal(calls, 1, "no second model round");
    assert.match(result.content, /no supported test\/build configuration|no package\.json/i);
  });

  it("cancellation terminates instead of leaving the run RUNNING", async () => {
    const registry = makeRegistry([makeTool("project.run", RUN_OK)]);
    const controller = new AbortController();
    controller.abort();
    const result = await runAgentLoop("Run `node --version`.", {
      model: mockModelMultiRound(["v14.23.0"]), tools: registry,
      shell: null as unknown as any, cwd: process.cwd(), maxRounds: 3,
      abortSignal: controller.signal,
    });
    assert.equal(result.termination, "cancelled");
  });

  it("timeout terminates with an error, never a success", async () => {
    const registry = makeRegistry([makeTool("project.run", RUN_OK)]);
    // Deterministic deadline: the model is slower than the total
    // timeout. An instant mock with totalTimeoutMs: 1 raced the clock —
    // on a fast runner the whole run finished inside 1ms and reported
    // success, which is the opposite of what this test pins.
    const slowModel: ModelProvider = {
      async stream(_m, emit) {
        await new Promise((r) => setTimeout(r, 200));
        emit({ type: "delta", text: "v14.23.0" });
        return { content: "v14.23.0", model: "mock", provider: "mock", usage: { total_tokens: 5 }, timing: { ttftMs: 1, generationMs: 1, totalMs: 1 }, profile: "fast" };
      },
      async health() { return 1; },
    };
    const result = await runAgentLoop("Run `node --version`. ", {
      model: slowModel, tools: registry,
      shell: null as unknown as any, cwd: process.cwd(), maxRounds: 3,
      totalTimeoutMs: 10,
    });
    assert.equal(result.termination, "error");
    assert.match(result.content, /timed out/i);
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

  it("a conversational capabilities answer completes — not failed as a fabricated execution claim", async () => {
    // Live P0 (2026-12-06, owner cockpit, litt-hermes-fast:4k): "What's up?
    // What can you do?" produced a capability list containing "running
    // tests, building" — the fabricated-execution gate read gerund
    // capability phrasing as an observed-result claim, nudged twice, and
    // terminated FAILED with no actionable reason in the failure view.
    const registry = makeRegistry([]);
    const capabilityAnswer =
      "I cannot run commands directly. However, I can help you with project " +
      "management tasks such as checking the project status, git diff, log, " +
      "branch, listing files, reading/writing files, searching files, " +
      "profiling the project, type checking, running tests, building, or " +
      "running executables. Let me know how I can assist you today!";
    const model = mockModelMultiRound([capabilityAnswer]);
    const result = await runAgentLoop("What's up? What can you do?", {
      model, tools: registry, shell: null as unknown as any,
      cwd: mkdtempSync(join(tmpdir(), "litt-chat-cap-")), maxRounds: 4,
    });
    assert.equal(result.termination, "complete");
    assert.equal(result.toolCalls.length, 0);
    assert.equal(result.content, capabilityAnswer);
  });
});

describe("claimsExecutionResult — epistemic context", () => {
  it("does not flag capability/modal descriptions of what LiTT can do", () => {
    assert.equal(claimsExecutionResult(
      "I cannot run commands directly. However, I can help you with project " +
      "management tasks such as checking the project status, git diff, log, " +
      "branch, listing files, reading/writing files, searching files, " +
      "profiling the project, type checking, running tests, building, or " +
      "running executables. Let me know how I can assist you today!",
    ), false);
    assert.equal(claimsExecutionResult(
      "I can run your tests and build the project when you ask.",
    ), false);
    assert.equal(claimsExecutionResult(
      "To verify the build, I would run the test suite and check the exit code.",
    ), false);
  });

  it("still flags asserted execution results", () => {
    assert.equal(claimsExecutionResult("All 151 tests passed and the build is green."), true);
    assert.equal(claimsExecutionResult("`node --version` outputs: v14.23.0"), true);
    assert.equal(claimsExecutionResult("I ran the tests — exit code 0."), true);
    assert.equal(claimsExecutionResult("The command exited 1 — pnpm test failed."), true);
  });
});
