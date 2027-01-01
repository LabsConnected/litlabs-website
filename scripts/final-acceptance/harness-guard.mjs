/**
 * Crash/cleanup guards for the golden acceptance vehicle.
 *
 * Regression (2027-01-01, staging bf9bdc2a attempts 1 and 8): the
 * Chromium renderer crashed during idle approval/reload waits. The
 * vehicle recorded no crash event, its approval wait was tied to the
 * dead renderer (page.waitForTimeout), and unbounded
 * context.close()/browser.close() then hung the attempt until a
 * human Ctrl-C, so no result file was written.
 *
 * These helpers only add diagnostics and bounded cleanup. A crash
 * still fails the attempt (applyCrashToVerdict forces a failed
 * step); nothing here retries, recovers, or continues a dead
 * customer session toward a PASS.
 */
import { freemem, totalmem } from "os";

/** Wait on a Node timer, independent of the page/renderer. */
export function nodeWait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Race a promise against a timeout. Never rejects: resolves
 * { outcome: "ok" | "timeout" | "error", value?, error? }.
 */
export async function withTimeout(label, fn, timeoutMs = 15_000) {
  let timer = null;
  try {
    const value = await Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
    return { label, outcome: "ok", value };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      label,
      outcome: message.includes("timed out after") ? "timeout" : "error",
      error: message,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Bounded cleanup for context.close()/browser.close(): a crashed
 * renderer must never hang the attempt or swallow its result.
 */
export async function boundedClose(label, closeFn, timeoutMs = 15_000) {
  const startedAt = new Date().toISOString();
  const result = await withTimeout(label, closeFn, timeoutMs);
  return { ...result, startedAt, finishedAt: new Date().toISOString() };
}

/**
 * Record page "crash" and browser "disconnected" events, with the
 * last completed step, into verdict.crash / verdict.crashEvents.
 * Returns a crashReason() probe for abort checks.
 */
export function attachCrashRecorder({ page, browser, verdict, getStep }) {
  verdict.crash = verdict.crash ?? null;
  verdict.crashEvents = verdict.crashEvents ?? [];
  let shuttingDown = false;
  const record = (kind) => {
    // Playwright emits "disconnected" on a normal browser.close();
    // that is shutdown, not a crash.
    if (kind === "browser_disconnected" && shuttingDown) return;
    const event = {
      kind,
      at: new Date().toISOString(),
      lastStep: getStep?.() ?? null,
    };
    verdict.crashEvents.push(event);
    if (!verdict.crash) verdict.crash = event;
    console.log(`💥 ${kind} recorded after step ${event.lastStep ?? "(none)"} at ${event.at}`);
  };
  page?.on?.("crash", () => record("page_crash"));
  browser?.on?.("disconnected", () => record("browser_disconnected"));
  return {
    beginShutdown() {
      shuttingDown = true;
    },
    crashReason() {
      return verdict.crash
        ? `${verdict.crash.kind} after step ${verdict.crash.lastStep ?? "(none)"} at ${verdict.crash.at}`
        : null;
    },
  };
}

/** A recorded crash forces a failed step, so PASS is impossible. */
export function applyCrashToVerdict(verdict) {
  if (verdict?.crash && !verdict.steps?.page_crash) {
    verdict.steps = verdict.steps ?? {};
    verdict.steps.page_crash = {
      ok: false,
      detail: `${verdict.crash.kind} after step ${verdict.crash.lastStep ?? "(none)"} at ${verdict.crash.at}`,
      at: verdict.crash.at,
    };
  }
  return verdict;
}

/**
 * Sample renderer JS heap (CDP Performance.getMetrics) + host free
 * RAM every intervalMs into verdict.resourceSamples, so a future
 * crash distinguishes a climbing-heap app leak from sudden
 * browser/resource death (flat heap). Best-effort: sampling errors
 * are recorded, never thrown into the run.
 */
export function startResourceSampler({
  page,
  verdict,
  getStep,
  intervalMs = 15_000,
  freememFn = freemem,
  totalmemFn = totalmem,
}) {
  verdict.resourceSamples = verdict.resourceSamples ?? [];
  let cdp = null;
  let stopped = false;

  async function sample() {
    if (stopped) return;
    const entry = {
      at: new Date().toISOString(),
      lastStep: getStep?.() ?? null,
      freeRamBytes: freememFn(),
      totalRamBytes: totalmemFn(),
      jsHeapUsedBytes: null,
      jsHeapTotalBytes: null,
    };
    try {
      if (!cdp) {
        cdp = await page.context().newCDPSession(page);
        await cdp.send("Performance.enable");
      }
      const { metrics } = await cdp.send("Performance.getMetrics");
      for (const m of metrics ?? []) {
        if (m.name === "JSHeapUsedSize") entry.jsHeapUsedBytes = m.value;
        if (m.name === "JSHeapTotalSize") entry.jsHeapTotalBytes = m.value;
      }
    } catch (err) {
      entry.error = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      cdp = null;
    }
    verdict.resourceSamples.push(entry);
  }

  void sample();
  const timer = setInterval(() => void sample(), intervalMs);
  timer.unref?.();

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      if (cdp) {
        await withTimeout("cdp_detach", () => cdp.detach(), 5_000);
        cdp = null;
      }
    },
  };
}
