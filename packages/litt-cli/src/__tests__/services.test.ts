import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ensureService, ensureAutoServices, probeAllServices, defaultServiceContext } from "../lib/services/manager.js";
import type { ServiceContext, ServiceSpawn } from "../lib/services/types.js";

const tmpRoots: string[] = [];
function tmpHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "litt-svc-"));
  tmpRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpRoots.length) rmSync(tmpRoots.pop()!, { recursive: true, force: true });
});

function tagsOkBody(): unknown {
  return { models: [{ name: "litt-builder:8k" }] };
}

const fetchTagsOk = (async () =>
  ({ ok: true, json: async () => tagsOkBody() }) as unknown as Response
) as unknown as typeof fetch;

const fetchTagsDown = (async () => {
  throw new Error("connect ECONNREFUSED");
}) as unknown as typeof fetch;

interface SpawnCall { cmd: string; args: string[]; opts: { windowsHide?: boolean; detached?: boolean; env?: NodeJS.ProcessEnv } }

function fakeSpawn(calls: SpawnCall[]): ServiceSpawn {
  return ((cmd: string, args: string[], opts: SpawnCall["opts"]) => {
    calls.push({ cmd, args, opts });
    return { pid: 4321, unref() {} };
  }) as ServiceSpawn;
}

function baseCtx(overrides: Partial<ServiceContext> = {}): ServiceContext {
  const home = tmpHome();
  return defaultServiceContext({
    env: { PATH: "" },
    platform: "linux",
    homeDir: home,
    localAppData: join(home, "empty-localappdata"),
    fetchImpl: fetchTagsDown,
    spawnImpl: fakeSpawn([]),
    ...overrides,
  });
}

