/**
 * NEXUS resource manager — classification contract tests.
 *
 * The engine is pure, so every rule the command layer relies on is pinned
 * here: critical-service protection, session/ancestor protection, duplicate
 * listener detection, orphan detection, and the ON-DEMAND boundary.
 */
import { describe, it, expect } from "vitest";
import {
  classifyProcesses,
  canStop,
  descendantsOf,
  blockingDescendants,
  ensureSelf,
  maskSecrets,
  revalidateIdentity,
  classifyStartup,
  sortForDisplay,
  describeRole,
  restartCommandFor,
  type NexusProc,
  type NexusListener,
} from "../lib/nexus-classify.js";

const proc = (over: Partial<NexusProc> & { pid: number; name: string }): NexusProc => ({
  ppid: 0,
  wsMb: 10,
  cpuSec: 0,
  cmd: null,
  ...over,
});

describe("describeRole", () => {
  it("recognizes networking, security and backup protected roles", () => {
    expect(describeRole("sshd.exe", null, [2222])).toBe("network");
    expect(describeRole("tailscaled.exe", null, [])).toBe("network");
    expect(describeRole("MsMpEng.exe", null, [])).toBe("security");
    expect(describeRole("litt-backup", null, [])).toBe("backup");
    expect(describeRole("lsass.exe", null, [])).toBe("system-critical");
  });

  it("recognizes dev servers from a port or a command line", () => {
    expect(describeRole("node.exe", "node scripts/dev-network.mjs", [])).toBe("dev-server");
    expect(describeRole("node.exe", null, [3100])).toBe("dev-server");
  });

  it("recognizes the model runtime and indexer", () => {
    expect(describeRole("ollama.exe", null, [11434])).toBe("model-runtime");
    expect(describeRole("Everything.exe", null, [])).toBe("indexer");
  });
});

describe("classifyProcesses — protection", () => {
  it("keeps system-critical processes and marks them protected", () => {
    const report = classifyProcesses([proc({ pid: 4, name: "System" })], [], 999);
    const e = report.entries[0]!;
    expect(e.decision).toBe("KEEP");
    expect(e.protected).toBe(true);
    expect(canStop(e).allowed).toBe(false);
  });

  it("protects SSH even when its port is duplicated — redundancy is not a stop reason", () => {
    const procs = [proc({ pid: 10, name: "sshd.exe" }), proc({ pid: 11, name: "sshd.exe" })];
    const listeners: NexusListener[] = [
      { port: 2222, addr: "0.0.0.0", pid: 10 },
      { port: 2222, addr: "0.0.0.0", pid: 11 },
    ];
    const report = classifyProcesses(procs, listeners, 999);
    expect(report.duplicatePorts).toEqual([{ port: 2222, addr: "*", pids: [10, 11] }]);
    expect(report.entries.every((e) => e.decision === "KEEP")).toBe(true);
    expect(report.entries.every((e) => canStop(e).allowed === false)).toBe(true);
  });

  it("protects ancestry even when this pid was added to a cached snapshot", () => {
    const cached = [
      proc({ pid: 1, name: "WindowsTerminal.exe", ppid: 0 }),
      proc({ pid: 2, name: "freebuff.exe", ppid: 1 }),
    ];
    const procs = ensureSelf(cached, proc({ pid: 3, name: "node.exe", ppid: 2 }));
    const report = classifyProcesses(procs, [], 3);
    expect(report.sessionPids.sort()).toEqual([1, 2, 3]);
    expect(report.entries.find((e) => e.pid === 1)!.protected).toBe(true);
  });

  it("protects this process and every ancestor", () => {
    // WindowsTerminal (1) → freebuff (2) → this CLI (3)
    const procs = [
      proc({ pid: 1, name: "WindowsTerminal.exe", ppid: 0 }),
      proc({ pid: 2, name: "freebuff.exe", ppid: 1 }),
      proc({ pid: 3, name: "node.exe", ppid: 2, cmd: "freebuff/index.js" }),
    ];
    const report = classifyProcesses(procs, [], 3);
    expect(report.sessionPids.sort()).toEqual([1, 2, 3]);
    for (const e of report.entries) {
      expect(e.decision).toBe("KEEP");
      expect(e.protected).toBe(true);
    }
  });

  it("protects a backup supervisor found by command line, not just name", () => {
    const report = classifyProcesses(
      [proc({ pid: 77, name: "pwsh.exe", ppid: 1, cmd: "pwsh -File C:/LiTT/litt-backup.ps1" })],
      [],
      999,
    );
    expect(report.entries[0]!.protected).toBe(true);
    expect(report.entries[0]!.decision).toBe("KEEP");
  });
});

