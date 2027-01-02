import { describe, it, expect } from "vitest";
import { EventEmitter } from "events";
import { readFileSync } from "fs";
import path from "path";
import {
  nodeWait,
  boundedClose,
  attachCrashRecorder,
  applyCrashToVerdict,
  startResourceSampler,
  launchFullChromium,
  killProcessTree,
  hasBrowserDisconnected,
  reclassifyDisconnectedCleanup,
  cleanupFailureEntries,
  SKIPPED_BROWSER_DISCONNECTED,
} from "../scripts/final-acceptance/harness-guard.mjs";
import { driveApprovalChain } from "../scripts/final-acceptance/approval-chain.mjs";

// Regression coverage for the 2027-01-01 golden renderer crashes
// (staging bf9bdc2a attempts 1 and 8): no crash handler/trace, the
// approval wait was tied to the dead renderer, and unbounded
// cleanup hung the attempt until Ctrl-C with no result recorded.
// The fix is diagnostics + bounded cleanup only — a crash still
// fails the attempt and resets any consecutive streak.

function stubVerdict() {
  return { steps: {}, crash: null, crashEvents: [], resourceSamples: [] } as any;
}

describe("crash recorder", () => {
  it("records a page crash with step context and forces a failed step", () => {
    const page = new EventEmitter();
    const browser = new EventEmitter();
    const verdict = stubVerdict();
    const recorder = attachCrashRecorder({
      page,
      browser,
      verdict,
      getStep: () => "no_tool_markup_in_transcript",
    });
    expect(recorder.crashReason()).toBeNull();
    page.emit("crash");
    expect(verdict.crash.kind).toBe("page_crash");
    expect(verdict.crash.lastStep).toBe("no_tool_markup_in_transcript");
    expect(recorder.crashReason()).toMatch(/page_crash/);
    applyCrashToVerdict(verdict);
    expect(verdict.steps.page_crash.ok).toBe(false);
  });

  it("records browser disconnect as a crash event", () => {
    const browser = new EventEmitter();
    const verdict = stubVerdict();
    const recorder = attachCrashRecorder({
      page: new EventEmitter(),
      browser,
      verdict,
      getStep: () => "export_zip",
    });
    browser.emit("disconnected");
    expect(verdict.crash.kind).toBe("browser_disconnected");
    expect(recorder.crashReason()).toMatch(/browser_disconnected/);
  });
});

describe("normal shutdown is not a crash", () => {
  it("suppresses browser_disconnected after beginShutdown", () => {
    const browser = new EventEmitter();
    const verdict = stubVerdict();
    const recorder = attachCrashRecorder({
      page: new EventEmitter(),
      browser,
      verdict,
      getStep: () => "desktop_generated_site",
    });
    recorder.beginShutdown();
    browser.emit("disconnected");
    expect(verdict.crash).toBeNull();
    expect(recorder.crashReason()).toBeNull();
  });
});

describe("approval wait survives renderer death only to report it", () => {
  it("aborts the chain as FAIL when the page crashes mid-approval", async () => {
    const page = new EventEmitter();
    const verdict = stubVerdict();
    const recorder = attachCrashRecorder({
      page,
      browser: new EventEmitter(),
      verdict,
      getStep: () => "build_approval_chain",
    });
    let polls = 0;
    const result = await driveApprovalChain({
      firstPause: { toolId: "site.compose", pausedRunId: "run-1" },
      deployRequested: false,
      postApproval: async () => ({ status: 202, body: { runStatus: "processing" } }),
      getApprovalStatus: async () => {
        polls++;
        page.emit("crash"); // renderer dies during the approval wait
        return { ok: true, body: { runStatus: "processing" } };
      },
      wait: () => nodeWait(1),
      abortReason: () => recorder.crashReason(),
      deadlineMs: Date.now() + 60_000,
    });
    expect(result.chainError).toMatch(/approval wait aborted: page_crash/);
    expect(polls).toBeLessThan(5); // did not wait out the deadline
    applyCrashToVerdict(verdict);
    expect(verdict.steps.page_crash.ok).toBe(false);
  });
});

