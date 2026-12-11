/**
 * litt nexus — NEXUS resource manager.
 *
 *   litt nexus                     live report: KEEP / STOP / ON-DEMAND
 *   litt nexus --json              machine-readable snapshot + classification
 *   litt nexus --refresh           bypass the metrics cache
 *   litt nexus stop <pid...>       graceful stop (asks first; --yes to skip)
 *   litt nexus stop <pid> --force  escalate to a hard kill when a graceful
 *                                  close is refused
 *   litt nexus restart <pid...>    stop-then-start a running process, or
 *                                  start a process stopped earlier again
 *                                  (its command line is remembered on stop)
 *   litt nexus manage              interactive KEEP/STOP/ON-DEMAND controls
 *                                  (in-process loop; no daemon is created)
 *   litt nexus startup             startup applications: unnecessary/review/keep
 *
 * Safety contract:
 *  - Classification is pure (lib/nexus-classify.ts) and unit-tested.
 *  - Protected processes (system, security, SSH, Tailscale, backups, this
 *    session and its ancestors) are refused before any prompt appears.
 *  - `stop` re-probes live, never acts on a cached pid list, and verifies
 *    the pid still classifies as stoppable (guards against pid reuse).
 *  - `stop` acts on the whole process tree (/T) and proves every pid is
 *    gone — killing only a dev server's parent would orphan its workers.
 *  - A tree containing a protected pid is refused even when the root is
 *    stoppable: protection is absolute.
 *  - `restart` never creates a duplicate: a running target is stopped
 *    first, and a stopped pid is looked up in the persisted stop record.
 *  - Graceful first: taskkill without /F. The hard kill needs --force.
 *  - Non-interactive callers must pass --yes; there is no silent default.
 */

import { createInterface } from "node:readline/promises";
import { spawn } from "node:child_process";
import { basename } from "node:path";
import { ok, fail, warn, info, header, label, value, c } from "../lib/utils.js";
import { execAsync } from "../lib/exec-async.js";
import { cachedAsync, invalidateCache, CACHE_TTL } from "../lib/metrics-cache.js";
import { planRestartSpawn } from "../lib/restart-spawn.js";
import { probeNexus, probeIdentity, type NexusSnapshot } from "../lib/nexus-probe.js";
import {
  classifyProcesses,
  classifyStartup,
  canStop,
  descendantsOf,
  blockingDescendants,
  ensureSelf,
  maskSecrets,
  revalidateIdentity,
  sortForDisplay,
  type NexusEntry,
  type NexusReport,
} from "../lib/nexus-classify.js";
import { rememberStopped, findStopped, forgetStopped } from "../lib/nexus-stopped.js";

const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`;
const uptime = (min: number | null) => {
  if (min === null) return "?";
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h ${min % 60}m`;
};
const cpuLabel = (pct: number | null) => (pct === null ? "  ? " : `${pct.toFixed(0)}%`.padStart(4));
const tag = (d: NexusEntry["decision"]) =>
  d === "STOP" ? `${c.red}STOP${c.reset}` : d === "ON-DEMAND" ? `${c.yellow}ON-DEMAND${c.reset}` : `${c.green}KEEP${c.reset}`;

function flagValue(args: string[], name: string): string | null {
  const i = args.indexOf(`--${name}`);
  const value = i >= 0 ? args[i + 1] : undefined;
  return value && !value.startsWith("--") ? value : null;
}

/** `--env KEY=VALUE`, repeatable. Values are never written or printed. */
function envFlags(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== "--env") continue;
    const pair = args[i + 1];
    if (!pair || !pair.includes("=")) continue;
    const eq = pair.indexOf("=");
    const key = pair.slice(0, eq).trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) out[key] = pair.slice(eq + 1);
  }
  return out;
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = await rl.question(`${question} [y/N] `);
    return /^y(es)?$/i.test(a.trim());
  } finally {
    rl.close();
  }
}