describe("classifyProcesses — stop candidates", () => {
  it("marks an orphaned runtime with no port as STOP", () => {
    const report = classifyProcesses(
      [proc({ pid: 500, name: "node.exe", ppid: 499 })], // 499 is gone
      [],
      999,
    );
    const e = report.entries[0]!;
    expect(e.decision).toBe("STOP");
    expect(e.reason).toContain("orphaned");
    expect(report.orphanPids).toEqual([500]);
    expect(canStop(e).allowed).toBe(true);
  });

  it("does NOT treat two different addresses on one port as a duplicate", () => {
    // Ollama on loopback + Tailscale Serve proxying the same port on the
    // tailnet address is a legitimate setup, not a stuck second daemon.
    const procs = [
      proc({ pid: 300, name: "ollama.exe", ppid: 1, cmd: "ollama serve" }),
      proc({ pid: 301, name: "tailscaled.exe", ppid: 1 }),
    ];
    const listeners: NexusListener[] = [
      { port: 11434, addr: "127.0.0.1", pid: 300 },
      { port: 11434, addr: "100.107.123.73", pid: 301 },
    ];
    const report = classifyProcesses(procs, listeners, 999);
    expect(report.duplicatePorts).toEqual([]);
    expect(report.entries.every((e) => e.decision !== "STOP")).toBe(true);
  });

  it("does NOT stop a runtime whose parent is alive (normal dev worker)", () => {
    const report = classifyProcesses(
      [proc({ pid: 500, name: "node.exe", ppid: 400 }), proc({ pid: 400, name: "cmd.exe", ppid: 0 })],
      [],
      999,
    );
    expect(report.entries.find((e) => e.pid === 500)!.decision).toBe("KEEP");
    expect(report.orphanPids).toEqual([]);
  });

  it("marks the newer owner of a duplicated port as STOP and keeps the incumbent", () => {
    const procs = [
      proc({ pid: 100, name: "node.exe", ppid: 1, cmd: "node server.js" }),
      proc({ pid: 200, name: "node.exe", ppid: 1, cmd: "node server.js" }),
    ];
    const listeners: NexusListener[] = [
      { port: 4000, addr: "0.0.0.0", pid: 100 },
      { port: 4000, addr: "0.0.0.0", pid: 200 },
    ];
    const report = classifyProcesses(procs, listeners, 999);
    expect(report.entries.find((e) => e.pid === 100)!.decision).toBe("ON-DEMAND");
    expect(report.entries.find((e) => e.pid === 200)!.decision).toBe("STOP");
  });

  it("allows stopping a model runtime but offers a restart command", () => {
    const report = classifyProcesses(
      [proc({ pid: 300, name: "ollama.exe", ppid: 1, wsMb: 45 })],
      [{ port: 11434, addr: "127.0.0.1", pid: 300 }],
      999,
    );
    const e = report.entries[0]!;
    expect(e.decision).toBe("ON-DEMAND");
    expect(e.restart).toBe("ollama serve");
    expect(canStop(e).allowed).toBe(true);
  });

  it("keeps browser renderers — killing one would crash the user's tab", () => {
    const report = classifyProcesses(
      [proc({ pid: 900, name: "chrome.exe", ppid: 1, wsMb: 600, cmd: "chrome.exe --type=renderer" })],
      [],
      999,
    );
    const e = report.entries[0]!;
    expect(e.role).toBe("browser");
    expect(e.decision).toBe("KEEP");
    expect(canStop(e).allowed).toBe(false);
  });

  it("never offers an unknown process as a stop target", () => {
    const report = classifyProcesses([proc({ pid: 42, name: "weirdthing.exe", ppid: 1 })], [], 999);
    const e = report.entries[0]!;
    expect(e.decision).toBe("KEEP");
    expect(canStop(e).allowed).toBe(false);
    expect(e.reason).toContain("no safe-stop signal");
  });
});