describe("bounded cleanup", () => {
  it("times out a close() that never resolves instead of hanging", async () => {
    const started = Date.now();
    const result = await boundedClose("context_close", () => new Promise(() => {}), 50);
    expect(result.outcome).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("reports ok and error outcomes without throwing", async () => {
    expect((await boundedClose("browser_close", async () => {}, 1_000)).outcome).toBe("ok");
    const failed = await boundedClose(
      "browser_close",
      async () => { throw new Error("already closed"); },
      1_000,
    );
    expect(failed.outcome).toBe("error");
    expect(failed.error).toMatch(/already closed/);
  });
});

describe("resource sampler", () => {
  it("records JS heap and host free RAM from a stub CDP session", async () => {
    const verdict = stubVerdict();
    const page = {
      context: () => ({
        newCDPSession: async () => ({
          send: async (method: string) =>
            method === "Performance.getMetrics"
              ? {
                  metrics: [
                    { name: "JSHeapUsedSize", value: 123_456 },
                    { name: "JSHeapTotalSize", value: 234_567 },
                  ],
                }
              : {},
          detach: async () => {},
        }),
      }),
    };
    const sampler = startResourceSampler({
      page,
      verdict,
      getStep: () => "sign_in",
      intervalMs: 60_000,
      freememFn: () => 999,
      totalmemFn: () => 1999,
    });
    await nodeWait(20);
    await sampler.stop();
    expect(verdict.resourceSamples.length).toBeGreaterThanOrEqual(1);
    expect(verdict.resourceSamples[0].jsHeapUsedBytes).toBe(123_456);
    expect(verdict.resourceSamples[0].freeRamBytes).toBe(999);
  });
});

describe("golden vehicle wiring", () => {
  const script = readFileSync(
    path.resolve(__dirname, "../scripts/final-acceptance/prod-mobile-golden.mjs"),
    "utf-8",
  );

  it("approval wait is a Node timer, never page.waitForTimeout", () => {
    expect(script).not.toContain("wait: (ms) => page.waitForTimeout(ms)");
    expect(script).toContain("wait: nodeWait");
    expect(script).toContain("abortReason: () => crashRecorder.crashReason()");
  });

  it("installs crash recording, tracing, sampler, and bounded cleanup", () => {
    expect(script).toContain("attachCrashRecorder({");
    expect(script).toContain("context.tracing.start(");
    expect(script).toContain('path.join(ARTIFACT_DIR, "trace.zip")');
    expect(script).toContain("startResourceSampler({");
    expect(script).toContain('boundedClose("context_close"');
    expect(script).toContain('boundedClose("browser_close"');
    expect(script).not.toContain("await context.close();");
    expect(script).not.toContain("await browser.close();");
    expect(script).toContain("applyCrashToVerdict(verdict)");
    // Full Chromium via launchServer+connect, never the headless
    // shell; channel/version recorded; no shell fallback.
    expect(script).toContain("launchFullChromium(chromium)");
    expect(script).not.toContain("chromium.launch(");
    expect(script).toContain("verdict.browser = {");
    // Tracing without screenshots/snapshots (124-170MB traces,
    // tracing_stop timeouts on the crash path).
    expect(script).toContain("screenshots: false, snapshots: false");
    expect(script).not.toContain("screenshots: true");
    // Bounded browser-server close + process-tree kill on crash /
    // cleanup failure, crash re-applied after cleanup.
    expect(script).toContain('boundedClose("browser_server_close"');
    expect(script).toContain("killProcessTree(launched.pid)");
    // Recordings pulled back over the remote connection before
    // disconnect — recordVideo.dir alone loses them (PR #1408).
    expect(script).toContain("video.saveAs(videoPath)");
    expect(script).toContain('context.on("page"');
    const cleanupIdx = script.indexOf('boundedClose("browser_server_close"');
    const reapplyIdx = script.indexOf("applyCrashToVerdict(verdict)", cleanupIdx);
    const verdictIdx = script.indexOf("verdict.verdict = failed.length");
    expect(reapplyIdx).toBeGreaterThan(cleanupIdx);
    expect(reapplyIdx).toBeLessThan(verdictIdx);
    expect(script).toContain("crashRecorder.beginShutdown()");
    expect(script).toContain("process.exit(exitCodeForVerdict(verdict))");
  });
});

describe("full Chromium launch (never headless shell)", () => {
  it("launchServer with channel chromium + connect, records version/pid", async () => {
    const calls: unknown[] = [];
    const fakeBrowser = { version: () => "141.0.0.0" };
    const fakeServer = {
      wsEndpoint: () => "ws://127.0.0.1:1234/abc",
      process: () => ({ pid: 4242 }),
      close: async () => {},
    };
    const chromiumType = {
      launchServer: async (opts: unknown) => { calls.push(opts); return fakeServer; },
      connect: async (endpoint: string) => { calls.push(endpoint); return fakeBrowser; },
      launch: async () => { throw new Error("shell launch must never be called"); },
    };
    const launched = await launchFullChromium(chromiumType);
    expect(calls[0]).toEqual({ channel: "chromium", headless: true });
    expect(calls[1]).toBe("ws://127.0.0.1:1234/abc");
    expect(launched.channel).toBe("chromium");
    expect(launched.version).toBe("141.0.0.0");
    expect(launched.pid).toBe(4242);
    expect(launched.browser).toBe(fakeBrowser);
    expect(launched.browserServer).toBe(fakeServer);
  });

  it("fails closed when the full build cannot launch — no shell fallback", async () => {
    let launchCalled = false;
    const chromiumType = {
      launchServer: async () => { throw new Error("full chromium not installed"); },
      connect: async () => { throw new Error("unreachable"); },
      launch: async () => { launchCalled = true; return {}; },
    };
    await expect(launchFullChromium(chromiumType)).rejects.toThrow(/not installed/);
    expect(launchCalled).toBe(false);
  });

  it("closes and kills the server when connect fails, then rethrows", async () => {
    let closed = false;
    const chromiumType = {
      launchServer: async () => ({
        wsEndpoint: () => "ws://127.0.0.1:1234/abc",
        process: () => ({ pid: null }),
        close: async () => { closed = true; },
      }),
      connect: async () => { throw new Error("connect refused"); },
    };
    await expect(launchFullChromium(chromiumType)).rejects.toThrow(/connect refused/);
    expect(closed).toBe(true);
  });
});

describe("process-tree kill", () => {
  it("Windows: taskkill /PID <pid> /T /F, bounded, recorded ok", async () => {
    const seen: unknown[] = [];
    const spawnFn = (cmd: string, args: string[]) => {
      seen.push([cmd, args]);
      const child = new EventEmitter() as any;
      queueMicrotask(() => child.emit("exit", 0));
      return child;
    };
    const entry = await killProcessTree(4242, { platform: "win32", spawnFn });
    expect(seen).toEqual([["taskkill", ["/PID", "4242", "/T", "/F"]]]);
    expect(entry.label).toBe("browser_process_kill");
    expect(entry.outcome).toBe("ok");
    expect(entry.pid).toBe(4242);
  });

  it("Windows: already-gone tree (taskkill 128) is ok, other codes are errors", async () => {
    const mk = (code: number) => () => {
      const child = new EventEmitter() as any;
      queueMicrotask(() => child.emit("exit", code));
      return child;
    };
    expect((await killProcessTree(1, { platform: "win32", spawnFn: mk(128) })).outcome).toBe("ok");
    const failed = await killProcessTree(1, { platform: "win32", spawnFn: mk(1) });
    expect(failed.outcome).toBe("error");
    expect(failed.error).toMatch(/taskkill exited 1/);
  });

  it("POSIX: SIGKILLs the process group, falls back to the pid, ESRCH is ok", async () => {
    const seen: unknown[] = [];
    const entry = await killProcessTree(777, {
      platform: "linux",
      killFn: (pid: number, sig: string) => { seen.push([pid, sig]); },
    });
    expect(seen).toEqual([[-777, "SIGKILL"]]);
    expect(entry.outcome).toBe("ok");

    const seen2: unknown[] = [];
    await killProcessTree(777, {
      platform: "linux",
      killFn: (pid: number, sig: string) => {
        seen2.push([pid, sig]);
        if (pid < 0) throw Object.assign(new Error("no group"), { code: "ESRCH" });
      },
    });
    expect(seen2).toEqual([[-777, "SIGKILL"], [777, "SIGKILL"]]);

    const gone = await killProcessTree(777, {
      platform: "linux",
      killFn: () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); },
    });
    expect(gone.outcome).toBe("ok");
  });

  it("never throws: missing pid and spawn failure are recorded errors", async () => {
    expect((await killProcessTree(null)).outcome).toBe("error");
    const entry = await killProcessTree(5, {
      platform: "win32",
      spawnFn: () => { throw new Error("spawn ENOENT"); },
    });
    expect(entry.outcome).toBe("error");
    expect(entry.error).toMatch(/ENOENT/);
  });

  it("a crash recorded during cleanup still fails after re-apply", () => {
    const verdict = stubVerdict();
    verdict.steps.build_approval_chain = { ok: true };
    applyCrashToVerdict(verdict); // before cleanup: no crash yet
    expect(verdict.steps.page_crash).toBeUndefined();
    verdict.crash = { kind: "page_crash", lastStep: "desktop_generated_site", at: "2027-01-01T00:00:00Z" };
    applyCrashToVerdict(verdict); // re-apply after cleanup
    expect(verdict.steps.page_crash.ok).toBe(false);
  });
});

