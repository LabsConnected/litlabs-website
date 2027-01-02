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
import { spawn } from "child_process";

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

/**
 * Launch the FULL Chromium build (channel "chromium", new headless)
 * as a browser server and connect to it — never the headless shell.
 *
 * Regression (2027-01-01 strict Golden on 33c1af83, attempts 2/11):
 * chromium.launch({ headless: true }) ran the headless shell, whose
 * renderer crashed on the long-lived polling-heavy Studio page with
 * heap/RAM healthy. The full build is the browser a customer runs.
 * Fail closed: if the full build cannot launch or connect, this
 * throws — there is NO fallback to the headless shell, because a
 * shell run would silently reintroduce the crash vehicle. The
 * server handle also gives cleanup a process to kill when a crash
 * wedges close() (orphan tree holding stdio hung the runner).
 */
export async function launchFullChromium(chromiumType) {
  const browserServer = await chromiumType.launchServer({
    channel: "chromium",
    headless: true,
  });
  try {
    const browser = await chromiumType.connect(browserServer.wsEndpoint());
    return {
      browser,
      browserServer,
      channel: "chromium",
      version: typeof browser.version === "function" ? browser.version() : null,
      pid: browserServer.process?.()?.pid ?? null,
    };
  } catch (err) {
    // Connect failed: do not leave the server (or its process tree)
    // behind, and do not fall back to any other browser build.
    await boundedClose("browser_server_close", () => browserServer.close());
    await killProcessTree(browserServer.process?.()?.pid ?? null);
    throw err;
  }
}

/**
 * Kill a browser process TREE, bounded, never throws. Windows:
 * taskkill /PID <pid> /T /F (children first — a crashed renderer's
 * orphan tree held the runner's stdio and hung it past its verdict).
 * POSIX: SIGKILL the process group, falling back to the pid alone.
 * Returns a cleanup entry { label, outcome, error?, ... } so the
 * kill is recorded in the verdict, never swallowed.
 */
export async function killProcessTree(pid, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const startedAt = new Date().toISOString();
  const entry = (outcome, error) => ({
    label: "browser_process_kill",
    outcome,
    ...(error ? { error } : {}),
    pid: pid ?? null,
    startedAt,
    finishedAt: new Date().toISOString(),
  });
  if (!pid || typeof pid !== "number") {
    return entry("error", "no browser server pid to kill");
  }
  try {
    if (platform === "win32") {
      const spawnFn = opts.spawnFn ?? spawn;
      const result = await withTimeout("browser_process_kill", () =>
        new Promise((resolve, reject) => {
          const child = spawnFn("taskkill", ["/PID", String(pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
          });
          child.on("error", reject);
          child.on("exit", (code) => {
            // taskkill exits 128 when the tree is already gone —
            // that is the desired end state, not a cleanup failure.
            if (code === 0 || code === 128) resolve(code);
            else reject(new Error(`taskkill exited ${code}`));
          });
        }), timeoutMs);
      return entry(result.outcome, result.error ?? null);
    }
    const killFn = opts.killFn ?? process.kill.bind(process);
    try {
      killFn(-pid, "SIGKILL");
    } catch {
      killFn(pid, "SIGKILL");
    }
    return entry("ok", null);
  } catch (err) {
    // ESRCH: already dead — the desired end state.
    if (err && err.code === "ESRCH") return entry("ok", null);
    return entry("error", err instanceof Error ? err.message : String(err));
  }
}

/**
 * Disconnected-browser cleanup classification (2027-01-02 strict
 * Golden attempt 10 on 21213dc1): browser_disconnected was recorded
 * during the build-approval wait, then tracing_stop and video_save_0
 * necessarily errored "Browser closed" — expected consequences of
 * the already-recorded disconnect, not independent harness failures.
 * They must stay explicit in verdict.cleanup (never ok, never
 * swallowed) but must not add a harness_cleanup failure on top of
 * the page_crash FAIL that already fails/resets the attempt. Any
 * other cleanup failure still fails harness_cleanup.
 */
export const SKIPPED_BROWSER_DISCONNECTED = "skipped_browser_disconnected";

/** True when a browser_disconnected crash was already recorded. */
export function hasBrowserDisconnected(verdict) {
  if (verdict?.crash?.kind === "browser_disconnected") return true;
  return (verdict?.crashEvents ?? []).some(
    (e) => e?.kind === "browser_disconnected",
  );
}

const DISCONNECT_CONSEQUENCE_LABEL = /^(tracing_stop|video_save_\d+)$/;
const BROWSER_CLOSED_ERROR =
  /browser (has been )?closed|target (page|context|browser).*closed|connection closed/i;

/**
 * Reclassify tracing/video cleanup entries that errored because the
 * browser had already disconnected (recorded before cleanup, or
 * recorded by the time cleanup finished — the disconnect can land
 * mid-cleanup). The original error text is preserved on the entry;
 * only the outcome changes, to skipped_browser_disconnected.
 * Entries with any other error, and all entries when no disconnect
 * was recorded, are untouched. Mutates and returns the array.
 */
export function reclassifyDisconnectedCleanup(cleanup, verdict) {
  if (!hasBrowserDisconnected(verdict)) return cleanup;
  for (const entry of cleanup ?? []) {
    if (
      DISCONNECT_CONSEQUENCE_LABEL.test(entry?.label ?? "") &&
      entry.outcome === "error" &&
      BROWSER_CLOSED_ERROR.test(entry.error ?? "")
    ) {
      entry.outcome = SKIPPED_BROWSER_DISCONNECTED;
    }
  }
  return cleanup;
}

/**
 * Cleanup entries that fail harness_cleanup: anything not ok and
 * not an explicitly skipped disconnect consequence.
 */
export function cleanupFailureEntries(cleanup) {
  return (cleanup ?? []).filter(
    (c) => c.outcome !== "ok" && c.outcome !== SKIPPED_BROWSER_DISCONNECTED,
  );
}
