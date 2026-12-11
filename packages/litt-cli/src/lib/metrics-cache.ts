/**
 * Metrics cache — TTL + disk-backed so consecutive CLI runs are warm.
 *
 * Each `litt` invocation is its own process, so an in-memory cache alone
 * would never be hit. Snapshots are persisted to
 * `~/.litt/metrics-cache.json` and reused until their TTL expires. That
 * is what makes `litt nexus` / `litt pc status` subsecond on a warm
 * machine instead of re-spawning PowerShell for numbers that cannot
 * meaningfully change in ten seconds.
 *
 * Truthfulness rules:
 *  - The cache records the sample time; callers display the age and
 *    never present stale data as a live sample.
 *  - `LITT_NO_CACHE=1` (or `--refresh`) bypasses reads entirely.
 *  - Every filesystem operation is best-effort: a corrupt or unwritable
 *    cache degrades to "no cache", never to a crash.
 *  - Only JSON-serializable snapshots are stored — no command lines with
 *    secrets beyond what the probes already redact.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CacheEntry {
  at: number;
  ttlMs: number;
  value: unknown;
}

export type CacheHit<T> = {
  value: T;
  ageMs: number;
  fromCache: boolean;
};

export const CACHE_TTL = {
  /**
   * OS counters change constantly, but a 20 s sample is still true. The
   * TTL must outlive the slowest cold probe (Task Scheduler ~10 s) or the
   * windows entry expires while the same run that wrote it is still alive,
   * which made back-to-back `pc status` runs re-probe every time.
   */
  windows: 20_000,
  /**
   * Ollama daemon state. `ollama ps` costs ~1.2 s, so a short TTL made a
   * warm `pc status` pay it again immediately after a cold run finished.
   */
  ollama: 30_000,
  /** Tailscale peer list. */
  tailscale: 60_000,
  /** Task Scheduler — the most expensive probe by far (≈10 s cold). */
  tasks: 60_000,
} as const;

const MEM = new Map<string, CacheEntry>();

export function cachePath(): string {
  return join(homedir(), ".litt", "metrics-cache.json");
}

export function cacheDisabled(): boolean {
  return process.env.LITT_NO_CACHE === "1";
}

function readDisk(): Record<string, CacheEntry> {
  try {
    const p = cachePath();
    if (!existsSync(p)) return {};
    const raw = JSON.parse(readFileSync(p, "utf-8")) as Record<string, CacheEntry>;
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

function writeDisk(all: Record<string, CacheEntry>): void {
  try {
    mkdirSync(join(homedir(), ".litt"), { recursive: true });
    writeFileSync(cachePath(), JSON.stringify(all) + "\n", "utf-8");
  } catch {
    /* unwritable cache is not an error */
  }
}

function fresh(entry: CacheEntry | undefined, now: number): entry is CacheEntry {
  return !!entry && Number.isFinite(entry.at) && now - entry.at < entry.ttlMs;
}

/** Synchronous cached call. */
export function cached<T>(
  key: string,
  ttlMs: number,
  fn: () => T,
  opts: { force?: boolean } = {},
): T {
  return cachedWithMeta(key, ttlMs, fn, opts).value;
}

/**
 * Cached call that also reports where the value came from, so callers can
 * print "cached 4 s ago" instead of pretending it is a live sample.
 */
export function cachedWithMeta<T>(
  key: string,
  ttlMs: number,
  fn: () => T,
  opts: { force?: boolean } = {},
): CacheHit<T> {
  const now = Date.now();
  if (!opts.force && !cacheDisabled()) {
    const memHit = MEM.get(key);
    if (fresh(memHit, now)) return { value: memHit.value as T, ageMs: now - memHit.at, fromCache: true };
    const diskHit = readDisk()[key];
    if (fresh(diskHit, now)) {
      MEM.set(key, diskHit);
      return { value: diskHit.value as T, ageMs: now - diskHit.at, fromCache: true };
    }
  }

  const value = fn();
  const entry: CacheEntry = { at: Date.now(), ttlMs, value };
  MEM.set(key, entry);
  const all = readDisk();
  all[key] = entry;
  writeDisk(all);
  return { value, ageMs: 0, fromCache: false };
}

/** Async cached call — the work is deduped by TTL, not by in-flight coalescing. */
export async function cachedAsync<T>(
  key: string,
  ttlMs: number,
  fn: () => Promise<T>,
  opts: { force?: boolean } = {},
): Promise<CacheHit<T>> {
  const now = Date.now();
  if (!opts.force && !cacheDisabled()) {
    const memHit = MEM.get(key);
    if (fresh(memHit, now)) return { value: memHit.value as T, ageMs: now - memHit.at, fromCache: true };
    const diskHit = readDisk()[key];
    if (fresh(diskHit, now)) {
      MEM.set(key, diskHit);
      return { value: diskHit.value as T, ageMs: now - diskHit.at, fromCache: true };
    }
  }

  const value = await fn();
  const entry: CacheEntry = { at: Date.now(), ttlMs, value };
  MEM.set(key, entry);
  const all = readDisk();
  all[key] = entry;
  writeDisk(all);
  return { value, ageMs: 0, fromCache: false };
}

/** Drop one key (or everything) — used after a process stop changes the truth. */
export function invalidateCache(key?: string): void {
  if (key) {
    MEM.delete(key);
    const all = readDisk();
    delete all[key];
    writeDisk(all);
    return;
  }
  MEM.clear();
  writeDisk({});
}
