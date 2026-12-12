/**
 * Service registry — the declarative catalog of local services LiTT can
 * discover, reuse, and start.
 *
 * This is THE shared service-management architecture: scheduled tasks,
 * startup scripts, `litt services`, and automatic ensure-paths all go
 * through these definitions. Adding a service means adding a definition
 * here — never a new ad-hoc launcher script.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { probeOllamaRoute } from "@litt/models";
import { whichSync } from "../which.js";
import { resolvePowerShell } from "../window-launcher.js";
import type {
  ManagedService,
  ServiceContext,
  ServiceProbeResult,
  ServiceStartResult,
} from "./types.js";

/** Env var that marks a process spawned BY the service manager. */
export const SERVICE_MANAGER_ENV = "LITT_SERVICE_MANAGER";
/** Env var that disables ALL automatic service ensure (explicit commands still work). */
export const SERVICE_ENSURE_ENV = "LITT_SERVICE_ENSURE";
/** Env var that opts the non-auto bridge service into automatic ensure. */
export const ENSURE_BRIDGE_ENV = "LITT_ENSURE_BRIDGE";

function homeDir(ctx: ServiceContext): string {
  return ctx.homeDir ?? homedir();
}

function exists(ctx: ServiceContext, path: string): boolean {
  return (ctx.existsImpl ?? existsSync)(path);
}

function readText(ctx: ServiceContext, path: string): string | null {
  if (ctx.readFileImpl) return ctx.readFileImpl(path);
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

// ─── Ollama ────────────────────────────────────────────────────────

/**
 * The local model daemon. "Healthy" means SOME configured route answers
 * /api/tags with at least one model — localhost, LAN, or Tailscale —
 * because any of them satisfies the LOCAL lane. When every route is
 * down on a machine that has Ollama installed, ensure starts the
 * loopback-only daemon the same way the existing startup tasks do.
 */
async function probeOllama(ctx: ServiceContext): Promise<ServiceProbeResult> {
  const result = await probeOllamaRoute({
    fetchImpl: ctx.fetchImpl,
    timeoutMs: 4_000,
  });
  if (result.ok) {
    return {
      healthy: true,
      detail: `${result.label} ${result.endpoint} — ${result.models.length} model(s)`,
    };
  }
  return { healthy: false, detail: result.reason ?? "no Ollama route answered" };
}

function ollamaExeCandidates(ctx: ServiceContext): string[] {
  const out: string[] = [];
  const localAppData = ctx.localAppData ?? ctx.env.LOCALAPPDATA ?? process.env.LOCALAPPDATA;
  if (localAppData) {
    out.push(join(localAppData, "Programs", "Ollama", "ollama.exe"));
  }
  // Non-login shells (SSH, scheduled tasks, services) often have a PATH that
  // omits the installer's directory. Probe the standard locations directly
  // instead of declaring the executable missing.
  if (ctx.platform === "win32") {
    const programFiles = ctx.env.ProgramFiles ?? ctx.env.PROGRAMFILES;
    const programFilesX86 = ctx.env["ProgramFiles(x86)"] ?? ctx.env["PROGRAMFILES(X86)"];
    if (programFiles) out.push(join(programFiles, "Ollama", "ollama.exe"));
    if (programFilesX86) out.push(join(programFilesX86, "Ollama", "ollama.exe"));
  }
  const home = homeDir(ctx);
  out.push(join(home, "bin", "ollama"), join(home, ".local", "bin", "ollama"));
  const prefix = ctx.env.PREFIX;
  if (prefix) out.push(join(prefix, "bin", "ollama"));
  if (ctx.platform !== "win32") {
    out.push("/usr/local/bin/ollama", "/usr/bin/ollama");
  }
  const onPath = whichSync("ollama", {
    platform: ctx.platform,
    pathVar: ctx.env.PATH,
    existsImpl: ctx.existsImpl,
  });
  if (onPath) out.push(onPath);
  return [...new Set(out)];
}

/** Existing shared startup script (installed by the Windows startup repair). */
function ollamaLoopbackScript(ctx: ServiceContext): string | null {
  if (ctx.platform !== "win32") return null;
  const script = join(homeDir(ctx), "LiTTTools", "start-ollama-11434-loopback.ps1");
  return exists(ctx, script) ? script : null;
}

async function startOllama(ctx: ServiceContext): Promise<ServiceStartResult> {
  const spawn = ctx.spawnImpl;
  if (!spawn) return { ok: false, detail: "no spawn implementation available" };

  // Strategy 1 (Windows): run the SAME idempotent script the scheduled
  // tasks use. It probes 127.0.0.1:11434 itself and refuses duplicates,
  // then spawns `ollama serve` via WMI outside any job object. Hidden,
  // detached, no console window.
  const loopback = ollamaLoopbackScript(ctx);
  if (loopback) {
    const ps = resolvePowerShell({
      pathEnv: ctx.env.PATH,
      systemRoot: ctx.env.SystemRoot ?? ctx.env.SYSTEMROOT,
      programFiles: ctx.env.ProgramFiles ?? ctx.env.PROGRAMFILES,
      programFilesX86: ctx.env["ProgramFiles(x86)"] ?? ctx.env["PROGRAMFILES(X86)"],
      localAppData: ctx.localAppData ?? ctx.env.LOCALAPPDATA,
      existsImpl: ctx.existsImpl,
    });
    if (ps) {
      try {
        const child = spawn(
          ps,
          [
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy", "Bypass",
            "-WindowStyle", "Hidden",
            "-File", loopback,
          ],
          {
            detached: true,
            stdio: "ignore",
            shell: false,
            windowsHide: true,
            env: { ...ctx.env, [SERVICE_MANAGER_ENV]: "1" },
          },
        );
        child.unref();
        return { ok: true, detail: `loopback starter: ${loopback}`, pid: child.pid };
      } catch (err) {
        return { ok: false, detail: `loopback starter failed: ${err instanceof Error ? err.message : err}` };
      }
    }
  }

  // Strategy 2: spawn `ollama serve` directly, loopback-bound, hidden.
  const exe = ollamaExeCandidates(ctx).find((p) => exists(ctx, p));
  if (!exe) {
    return { ok: false, detail: "ollama executable not found (not on PATH, %LOCALAPPDATA%\\Programs\\Ollama)" };
  }
  try {
    const child = spawn(exe, ["serve"], {
      detached: true,
      stdio: "ignore",
      shell: false,
      windowsHide: true,
      env: {
        ...ctx.env,
        OLLAMA_HOST: "127.0.0.1:11434",
        [SERVICE_MANAGER_ENV]: "1",
      },
    });
    child.unref();
    return { ok: true, detail: `ollama serve (${exe})`, pid: child.pid };
  } catch (err) {
    return { ok: false, detail: `ollama serve spawn failed: ${err instanceof Error ? err.message : err}` };
  }
}

const ollama: ManagedService = {
  id: "ollama",
  title: "Ollama",
  requiredFor: "LOCAL model lane — local inference for litt ask / cockpit",
  platforms: ["win32", "linux", "darwin"],
  autoEnsure: true,
  probe: probeOllama,
  start: startOllama,
};

// ─── LiTT Bridge (Android / device connectivity) ───────────────────

const BRIDGE_TASK_NAME = "LiTT Bridge Agent";
/**
 * Dependency-ordered staging starter: health-gates relay (:4300) → path
 * router (:4400) → bridge agent, so Android connectivity is restored
 * end-to-end instead of only relaunching the agent against a dead relay.
 */
const BRIDGE_STARTER_TASK_NAME = "LiTT Bridge Starter Staging";
const BRIDGE_CONFIG = () => [".litt-bridge", "config.json"] as const;
const BRIDGE_STATUS_MAX_AGE_MS = 10 * 60 * 1000;

interface BridgeConfig {
  repoRoot?: string;
  keyRoot?: string;
  enabled?: boolean;
}

function bridgeConfig(ctx: ServiceContext): BridgeConfig | null {
  const raw = readText(ctx, join(homeDir(ctx), ...BRIDGE_CONFIG()));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as BridgeConfig;
  } catch {
    return null;
  }
}