describe("service manager — ollama", () => {
  it("reuses a healthy service without spawning anything", async () => {
    const calls: SpawnCall[] = [];
    const ctx = baseCtx({ fetchImpl: fetchTagsOk, spawnImpl: fakeSpawn(calls) });
    const res = await ensureService("ollama", { ctx });
    expect(res.state).toBe("healthy");
    expect(res.detail).toContain("reused");
    expect(calls).toHaveLength(0);
  });

  it("starts a missing service silently and reports started", async () => {
    const home = tmpHome();
    const localAppData = join(home, "AppData", "Local");
    mkdirSync(join(localAppData, "Programs", "Ollama"), { recursive: true });
    writeFileSync(join(localAppData, "Programs", "Ollama", "ollama.exe"), "x");

    const calls: SpawnCall[] = [];
    let serving = false;
    const fetchImpl = (async () => {
      if (!serving) throw new Error("down");
      return { ok: true, json: async () => tagsOkBody() } as unknown as Response;
    }) as unknown as typeof fetch;
    const spawnImpl = ((cmd: string, args: string[], opts: SpawnCall["opts"]) => {
      calls.push({ cmd, args, opts });
      serving = true; // daemon comes up as soon as serve is spawned
      return { pid: 777, unref() {} };
    }) as ServiceSpawn;

    const ctx = baseCtx({
      platform: "win32",
      homeDir: home,
      localAppData,
      fetchImpl,
      spawnImpl,
      env: { PATH: "" },
    });

    const res = await ensureService("ollama", { ctx, readyTimeoutMs: 5_000 });
    expect(res.state).toBe("started");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.opts.windowsHide).toBe(true);
    expect(calls[0]!.opts.detached).toBe(true);
    // No LiTTTools script in the temp home → direct `ollama serve` spawn.
    expect(calls[0]!.args).toContain("serve");
    expect(calls[0]!.opts.env?.OLLAMA_HOST).toBe("127.0.0.1:11434");
    expect(calls[0]!.opts.env?.LITT_SERVICE_MANAGER).toBe("1");
  });

  it("prefers the shared LiTTTools loopback starter on Windows when present", async () => {
    const home = tmpHome();
    const tools = join(home, "LiTTTools");
    mkdirSync(tools, { recursive: true });
    const script = join(tools, "start-ollama-11434-loopback.ps1");
    writeFileSync(script, "# stub");

    const calls: SpawnCall[] = [];
    let serving = false;
    const fetchImpl = (async () => {
      if (!serving) throw new Error("down");
      return { ok: true, json: async () => tagsOkBody() } as unknown as Response;
    }) as unknown as typeof fetch;
    const spawnImpl = ((cmd: string, args: string[], opts: SpawnCall["opts"]) => {
      calls.push({ cmd, args, opts });
      serving = true;
      return { pid: 1, unref() {} };
    }) as ServiceSpawn;

    // powershell.exe must exist for resolvePowerShell — fake SystemRoot.
    const sysroot = join(home, "Windows");
    mkdirSync(join(sysroot, "System32", "WindowsPowerShell", "v1.0"), { recursive: true });
    writeFileSync(join(sysroot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), "x");

    const ctx = baseCtx({
      platform: "win32",
      homeDir: home,
      env: { PATH: "", SystemRoot: sysroot },
      fetchImpl,
      spawnImpl,
      // resolvePowerShell builds win32-style (backslash) candidates; on
      // POSIX CI the fixture files use "/". Translate so the simulated
      // win32 lookup finds them — same semantics as Windows existsSync.
      existsImpl: (p: string) => existsSync(p) || existsSync(p.replace(/\\/g, "/")),
    });

    const res = await ensureService("ollama", { ctx, readyTimeoutMs: 5_000 });
    expect(res.state).toBe("started");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toContain(script);
    expect(calls[0]!.args).toContain("-WindowStyle");
  });

  it("dedupes concurrent ensures in-process (single-flight)", async () => {
    const calls: SpawnCall[] = [];
    const ctx = baseCtx({ fetchImpl: fetchTagsDown, spawnImpl: fakeSpawn(calls) });

    const [a, b] = await Promise.all([
      ensureService("ollama", { ctx, readyTimeoutMs: 2_000 }),
      ensureService("ollama", { ctx, readyTimeoutMs: 2_000 }),
    ]);
    expect(a.state).toBe(b.state);
    // At most one start attempt — never two spawns for one dependency.
    expect(calls.length).toBeLessThanOrEqual(1);
  });

  it("honors the cross-process lockfile", async () => {
    const home = tmpHome();
    const dir = join(home, ".litt", "services");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ollama.lock"), JSON.stringify({ pid: process.pid, at: Date.now() }));

    const ctx = baseCtx({ homeDir: home });
    const res = await ensureService("ollama", { ctx });
    expect(res.state).toBe("in-flight");
  });

  it("backs off after a failed start (cooldown) and force bypasses it", async () => {
    const ctx = baseCtx({ platform: "linux" }); // no ollama on PATH/exe → start fails
    const first = await ensureService("ollama", { ctx });
    expect(first.state).toBe("unavailable");

    const second = await ensureService("ollama", { ctx });
    expect(second.state).toBe("cooldown");

    const forced = await ensureService("ollama", { ctx, force: true });
    expect(forced.state).toBe("unavailable"); // retried, failed again — not cooldown
  });

  it("refuses to ensure from inside a service-managed child (recursion guard)", async () => {
    const ctx = baseCtx({ env: { PATH: "", LITT_SERVICE_MANAGER: "1" }, fetchImpl: fetchTagsOk });
    const res = await ensureService("ollama", { ctx });
    expect(res.state).toBe("guarded");
  });

  it("LITT_SERVICE_ENSURE=0 disables automatic ensure", async () => {
    const ctx = baseCtx({ env: { PATH: "", LITT_SERVICE_ENSURE: "0" }, fetchImpl: fetchTagsOk });
    const res = await ensureService("ollama", { ctx });
    expect(res.state).toBe("disabled");
  });
});

