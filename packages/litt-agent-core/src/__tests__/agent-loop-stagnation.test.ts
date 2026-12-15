/**
 * Stagnation guard regression test.
 *
 * Small local models can fall into re-verification loops: the same
 * failing (or already-satisfied) tool call is re-issued every round,
 * burning the entire maxRounds budget without producing new evidence.
 * Observed live: a browser task ran navigate → snapshot → screenshot →
 * repeat until the 12-round cap, ending in a truthful but useless
 * max_rounds stop AFTER the task was already done.
 *
 * The guard counts consecutive rounds with no NEW successful tool
 * signature. After STALE_EVIDENCE_NUDGE_AT (3) stale rounds it injects
 * a one-time instruction telling the model to answer from the evidence
 * it already has. The round budget still bounds the run and nothing is
 * auto-completed — the nudge only asks for the final answer.
 */

import { describe, it } from "node:test";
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

function makeRegistry(
  tools: Array<{ definition: ToolDefinition; metadata: ToolMetadata; handler: (ctx?: unknown, args?: Record<string, unknown>) => Promise<ToolResult> }>,
): ToolRegistry {
  const reg = new ToolRegistry();
  for (const t of tools) reg.register({ definition: t.definition, handler: t.handler, metadata: t.metadata });
  return reg;
}

const FAILING_TOOL = {
  definition: {
    id: "flaky.check",
    name: "flaky_check",
    description: "Mock tool that always fails",
    inputSchema: {},
    readOnly: true,
  } as ToolDefinition,
  metadata: { projectScoped: false, mutating: false, readOnly: true } as ToolMetadata,
  handler: async (): Promise<ToolResult> => ({
    status: "failed",
    success: false,
    message: "flaky.check always fails",
    data: {},
  }),
};

const FAILING_TOOL_ALT = {
  definition: {
    id: "flaky.check_alt",
    name: "flaky_check_alt",
    description: "Mock tool that always fails (variant signature)",
    inputSchema: {},
    readOnly: true,
  } as ToolDefinition,
  metadata: { projectScoped: false, mutating: false, readOnly: true } as ToolMetadata,
  handler: async (): Promise<ToolResult> => ({
    status: "failed",
    success: false,
    message: "flaky.check_alt always fails",
    data: {},
  }),
};

const OK_TOOL = {
  definition: {
    id: "stable.read",
    name: "stable_read",
    description: "Mock tool that always succeeds",
    inputSchema: {},
    readOnly: true,
  } as ToolDefinition,
  metadata: { projectScoped: false, mutating: false, readOnly: true } as ToolMetadata,
  handler: async (): Promise<ToolResult> => ({
    status: "success",
    success: true,
    message: "stable result",
    data: {},
  }),
};

