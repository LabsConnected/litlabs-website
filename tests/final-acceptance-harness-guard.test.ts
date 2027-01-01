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
    expect(script).toContain("crashRecorder.beginShutdown()");
    expect(script).toContain("process.exit(exitCodeForVerdict(verdict))");
  });
});