async function load(
  refresh: boolean,
): Promise<{ snap: NexusSnapshot; report: NexusReport; cachedForMs: number } | null> {
  const hit = await cachedAsync(
    "nexus",
    CACHE_TTL.windows,
    () => probeNexus(),
    { force: refresh },
  );
  const snap = hit.value;
  if (!snap) return null;
  // A cached snapshot predates this process; add it so ancestry protection
  // still sees the terminal that owns the session.
  const procs = ensureSelf(snap.procs, {
    pid: process.pid,
    ppid: process.ppid,
    name: basename(process.execPath),
    wsMb: 0,
    cpuSec: 0,
    cmd: [process.execPath, ...process.argv.slice(1)].join(" ").slice(0, 300),
    startedAt: null,
  });
  return {
    snap,
    report: classifyProcesses(procs, snap.listeners, process.pid),
    cachedForMs: hit.fromCache ? hit.ageMs : 0,
  };
}

function renderReport(snap: NexusSnapshot, report: NexusReport, cachedForMs = 0): void {
  const usedPct = snap.ramTotalMb > 0 ? Math.round((snap.ramUsedMb / snap.ramTotalMb) * 100) : 0;
  header("NEXUS — Resource Manager");
  console.log(
    `${label("CPU:")} ${value(snap.cpuPct !== null ? `${snap.cpuPct}%` : "n/a")}` +
      `   ${label("RAM:")} ${value(`${gb(snap.ramUsedMb)} / ${gb(snap.ramTotalMb)} (${usedPct}%)`)}` +
      `   ${label("Disk:")} ${value(snap.diskPct !== null ? `${snap.diskPct}% busy` : "n/a")}` +
      (snap.gpu ? `   ${label("GPU:")} ${value(`${snap.gpu.name} ${snap.gpu.utilPct}% · VRAM ${snap.gpu.vramUsedMb}/${snap.gpu.vramTotalMb} MiB`)}` : ""),
  );
  const diskLine = snap.disks.map((d) => `${d.drive} ${d.freeGb}/${d.sizeGb} GB free`).join("  ·  ");
  console.log(`${label("Uptime:")} ${value(`${Math.round(snap.uptimeMin / 60 * 10) / 10}h`)}   ${label("Disks:")} ${value(diskLine || "n/a")}`);
  if (snap.ollama) {
    const resident = snap.ollama.models.length
      ? snap.ollama.models.map((m) => `${m.name} (${m.vramMb} MiB VRAM)`).join(", ")
      : "no model resident";
    console.log(
      `${label("Ollama:")} ${value(snap.ollama.reachable ? resident : "daemon not reachable")}`,
    );
  }

  const nodeCount = snap.procs.filter((p) => /^node(\.exe)?$/i.test(p.name)).length;
  const t = report.totals;
  console.log(
    `${label("Processes:")} ${value(String(t.processes))}` +
      `   ${label("by verdict:")} ${c.red}STOP ${t.byDecision.STOP}${c.reset} · ` +
      `${c.yellow}ON-DEMAND ${t.byDecision["ON-DEMAND"]}${c.reset} · ` +
      `${c.green}KEEP ${t.byDecision.KEEP}${c.reset}` +
      `   ${c.gray}node procs: ${nodeCount}${c.reset}`,
  );
  console.log(
    `${c.gray}memory held: STOP ${gb(t.wsMbByDecision.STOP)} · ON-DEMAND ${gb(t.wsMbByDecision["ON-DEMAND"])} · KEEP ${gb(t.wsMbByDecision.KEEP)}${c.reset}`,
  );
  if (cachedForMs > 0) {
    console.log(
      `${c.gray}snapshot cached ${Math.round(cachedForMs / 1000)}s ago — pass --refresh for a live sample${c.reset}`,
    );
  }
  console.log(
    `${c.gray}columns: RAM · CPU at sample · uptime · tree = process + every descendant${c.reset}`,
  );

  const sorted = sortForDisplay(report.entries);

  const stopRows = sorted.filter((e) => e.decision === "STOP");
  header(`STOP candidates — confirmed inactive/nonessential (${stopRows.length})`);
  if (stopRows.length === 0) {
    info("None. No orphaned runtime and no unprotected duplicate listener.");
  } else {
    for (const e of stopRows) {
      console.log(
        `  ${tag(e.decision)} ${String(e.pid).padStart(6)}  ${e.name.padEnd(18)}` +
          ` ${String(e.wsMb).padStart(6)} MB  ${cpuLabel(e.cpuPct)} cpu  ${uptime(e.uptimeMin).padStart(7)}  ${e.reason}`,
      );
      if (e.tree.procs > 1) {
        console.log(`         ${c.gray}tree: ${e.tree.procs} procs · ${gb(e.tree.wsMb)} · ${Math.round(e.tree.cpuSec)}s CPU${c.reset}`);
      }
      console.log(`         ${c.gray}${e.description}${c.reset}`);
    }
    console.log(`  ${c.dim}stop: litt nexus stop <pid> [--yes]   (graceful; --force only if refused)${c.reset}`);
  }

  const demandRows = sorted.filter((e) => e.decision === "ON-DEMAND");
  header(`ON-DEMAND — heavy but restorable (${demandRows.length})`);
  if (demandRows.length === 0) info("Nothing heavy is running.");
  for (const e of demandRows.slice(0, 14)) {
    const ports = e.ports.length ? ` · :${e.ports.join(",:")}` : "";
    console.log(
      `  ${tag(e.decision)} ${String(e.pid).padStart(6)}  ${e.name.padEnd(18)}` +
        ` ${String(e.wsMb).padStart(6)} MB  ${cpuLabel(e.cpuPct)} cpu  ${uptime(e.uptimeMin).padStart(7)}` +
        `  ${e.role}${ports}`,
    );
    console.log(`         ${c.gray}${e.reason}${c.reset}`);
    if (e.tree.procs > 1) {
      console.log(`         ${c.gray}tree: ${e.tree.procs} procs · ${gb(e.tree.wsMb)} · ${Math.round(e.tree.cpuSec)}s CPU${c.reset}`);
    }
    if (e.restart) console.log(`         ${c.gray}restart: ${e.restart.slice(0, 120)}${c.reset}`);
  }
  if (demandRows.length > 14) console.log(`  ${c.dim}… ${demandRows.length - 14} more${c.reset}`);

  const keepTop = sorted.filter((e) => e.decision === "KEEP").sort((a, b) => b.wsMb - a.wsMb).slice(0, 8);
  header(`KEEP — protected or in use (showing top ${keepTop.length} by memory)`);
  for (const e of keepTop) {
    console.log(`  ${tag(e.decision)} ${String(e.pid).padStart(6)}  ${e.name.padEnd(18)} ${String(e.wsMb).padStart(6)} MB  ${c.gray}${e.reason}${c.reset}`);
  }

  header("Integrity checks");
  if (report.duplicatePorts.length === 0) ok("No duplicate listening ports");
  else {
    for (const d of report.duplicatePorts) {
      const names = d.pids.map((pid) => report.entries.find((e) => e.pid === pid)?.name ?? "?").join(" + ");
      warn(`:${d.port} (${d.addr}) served by ${d.pids.length} pids (${d.pids.join(", ")} — ${names})`);
    }
  }
  if (report.orphanPids.length === 0) ok("No orphaned runtime processes");
  else warn(`${report.orphanPids.length} orphaned runtime process(es): ${report.orphanPids.join(", ")}`);
  if (report.duplicateAgents.length === 0) ok("No duplicate agent runtimes");
  else for (const d of report.duplicateAgents) warn(`duplicate agent: pids ${d.pids.join(", ")} — ${d.key.slice(0, 90)}`);
  ok(`${report.sessionPids.length} session/ancestor process(es) protected (this agent cannot kill itself)`);

  if (snap.startup.length > 0) {
    const startup = classifyStartup(snap.startup);
    const counts = { UNNECESSARY: 0, REVIEW: 0, KEEP: 0 };
    for (const s of startup) counts[s.verdict]++;
    header(`Startup applications (${startup.length})`);
    console.log(
      `  ${c.red}unnecessary ${counts.UNNECESSARY}${c.reset} · ` +
        `${c.yellow}review ${counts.REVIEW}${c.reset} · ` +
        `${c.green}keep ${counts.KEEP}${c.reset}   ${c.dim}detail: litt nexus startup${c.reset}`,
    );
    for (const s of startup.filter((x) => x.verdict !== "KEEP")) {
      const tagText = s.verdict === "UNNECESSARY" ? `${c.red}UNNECESSARY${c.reset}` : `${c.yellow}REVIEW${c.reset}`;
      console.log(`  ${tagText} ${s.name.padEnd(34)} ${c.gray}${s.reason}${c.reset}`);
    }
    console.log(`  ${c.dim}NEXUS never edits startup entries — remove them in Task Manager > Startup.${c.reset}`);
  }

  console.log(
    `\n${c.dim}Act on demand only: litt nexus stop <pid> | litt nexus restart <pid> | litt nexus manage${c.reset}`,
  );
}