describe("service manager — litt-bridge", () => {
  function bridgeHome(state = "connected", ageMs = 0): string {
    const home = tmpHome();
    const keyRoot = join(home, ".litt-bridge", "keys");
    mkdirSync(keyRoot, { recursive: true });
    writeFileSync(
      join(home, ".litt-bridge", "config.json"),
      JSON.stringify({ keyRoot, enabled: true, repoRoot: join(home, "repo") }),
    );
    writeFileSync(
      join(keyRoot, ".litt-bridge-status.json"),
      JSON.stringify({ state, ts: new Date(Date.now() - ageMs).toISOString() }),
    );
    return home;
  }

  it("reports healthy on a fresh connected status file", async () => {
    const home = bridgeHome();
    const entries = await probeAllServices({ homeDir: home, env: { PATH: "" }, platform: "linux", fetchImpl: fetchTagsDown });
    const bridge = entries.find((e) => e.id === "litt-bridge")!;
    expect(bridge.healthy).toBe(true);
    expect(bridge.detail).toContain("connected");
  });

  it("does not imply a broken bridge on a non-host platform with no status file", async () => {
    const home = tmpHome();
    const entries = await probeAllServices({
      homeDir: home,
      env: { PATH: "" },
      platform: "linux",
      fetchImpl: fetchTagsDown,
    });
    const bridge = entries.find((e) => e.id === "litt-bridge")!;
    expect(bridge.healthy).toBe(false);
    expect(bridge.platformSupported).toBe(false);
    expect(bridge.detail).toContain("Windows host");
    expect(bridge.detail).not.toBe("no bridge status file (~/.litt-bridge/keys/.litt-bridge-status.json)");
  });

  it("reports unavailable on linux even when the status file is stale", async () => {
    const home = bridgeHome("connected", 30 * 60 * 1000);
    const res = await ensureService("litt-bridge", { ctx: baseCtx({ homeDir: home }) });
    expect(res.state).toBe("unsupported"); // probe fails AND linux cannot start it
  });

  it("auto-ensure skips the bridge unless LITT_ENSURE_BRIDGE=1", async () => {
    const home = bridgeHome("disconnected");
    // Isolate from the real machine: empty PATH, empty localAppData, fake spawn.
    const isolated = {
      homeDir: home,
      env: { PATH: "" },
      platform: "linux" as const,
      localAppData: join(home, "empty-localappdata"),
      fetchImpl: fetchTagsDown,
      spawnImpl: fakeSpawn([]),
    };
    const out = await ensureAutoServices(isolated);
    expect(out.find((r) => r.id === "litt-bridge")).toBeUndefined();

    const out2 = await ensureAutoServices({ ...isolated, env: { PATH: "", LITT_ENSURE_BRIDGE: "1" } });
    expect(out2.find((r) => r.id === "litt-bridge")?.state).toBe("unsupported");
  });

  it("triggers the scheduled task on Windows instead of spawning a competing launcher", async () => {
    const home = bridgeHome("stopped");
    const syncCalls: string[][] = [];
    const spawnCalls: SpawnCall[] = [];
    const ctx = baseCtx({
      platform: "win32",
      homeDir: home,
      spawnImpl: fakeSpawn(spawnCalls),
      spawnSyncImpl: (cmd, args) => {
        syncCalls.push([cmd, ...args]);
        if (args.includes("/query")) {
          return { stdout: '"LiTT Bridge Agent","N/A","Ready"', status: 0 };
        }
        return { stdout: "", status: 0 };
      },
    });
    const res = await ensureService("litt-bridge", { ctx, readyTimeoutMs: 1_000 });
    // schtasks /run succeeded; agent takes time to connect → "starting" or "started"
    expect(["started", "starting"]).toContain(res.state);
    // Preferred path is the dependency-ordered staging starter
    // (relay + router + agent); the bare agent task is the fallback.
    expect(syncCalls.some((c) => c.includes("/run") && c.includes("LiTT Bridge Starter Staging"))).toBe(true);
    // No direct agent spawn — the scheduled task is the only launcher.
    expect(spawnCalls).toHaveLength(0);
  });
});
