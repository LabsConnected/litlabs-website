/**
 * Deterministic cancellation test at the exact "tool selected, dispatch
 * not yet begun" boundary — replaces racing a transient TUI approval-card
 * render window (3/3 live attempts missed it in manual qualification).
 *
 * Uses the test-only `options.testHooks.onBeforeDispatch` hook added to
 * `dispatchToolCall` in agent-loop.ts: a no-op in production, and here a
 * deterministic pause point a test can hold open, abort the signal during,
 * and then release — proving cancellation at this boundary prevents both
 * subprocess creation and workspace mutation, with no timing race at all.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { runAgentLoop } from "../agent-loop.js";
import { createDefaultRegistry } from "../tools.js";
import { CommandExecutor } from "../command-executor.js";
import { createExecutionGateway } from "../execution-gateway.js";
import { createShellExecutor } from "../shell.js";
import type { ChatMessage, ModelProvider, ModelResult, ModelStreamEvent } from "../types.js";

function mockModelEmitting(toolCallBlock: string): ModelProvider {
  return {
    async stream(
      _messages: ChatMessage[],
      emit: (event: ModelStreamEvent) => void,
    ): Promise<ModelResult> {
      emit({ type: "delta", text: toolCallBlock });
      return {
        content: toolCallBlock,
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

describe("dispatch boundary — deterministic cancellation (no UI timing race)", () => {
  it("aborting at the selected-but-not-dispatched boundary prevents the subprocess from ever being spawned", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-dispatch-boundary-"));
    const slowScript = "node -e \"setTimeout(()=>{}, 30000)\"";
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "boundary-fixture", version: "0.0.0", scripts: { typecheck: slowScript } }),
    );

    const shell = createShellExecutor(dir);
    let spawnCalled = false;
    const origExecute = shell.execute.bind(shell);
    shell.execute = async (opts) => {
      spawnCalled = true;
      return origExecute(opts);
    };
    const executor = new CommandExecutor(shell, null, null);
    const gateway = createExecutionGateway({
      tools: createDefaultRegistry(),
      shell,
      executor,
      store: null,
      projectId: "dispatch-boundary-test",
    });

    const controller = new AbortController();
    const model = mockModelEmitting('```tool_call\n{ "tool": "project.check", "inputs": {} }\n```');

    const result = await runAgentLoop("typecheck this repo", {
      model,
      tools: createDefaultRegistry(),
      gateway,
      shell: shell as never,
      cwd: dir,
      maxRounds: 3,
      abortSignal: controller.signal,
      testHooks: {
        // Deterministic pause: the tool has been selected (agent_tool_call
        // already emitted, command-start already tracked) but dispatch
        // into the gateway has not started. Abort right here — no race.
        onBeforeDispatch: async () => {
          controller.abort();
        },
      },
    });

    assert.equal(
      spawnCalled,
      false,
      "aborting at the dispatch boundary must prevent the subprocess from ever being spawned",
    );
    assert.equal(result.toolCalls.length, 1, "the cancelled call should still be recorded");
    assert.equal(
      result.toolCalls[0].result.status,
      "cancelled",
      `expected the gateway to report "cancelled" for a pre-dispatch abort, got "${result.toolCalls[0].result.status}"`,
    );

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("aborting at the same boundary prevents the workspace mutation a write tool would have made", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-dispatch-boundary-write-"));
    const markerPath = path.join(dir, "should-never-exist.txt");

    const shell = createShellExecutor(dir);
    const executor = new CommandExecutor(shell, null, null);
    const gateway = createExecutionGateway({
      tools: createDefaultRegistry(),
      shell,
      executor,
      store: null,
      projectId: "dispatch-boundary-write-test",
    });

    const controller = new AbortController();
    const model = mockModelEmitting(
      `\`\`\`tool_call\n{ "tool": "project.write_file", "inputs": { "path": "should-never-exist.txt", "content": "should not be written" } }\n\`\`\``,
    );

    const result = await runAgentLoop("create a file", {
      model,
      tools: createDefaultRegistry(),
      gateway,
      shell: shell as never,
      cwd: dir,
      maxRounds: 3,
      abortSignal: controller.signal,
      testHooks: {
        onBeforeDispatch: async () => {
          controller.abort();
        },
      },
    });

    assert.equal(
      fs.existsSync(markerPath),
      false,
      "aborting at the dispatch boundary must prevent the workspace write from ever happening",
    );
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].result.status, "cancelled");

    fs.rmSync(dir, { recursive: true, force: true });
  });
});