function bridgeStatusPath(ctx: ServiceContext): string {
  const cfg = bridgeConfig(ctx);
  const keyRoot = cfg?.keyRoot ?? join(homeDir(ctx), ".litt-bridge", "keys");
  return join(keyRoot, ".litt-bridge-status.json");
}

/** Is the "LiTT Bridge Agent" scheduled task currently Running? (win32 only) */
function bridgeTaskRunning(ctx: ServiceContext): boolean | null {
  if (ctx.platform !== "win32") return null;
  const sync = ctx.spawnSyncImpl;
  if (!sync) return null;
  const res = sync("schtasks.exe", ["/query", "/tn", BRIDGE_TASK_NAME, "/fo", "csv", "/nh"]);
  if (!res || res.error || res.status !== 0) return null;
  return /running/i.test(res.stdout);
}

async function probeBridge(ctx: ServiceContext): Promise<ServiceProbeResult> {
  const raw = readText(ctx, bridgeStatusPath(ctx));
  if (!raw) {
    // Platform-aware detail. The bridge agent is a Windows-host service; on
    // Termux/Android (or macOS) the absence of a local status file is NOT a
    // broken bridge — it means this device is not the host. Reporting the
    // Windows path from a phone made a healthy setup look misconfigured.
    if (ctx.platform !== "win32") {
      return {
        healthy: false,
        detail: `bridge agent runs on the Windows host; not managed from ${ctx.platform} (no mirrored status file at ~/.litt-bridge/keys/.litt-bridge-status.json)`,
      };
    }
    return { healthy: false, detail: "no bridge status file (~/.litt-bridge/keys/.litt-bridge-status.json)" };
  }
  let state = "";
  let ts = 0;
  try {
    const parsed = JSON.parse(raw) as { state?: string; ts?: string };
    state = parsed.state ?? "";
    ts = parsed.ts ? Date.parse(parsed.ts) : 0;
  } catch {
    return { healthy: false, detail: "bridge status file unreadable" };
  }
  const ageMs = (ctx.now ?? Date.now)() - ts;
  const fresh = Number.isFinite(ageMs) && ageMs >= 0 && ageMs < BRIDGE_STATUS_MAX_AGE_MS;
  const taskRunning = bridgeTaskRunning(ctx);

  if (state === "connected" && (fresh || taskRunning === true)) {
    return {
      healthy: true,
      detail: `connected${fresh ? "" : " (status file stale, scheduled task running)"}`,
    };
  }
  if (state === "disabled") {
    const cfg = bridgeConfig(ctx);
    return {
      healthy: false,
      detail: cfg?.enabled === false
        ? "bridge disabled in ~/.litt-bridge/config.json (enabled:false)"
        : "agent reports disabled",
    };
  }
  return {
    healthy: false,
    detail: `state=${state || "unknown"}${fresh ? "" : `, status ${Math.round(ageMs / 1000)}s old`}${taskRunning === true ? ", task running" : ""}`,
  };
}

