/**
 * Cross-process negative probe cache.
 *
 * `probeLocalLane()` is the first thing every `litt ask` does, and when the
 * daemon is simply not running that probe can cost the full budget (8s local,
 * measured 8.0s on Android after the parallel fix). In the CLI that cost is
 * paid once per PROCESS, so a shell loop, a script that runs ten asks, or a
 * cockpit that spawns a child per submit pays it ten times over.
 *
 * This module remembers a NEGATIVE result ("no daemon answered") in the LiTT
 * state directory so the next process reuses it instead of probing again.
 * Design constraints, in order:
 *
 *   - Never cache a POSITIVE result. A live daemon is already cheap to
 *     re-prove, and a stale positive is the dangerous direction (claiming a
 *     lane you cannot serve). Only failures are cached.
 *   - Bounded. The entry expires (default 30s), so a daemon that starts up
 *     recovers on its own within one TTL — no manual reset, no stuck CLI.
 *   - Cross-process safe. Writes are atomic (temp + rename), and a lock file
 *     makes concurrent processes coalesce onto ONE probe instead of racing
 *     N × 8s budgets.
 *   - Never load-bearing. Every operation is best-effort: an unreadable,
 *     corrupt, or unwritable cache degrades to "probe as before", never to an
 *     error. Nothing here can make the CLI claim a lane it has not proven.
 *
 * The cache key is the routing policy (endpoints + mode env), so changing
 * LITT_OLLAMA_URL / OLLAMA_ROUTE_ORDER never reads a result proved under a
 * different policy.
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { getLittHome } from "./config.js";
import type { LocalLaneStatus } from "./local-lane.js";

/** Bump when the on-disk shape changes; mismatched entries are ignored. */
const ENTRY_VERSION = 1;

export interface NegativeProbeEntry {
  v: number;
  policyKey: string;
  /** When the failure was observed (epoch ms). */
  at: number;
  /** Epoch ms after which the entry is no longer evidence. */
  expiresAt: number;
  status: LocalLaneStatus;
}

function cacheDir(): string {
  return join(getLittHome(), "probe-cache");
}

function entryPath(policyKey: string): string {
  const id = createHash("sha1").update(policyKey).digest("hex").slice(0, 16);
  return join(cacheDir(), `${id}.json`);
}

function lockPath(policyKey: string): string {
  const id = createHash("sha1").update(policyKey).digest("hex").slice(0, 16);
  return join(cacheDir(), `${id}.lock`);
}

/**
 * Read a still-valid negative entry for this policy.
 * Returns the previous status, or null when there is no usable evidence.
 */
export function readNegativeProbe(
  policyKey: string,
  now: number = Date.now(),
): LocalLaneStatus | null {
  try {
    const raw = readFileSync(entryPath(policyKey), "utf8");
    const entry = JSON.parse(raw) as NegativeProbeEntry;
    if (entry.v !== ENTRY_VERSION) return null;
    if (entry.policyKey !== policyKey) return null;
    if (typeof entry.expiresAt !== "number" || entry.expiresAt <= now) return null;
    if (!entry.status || entry.status.available !== false) return null;
    return entry.status;
  } catch {
    return null;
  }
}

/**
 * Record a negative probe result. Atomic: written to a temp file in the same
 * directory, then renamed over the entry, so a reader never sees a partial
 * JSON document.
 */
export function writeNegativeProbe(
  policyKey: string,
  status: LocalLaneStatus,
  ttlMs: number,
  now: number = Date.now(),
): void {
  if (status.available) return; // positives are never cached
  try {
    mkdirSync(cacheDir(), { recursive: true });
    const entry: NegativeProbeEntry = {
      v: ENTRY_VERSION,
      policyKey,
      at: now,
      expiresAt: now + Math.max(0, ttlMs),
      status,
    };
    const target = entryPath(policyKey);
    const tmp = `${target}.${process.pid}.${now}.tmp`;
    writeFileSync(tmp, JSON.stringify(entry), "utf8");
    renameSync(tmp, target);
  } catch {
    /* best-effort: an unwritable cache must not affect the probe */
  }
}

/** Drop the negative entry — called when a probe proves the lane available. */
export function clearNegativeProbe(policyKey: string): void {
  try {
    unlinkSync(entryPath(policyKey));
  } catch {
    /* nothing to clear */
  }
}

export interface ProbeLock {
  release: () => void;
}

/**
 * Best-effort single-flight lock across processes.
 *
 * Returns null when another process holds a FRESH lock (the caller should
 * wait for its result instead of probing in parallel). A lock older than
 * `staleMs` — a crashed process, or one killed mid-probe — is stolen so a
 * dead writer can never wedge the cache.
 */
export function tryAcquireProbeLock(
  policyKey: string,
  options: { staleMs: number; now?: number } = { staleMs: 30_000 },
): ProbeLock | null {
  const now = options.now ?? Date.now();
  const path = lockPath(policyKey);
  try {
    mkdirSync(cacheDir(), { recursive: true });
  } catch {
    return null;
  }

  const open = (): ProbeLock | null => {
    try {
      const fd = openSync(path, "wx");
      try {
        writeSync(fd, String(process.pid));
      } finally {
        closeSync(fd);
      }
      return {
        release: () => {
          try {
            unlinkSync(path);
          } catch {
            /* already gone */
          }
        },
      };
    } catch {
      return null;
    }
  };

  const acquired = open();
  if (acquired) return acquired;

  // Held — steal it only when it is provably stale.
  try {
    const age = now - statSync(path).mtimeMs;
    if (age > options.staleMs) {
      unlinkSync(path);
      return open();
    }
  } catch {
    // Vanished between open and stat: retry once.
    return open();
  }
  return null;
}

/**
 * Wait for the process that owns the probe to publish its negative result.
 * Returns null on timeout (the caller then probes anyway — never worse than
 * the pre-cache behaviour).
 */
export async function waitForNegativeProbe(
  policyKey: string,
  options: { timeoutMs: number; pollMs?: number },
): Promise<LocalLaneStatus | null> {
  const pollMs = options.pollMs ?? 25;
  const deadline = Date.now() + Math.max(0, options.timeoutMs);
  for (;;) {
    const hit = readNegativeProbe(policyKey);
    if (hit) return hit;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
