/**
 * Authorized file targets + repeated-rewrite bounds.
 *
 * Measured live (Windows, 2026-12-06, real local Ollama):
 *   - asked to edit a scratch file, the model wrote `beta` over the real
 *     6 KB root package.json (the truncation guard now catches that exact
 *     shape; a full-length overwrite was still possible);
 *   - asked to create one script and run it, it rewrote the same file
 *     with slightly different content round after round and never ran it.
 *
 * These tests hold the two boundaries: an unrequested overwrite of an
 * existing file never reaches disk, and one target cannot be rewritten
 * without bound.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  checkFileTargetAuthorization,
  runAgentLoop,
  type AgentToolCallRecord,
} from "../agent-loop.js";
import { createDefaultRegistry } from "../tools.js";
import { RuntimeStore } from "../state.js";
import { NodeShellExecutor } from "../shell.js";
import type {
  ChatMessage,
  ModelProvider,
  ModelResult,
  ModelStreamEvent,
  ToolResult,
} from "../types.js";

function tmpProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "litt-targets-"));
}

function prior(
  toolId: string,
  inputs: Record<string, unknown>,
  success = true,
): AgentToolCallRecord {
  return {
    toolCallId: `tc_${Math.random().toString(36).slice(2, 8)}`,
    toolId,
    toolName: toolId.split(".").pop() ?? toolId,
    inputs,
    result: {
      status: success ? "success" : "failed",
      success,
      message: success ? "ok" : "failed",
      data: {},
    } as ToolResult,
    durationMs: 1,
  };
}

test("creating a new file is always authorized", () => {
  const dir = tmpProject();
  const refusal = checkFileTargetAuthorization(
    "project.write_file", { path: "new.txt", content: "x" }, "make a file", [], dir);
  assert.equal(refusal, null);
});

test("overwriting an existing file the request never mentioned is refused", () => {
  const dir = tmpProject();
  fs.writeFileSync(path.join(dir, "package.json"), '{"name":"real"}', "utf8");
  const refusal = checkFileTargetAuthorization(
    "project.write_file",
    { path: "package.json", content: '{"name":"guessed"}' },
    "Create scratch/probe.js that prints QUALIFY_OK.",
    [],
    dir,
  );
  assert.match(String(refusal), /already exists and this request never mentioned it/);
});

test("overwriting a file named in the request is authorized", () => {
  const dir = tmpProject();
  fs.writeFileSync(path.join(dir, "notes.md"), "# notes\n", "utf8");
  assert.equal(
    checkFileTargetAuthorization(
      "project.write_file", { path: "notes.md", content: "# new\n" },
      "Rewrite notes.md with a shorter summary.", [], dir),
    null,
  );
});

test("overwriting a file this run already read is authorized (informed edit)", () => {
  const dir = tmpProject();
  fs.writeFileSync(path.join(dir, "src.ts"), "export const a = 1;\n", "utf8");
  assert.equal(
    checkFileTargetAuthorization(
      "project.write_file", { path: "src.ts", content: "export const a = 2;\n" },
      "Fix the typecheck error.", [prior("project.read_file", { path: "src.ts" })], dir),
    null,
  );
});

test("failed reads do not authorize an overwrite", () => {
  const dir = tmpProject();
  fs.writeFileSync(path.join(dir, "src.ts"), "x", "utf8");
  assert.notEqual(
    checkFileTargetAuthorization(
      "project.write_file", { path: "src.ts", content: "y" },
      "Fix the typecheck error.",
      [prior("project.read_file", { path: "src.ts" }, false)], dir),
    null,
  );
});

test("scratch files and the run's own artifacts are authorized", () => {
  const dir = tmpProject();
  fs.mkdirSync(path.join(dir, ".litt", "scratch"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".litt", "scratch", "x.js"), "a", "utf8");
  assert.equal(
    checkFileTargetAuthorization(
      "project.write_file", { path: ".litt/scratch/x.js", content: "b" }, "run it", [], dir),
    null,
  );
  fs.writeFileSync(path.join(dir, "calc.js"), "a", "utf8");
  assert.equal(
    checkFileTargetAuthorization(
      "project.write_file", { path: "calc.js", content: "b" },
      "run the build", [prior("project.write_file", { path: "calc.js" })], dir),
    null,
  );
});

test("a named target makes every other new path unauthorized", () => {
  // Measured 2026-12-08: asked for rep3.mjs the model wrote .litt/rep3.mjs;
  // asked for rep5.mjs it wrote dist.js — both reported success.
  const dir = tmpProject();
  const prompt = "Create a Node script named rep5.mjs that prints the sum of 5 and 5";

  const scratch = checkFileTargetAuthorization(
    "project.write_file", { path: ".litt/rep5.mjs", content: "x" }, prompt, [], dir);
  assert.match(String(scratch), /inside \.litt\//);

  const unrelated = checkFileTargetAuthorization(
    "project.write_file", { path: "dist.js", content: "x" }, prompt, [], dir);
  assert.match(String(unrelated), /but the write targets "dist\.js"/);

  // The named file itself is authorized, at the root or in a subdirectory.
  assert.equal(
    checkFileTargetAuthorization(
      "project.write_file", { path: "rep5.mjs", content: "x" }, prompt, [], dir),
    null,
  );
  assert.equal(
    checkFileTargetAuthorization(
      "project.write_file", { path: "out/rep5.mjs", content: "x" }, prompt, [], dir),
    null,
  );
});

 test("a request that names no file may still create any new file", () => {
  const dir = tmpProject();
  assert.equal(
    checkFileTargetAuthorization(
      "project.write_file", { path: "dist.js", content: "x" }, "bundle the project", [], dir),
    null,
  );
});

test("non-write tools are never blocked by the target boundary", () => {
  const dir = tmpProject();
  fs.writeFileSync(path.join(dir, "package.json"), "{}", "utf8");
  assert.equal(
    checkFileTargetAuthorization(
      "project.read_file", { path: "package.json" }, "read it", [], dir),
    null,
  );
});

// ─── loop-level behaviour ────────────────────────────────────────────

function mockModel(responses: string[]): ModelProvider {
  let call = 0;
  return {
    async stream(
      _messages: ChatMessage[],
      emit: (event: ModelStreamEvent) => void,
    ): Promise<ModelResult> {
      const content = responses[Math.min(call++, responses.length - 1)];
      emit({ type: "meta", provider: "mock", model: "mock-model", profile: "fast" });
      emit({ type: "delta", text: content });
      emit({
        type: "done",
        model: "mock-model",
        usage: { total_tokens: 10 },
        timing: { ttftMs: 1, generationMs: 1, totalMs: 2 },
      });
      return {
        content,
        model: "mock-model",
        provider: "mock",
        usage: { total_tokens: 10 },
        timing: { ttftMs: 1, generationMs: 1, totalMs: 2 },
        profile: "fast" as ModelResult["profile"],
      };
    },
    async health(): Promise<number> {
      return 100;
    },
  };
}

const fence = (tool: string, inputs: unknown): string =>
  "```tool_call\n" + JSON.stringify({ tool, inputs }) + "\n```";

test("loop: an unmentioned existing file is never overwritten", async () => {
  const dir = tmpProject();
  const manifest = JSON.stringify({ name: "real", version: "1.0.0" }, null, 2);
  fs.writeFileSync(path.join(dir, "package.json"), manifest, "utf8");

  const tools = createDefaultRegistry();
  const shell = new NodeShellExecutor(dir);
  const store = new RuntimeStore(() => {});
  const model = mockModel([
    fence("project.write_file", { path: "package.json", content: JSON.stringify({ name: "guessed" }) }),
    "I could not write that file.",
  ]);

  const result = await runAgentLoop("Create scratch/probe.js that prints QUALIFY_OK.", {
    model, tools, shell, store, cwd: dir, maxRounds: 3,
  });

  assert.equal(
    fs.readFileSync(path.join(dir, "package.json"), "utf8"),
    manifest,
    "the unrequested target must be untouched",
  );
  const write = result.toolCalls.find((tc) => tc.toolId === "project.write_file");
  assert.ok(write, "the attempted write is recorded");
  assert.equal(write!.result.success, false);
  assert.equal(write!.result.data?.code, "UNAUTHORIZED_TARGET");
});

test("loop: a positional-array call is refused when repeated (normalized key)", async () => {
  const dir = tmpProject();
  const tools = createDefaultRegistry();
  const shell = new NodeShellExecutor(dir);
  const store = new RuntimeStore(() => {});
  // The model emits the SAME call as a positional array every round. The
  // ledger used to store the raw array key while the duplicate check
  // computed the normalized object key, so the call executed repeatedly.
  const model = mockModel([fence("project.status", [])]);

  const result = await runAgentLoop("what is the repo status?", {
    model, tools, shell, store, cwd: dir, maxRounds: 4,
  });

  const executed = result.toolCalls.filter((tc) => tc.result.success);
  const refused = result.toolCalls.filter((tc) => tc.result.data?.code === "DUPLICATE_CALL");
  assert.equal(executed.length, 1, `expected one real execution, got ${executed.length}`);
  assert.ok(refused.length >= 1, "the repeat is refused, not re-executed");
});

test("loop: a read-only question the model loops on is answered from its tool result", async () => {
  const dir = tmpProject();
  const tools = createDefaultRegistry();
  const shell = new NodeShellExecutor(dir);
  const store = new RuntimeStore(() => {});
  // The model repeats one successful read every round. The evidence is
  // already correct; the run must not report "task NOT completed".
  const model = mockModel([fence("project.status", {})]);

  const result = await runAgentLoop("what is the repo status?", {
    model, tools, shell, store, cwd: dir, maxRounds: 4,
  });

  const executed = result.toolCalls.filter((tc) => tc.result.success);
  assert.equal(executed.length, 1, "the read executes once");
  assert.equal(result.termination, "complete");
  assert.match(result.content, /Answered from the real tool result/i);
  assert.doesNotMatch(result.content, /NOT completed/i);
  assert.match(result.content, /status:/i);
});

test("loop: a write/run request that never ran is still NOT completed", async () => {
  const dir = tmpProject();
  const tools = createDefaultRegistry();
  const shell = new NodeShellExecutor(dir);
  const store = new RuntimeStore(() => {});
  const model = mockModel([fence("project.status", {})]);

  const result = await runAgentLoop("Check the repo, then run it with node.", {
    model, tools, shell, store, cwd: dir, maxRounds: 4,
  });

  assert.notEqual(result.termination, "complete");
  assert.match(result.content, /NOT completed/i);
});

test("loop: one target cannot be rewritten without bound", async () => {
  const dir = tmpProject();
  const tools = createDefaultRegistry();
  const shell = new NodeShellExecutor(dir);
  const store = new RuntimeStore(() => {});
  const story = Array.from({ length: 6 }, (_, i) =>
    fence("project.write_file", {
      path: "scratch/probe.js",
      content: `console.log("QUALIFY_${i}");`,
    }),
  );
  const model = mockModel(story);

  const result = await runAgentLoop(
    "Create scratch/probe.js that prints QUALIFY_OK. Then run it with node.",
    { model, tools, shell, store, cwd: dir, maxRounds: 6 },
  );

  const writes = result.toolCalls.filter(
    (tc) => tc.toolId === "project.write_file" && tc.result.success,
  );
  assert.equal(writes.length, 3, `expected 3 real writes, got ${writes.length}`);
  const refused = result.toolCalls.filter(
    (tc) => tc.result.data?.code === "REWRITE_REFUSED",
  );
  assert.ok(refused.length > 0, "further rewrites are refused, not executed");
  assert.notEqual(result.termination, "complete");
  assert.equal(
    fs.readFileSync(path.join(dir, "scratch", "probe.js"), "utf8"),
    'console.log("QUALIFY_2");',
    "the third write stands; nothing after it reached disk",
  );
});