describe("disconnected-browser cleanup classification", () => {
  // 2027-01-02 strict Golden attempt 10 on 21213dc1: browser
  // disconnected during build approval; tracing_stop/video_save_0
  // then errored "Browser closed" and added harness_cleanup noise
  // on top of the page_crash FAIL. The disconnect consequences are
  // explicit skipped entries — never ok, never swallowed — and the
  // crash still fails the attempt.
  function disconnectedVerdict() {
    const verdict = stubVerdict();
    verdict.crash = {
      kind: "browser_disconnected",
      lastStep: "build_approval_chain",
      at: "2027-01-02T15:24:04Z",
    };
    verdict.crashEvents = [verdict.crash];
    verdict.steps.build_approval_chain = { ok: false };
    return verdict;
  }

  it("reclassifies tracing/video Browser-closed errors as skipped, preserving the error", () => {
    const verdict = disconnectedVerdict();
    const cleanup = [
      { label: "tracing_stop", outcome: "error", error: "Browser closed" },
      { label: "context_close", outcome: "ok", error: null },
      { label: "video_save_0", outcome: "error", error: "browser has been closed" },
      { label: "browser_close", outcome: "ok", error: null },
      { label: "browser_process_kill", outcome: "ok", error: null },
    ] as any[];
    reclassifyDisconnectedCleanup(cleanup, verdict);
    expect(cleanup[0].outcome).toBe(SKIPPED_BROWSER_DISCONNECTED);
    expect(cleanup[0].error).toBe("Browser closed"); // not swallowed
    expect(cleanup[2].outcome).toBe(SKIPPED_BROWSER_DISCONNECTED);
    expect(cleanupFailureEntries(cleanup)).toEqual([]); // no harness_cleanup
  });

  it("crash still FAILs the attempt even with skipped cleanup", () => {
    const verdict = disconnectedVerdict();
    applyCrashToVerdict(verdict);
    expect(verdict.steps.page_crash.ok).toBe(false);
    expect(verdict.steps.page_crash.detail).toMatch(/browser_disconnected/);
  });

  it("other cleanup failures still fail harness_cleanup after a disconnect", () => {
    const verdict = disconnectedVerdict();
    const cleanup = [
      { label: "tracing_stop", outcome: "error", error: "Browser closed" },
      { label: "context_close", outcome: "timeout", error: "context_close timed out after 15000ms" },
      { label: "video_save_0", outcome: "error", error: "ENOSPC: no space left on device" },
      { label: "browser_process_kill", outcome: "error", error: "taskkill exited 1" },
    ] as any[];
    reclassifyDisconnectedCleanup(cleanup, verdict);
    expect(cleanup[0].outcome).toBe(SKIPPED_BROWSER_DISCONNECTED);
    expect(cleanupFailureEntries(cleanup).map((c: any) => c.label)).toEqual([
      "context_close",
      "video_save_0",
      "browser_process_kill",
    ]);
  });

  it("without a recorded disconnect, Browser-closed errors stay failures", () => {
    const verdict = stubVerdict(); // no crash recorded
    const cleanup = [
      { label: "tracing_stop", outcome: "error", error: "Browser closed" },
    ] as any[];
    expect(hasBrowserDisconnected(verdict)).toBe(false);
    reclassifyDisconnectedCleanup(cleanup, verdict);
    expect(cleanup[0].outcome).toBe("error");
    expect(cleanupFailureEntries(cleanup)).toHaveLength(1);
  });

  it("page_crash alone does not excuse tracing/video errors", () => {
    const verdict = stubVerdict();
    verdict.crash = { kind: "page_crash", lastStep: "x", at: "2027-01-02T15:24:04Z" };
    verdict.crashEvents = [verdict.crash];
    const cleanup = [
      { label: "video_save_0", outcome: "error", error: "Browser closed" },
    ] as any[];
    reclassifyDisconnectedCleanup(cleanup, verdict);
    expect(cleanup[0].outcome).toBe("error");
  });

  it("vehicle wiring: skipped entries, reclassification, unconditional tree kill", () => {
    const script = readFileSync(
      path.resolve(__dirname, "../scripts/final-acceptance/prod-mobile-golden.mjs"),
      "utf-8",
    );
    expect(script).toContain("SKIPPED_BROWSER_DISCONNECTED");
    expect(script).toContain("hasBrowserDisconnected(verdict)");
    expect(script).toContain("reclassifyDisconnectedCleanup(verdict.cleanup, verdict)");
    expect(script).toContain("cleanupFailureEntries(verdict.cleanup)");
    // Kill is unconditional now (closes reporting ok after a
    // disconnect still left an orphan holding stdio) — the old
    // crash-or-cleanup-failure gate must be gone.
    expect(script).toContain("verdict.cleanup.push(await killProcessTree(launched.pid));");
    expect(script).not.toContain("if (verdict.crash || verdict.cleanup.some");
  });
});