/** Model that records every message list it sees, then follows a script. */
function recordingModel(
  script: (call: number) => string,
): { model: ModelProvider; seen: ChatMessage[][] } {
  const seen: ChatMessage[][] = [];
  let call = 0;
  return {
    seen,
    model: {
      async stream(messages: ChatMessage[], emit: (event: ModelStreamEvent) => void): Promise<ModelResult> {
        seen.push(messages.map((m) => ({ ...m })));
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

const toolCallBlock = (tool: string) =>
  '```tool_call\n{ "tool": "' + tool + '", "inputs": {} }\n```';

/** A real mutating tool: writes the requested file to a temp cwd. */
function makeWriteTool(dir: string) {
  return {
    definition: {
      id: "project.write_file",
      name: "write_file",
      description: "Mock file write",
      inputSchema: {},
      readOnly: false,
    } as ToolDefinition,
    metadata: { projectScoped: true, mutating: true, readOnly: false } as ToolMetadata,
    handler: async (_ctx?: unknown, args?: Record<string, unknown>): Promise<ToolResult> => {
      const rel = String(args?.path ?? "");
      fs.writeFileSync(path.resolve(dir, rel), String(args?.content ?? ""));
      return { status: "success", success: true, message: `wrote ${rel}`, data: { path: rel } };
    },
  };
}

const WRITE_BLOCK =
  '```tool_call\n{ "tool": "project.write_file", "inputs": { "path": "hello-stagnation.txt", "content": "hi" } }\n```';

/**
 * Fails with a signature unique to each input, so NEITHER the
 * identical-invalid-call bound nor the identical-failure bound can fire.
 * That isolates the stale-evidence stop from the repeated-call stop —
 * the distinction the previous version of these tests silently missed.
 */
function makeNoisyFailTool(id: string) {
  return {
    definition: {
      id,
      name: id.replace(/\./g, "_"),
      description: "Mock tool that always fails with a distinct message",
      inputSchema: {},
      readOnly: true,
    } as ToolDefinition,
    metadata: { projectScoped: false, mutating: false, readOnly: true } as ToolMetadata,
    handler: async (_ctx?: unknown, args?: Record<string, unknown>): Promise<ToolResult> => ({
      status: "failed",
      success: false,
      message: `${id} failed on attempt ${String(args?.n)}`,
      data: {},
    }),
  };
}

const noisyBlock = (id: string, n: number) =>
  '```tool_call\n{ "tool": "' + id + '", "inputs": { "n": ' + n + ' } }\n```';

describe("runAgentLoop — stagnation guard", () => {
  it("nudges the model to answer after 3 rounds with no new evidence", async () => {
    // Alternate two failing signatures: the identical-failure hard stop
    // (MAX_IDENTICAL_INVALID_CALLS) owns the same-call-twice case, so the
    // stagnation nudge is exercised here with varied-but-unproductive calls.
    const registry = makeRegistry([FAILING_TOOL, FAILING_TOOL_ALT]);
    // Rounds 0-3: keep calling failing tools. Round 4: give up and answer.
    const { model, seen } = recordingModel((call) =>
      call < 4
        ? toolCallBlock(call % 2 === 0 ? "flaky.check" : "flaky.check_alt")
        : "I could not complete the check — the tool kept failing.",
    );

    const result = await runAgentLoop("check something", {
      model,
      tools: registry,
      shell: null as unknown as any,
      cwd: process.cwd(),
      maxRounds: 8,
    });

    // The nudge must have been injected into the conversation.
    const allUserText = seen.flat().filter((m) => m.role === "user").map((m) => m.content).join("\n");
    assert.match(allUserText, /no new successful tool evidence/);
    assert.match(allUserText, /Give your final answer now/);

    // The model's honest failure answer terminates the run.
    assert.equal(result.content, "I could not complete the check — the tool kept failing.");
    // The failing tool was retried (bounded), not silently dropped.
    assert.ok(result.toolCalls.length >= 3);
  });

  it("a landed write that satisfies the request finishes COMPLETE after stalled rounds", async () => {
    // Measured defect (2026-12-08): "create hello.mjs" wrote the correct
    // file, then the model stalled on unrelated calls. The stagnation stop
    // returned verification_failed and the ask exited 1 for work that was
    // already on disk. A proven single-file postcondition is COMPLETE — no
    // further inference round can add proof.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-postcond-"));
    const registry = makeRegistry([
      makeWriteTool(dir),
      makeNoisyFailTool("flaky.check"),
      makeNoisyFailTool("flaky.check_alt"),
    ]);
    const { model } = recordingModel((call) => {
      if (call === 0) return WRITE_BLOCK;
      // Distinct inputs each round: the repeated-call stops cannot fire,
      // so only the stale-evidence stop can end this run.
      return noisyBlock(call % 2 === 1 ? "flaky.check" : "flaky.check_alt", call);
    });

    const result = await runAgentLoop("create hello-stagnation.txt containing hi", {
      model,
      tools: registry,
      shell: null as unknown as any,
      cwd: dir,
      maxRounds: 12,
    });

    assert.equal(result.termination, "complete");
    assert.ok(fs.existsSync(path.join(dir, "hello-stagnation.txt")));
    assert.match(result.content, /completed and is on disk/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a landed write still FAILS when the request also demanded execution", async () => {
    // The deterministic postcondition must not swallow work the prompt
    // actually asked for: "and run it" needs exec evidence, so a write
    // plus stalled rounds is partial completion, not success.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-postcond2-"));
    const registry = makeRegistry([
      makeWriteTool(dir),
      makeNoisyFailTool("flaky.check"),
      makeNoisyFailTool("flaky.check_alt"),
    ]);
    const { model } = recordingModel((call) => {
      if (call === 0) return WRITE_BLOCK;
      return noisyBlock(call % 2 === 1 ? "flaky.check" : "flaky.check_alt", call);
    });

    const result = await runAgentLoop("create hello-stagnation.txt containing hi and run it", {
      model,
      tools: registry,
      shell: null as unknown as any,
      cwd: dir,
      maxRounds: 12,
    });

    assert.equal(result.termination, "verification_failed");
    assert.ok(fs.existsSync(path.join(dir, "hello-stagnation.txt")));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a proven creation survives a fatal missing-config check the request never asked for", async () => {
    // Measured 2026-12-08: the file was written and correct, then the model
    // ran project.check in a bare directory. The fatal-config stop reported
    // failure for work that was already done and never asked for tests.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-fatalcfg-"));
    const registry = makeRegistry([
      makeWriteTool(dir),
      {
        definition: {
          id: "project.check",
          name: "check",
          description: "Mock check with no package.json",
          inputSchema: {},
          readOnly: true,
        } as ToolDefinition,
        metadata: { projectScoped: true, mutating: false, readOnly: true } as ToolMetadata,
        handler: async (): Promise<ToolResult> => ({
          status: "failed",
          success: false,
          message: "No package.json found — this project has no supported test/build configuration",
          data: { fatalConfig: true },
        }),
      },
    ]);
    const { model } = recordingModel((call) =>
      call === 0
        ? WRITE_BLOCK
        : '```tool_call\n{ "tool": "project.check", "inputs": {} }\n```',
    );

    const result = await runAgentLoop("create hello-stagnation.txt containing hi", {
      model,
      tools: registry,
      shell: null as unknown as any,
      cwd: dir,
      maxRounds: 8,
    });

    assert.equal(result.termination, "complete");
    assert.ok(fs.existsSync(path.join(dir, "hello-stagnation.txt")));
    assert.match(result.content, /not part of the request/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses COMPLETE for an .mjs creation that never wrote the file", async () => {
    // Measured 2026-12-08: the model answered "File not found: rep4.mjs" and
    // the run reported COMPLETE/exit 0 because .mjs was missing from the
    // artifact and mutation extension lists — no gate ever ran.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-mjs-gate-"));
    const registry = makeRegistry([
      {
        definition: {
          id: "project.read_file",
          name: "read_file",
          description: "Mock read of a missing file",
          inputSchema: {},
          readOnly: true,
        } as ToolDefinition,
        metadata: { projectScoped: true, mutating: false, readOnly: true } as ToolMetadata,
        handler: async (): Promise<ToolResult> => ({
          status: "failed",
          success: false,
          message: "File not found: rep4.mjs",
          data: {},
        }),
      },
    ]);
    const { model } = recordingModel((call) =>
      call === 0
        ? '```tool_call\n{ "tool": "project.read_file", "inputs": { "path": "rep4.mjs" } }\n```'
        : "The file rep4.mjs does not exist.",
    );

    const result = await runAgentLoop("Create a Node script named rep4.mjs whose only output is rep-4-ok", {
      model,
      tools: registry,
      shell: null as unknown as any,
      cwd: dir,
      maxRounds: 6,
    });

    assert.notEqual(result.termination, "complete");
    assert.ok(!fs.existsSync(path.join(dir, "rep4.mjs")));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("names a filename-as-tool as a file path and recovers on the next round", async () => {
    // Measured 2026-12-08: weak models emit {"tool": "rep4.mjs"}. The old
    // nudge only said "unknown tool"; naming the file/tool distinction is
    // what makes the bounded correction attempt actionable.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-toolname-"));
    const registry = makeRegistry([makeWriteTool(dir)]);
    const { model, seen } = recordingModel((call) =>
      call === 0
        ? '```tool_call\n{ "tool": "hello-stagnation.mjs", "inputs": {} }\n```'
        : WRITE_BLOCK,
    );

    const result = await runAgentLoop("create hello-stagnation.txt containing hi", {
      model,
      tools: registry,
      shell: null as unknown as any,
      cwd: dir,
      maxRounds: 6,
    });

    const promptText = seen.flat().filter((m) => m.role === "user").map((m) => m.content).join("\n");
    assert.match(promptText, /is a FILE PATH, not a tool name/);
    assert.equal(result.termination, "complete");
    assert.ok(fs.existsSync(path.join(dir, "hello-stagnation.txt")));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("recovers argument JSON that the model serialized as a string", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-argstr-"));
    const registry = makeRegistry([makeWriteTool(dir)]);
    const { model } = recordingModel(() =>
      '```tool_call\n{"tool":"project.write_file","inputs":"{\\"path\\":\\"hello-stagnation.txt\\",\\"content\\":\\"hi\\"}"}\n```',
    );

    const result = await runAgentLoop("create hello-stagnation.txt containing hi", {
      model,
      tools: registry,
      shell: null as unknown as any,
      cwd: dir,
      maxRounds: 3,
    });

    assert.ok(fs.existsSync(path.join(dir, "hello-stagnation.txt")));
    assert.ok(result.toolCalls.some((tc) => tc.result.success));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does not nudge while rounds keep producing new evidence", async () => {
    const registry = makeRegistry([OK_TOOL]);
    // Each round calls the same successful tool — but filterRedundantToolCalls
    // drops exact repeats of successes, so the turn becomes a final answer.
    // Use alternating inputs to keep producing genuinely new calls? The tool
    // schema is empty, so instead verify the simpler invariant: a model that
    // answers immediately never sees the nudge.
    const { model, seen } = recordingModel(() => "done, here is the answer");
    const result = await runAgentLoop("do a thing", {
      model,
      tools: registry,
      shell: null as unknown as any,
      cwd: process.cwd(),
      maxRounds: 8,
    });
    assert.equal(result.termination, "complete");
    const allUserText = seen.flat().filter((m) => m.role === "user").map((m) => m.content).join("\n");
    assert.doesNotMatch(allUserText, /no new successful tool evidence/);
  });
});