/** Fast liveness check — no PowerShell spawn per poll. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the pid exists but this user may not signal it.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function stopCommand(pids: number[], yes: boolean, force: boolean): Promise<number> {
  if (pids.length === 0) {
    console.error("Usage: litt nexus stop <pid...> [--yes] [--force]");
    return 1;
  }

  // Live re-probe: never act on a cached list, and never on a pid whose
  // identity may have changed since the report was printed.
  const loaded = await load(true);
  if (!loaded) {
    fail("System probe failed — nothing was stopped.");
    return 1;
  }
  const { report } = loaded;
  // Never authorize termination from a reused snapshot. load(true) already
  // forces a live probe; this is the explicit contract, not an assumption.
  if (loaded.cachedForMs > 0) {
    fail("refusing to act on a cached snapshot — nothing was stopped. Re-run with --refresh.");
    return 1;
  }

  const targets: NexusEntry[] = [];
  const trees = new Map<number, number[]>();
  for (const pid of pids) {
    const entry = report.entries.find((e) => e.pid === pid);
    if (!entry) {
      fail(`pid ${pid} is not running — nothing was stopped.`);
      return 1;
    }
    const gate = canStop(entry);
    if (!gate.allowed) {
      fail(`refusing pid ${pid} (${entry.name}): ${gate.why}`);
      return 1;
    }
    // A process tree may contain a protected child (an SSH session started
    // by a dev server, a backup helper). Protected is absolute.
    const descendants = descendantsOf(report.entries, pid);
    const guarded = blockingDescendants(report.entries, pid);
    if (guarded.length > 0) {
      fail(
        `refusing pid ${pid} (${entry.name}): its tree contains protected ` +
          `pid(s) ${guarded.map((g) => `${g.pid} ${g.name}`).join(", ")}`,
      );
      return 1;
    }
    trees.set(pid, descendants);
    targets.push(entry);
  }

  header("NEXUS — stop plan");
  for (const e of targets) {
    const kids = trees.get(e.pid) ?? [];
    console.log(
      `  ${tag(e.decision)} ${String(e.pid).padStart(6)}  ${e.name}  ${e.wsMb} MB` +
        `  ${cpuLabel(e.cpuPct)} cpu  up ${uptime(e.uptimeMin)}` +
        (kids.length ? `  tree ${e.tree.procs} procs · ${gb(e.tree.wsMb)}` : "") +
        `  — ${e.reason}`,
    );
    if (e.restart) console.log(`         ${c.gray}bring it back: ${e.restart.slice(0, 120)}${c.reset}`);
  }

  if (!yes) {
    const granted = await confirm(`Stop ${targets.length} process(es) gracefully?`);
    if (!granted) {
      info("Aborted — nothing was stopped. Re-run with --yes for non-interactive use.");
      return 1;
    }
  }

  let failures = 0;
  for (const e of targets) {
    const tree = trees.get(e.pid) ?? [];
    // Final identity check immediately before the kill. A pid can be reused
    // between the probe and this moment; name + creation time + parent prove
    // it is still the process that was classified.
    const live = await probeIdentity(e.pid);
    const identity = revalidateIdentity(e, live);
    if (!identity.ok) {
      fail(`refusing pid ${e.pid} (${e.name}): ${identity.why} — nothing was stopped for it.`);
      failures++;
      continue;
    }
    if (live?.cpuSec != null) {
      const delta = live.cpuSec - e.cpuSec;
      if (delta >= 2) {
        warn(`pid ${e.pid} (${e.name}) used ${delta.toFixed(1)}s CPU after the report — it is actively working.`);
      }
    }
    // /T stops the whole tree: killing a dev server's parent alone leaves
    // its workers behind as the next generation of orphans.
    const r = await execAsync(`taskkill /PID ${e.pid} /T`, { timeout: 15_000 });
    const pending = [e.pid, ...tree];
    for (let i = 0; i < 12; i++) {
      if (pending.every((pid) => !alive(pid))) break;
      await new Promise((res) => setTimeout(res, 250));
    }
    const survivors = pending.filter((pid) => alive(pid));
    if (survivors.length === 0) {
      ok(`stopped ${e.pid} (${e.name})${tree.length ? ` and ${tree.length} child process(es)` : ""}`);
      if (e.restart) {
        rememberStopped({
          pid: e.pid,
          name: e.name,
          command: e.restart,
          // Windows does not expose a running process's cwd. Do not pretend:
          // an empty value makes restart say it is assuming the invocation dir.
          cwd: "",
          stoppedAt: Date.now(),
        });
      }
      continue;
    }
    if (force) {
      const f = await execAsync(`taskkill /PID ${e.pid} /T /F`, { timeout: 15_000 });
      await new Promise((res) => setTimeout(res, 500));
      const left = pending.filter((pid) => alive(pid));
      if (left.length > 0) {
        fail(`pid(s) ${left.join(", ")} survived taskkill /F — ${f.combined.slice(0, 120)}`);
        failures++;
      } else {
        warn(`force-killed ${e.pid} (${e.name}) — graceful close was refused`);
        if (e.restart) {
          rememberStopped({
            pid: e.pid,
            name: e.name,
            command: e.restart,
            cwd: "",
            stoppedAt: Date.now(),
          });
        }
      }
    } else {
      warn(
        `pid(s) ${survivors.join(", ")} ignored the graceful close — add --force to hard-kill the tree ` +
          `(taskkill said: ${r.combined.slice(0, 80) || "no output"})`,
      );
      failures++;
    }
  }

  invalidateCache("nexus");
  invalidateCache("windows");
  return failures === 0 ? 0 : 1;
}

async function restartCommand(
  pids: number[],
  yes: boolean,
  opts: { cwd?: string | null; env?: Record<string, string> } = {},
): Promise<number> {
  if (pids.length === 0) {
    console.error("Usage: litt nexus restart <pid...> [--yes] [--cwd <dir>] [--env KEY=VALUE ...]");
    return 1;
  }
  const loaded = await load(true);
  if (!loaded) {
    fail("System probe failed — nothing was restarted.");
    return 1;
  }
  const { report } = loaded;

  interface RestartPlan {
    pid: number;
    name: string;
    command: string;
    cwd: string;
    /** False when the cwd was assumed because Windows cannot expose it. */
    cwdKnown: boolean;
    /** Only flags passed to this invocation — never a dump of the environment. */
    env: Record<string, string>;
    /** Still running: stop it first so restart never creates a duplicate. */
    running: boolean;
  }
  const plans: RestartPlan[] = [];
  for (const pid of pids) {
    const entry = report.entries.find((e) => e.pid === pid);
    if (entry) {
      const gate = canStop(entry);
      if (!gate.allowed) {
        fail(`refusing pid ${pid} (${entry.name}): ${gate.why}`);
        return 1;
      }
      if (!entry.restart) {
        fail(`pid ${pid} (${entry.name}) has no recorded command line — cannot restart it.`);
        return 1;
      }
      plans.push({
        pid,
        name: entry.name,
        command: entry.restart,
        // `--cwd` is a CLI-wide flag: index.ts promotes it to LITT_CWD and
        // strips it before the command sees argv.
        cwd: opts.cwd ?? process.env.LITT_CWD ?? process.cwd(),
        cwdKnown: !!(opts.cwd || process.env.LITT_CWD),
        env: opts.env ?? {},
        running: true,
      });
      continue;
    }
    // Not running: a stop recorded its command line so it can come back.
    const stopped = findStopped(pid);
    if (!stopped) {
      fail(`pid ${pid} is not running and has no recorded restart command — see 'litt nexus'.`);
      return 1;
    }
    plans.push({
      pid,
      name: stopped.name,
      command: stopped.command,
      cwd: opts.cwd ?? process.env.LITT_CWD ?? (stopped.cwd || process.cwd()),
      cwdKnown: !!(opts.cwd || process.env.LITT_CWD || stopped.cwd),
      env: opts.env ?? {},
      running: false,
    });
  }

  header("NEXUS — restart plan");
  for (const p of plans) {
    console.log(
      `  ${String(p.pid).padStart(6)}  ${p.name}  →  ${maskSecrets(p.command).slice(0, 140)}` +
        (p.running ? `  ${c.gray}(running: it is stopped first)${c.reset}` : ""),
    );
    console.log(
      `         ${c.gray}working directory: ${p.cwd}${p.cwdKnown ? "" : " (assumed — pass --cwd to pin it)"}${c.reset}`,
    );
    const envKeys = Object.keys(p.env);
    if (envKeys.length > 0) {
      console.log(`         ${c.gray}env: ${envKeys.join(", ")} (values hidden)${c.reset}`);
    }
  }

  if (!yes) {
    const granted = await confirm(`Restart ${plans.length} process(es)?`);
    if (!granted) {
      info("Aborted — nothing was restarted.");
      return 1;
    }
  }

  let failures = 0;
  for (const p of plans) {
    try {
      if (p.running) {
        const entry = report.entries.find((e) => e.pid === p.pid);
        const live = await probeIdentity(p.pid);
        const identity = entry ? revalidateIdentity(entry, live) : { ok: false, why: "process disappeared" };
        if (!identity.ok) {
          fail(`refusing to restart pid ${p.pid}: ${identity.why}`);
          failures++;
          continue;
        }
        const tree = descendantsOf(report.entries, p.pid);
        const guarded = blockingDescendants(report.entries, p.pid);
        if (guarded.length > 0) {
          fail(
            `refusing to restart pid ${p.pid}: its tree contains protected ` +
              `pid(s) ${guarded.map((g) => `${g.pid} ${g.name}`).join(", ")}`,
          );
          failures++;
          continue;
        }
        await execAsync(`taskkill /PID ${p.pid} /T`, { timeout: 15_000 });
        const pending = [p.pid, ...tree];
        for (let i = 0; i < 12; i++) {
          if (pending.every((pid) => !alive(pid))) break;
          await new Promise((res) => setTimeout(res, 250));
        }
        if (pending.some((pid) => alive(pid))) {
          fail(`pid ${p.pid} (${p.name}) did not stop — not starting a second copy.`);
          failures++;
          continue;
        }
      }
      if (p.command === "ollama serve") {
        const child = spawn("ollama", ["serve"], { detached: true, stdio: "ignore", windowsHide: true });
        child.unref();
      } else {
        // Direct spawn only. A detached shell has no console, so its console
        // child (node.exe) gets a NEW visible window on Windows.
        const plan = planRestartSpawn(p.command);
        const child = spawn(plan.file, plan.args, {
          shell: false,
          detached: plan.detached,
          stdio: "ignore",
          cwd: p.cwd || undefined,
          env: { ...process.env, ...p.env },
          windowsHide: true,
          windowsVerbatimArguments: plan.windowsVerbatimArguments,
        });
        child.unref();
      }
      forgetStopped(p.pid);
      ok(`restart issued for ${p.name} (${p.command.slice(0, 80)})`);
    } catch (err) {
      fail(`restart failed for ${p.name}: ${err instanceof Error ? err.message : String(err)}`);
      failures++;
    }
  }

  invalidateCache();
  return failures === 0 ? 0 : 1;
}