describe("classifyProcesses — duplicates and totals", () => {
  it("detects duplicate agent runtimes with an identical command line", () => {
    const report = classifyProcesses(
      [
        proc({ pid: 10, name: "ollama.exe", ppid: 1, cmd: "ollama serve" }),
        proc({ pid: 11, name: "ollama.exe", ppid: 1, cmd: "ollama serve" }),
      ],
      [],
      999,
    );
    expect(report.duplicateAgents).toHaveLength(1);
    expect(report.duplicateAgents[0]!.pids).toEqual([10, 11]);
  });

  it("totals count processes and memory by decision", () => {
    const procs = [
      proc({ pid: 1, name: "System", wsMb: 0 }),
      proc({ pid: 500, name: "node.exe", ppid: 499, wsMb: 100 }),
      proc({ pid: 300, name: "ollama.exe", ppid: 1, wsMb: 40 }),
    ];
    const report = classifyProcesses(procs, [{ port: 11434, addr: "::1", pid: 300 }], 999);
    expect(report.totals.processes).toBe(3);
    expect(report.totals.byDecision.STOP).toBe(1);
    expect(report.totals.byDecision["ON-DEMAND"]).toBe(1);
    expect(report.totals.byDecision.KEEP).toBe(1);
    expect(report.totals.wsMbByDecision.STOP).toBe(100);
    expect(report.totals.wsMbByDecision["ON-DEMAND"]).toBe(40);
  });

  it("sorts stoppable processes before kept ones", () => {
    const report = classifyProcesses(
      [
        proc({ pid: 1, name: "System", wsMb: 500 }),
        proc({ pid: 300, name: "ollama.exe", ppid: 1, wsMb: 40 }),
        proc({ pid: 500, name: "node.exe", ppid: 499, wsMb: 100 }),
      ],
      [{ port: 11434, addr: "::1", pid: 300 }],
      999,
    );
    expect(sortForDisplay(report.entries).map((e) => e.decision)).toEqual(["STOP", "ON-DEMAND", "KEEP"]);
  });
});

