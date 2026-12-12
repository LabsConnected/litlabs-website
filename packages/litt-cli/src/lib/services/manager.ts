/**
 * Service manager — ensure/reuse/start for every ManagedService.
 *
 * Guarantees:
 *  - REUSE FIRST: a healthy probe always wins; nothing is spawned.
 *  - SINGLE-FLIGHT: concurrent ensureService() calls in this process
 *    share one promise; across processes a lockfile under
 *    ~/.litt/services/ serializes start attempts.
 *  - NO RECURSION: children spawned by the manager carry
 *    LITT_SERVICE_MANAGER=1; any litt process seeing that env refuses
 *    to ensure services, so a service can never cascade into another
 *    launcher.
 *  - NO STAMPEDE: a failed start backs off for COOLDOWN_MS before the
 *    next attempt (recorded on disk so separate litt invocations share
 *    the cooldown).
 *  - SILENT: starts are detached + hidden + unref'd on every platform;
 *    no terminal window, no console output, no orphaned stdio.
 */

import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ENSURE_BRIDGE_ENV,
  getService,
  listServices,
  SERVICE_ENSURE_ENV,
  SERVICE_MANAGER_ENV,
} from "./registry.js";
import type {
  EnsureResult,
  ManagedService,
  ServiceContext,
  ServiceId,
  ServiceSpawn,
  ServiceSpawnSync,
  ServiceStatusEntry,
} from "./types.js";

/** How long to keep polling the probe after a successful start(). */
const READY_TIMEOUT_MS = 20_000;
const READY_POLL_MS = 750;
/** Minimum gap between start attempts for the same service. */
const COOLDOWN_MS = 90_000;
/** A lockfile older than this is presumed abandoned (holder crashed). */
const LOCK_STALE_MS = 10 * 60 * 1000;

// ─── Runtime context ───────────────────────────────────────────────

const realSpawn: ServiceSpawn = (cmd, args, opts) => {
  const child = spawn(cmd, args, opts);
  return child;
};

const realSpawnSync: ServiceSpawnSync = (cmd, args) => {
  try {
    const r = spawnSync(cmd, args, {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    return { stdout: r.stdout ?? "", status: r.status, error: r.error };
  } catch (error) {
    return { stdout: "", status: null, error: error instanceof Error ? error : new Error(String(error)) };
  }
};

export function defaultServiceContext(overrides: Partial<ServiceContext> = {}): ServiceContext {
  return {
    env: process.env,
    platform: process.platform,
    spawnImpl: realSpawn,
    spawnSyncImpl: realSpawnSync,
    homeDir: homedir(),
    now: Date.now,
    ...overrides,
  };
}

function servicesDir(ctx: ServiceContext): string {
  const home = ctx.homeDir ?? homedir();
  // Honor LITT_HOME-style overrides only via explicit ctx.homeDir; the
  // canonical location is ~/.litt/services.
  return join(home, ".litt", "services");
}

// ─── Lockfile + cooldown (cross-process dedupe) ────────────────────

function lockPath(ctx: ServiceContext, id: string): string {
  return join(servicesDir(ctx), `${id}.lock`);
}

function cooldownPath(ctx: ServiceContext, id: string): string {
  return join(servicesDir(ctx), `${id}.cooldown`);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Try to take the ensure lock for a service. Returns true when THIS
 * process owns it. A lock is stale when its recorded pid is dead or it
 * is older than LOCK_STALE_MS.
 */
function acquireLock(ctx: ServiceContext, id: string): boolean {
  const dir = servicesDir(ctx);
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return false;
  }
  const path = lockPath(ctx, id);
  const now = (ctx.now ?? Date.now)();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, at: now }));
      } finally {
        closeSync(fd);
      }
      return true;
    } catch {
      // Lock exists — inspect staleness.
      let stale = false;
      try {
        const parsed = JSON.parse(readFileSync(path, "utf8")) as { pid?: number; at?: number };
        const age = now - (parsed.at ?? 0);
        stale = age > LOCK_STALE_MS || (parsed.pid !== undefined && !pidAlive(parsed.pid));
      } catch {
        stale = true; // unreadable/corrupt lock — treat as abandoned
      }
      if (!stale) return false;
      try {
        unlinkSync(path);
      } catch {
        return false;
      }
    }
  }
  return false;
}