/**
 * Interactive control loop. In-process only — it adds no worker, daemon or
 * timer after the command exits. Actions are the same guarded stop/restart
 * functions the subcommands use, so every protection applies here too.
 */
async function manageCommand(refresh: boolean): Promise<number> {
  if (!process.stdin.isTTY) {
    fail("litt nexus manage needs an interactive terminal. Use 'litt nexus stop <pid> --yes' instead.");
    return 1;
  }
  let loaded = await load(refresh);
  if (!loaded) {
    fail("System probe failed — NEXUS could not read the process table (Windows only).");
    return 1;
  }
  renderReport(loaded.snap, loaded.report, loaded.cachedForMs);

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      if (!loaded) break;
      const view = loaded;
      const actionable = sortForDisplay(view.report.entries).filter((e) => e.decision !== "KEEP");
      const keepCount = view.report.totals.byDecision.KEEP;
      console.log("");
      header("Actions");
      if (actionable.length === 0) {
        info("Nothing actionable. Every running process is protected or in use.");
        break;
      }
      actionable.slice(0, 12).forEach((e, i) => {
        console.log(
          `  [${String(i + 1).padStart(2)}] ${tag(e.decision)} pid ${String(e.pid).padStart(6)}  ${e.name.padEnd(16)}` +
            ` ${String(e.wsMb).padStart(6)} MB  ${cpuLabel(e.cpuPct)} cpu  ${uptime(e.uptimeMin)}`,
        );
        console.log(`       ${c.gray}${e.reason}${c.reset}`);
      });
      console.log(
        `  ${c.gray}KEEP: ${keepCount} protected/in-use process(es) — never offered as stop targets${c.reset}`,
      );
      const answer = (
        await rl.question("  [#] stop · [#]r restart · l reload · k keep list · q quit: ")
      )
        .trim()
        .toLowerCase();

      if (!answer || answer === "q") break;
      if (answer === "l") {
        const next = await load(true);
        if (!next) {
          fail("Probe failed — keeping the previous view.");
          continue;
        }
        loaded = next;
        renderReport(next.snap, next.report, next.cachedForMs);
        continue;
      }
      if (answer === "k") {
        const kept = sortForDisplay(view.report.entries).filter((e) => e.decision === "KEEP").slice(0, 12);
        for (const e of kept) {
          console.log(`  ${tag(e.decision)} pid ${String(e.pid).padStart(6)}  ${e.name.padEnd(20)} ${e.reason}`);
        }
        continue;
      }

      const match = /^(\d+)(r?)$/.exec(answer);
      const picked = match ? actionable[Number(match[1]) - 1] : undefined;
      if (!match || !picked) {
        warn("Not a valid selection.");
        continue;
      }

      if (match[2] === "r") {
        const granted = await confirm(
          `Restart ${picked.name} (pid ${picked.pid})? A running process is stopped first, then started again.`,
        );
        if (!granted) {
          info("Aborted — nothing changed.");
          continue;
        }
        await restartCommand([picked.pid], true, {});
      } else {
        const gate = canStop(picked);
        if (!gate.allowed) {
          fail(`cannot stop pid ${picked.pid}: ${gate.why}`);
          continue;
        }
        const granted = await confirm(
          `Stop ${picked.name} (pid ${picked.pid}) and its ${picked.tree.procs} process tree?`,
        );
        if (!granted) {
          info("Aborted — nothing changed.");
          continue;
        }
        const code = await stopCommand([picked.pid], true, false);
        if (code !== 0) {
          info(`If it refused the graceful close: litt nexus stop ${picked.pid} --force`);
        }
      }

      const next = await load(true);
      if (!next) {
        fail("Probe failed after the action — run 'litt nexus' again.");
        return 1;
      }
      loaded = next;
      renderReport(next.snap, next.report, next.cachedForMs);
    }
  } finally {
    rl.close();
  }
  return 0;
}

