/**
 * Cross-process negative probe cache.
 *
 * The probe budget is paid once per PROCESS, so a shell loop of ten asks paid
 * ten full timeouts for the same dead daemon. These tests exercise the real
 * on-disk path by re-importing the module (vi.resetModules) between probes —
 * the in-process equivalent of a second `litt ask` process:
 *
 *   - a remembered failure answers the next process with ZERO fetches and in
 *     well under 100ms (the acceptance target),
 *   - the entry EXPIRES, so a daemon started later is picked up on its own,
 *   - a successful probe CLEARS the entry (recovery detection),
 *   - concurrent processes coalesce on one probe via the lock file, and a
 *     stale lock from a crashed process is stolen,
 *   - positives are never cached, and the cache can be switched off.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  readNegativeProbe,
  writeNegativeProbe,
  clearNegativeProbe,
  tryAcquireProbeLock,
  waitForNegativeProbe,
} from "../lib/probe-cache.js";
import type { LocalLaneStatus } from "../lib/local-lane.js";

const ENV_KEYS = [
  "LITT_OLLAMA_URL",
  "OLLAMA_LOCAL_URL",
  "OLLAMA_LAN_URL",
  "OLLAMA_TAILSCALE_URL",
  "OLLAMA_ROUTE_ORDER",
  "OLLAMA_ROUTE_STRICT",
  "OLLAMA_HOST_PC",
  "OLLAMA_HOST",
  "OLLAMA_BASE_URL",
  "LITT_LOCAL_ONLY",
  "LITT_LOCAL_MODE",
  "LITT_OLLAMA_NEGATIVE_TTL_MS",
  "LITT_OLLAMA_NEGATIVE_CACHE",
] as const;

let originals: Record<string, string | undefined>;
let stateHome = "";
let fetchCount = 0;
let daemonUp = false;

/** Fresh module instance == a fresh process (no in-memory cache). */
async function freshLane() {
  vi.resetModules();
  return await import("../lib/local-lane.js");
}

beforeEach(() => {
  originals = {};
  for (const key of ENV_KEYS) {
    originals[key] = process.env[key];
    delete process.env[key];
  }
  stateHome = mkdtempSync(join(tmpdir(), "litt-probe-cache-"));
  vi.stubEnv("LITT_STATE_HOME", stateHome);
  vi.stubEnv("LITT_OLLAMA_URL", "http://127.0.0.1:11434");
  fetchCount = 0;
  daemonUp = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    fetchCount += 1;
    if (!daemonUp) throw new TypeError("fetch failed");
    if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: "qwen3:4b" }] });
    return new Response("Unavailable", { status: 503 });
  }));
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originals[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.unstubAllGlobals();
  rmSync(stateHome, { recursive: true, force: true });
});

function cacheFiles(): string[] {
  try {
    return readdirSync(join(stateHome, "probe-cache"));
  } catch {
    return [];
  }
}