describe("classifyProcesses — session trees", () => {
  it("protects an active agent and every process it spawned", () => {
    const report = classifyProcesses(
      [
        proc({ pid: 10, name: "freebuff.exe", ppid: 0, cmd: "freebuff" }),
        proc({ pid: 11, name: "node.exe", ppid: 10, cmd: "agent worker" }),
        proc({ pid: 12, name: "node.exe", ppid: 11, cmd: "dev server", wsMb: 900 }),
        proc({ pid: 20, name: "node.exe", ppid: 1, cmd: "unrelated server" }),
      ],
      [{ port: 4000, addr: "0.0.0.0", pid: 12 }, { port: 5000, addr: "0.0.0.0", pid: 20 }],
      999,
    );
    expect(report.entries.find((e) => e.pid === 12)!.protected).toBe(true);
    expect(report.entries.find((e) => e.pid === 12)!.reason).toContain("active agent session tree");
    expect(canStop(report.entries.find((e) => e.pid === 12)!).allowed).toBe(false);
    // A process outside the agent tree is still stoppable.
    expect(canStop(report.entries.find((e) => e.pid === 20)!).allowed).toBe(true);
  });

  it("still protects sibling shells when the terminal is this session's ancestor", () => {
    // WindowsTerminal (1) → freebuff (2) → this CLI (3)
    //                    └→ another shell's node server (4)
    const report = classifyProcesses(
      [
        proc({ pid: 1, name: "WindowsTerminal.exe", ppid: 0 }),
        proc({ pid: 2, name: "freebuff.exe", ppid: 1 }),
        proc({ pid: 3, name: "node.exe", ppid: 2 }),
        proc({ pid: 4, name: "node.exe", ppid: 1, cmd: "node server.js" }),
      ],
      [{ port: 4000, addr: "0.0.0.0", pid: 4 }],
      3,
    );
    expect(report.entries.find((e) => e.pid === 4)!.protected).toBe(true);
    expect(report.entries.find((e) => e.pid === 4)!.reason).toContain("active terminal session tree");
  });

  it("protects a terminal session tree", () => {
    const report = classifyProcesses(
      [
        proc({ pid: 1, name: "WindowsTerminal.exe", ppid: 0 }),
        proc({ pid: 2, name: "powershell.exe", ppid: 1 }),
        proc({ pid: 3, name: "node.exe", ppid: 2, cmd: "node server.js" }),
      ],
      [{ port: 4000, addr: "0.0.0.0", pid: 3 }],
      999,
    );
    expect(report.entries.find((e) => e.pid === 3)!.protected).toBe(true);
    expect(report.entries.find((e) => e.pid === 3)!.reason).toContain("active terminal session tree");
    expect(report.entries.every((e) => canStop(e).allowed === false)).toBe(true);
  });

  it("does not let an incidental conhost veto a tree stop, but an agent does", () => {
    const onlyConsole = classifyProcesses(
      [
        proc({ pid: 100, name: "node.exe", ppid: 1, cmd: "node server.js" }),
        proc({ pid: 101, name: "conhost.exe", ppid: 100 }),
      ],
      [{ port: 4000, addr: "0.0.0.0", pid: 100 }],
      999,
    );
    // conhost is protected as a process, but cannot veto the app's own tree.
    expect(onlyConsole.entries.find((e) => e.pid === 101)!.protected).toBe(true);
    expect(blockingDescendants(onlyConsole.entries, 100)).toEqual([]);

    const withAgent = classifyProcesses(
      [
        proc({ pid: 100, name: "node.exe", ppid: 1, cmd: "node server.js" }),
        proc({ pid: 101, name: "conhost.exe", ppid: 100 }),
        proc({ pid: 102, name: "freebuff.exe", ppid: 100 }),
      ],
      [{ port: 4000, addr: "0.0.0.0", pid: 100 }],
      999,
    );
    expect(blockingDescendants(withAgent.entries, 100).map((e) => e.pid)).toEqual([102]);
  });

  it("does not treat conhost as a tree root (it would protect the whole machine)", () => {
    const report = classifyProcesses(
      [
        proc({ pid: 1, name: "conhost.exe", ppid: 0 }),
        proc({ pid: 2, name: "node.exe", ppid: 1, cmd: "node server.js" }),
      ],
      [{ port: 4000, addr: "0.0.0.0", pid: 2 }],
      999,
    );
    expect(canStop(report.entries.find((e) => e.pid === 2)!).allowed).toBe(true);
  });
});

describe("classifyProcesses — resource detail", () => {
  it("totals a whole tree, including Ollama model runners", () => {
    const report = classifyProcesses(
      [
        proc({ pid: 300, name: "ollama.exe", ppid: 1, wsMb: 40, cmd: "ollama serve" }),
        proc({ pid: 301, name: "ollama_llama_server.exe", ppid: 300, wsMb: 3000, cmd: "runner" }),
        proc({ pid: 302, name: "ollama_llama_server.exe", ppid: 300, wsMb: 2000, cmd: "runner" }),
      ],
      [{ port: 11434, addr: "127.0.0.1", pid: 300 }],
      999,
    );
    const daemon = report.entries.find((e) => e.pid === 300)!;
    expect(daemon.tree).toEqual({ procs: 3, wsMb: 5040, cpuSec: 0 });
    expect(report.entries.find((e) => e.pid === 301)!.role).toBe("model-runtime");
  });

  it("carries live CPU and uptime when the probe supplied them", () => {
    const startedAt = new Date(Date.now() - 90 * 60_000).toISOString();
    const report = classifyProcesses(
      [proc({ pid: 40, name: "node.exe", ppid: 1, cpuPct: 12.5, startedAt })],
      [],
      999,
    );
    const e = report.entries[0]!;
    expect(e.cpuPct).toBe(12.5);
    expect(e.uptimeMin).not.toBeNull();
    expect(e.uptimeMin!).toBeGreaterThanOrEqual(89);
  });
});