/** Startup applications, classified. Never edits them. */
async function startupCommand(refresh: boolean): Promise<number> {
  const loaded = await load(refresh);
  if (!loaded) {
    fail("System probe failed — NEXUS could not read the startup list (Windows only).");
    return 1;
  }
  const rows = classifyStartup(loaded.snap.startup);
  const rank = { UNNECESSARY: 0, REVIEW: 1, KEEP: 2 } as const;
  rows.sort((a, b) => rank[a.verdict] - rank[b.verdict] || a.name.localeCompare(b.name));

  header(`Startup applications (${rows.length})`);
  for (const s of rows) {
    const verdict =
      s.verdict === "UNNECESSARY"
        ? `${c.red}UNNECESSARY${c.reset}`
        : s.verdict === "REVIEW"
          ? `${c.yellow}REVIEW     ${c.reset}`
          : `${c.green}KEEP       ${c.reset}`;
    console.log(`  ${verdict} ${s.name.padEnd(36)} ${c.gray}${s.reason}${c.reset}`);
    console.log(`              ${c.dim}${s.location} · ${s.command.slice(0, 110)}${c.reset}`);
  }
  console.log(
    `\n  ${c.dim}NEXUS only reports. Remove an entry in Task Manager > Startup (or Settings > Apps > Startup); ` +
      `it is reversible there and takes effect at the next logon.${c.reset}`,
  );
  return 0;
}

