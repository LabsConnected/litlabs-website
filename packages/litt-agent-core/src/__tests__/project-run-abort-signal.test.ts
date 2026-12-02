/**
 * Bounded-execution regression guard for project.run's AbortSignal.
 *
 * Investigated as a hypothesis (reported mission "hang" with no apparent
 * bound): checked whether ExecutionGateway's project.run dispatch drops
 * the caller's AbortSignal before it reaches the shell. It does not —
 * this test pins that (previously unverified) contract so a future change
 * to execution-gateway.ts/command-executor.ts/execution.ts can't silently
 * break it. Confirmed by direct inspection + this test: ExecutionGateway's
 * isShellCommand branch is always true for project.run, so it always
 * routes through CommandExecutor -> runCommand -> shell.execute, never
 * through tools.ts's registry handler — signal, per-tool VERIFY_TIMEOUTS
 * budgets, and the agent loop's own totalTimeoutMs-triggers-shell.cancel()
 * wiring (agent-loop.ts's withTotalDeadline) were all already correct.
 * No reproducible "unbounded hang" was found in this path.
 *
 * Drives the real chain (gateway -> CommandExecutor -> runCommand ->
 * shell.execute) with a stub shell, exactly like stdin-plumbing.test.ts's
 * ExecutionGateway suite.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as os from "os";
import { createDefaultRegistry } from "../tools.js";
import { CommandExecutor } from "../command-executor.js";
import { createExecutionGateway } from "../execution-gateway.js";
import type { ShellExecutor, ShellExecuteOptions, ShellResult } from "../types.js";

const TMP = os.tmpdir();

function makeStubShell(seen: { options: ShellExecuteOptions | null }): ShellExecutor {
  return {
    cwd: TMP,
    platform: process.platform,
    environment: {},
    cancel: async () => [],
    execute: async (options: ShellExecuteOptions): Promise<ShellResult> => {
      seen.options = options;
      return {
        ok: true, status: "success", stdout: "ok", stderr: "", exitCode: 0,
        durationMs: 1, command: options.command, args: options.args ?? [],
        truncated: false, pid: 0,
      };
    },
  };
}

describe("project.run — AbortSignal propagation (bounded execution)", () => {
  it("forwards the caller's AbortSignal to the shell execute() call", async () => {
    const seen: { options: ShellExecuteOptions | null } = { options: null };
    const stubShell = makeStubShell(seen);
    const executor = new CommandExecutor(stubShell, null, null);
    const gateway = createExecutionGateway({
      tools: createDefaultRegistry(),
      shell: stubShell,
      executor,
      store: null,
      projectId: "abort-signal-test",
    });

    const controller = new AbortController();
    const gwResult = await gateway.execute({
      toolId: "project.run",
      inputs: { command: "echo", args: ["hi"] },
      cwd: TMP,
      mode: "act",
      signal: controller.signal,
      identity: {
        tenantId: "test",
        userId: "user_test",
        actorId: "user_test",
        trusted: true,
        interaction: "headless",
      },
    });

    assert.equal(gwResult.result.success, true);
    assert.ok(seen.options, "shell.execute must have been called");
    assert.equal(
      seen.options!.signal,
      controller.signal,
      "project.run must forward the caller's AbortSignal through to the shell — " +
        "without it, Esc/Ctrl+C during a typecheck/build/test dispatched via " +
        "project.run cannot cancel the subprocess",
    );
  });
});
