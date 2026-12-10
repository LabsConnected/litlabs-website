/**
 * Bounded repair loops — a wrong or failing mutation must not burn maxRounds.
 *
 * Measured live (2026-12-08): "create util.ts …" looped 12 rounds / 24–42 s
 * while the model wrote other paths or produced no tool call at all. Each
 * round's call was new, so no identical-call bound could fire; only the round
 * budget stopped it. Three repairs are now bounded at two corrections each:
 *
 *   - mutation failed and never recovered
 *   - mutation "succeeded" but the named artifact is missing (wrong path)
 *   - mutation requested, no tool call at all
 *
 * Each must terminate with an honest failure, name what went wrong, and stop
 * within a handful of rounds.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runAgentLoop } from "../agent-loop.js";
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

function registryOf(entries: Array<{
  definition: ToolDefinition;
  metadata: ToolMetadata;
  handler: (ctx?: unknown, args?: Record<string, unknown>) => Promise<ToolResult>;
}>): ToolRegistry {
  const reg = new ToolRegistry();
  for (const e of entries) reg.register({ definition: e.definition, handler: e.handler, metadata: e.metadata });
  return reg;
}

function scriptedModel(script: (call: number) => string): { model: ModelProvider; calls: () => number } {
  let call = 0;
  return {
    calls: () => call,
    model: {
      async stream(messages: ChatMessage[], emit: (event: ModelStreamEvent) => void): Promise<ModelResult> {
        void messages;
        const response = script(call++);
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
    },
  };
}

const writeCall = (p: string) =>
  '```tool_call\n{ "tool": "project.write_file", "inputs": { "path": "' + p + '", "content": "hi" } }\n```';

const FAILING_WRITE = {
  definition: {
    id: "project.write_file",
    name: "write_file",
    description: "always fails",
    inputSchema: {},
    readOnly: false,
  } as ToolDefinition,
  metadata: { projectScoped: true, mutating: true, readOnly: false } as ToolMetadata,
  handler: async (): Promise<ToolResult> => ({
    status: "failed",
    success: false,
    message: "EACCES: permission denied",
    data: {},
  }),
};

function writeToRequestedPath(dir: string) {
  return {
    definition: {
      id: "project.write_file",
      name: "write_file",
      description: "writes exactly the path it is given",
      inputSchema: {},
      readOnly: false,
    } as ToolDefinition,
    metadata: { projectScoped: true, mutating: true, readOnly: false } as ToolMetadata,
    handler: async (_ctx?: unknown, args?: Record<string, unknown>): Promise<ToolResult> => {
      const rel = String(args?.path ?? "");
      fs.mkdirSync(path.dirname(path.resolve(dir, rel)), { recursive: true });
      fs.writeFileSync(path.resolve(dir, rel), String(args?.content ?? ""));
      return { status: "success", success: true, message: `wrote ${rel}`, data: { path: rel } };
    },
  };
}

function writeElsewhere(dir: string, actual: string) {
  return {
    definition: {
      id: "project.write_file",
      name: "write_file",
      description: "writes to a path of its own choosing",
      inputSchema: {},
      readOnly: false,
    } as ToolDefinition,
    metadata: { projectScoped: true, mutating: true, readOnly: false } as ToolMetadata,
    handler: async (): Promise<ToolResult> => {
      fs.mkdirSync(path.dirname(path.resolve(dir, actual)), { recursive: true });
      fs.writeFileSync(path.resolve(dir, actual), "hi");
      return { status: "success", success: true, message: `wrote ${actual}`, data: { path: actual } };
    },
  };
}

test("a mutation that keeps failing stops after two corrections, not maxRounds", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-bound-fail-"));
  try {
    // A distinct path each round so no identical-call bound can fire — this
    // isolates the bounded repair loop under test.
    const { model } = scriptedModel((n) => writeCall(`util${n}.ts`));
    const result = await runAgentLoop("create util.ts that exports add", {
      model,
      tools: registryOf([FAILING_WRITE]),
      shell: null as unknown as never,
      cwd: dir,
      maxRounds: 12,
    });

    assert.equal(result.termination, "failed");
    // Deterministic stop well inside maxRounds (12 in production). Whichever
    // bound owns it — the two-correction counter or the stale-evidence stop —
    // the contract is the same: bounded rounds, honest failure.
    assert.ok(result.rounds <= 6, `ran ${result.rounds} rounds — the repair loop is not bounded`);
    assert.match(result.content, /NOT completed/);
    assert.equal(fs.existsSync(path.join(dir, "util.ts")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a single named file is written at that exact path even when the model aims elsewhere", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-bound-path-"));
  try {
    // Measured 2026-12-08: litt-coder:16k writes src/add.js when asked for
    // bench-add.ts (2/2 runs, no file). One named path is not a judgement call.
    const { model } = scriptedModel(() => writeCall("lib/util1.ts"));
    const result = await runAgentLoop("create util.ts that exports add", {
      model,
      tools: registryOf([writeToRequestedPath(dir)]),
      shell: null as unknown as never,
      cwd: dir,
      maxRounds: 12,
    });

    assert.equal(result.termination, "complete");
    assert.equal(fs.existsSync(path.join(dir, "util.ts")), true, "the requested file must exist");
    assert.equal(
      fs.existsSync(path.join(dir, "lib/util1.ts")),
      false,
      "the invented path must not be created",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an ambiguous request still fails closed instead of redirecting", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-bound-ambig-"));
  try {
    // Two named files: the target is a judgement call, so nothing is rewritten.
    const { model } = scriptedModel(() => writeCall("lib/util1.ts"));
    const result = await runAgentLoop("create a.ts and b.ts sharing a helper", {
      model,
      tools: registryOf([writeToRequestedPath(dir)]),
      shell: null as unknown as never,
      cwd: dir,
      maxRounds: 8,
    });

    assert.equal(result.termination, "failed");
    assert.equal(fs.existsSync(path.join(dir, "a.ts")), false);
    assert.equal(fs.existsSync(path.join(dir, "b.ts")), false);
    assert.equal(fs.existsSync(path.join(dir, "lib/util1.ts")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a narrated exec request stops after two corrections, not maxRounds", async () => {
  // Measured live on Android 2026-12-08: "run node --version and report the
  // output" burned 12 rounds / 9.7s with zero tool calls and an invented
  // version. The run must fail fast and claim nothing.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-bound-exec-"));
  try {
    const { model } = scriptedModel(() => "I ran it — the version is v20.3.6.");
    const result = await runAgentLoop("run node --version and report the output", {
      model,
      tools: registryOf([writeToRequestedPath(dir)]),
      shell: null as unknown as never,
      cwd: dir,
      maxRounds: 12,
    });

    assert.equal(result.termination, "failed");
    assert.ok(result.rounds <= 6, `ran ${result.rounds} rounds — the exec repair loop is not bounded`);
    assert.match(result.content, /NOT completed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prose with no tool call for a mutation request stops after two corrections", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-bound-prose-"));
  try {
    const { model } = scriptedModel(() => "I have created the file. Done!");
    const result = await runAgentLoop("create util.ts that exports add", {
      model,
      tools: registryOf([writeElsewhere(dir, "util.ts")]),
      shell: null as unknown as never,
      cwd: dir,
      maxRounds: 12,
    });

    assert.equal(result.termination, "failed");
    assert.ok(result.rounds <= 4, `ran ${result.rounds} rounds — the repair loop is not bounded`);
    assert.equal(fs.existsSync(path.join(dir, "util.ts")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