export async function nexusCommand(args: string[]): Promise<number> {
  const json = args.includes("--json");
  const refresh = args.includes("--refresh");
  const yes = args.includes("--yes") || args.includes("-y");
  const force = args.includes("--force");
  const sub = args[0];

  if (sub === "stop") {
    const pids = args.slice(1).filter((a) => /^\d+$/.test(a)).map(Number);
    return stopCommand(pids, yes, force);
  }
  if (sub === "restart") {
    const pids = args.slice(1).filter((a) => /^\d+$/.test(a)).map(Number);
    return restartCommand(pids, yes, { cwd: flagValue(args, "cwd"), env: envFlags(args) });
  }
  if (sub === "startup") return startupCommand(refresh);
  if (sub === "manage" || args.includes("--interactive") || args.includes("-i")) {
    return manageCommand(refresh);
  }

  const loaded = await load(refresh);
  if (!loaded) {
    fail("System probe failed — NEXUS could not read the process table (Windows only).");
    return 1;
  }

  if (json) {
    process.stdout.write(
      JSON.stringify(
        {
          snapshot: loaded.snap,
          report: loaded.report,
          startup: classifyStartup(loaded.snap.startup),
          cachedForMs: loaded.cachedForMs,
        },
        null,
        2,
      ) + "\n",
    );
    return 0;
  }

  renderReport(loaded.snap, loaded.report, loaded.cachedForMs);
  return 0;
}