function releaseLock(ctx: ServiceContext, id: string): void {
  try {
    unlinkSync(lockPath(ctx, id));
  } catch {
    /* already gone */
  }
}

function cooldownRemainingMs(ctx: ServiceContext, id: string): number {
  try {
    const raw = readFileSync(cooldownPath(ctx, id), "utf8");
    const parsed = JSON.parse(raw) as { at?: number };
    const at = parsed.at ?? 0;
    const remaining = COOLDOWN_MS - ((ctx.now ?? Date.now)() - at);
    return remaining > 0 ? remaining : 0;
  } catch {
    return 0;
  }
}

function recordCooldown(ctx: ServiceContext, id: string): void {
  try {
    mkdirSync(servicesDir(ctx), { recursive: true });
    const path = cooldownPath(ctx, id);
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ at: (ctx.now ?? Date.now)() }));
    renameSync(tmp, path);
  } catch {
    /* cooldown is best-effort */
  }
}

function clearCooldown(ctx: ServiceContext, id: string): void {
  try {
    unlinkSync(cooldownPath(ctx, id));
  } catch {
    /* absent */
  }
}

// ─── ensure ────────────────────────────────────────────────────────

const inFlight = new Map<string, Promise<EnsureResult>>();

function result(id: ServiceId, state: EnsureResult["state"], detail: string, started: number, pid?: number): EnsureResult {
  return { id, state, detail, elapsedMs: (ctxNow() - started), pid };
}

// now() helper that prefers the ambient clock; EnsureResult timing only.
function ctxNow(): number {
  return Date.now();
}

async function safeProbe(service: ManagedService, ctx: ServiceContext): Promise<{ healthy: boolean; detail: string }> {
  try {
    return await service.probe(ctx);
  } catch (err) {
    return { healthy: false, detail: `probe error: ${err instanceof Error ? err.message : err}` };
  }
}

async function waitForHealthy(service: ManagedService, ctx: ServiceContext, timeoutMs: number): Promise<{ healthy: boolean; detail: string }> {
  const deadline = (ctx.now ?? Date.now)() + timeoutMs;
  let last = await safeProbe(service, ctx);
  while (!last.healthy && (ctx.now ?? Date.now)() < deadline) {
    await new Promise((r) => setTimeout(r, READY_POLL_MS));
    last = await safeProbe(service, ctx);
  }
  return last;
}

/**
 * Ensure one service is running. Never throws — every failure mode is a
 * truthful EnsureResult.state.
 */
export function ensureService(
  id: ServiceId,
  options: { ctx?: Partial<ServiceContext>; force?: boolean; readyTimeoutMs?: number } = {},
): Promise<EnsureResult> {
  const ctx = defaultServiceContext(options.ctx);
  const key = `${id}`;
  const existing = inFlight.get(key);
  if (existing) return existing;

  const promise = ensureServiceInner(id, ctx, options).finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, promise);
  return promise;
}