describe("revalidateIdentity", () => {
  const entry = { pid: 100, name: "node.exe", ppid: 50, startedAt: "2026-12-11T12:00:00.000Z" };

  it("accepts the same process", () => {
    expect(revalidateIdentity(entry, { ...entry, cpuSec: 1 }).ok).toBe(true);
  });

  it("refuses a reused pid with a different name", () => {
    const r = revalidateIdentity(entry, { ...entry, name: "chrome.exe" });
    expect(r.ok).toBe(false);
    expect(r.why).toContain("now belongs to chrome.exe");
  });

  it("refuses a reused pid with the same name but a different creation time", () => {
    const r = revalidateIdentity(entry, { ...entry, startedAt: "2026-12-11T13:00:00.000Z" });
    expect(r.ok).toBe(false);
    expect(r.why).toContain("was reused");
  });

  it("refuses a re-parented process and a vanished one", () => {
    expect(revalidateIdentity(entry, { ...entry, ppid: 60 }).ok).toBe(false);
    expect(revalidateIdentity(entry, null).ok).toBe(false);
  });
});

describe("maskSecrets", () => {
  it("masks key/value pairs, bearer tokens and query tokens", () => {
    expect(maskSecrets("node x.js --api_key=abc123")).toBe("node x.js --api_key=[R]");
    expect(maskSecrets("curl -H 'Authorization: Bearer ab.cd-ef'")).toContain("Bearer [R]");
    expect(maskSecrets("https://host/x?a=1&token=zzz")).toContain("token=[R]");
  });

  it("leaves ordinary commands untouched", () => {
    expect(maskSecrets("node server.js --port 3100")).toBe("node server.js --port 3100");
  });
});

describe("classifyStartup", () => {
  it("flags Chrome preload and updaters as unnecessary, keeps networking", () => {
    const rows = classifyStartup([
      { name: "GoogleChromeAutoLaunch_1", command: '"chrome.exe" --no-startup-window /prefetch:5', location: "Startup" },
      { name: "nefarius_HidHide_Updater", command: '"Updater.exe" --silent', location: "Startup" },
      { name: "Tailscale", command: '"tailscale-ipn.exe"', location: "Startup" },
      { name: "Everything", command: '"Everything.exe" -startup', location: "Startup" },
    ]);
    expect(rows.find((r) => r.name.startsWith("GoogleChrome"))!.verdict).toBe("UNNECESSARY");
    expect(rows.find((r) => r.name.includes("Updater"))!.verdict).toBe("UNNECESSARY");
    expect(rows.find((r) => r.name === "Tailscale")!.verdict).toBe("KEEP");
    expect(rows.find((r) => r.name === "Everything")!.verdict).toBe("REVIEW");
  });

  it("marks duplicate entries for review", () => {
    const rows = classifyStartup([
      { name: "OneDrive", command: "OneDrive.exe /background", location: "Startup" },
      { name: "OneDrive.exe", command: "OneDrive.exe /background", location: "Run" },
    ]);
    expect(rows.every((r) => r.verdict === "REVIEW")).toBe(true);
    expect(rows[0]!.reason).toContain("duplicate");
  });
});

describe("descendantsOf", () => {
  it("returns the whole tree, not just direct children", () => {
    const report = classifyProcesses(
      [
        proc({ pid: 100, name: "node.exe", ppid: 1, cmd: "node dev.mjs" }),
        proc({ pid: 200, name: "node.exe", ppid: 100 }),
        proc({ pid: 300, name: "node.exe", ppid: 200 }),
        proc({ pid: 400, name: "node.exe", ppid: 1 }),
      ],
      [{ port: 3100, addr: "0.0.0.0", pid: 100 }],
      999,
    );
    expect(descendantsOf(report.entries, 100).sort()).toEqual([200, 300]);
  });

  it("returns nothing for a leaf and survives a cycle", () => {
    expect(descendantsOf([{ pid: 1, ppid: 0 }], 1)).toEqual([]);
    expect(descendantsOf([{ pid: 1, ppid: 2 }, { pid: 2, ppid: 1 }], 1)).toEqual([2]);
  });
});

describe("restartCommandFor", () => {
  it("prefers the canonical command for known runtimes", () => {
    expect(restartCommandFor(proc({ pid: 1, name: "ollama.exe" }), "model-runtime")).toBe("ollama serve");
    expect(
      restartCommandFor(proc({ pid: 2, name: "node.exe", cmd: "node scripts/dev-network.mjs -p 3101" }), "dev-server"),
    ).toBe("node scripts/dev-network.mjs -p 3101");
  });

  it("returns null when there is nothing to re-run", () => {
    expect(restartCommandFor(proc({ pid: 3, name: "node.exe", cmd: null }), "runtime-other")).toBeNull();
  });
});
