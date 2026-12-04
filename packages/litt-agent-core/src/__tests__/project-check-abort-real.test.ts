/**
 * Real-subprocess regression test for Esc-cancellation during project.check.
 *
 * The prior project-run-abort-signal.test.ts only proved the AbortSignal
 * *reference* survives the gateway -> CommandExecutor -> shell.execute()
 * call for project.run, using a stub shell that never actually spawns
 * anything and never actually aborts. It did not cover project.check
 * (checkHandler -> runTypecheck -> runScript/runCommand), and it never
 * proved a REAL subprocess actually dies on abort.
 *
 * Live ConPTY reproduction (manual) showed: pressing Esc during a
 * repo-wide typecheck left the TUI in RUNNING state 39+ seconds later,
 * never recovering. This test drives the real chain (ExecutionGateway ->
 * tools.ts checkHandler -> project.ts runTypecheck/runScript/runCommand ->
 * real NodeShellExecutor -> a real, genuinely slow child process) and
 * asserts the process is actually dead shortly after abort.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createDefaultRegistry } from "../tools.js";
import { CommandExecutor } from "../command-executor.js";
import { createExecutionGateway } from "../execution-gateway.js";
import { createShellExecutor } from "../shell.js";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("project.check — real subprocess abort (bounded execution)", () => {
  it("kills the real spawned process within 3s of the caller's AbortSignal firing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litt-check-abort-"));
    // A script that runs for 30s — long enough that "it just finished on
    // its own" (the ambiguous result from the manual trial) cannot explain
    // a pass, and long enough to prove a real hang if abort doesn't work.
    const slowScript = "node -e \"setTimeout(()=>{}, 30000)\"";
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "abort-fixture", version: "0.0.0", scripts: { typecheck: slowScript } }),
    );

    const shell = createShellExecutor(dir);
    const executor = new CommandExecutor(shell, null, null);
    const gateway = createExecutionGateway({
      tools: createDefaultRegistry(),
      shell,
      executor,
      store: null,
      projectId: "check-abort-test",
    });

    const controller = new AbortController();
    let capturedPid: number | null = null;
    const origExecute = shell.execute.bind(shell);
    shell.execute = async (opts) => {
      const result = await origExecute(opts);
      if (result.pid) capturedPid = result.pid;
      return result;
    };

    const execPromise = gateway.execute({
      toolId: "project.check",
      inputs: {},
      cwd: dir,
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

    // Let the process actually spawn before aborting.
    await new Promise((r) => setTimeout(r, 800));

    // Record every node.exe-ish PID we can see is alive right before abort,
    // via the shell's own PID tracking (set by the execute() wrapper above)
    // rather than guessing — we need the REAL child PID, not an assumption.
    controller.abort();

    const t0 = Date.now();
    const raceTimeout = new Promise<"timed-out">((resolve) =>
      setTimeout(() => resolve("timed-out"), 3_000),
    );
    const outcome = await Promise.race([execPromise, raceTimeout]);
    const elapsed = Date.now() - t0;

    assert.notEqual(
      outcome,
      "timed-out",
      `gateway.execute() for project.check did not resolve within 3s of abort() — ` +
        `this reproduces the live-ConPTY hang (RUNNING 39s+, never recovering)`,
    );

    const gwResult = outcome as Awaited<typeof execPromise>;
    assert.equal(
      gwResult.result.status,
      "cancelled",
      `expected status "cancelled" after abort, got "${gwResult.result.status}" ` +
        `(message: ${gwResult.result.message})`,
    );

    assert.ok(capturedPid, "expected to capture the real spawned child PID");
    // Give the OS a brief moment to actually reap the killed process.
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(
      isPidAlive(capturedPid!),
      false,
      `real child process (pid ${capturedPid}) is still alive ${elapsed}ms after abort() — ` +
        `this is the orphan/zero-cleanup defect, not just a slow cancellation`,
    );

    fs.rmSync(dir, { recursive: true, force: true });
  });
});