describe("negative probe cache", () => {
  it("answers a subsequent process with zero fetches, under 100ms", async () => {
    const first = await freshLane();
    const a = await first.probeLocalLane();
    expect(a.available).toBe(false);
    expect(fetchCount).toBeGreaterThan(0);
    expect(cacheFiles().some((f) => f.endsWith(".json"))).toBe(true);

    const probesAfterFirst = fetchCount;
    const second = await freshLane();
    const started = performance.now();
    const b = await second.probeLocalLane();
    const elapsed = performance.now() - started;

    expect(fetchCount).toBe(probesAfterFirst); // no network at all
    expect(elapsed).toBeLessThan(100); // acceptance target
    expect(b.available).toBe(false);
    expect(b.reason).toBe(a.reason); // same verdict, same explanation
  });

  it("expires, so a daemon started later is discovered without a manual reset", async () => {
    vi.stubEnv("LITT_OLLAMA_NEGATIVE_TTL_MS", "60");
    const first = await freshLane();
    expect((await first.probeLocalLane()).available).toBe(false);

    const probesAfterFirst = fetchCount;
    await new Promise((r) => setTimeout(r, 120));

    daemonUp = true;
    const second = await freshLane();
    const status = await second.probeLocalLane();
    expect(fetchCount).toBeGreaterThan(probesAfterFirst); // probed again
    expect(status.available).toBe(true); // recovery detected
  });

  it("clears the negative entry as soon as a probe succeeds", async () => {
    vi.stubEnv("LITT_OLLAMA_NEGATIVE_TTL_MS", "60000");
    const first = await freshLane();
    await first.probeLocalLane();
    expect(cacheFiles().some((f) => f.endsWith(".json"))).toBe(true);

    daemonUp = true;
    const second = await freshLane();
    // Bypass the remembered negative to imitate an operator forcing a check.
    const status = await second.probeLocalLane({ force: true });
    expect(status.available).toBe(true);
    expect(cacheFiles().some((f) => f.endsWith(".json"))).toBe(false);

    // And the next process proves it again instead of reusing "not running".
    const third = await freshLane();
    expect((await third.probeLocalLane()).available).toBe(true);
  });

  it("never caches a positive result", async () => {
    daemonUp = true;
    const lane = await freshLane();
    expect((await lane.probeLocalLane()).available).toBe(true);
    expect(cacheFiles().some((f) => f.endsWith(".json"))).toBe(false);
  });

  it("can be switched off", async () => {
    vi.stubEnv("LITT_OLLAMA_NEGATIVE_CACHE", "0");
    const lane = await freshLane();
    await lane.probeLocalLane();
    expect(cacheFiles().some((f) => f.endsWith(".json"))).toBe(false);
  });
});

describe("probe lock — concurrency protection", () => {
  const status: LocalLaneStatus = {
    available: false,
    models: [],
    endpoint: "http://127.0.0.1:11434",
    reason: "local model daemon not reachable",
    route: null,
    routeLabel: "",
  };

  it("lets exactly one holder in, and frees the slot on release", () => {
    const a = tryAcquireProbeLock("k", { staleMs: 30_000 });
    expect(a).not.toBeNull();
    expect(tryAcquireProbeLock("k", { staleMs: 30_000 })).toBeNull();
    a!.release();
    const b = tryAcquireProbeLock("k", { staleMs: 30_000 });
    expect(b).not.toBeNull();
    b!.release();
  });

  it("steals a stale lock left by a crashed process", () => {
    mkdirSync(join(stateHome, "probe-cache"), { recursive: true });
    const held = tryAcquireProbeLock("k", { staleMs: 50 });
    expect(held).not.toBeNull();
    // Simulate a crash: the file stays, but with an old mtime.
    const files = cacheFiles().filter((f) => f.endsWith(".lock"));
    expect(files.length).toBe(1);
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(stateHome, "probe-cache", files[0]), old, old);

    const stolen = tryAcquireProbeLock("k", { staleMs: 1_000 });
    expect(stolen).not.toBeNull();
    stolen!.release();
  });

  it("waits for the holder's verdict instead of probing in parallel", async () => {
    writeNegativeProbe("k", status, 5_000);
    const shared = await waitForNegativeProbe("k", { timeoutMs: 200 });
    expect(shared).not.toBeNull();
    expect(shared!.available).toBe(false);
  });

  it("returns null on timeout so the caller probes anyway", async () => {
    const started = performance.now();
    const shared = await waitForNegativeProbe("missing", { timeoutMs: 60, pollMs: 10 });
    expect(shared).toBeNull();
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("ignores expired and malformed entries", () => {
    writeNegativeProbe("k", status, 10);
    expect(readNegativeProbe("k", Date.now() + 50)).toBeNull();

    mkdirSync(join(stateHome, "probe-cache"), { recursive: true });
    writeNegativeProbe("k2", status, 5_000);
    const files = cacheFiles().filter((f) => f.endsWith(".json"));
    for (const f of files) writeFileSync(join(stateHome, "probe-cache", f), "{not json");
    expect(readNegativeProbe("k2")).toBeNull();
    clearNegativeProbe("k2");
  });
});