async function startBridge(ctx: ServiceContext): Promise<ServiceStartResult> {
  // Canonical start path: scheduled tasks only — the dependency-ordered
  // staging starter first, then the bare agent task. Task Scheduler
  // refuses to double-run an already-running task, so this is
  // duplicate-safe by construction; we never spawn a competing launcher.
  if (ctx.platform === "win32") {
    const sync = ctx.spawnSyncImpl;
    if (!sync) return { ok: false, detail: "no sync spawn available for schtasks" };

    // Preferred path: the canonical starter task brings up the whole
    // staging stack (relay, router, agent) in dependency order. It is
    // idempotent — already-healthy legs are skipped — and deduped by
    // its own mutex, so running it when the stack is up is harmless.
    const starter = sync("schtasks.exe", ["/run", "/tn", BRIDGE_STARTER_TASK_NAME]);
    if (starter && !starter.error && starter.status === 0) {
      return { ok: true, detail: `scheduled task '${BRIDGE_STARTER_TASK_NAME}' triggered (relay + router + agent)` };
    }

    // Fallback: the bare agent task (covers installs without the
    // staging starter). Task Scheduler refuses to double-run an
    // already-running task, so this is duplicate-safe by construction.
    const res = sync("schtasks.exe", ["/run", "/tn", BRIDGE_TASK_NAME]);
    if (res && !res.error && res.status === 0) {
      return { ok: true, detail: `scheduled task '${BRIDGE_TASK_NAME}' triggered` };
    }
    const err = res?.error?.message ?? `schtasks exit ${res?.status ?? "?"}`;
    // Fall through to the runner script when the task is absent.
    const cfg = bridgeConfig(ctx);
    if (cfg?.repoRoot) {
      const runner = join(cfg.repoRoot, "bridge-agent", "agent-runner.ps1");
      if (exists(ctx, runner)) {
        const spawn = ctx.spawnImpl;
        const ps = resolvePowerShell({
          pathEnv: ctx.env.PATH,
          systemRoot: ctx.env.SystemRoot ?? ctx.env.SYSTEMROOT,
          programFiles: ctx.env.ProgramFiles ?? ctx.env.PROGRAMFILES,
          programFilesX86: ctx.env["ProgramFiles(x86)"] ?? ctx.env["PROGRAMFILES(X86)"],
          localAppData: ctx.localAppData ?? ctx.env.LOCALAPPDATA,
          existsImpl: ctx.existsImpl,
        });
        if (spawn && ps) {
          try {
            const child = spawn(
              ps,
              ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", runner],
              {
                detached: true,
                stdio: "ignore",
                shell: false,
                windowsHide: true,
                env: { ...ctx.env, [SERVICE_MANAGER_ENV]: "1" },
              },
            );
            child.unref();
            return { ok: true, detail: `agent-runner.ps1 (${runner}); schtasks unavailable: ${err}`, pid: child.pid };
          } catch (spawnErr) {
            return { ok: false, detail: `runner spawn failed: ${spawnErr instanceof Error ? spawnErr.message : spawnErr}` };
          }
        }
      }
    }
    return { ok: false, detail: `cannot start bridge: ${err}; no fallback runner found` };
  }
  return { ok: false, detail: "bridge agent is Windows-only (scheduled task + agent-runner.ps1)" };
}

const littBridge: ManagedService = {
  id: "litt-bridge",
  title: "LiTT Bridge Agent",
  requiredFor: "Android/device connectivity — phone reaches this PC's terminal/runtime",
  platforms: ["win32"],
  autoEnsure: false, // explicit `litt services ensure litt-bridge` or LITT_ENSURE_BRIDGE=1
  probe: probeBridge,
  start: startBridge,
};

// ─── Registry ──────────────────────────────────────────────────────

const SERVICES: readonly ManagedService[] = [ollama, littBridge];

const BY_ID = new Map<string, ManagedService>(SERVICES.map((s) => [s.id, s]));

export function listServices(): readonly ManagedService[] {
  return SERVICES;
}

export function getService(id: string): ManagedService | null {
  return BY_ID.get(id) ?? null;
}

export function isAutoEnsureService(id: string): boolean {
  return BY_ID.get(id)?.autoEnsure === true;
}