async function ensureServiceInner(
  id: ServiceId,
  ctx: ServiceContext,
  options: { force?: boolean; readyTimeoutMs?: number },
): Promise<EnsureResult> {
  const started = ctxNow();
  const service = getService(id);
  if (!service) return result(id, "unavailable", `unknown service '${id}'`, started);

  // Recursion guard: a process spawned by the manager never ensures.
  if (ctx.env[SERVICE_MANAGER_ENV] === "1") {
    return result(id, "guarded", "running inside a service-managed child process", started);
  }
  if (ctx.env[SERVICE_ENSURE_ENV] === "0") {
    return result(id, "disabled", `${SERVICE_ENSURE_ENV}=0`, started);
  }
  if (!service.platforms.includes(ctx.platform)) {
    return result(id, "unsupported", `no ${ctx.platform} start strategy for ${service.title}`, started);
  }

  // 1. REUSE — probe first, always.
  const probe = await safeProbe(service, ctx);
  if (probe.healthy) {
    clearCooldown(ctx, id);
    return result(id, "healthy", `reused: ${probe.detail}`, started);
  }

  // 2. DEDUPE — cooldown suppresses retries; the lockfile serializes
  //    start attempts across processes. `force` bypasses the cooldown
  //    only — it must never bypass the lock (two starters is the bug
  //    this module exists to prevent).
  if (!options.force) {
    const remaining = cooldownRemainingMs(ctx, id);
    if (remaining > 0) {
      return result(id, "cooldown", `recent start attempt failed; retry in ${Math.ceil(remaining / 1000)}s (${probe.detail})`, started);
    }
  }
  if (!acquireLock(ctx, id)) {
    return result(id, "in-flight", "another litt process is already ensuring this service", started);
  }

  try {
    // Re-probe under the lock — the other process may have just finished.
    const recheck = await safeProbe(service, ctx);
    if (recheck.healthy) {
      clearCooldown(ctx, id);
      return result(id, "healthy", `reused: ${recheck.detail}`, started);
    }

    const startResult = await service.start(ctx);
    if (!startResult.ok) {
      recordCooldown(ctx, id);
      return result(id, "unavailable", `start failed: ${startResult.detail}`, started);
    }

    const ready = await waitForHealthy(service, ctx, options.readyTimeoutMs ?? READY_TIMEOUT_MS);
    if (ready.healthy) {
      clearCooldown(ctx, id);
      return result(id, "started", `${startResult.detail} → ${ready.detail}`, started, startResult.pid);
    }
    recordCooldown(ctx, id);
    return result(id, "starting", `${startResult.detail}; not yet healthy: ${ready.detail}`, started, startResult.pid);
  } finally {
    releaseLock(ctx, id);
  }
}

// ─── Status + auto-ensure ──────────────────────────────────────────

/** Probe every registered service (no starts). Used by `litt services`. */
export async function probeAllServices(
  ctx?: Partial<ServiceContext>,
): Promise<ServiceStatusEntry[]> {
  const context = defaultServiceContext(ctx);
  const out: ServiceStatusEntry[] = [];
  for (const service of listServices()) {
    const probe = await safeProbe(service, context);
    out.push({
      id: service.id,
      title: service.title,
      requiredFor: service.requiredFor,
      platformSupported: service.platforms.includes(context.platform),
      autoEnsure: service.autoEnsure,
      healthy: probe.healthy,
      detail: probe.detail,
    });
  }
  return out;
}

/**
 * The automatic path used by `litt` launch surfaces: ensure every
 * service marked autoEnsure that is currently unhealthy. Bridge is
 * included only when LITT_ENSURE_BRIDGE=1. Never throws.
 */
/**
 * True when Ollama is explicitly configured on another host (Tailscale PC,
 * LAN box). Starting a local daemon then cannot help: it would either fail
 * with "executable not found" (Termux) or leave the remote endpoint still
 * unreachable. The probe already speaks HTTP and needs no local binary.
 */
export function isRemoteOllamaEndpoint(env: Record<string, string | undefined>): boolean {
  const raw =
    env.LITT_OLLAMA_URL || env.OLLAMA_HOST_PC || env.OLLAMA_BASE_URL || env.OLLAMA_HOST;
  if (!raw) return false;
  return !/^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(raw.trim());
}

export async function ensureAutoServices(
  ctx?: Partial<ServiceContext>,
): Promise<EnsureResult[]> {
  const context = defaultServiceContext(ctx);
  if (context.env[SERVICE_ENSURE_ENV] === "0") return [];
  if (context.env[SERVICE_MANAGER_ENV] === "1") return [];
  const remoteOllama = isRemoteOllamaEndpoint(context.env);

  const ids: ServiceId[] = [];
  for (const service of listServices()) {
    const optedIn = service.autoEnsure || context.env[ENSURE_BRIDGE_ENV] === "1";
    if (!optedIn) continue;
    if (service.id === "ollama" && remoteOllama) continue;
    ids.push(service.id);
  }

  const out: EnsureResult[] = [];
  // Sequential — services are few and probes are short; parallel probes
  // of the same daemon would be wasted work.
  for (const id of ids) {
    out.push(await ensureService(id, { ctx: context }));
  }
  return out;
}
