/**
 * NEXUS resource manager — pure classification engine.
 *
 * The command layer only renders and executes; every decision about what a
 * process is, whether it may be stopped, and why, lives here so it is
 * unit-testable without touching a real machine.
 *
 * Three decisions:
 *   KEEP      — protected, unknown, or actively needed. Never stopped.
 *   STOP      — confirmed nonessential and inactive: orphaned runtime or a
 *               duplicate listener whose port is already served.
 *   ON-DEMAND — legitimately heavy but restorable (dev server, model
 *               runtime, indexer, tunnel). Stopping is allowed after
 *               confirmation because it can be started again on demand.
 *
 * Protection is absolute: a protected process is never offered as a stop
 * target even if it looks duplicated or idle. The protected set covers
 * system-critical processes, security, SSH, Tailscale/networking, backup
 * supervisors, and this agent's own session/ancestry.
 */

export type NexusDecision = "KEEP" | "STOP" | "ON-DEMAND";

export type NexusRole =
  | "system-critical"
  | "security"
  | "network"
  | "backup"
  | "session"
  | "shell"
  | "dev-server"
  | "model-runtime"
  | "indexer"
  | "browser"
  | "agent"
  | "runtime-other"
  | "unknown";

export interface NexusProc {
  pid: number;
  ppid: number;
  name: string;
  wsMb: number;
  cpuSec: number;
  cmd: string | null;
  /** ISO start time when the OS exposes it. */
  startedAt?: string | null;
  /** Live CPU at sample time (% of one core), when the probe measured it. */
  cpuPct?: number | null;
}

export interface NexusListener {
  port: number;
  addr: string;
  pid: number;
}

export interface NexusEntry {
  pid: number;
  ppid: number;
  name: string;
  wsMb: number;
  cpuSec: number;
  cmd: string | null;
  startedAt?: string | null;
  role: NexusRole;
  decision: NexusDecision;
  /** Why this decision was made — shown verbatim to the operator. */
  reason: string;
  /** Plain-language description of what the process does. */
  description: string;
  /** A protected process is never a stop target. */
  protected: boolean;
  /** Listening ports owned by this pid. */
  ports: number[];
  childCount: number;
  /** Live CPU at sample time (% of one core), when measured. */
  cpuPct: number | null;
  /** How long the process has been running, in minutes. */
  uptimeMin: number | null;
  /** Totals for this process and every descendant (whole service tree). */
  tree: { procs: number; wsMb: number; cpuSec: number };
  /** Command that would bring it back, when known. */
  restart: string | null;
}

export interface NexusReport {
  entries: NexusEntry[];
  totals: {
    processes: number;
    byDecision: Record<NexusDecision, number>;
    wsMbByDecision: Record<NexusDecision, number>;
  };
  /**
   * Duplicate listeners: one port+address served by more than one pid.
   * A different address on the same port is NOT a duplicate — Tailscale
   * Serve listening on 100.x:11434 alongside Ollama on 127.0.0.1:11434
   * is a legitimate proxy, and flagging it produced a false stop target.
   */
  duplicatePorts: { port: number; addr: string; pids: number[] }[];
  /** Runtime processes whose parent is gone. */
  orphanPids: number[];
  /** Processes protected because they are this session or its ancestry. */
  sessionPids: number[];
  /** Same agent/runtime launched more than once with an identical command. */
  duplicateAgents: { key: string; pids: number[] }[];
}

/**
 * Active agent runtimes. Every process in an agent's tree is part of an
 * in-flight run: the agent itself, the shells it spawns, and the dev servers
 * it starts. Killing any of them can corrupt or abort the work, so the whole
 * tree is protected for as long as the root is alive.
 */
export const AGENT_ROOT_NAMES = new Set([
  "freebuff", "codex", "codex-windows-sandbox-service", "claude", "pushary",
]);

/**
 * Terminal hosts that own a human session. Their trees are protected so a
 * resource sweep can never tear down the terminal a person is typing in.
 *
 * `conhost` is deliberately NOT a tree root: on Windows every console app has
 * one, so treating it as a root would protect the entire machine and make
 * ON-DEMAND classification meaningless. It stays protected as a process.
 */
export const TERMINAL_ROOT_NAMES = new Set(["windowsterminal", "openconsole"]);

/** System-critical, security, network, backup: never stop, ever. */
export const PROTECTED_NAMES = new Set([
  // Kernel / session infrastructure
  "system", "registry", "idle", "smss", "csrss", "wininit", "winlogon",
  "services", "lsass", "svchost", "dwm", "explorer", "fontdrvhost",
  "sihost", "taskhostw", "audiodg", "conhost", "runtimebroker",
  "shellexperiencehost", "startmenuexperiencehost", "searchhost",
  // Security / antivirus / firewall
  "msmpeng", "nissrv", "mpdefendercoreservice", "securityhealthservice",
  "securityhealthsystray", "windefend", "sense", "fshoster", "fsnethoster",
  "endpointprotection", "webthreatdefusersvc", "wscsvc",
  // Networking / remote access / SSH
  "sshd", "ssh-agent", "tailscaled", "tailscale-ipn", "cloudflared",
  "rustdesk", "wiresock", "openvpn", "wireguard",
  // Backup supervisors (interrupting these loses recovery points)
  "litt-backup", "litt-backup-sched", "backupsupervisor", "vssvc",
  // This agent's runtime
  "freebuff",
]);

/** Command-line fragments that mark a process as protected regardless of name. */
export const PROTECTED_CMD_RE =
  /(sshd|tailscaled|tailscale-ipn|cloudflared|litt-backup|backup-?sched|backup-?supervisor|MsMpEng|fsnetHoster|vssadmin|freebuff)/i;

/** Names considered "runtime" for orphan detection. */
export const RUNTIME_NAME_RE = /^(node|bun|deno|tsx|next|ollama|llama|python|pythonw|java|dotnet)(\.exe)?$/i;

/** Standard ports that mean "a dev/app server is listening". */
export const DEV_PORTS = new Set([3000, 3001, 3002, 3003, 3100, 3101, 4000, 4001, 4173, 5000, 5173, 8000, 8001, 8080, 8081, 8888]);

export const ROLE_DESCRIPTIONS: Record<NexusRole, string> = {
  "system-critical": "Windows kernel/session infrastructure — stopping it destabilizes the machine.",
  security: "Security/antivirus/firewall component — stopping it weakens protection.",
  network: "Networking, tunnel, SSH or remote-access service — stopping it cuts access.",
  backup: "Backup supervisor — stopping it can interrupt or lose recovery points.",
  session: "This agent session or one of its ancestors — stopping it kills the run in progress.",
  shell: "Interactive shell/terminal host — closing it discards terminal state.",
  "dev-server": "Application/dev server holding a listening port.",
  "model-runtime": "Local model runtime (Ollama) — holds RAM/VRAM while models are loaded.",
  indexer: "Search/indexing service — burns CPU while building its index.",
  browser: "Browser renderer/GPU process — user-facing, restorable by reopening.",
  agent: "Coding-agent or automation worker process.",
  "runtime-other": "Node/runtime process with no server port and no live parent.",
  unknown: "No recognized signature — left alone.",
};

function lc(s: string): string {
  return s.toLowerCase();
}

/** Describe what a process does, in operator language. */
export function describeRole(name: string, cmd: string | null, ports: number[]): NexusRole {
  const n = lc(name).replace(/\.exe$/, "");
  const c = cmd ?? "";

  if (PROTECTED_NAMES.has(n)) {
    if (["sshd", "ssh-agent", "tailscaled", "tailscale-ipn", "cloudflared", "rustdesk"].includes(n)) return "network";
    if (["msmpeng", "nissrv", "securityhealthservice", "securityhealthsystray", "fshoster", "fsnethoster", "endpointprotection", "webthreatdefusersvc", "wscvsvc", "wscsvc"].includes(n)) return "security";
    if (["litt-backup", "litt-backup-sched", "backupsupervisor", "vssvc"].includes(n)) return "backup";
    if (n === "freebuff") return "session";
    return "system-critical";
  }

  // Ollama's daemon plus its model runners (`ollama_llama_server`,
  // `llama-server`, `llama-cli`). The runners hold the real RAM/VRAM while a
  // model is loaded, and they are children of the daemon, so the daemon's
  // tree totals are the honest cost of the local model lane.
  if (/ollama|llama/i.test(n)) return "model-runtime";
  if (/^everything$/i.test(n)) return "indexer";
  if (/^(chrome|msedge|firefox|brave|opera)$/i.test(n)) return "browser";
  if (/(dev-network|next|vite|webpack|jest-worker|server\.ts|terminal-server)/i.test(c) || ports.some((p) => DEV_PORTS.has(p))) {
    return "dev-server";
  }
  if (/freebuff|codex|devin|agent/i.test(c) && !/agentcore|agent-core/i.test(c)) return "agent";
  if (/^(cmd|pwsh|powershell|bash|wsl|windowsterminal|openconsole)$/i.test(n)) return "shell";
  if (RUNTIME_NAME_RE.test(name)) return "runtime-other";
  return "unknown";
}

/**
 * Build the full report.
 *
 * @param procs     live process list (full machine, or at least the tree)
 * @param listeners listening TCP sockets
 * @param selfPid   process.pid — this CLI invocation
 */
export function classifyProcesses(
  procs: NexusProc[],
  listeners: NexusListener[],
  selfPid: number,
): NexusReport {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const portsByPid = new Map<number, number[]>();
  for (const l of listeners) {
    if (!l.pid) continue;
    const list = portsByPid.get(l.pid) ?? [];
    if (!list.includes(l.port)) list.push(l.port);
    portsByPid.set(l.pid, list);
  }

  // Ancestry of this invocation: pid → parent → … Protected because
  // stopping any of them tears down the session that is doing the stopping.
  const sessionPids: number[] = [];
  {
    let cur: NexusProc | undefined = byPid.get(selfPid);
    const guard = new Set<number>();
    while (cur && !guard.has(cur.pid)) {
      guard.add(cur.pid);
      sessionPids.push(cur.pid);
      cur = byPid.get(cur.ppid);
    }
  }
  const sessionSet = new Set(sessionPids);

  // Active agent and terminal-host trees. Computed from the live table: a
  // root only protects its tree while the root itself is alive.
  const treeGuard = new Map<number, { root: number; kind: "agent" | "terminal" }>();
  for (const root of procs) {
    const n = lc(root.name).replace(/\.exe$/, "");
    const kind = AGENT_ROOT_NAMES.has(n) ? "agent" : TERMINAL_ROOT_NAMES.has(n) ? "terminal" : null;
    if (!kind) continue;
    // Register the tree even when the root is this session's own ancestor.
    // Skipping it protected the CLI but left every sibling shell in the same
    // terminal unprotected — the exact thing a terminal tree guard is for.
    treeGuard.set(root.pid, { root: root.pid, kind });
    for (const pid of descendantsOf(procs, root.pid)) treeGuard.set(pid, { root: root.pid, kind });
  }

  // Duplicate listeners: same port AND conflicting addresses. A wildcard
  // bind (0.0.0.0 / ::) conflicts with any specific address on that port;
  // two different specific addresses do not conflict.
  const isWildcard = (addr: string) => addr === "0.0.0.0" || addr === "::" || addr === "[::]" || addr === "*";
  const portOwners = new Map<number, NexusListener[]>();
  for (const l of listeners) {
    if (!l.pid) continue;
    const list = portOwners.get(l.port) ?? [];
    list.push(l);
    portOwners.set(l.port, list);
  }
  const duplicatePorts: { port: number; addr: string; pids: number[] }[] = [];
  for (const [port, rows] of portOwners) {
    const pids = [...new Set(rows.map((r) => r.pid))];
    if (pids.length < 2) continue;
    const addrs = [...new Set(rows.map((r) => r.addr))];
    const conflicting = addrs.length === 1 || addrs.some(isWildcard);
    if (!conflicting) continue;
    duplicatePorts.push({
      port,
      addr: isWildcard(addrs[0]!) ? "*" : addrs[0]!,
      pids: pids.sort((a, b) => a - b),
    });
  }
  duplicatePorts.sort((a, b) => a.port - b.port);

  const childCounts = new Map<number, number>();
  for (const p of procs) {
    if (!byPid.has(p.ppid)) continue;
    childCounts.set(p.ppid, (childCounts.get(p.ppid) ?? 0) + 1);
  }

  // Whole-tree membership, computed once so a 250-process table is cheap.
  const treePids = new Map<number, number[]>();
  for (const p of procs) treePids.set(p.pid, descendantsOf(procs, p.pid));

  const nowMs = Date.now();
  const uptimeOf = (p: NexusProc): number | null => {
    if (!p.startedAt) return null;
    const t = Date.parse(p.startedAt);
    if (!Number.isFinite(t) || t > nowMs) return null;
    return Math.round((nowMs - t) / 60_000);
  };

  const entries: NexusEntry[] = [];
  const duplicateStop = new Set<number>();

  for (const dup of duplicatePorts) {
    // Keep the oldest (lowest pid is a stable proxy for the incumbent —
    // both are alive and serving, so the newer one is the leftover).
    for (const pid of dup.pids.slice(1)) duplicateStop.add(pid);
  }

  for (const p of procs) {
    const ports = portsByPid.get(p.pid) ?? [];
    const role = describeRole(p.name, p.cmd, ports);
    const nameKey = lc(p.name).replace(/\.exe$/, "");
    const guard = treeGuard.get(p.pid);
    const protectedByRule =
      PROTECTED_NAMES.has(nameKey) ||
      PROTECTED_CMD_RE.test(p.cmd ?? "") ||
      sessionSet.has(p.pid) ||
      !!guard;

    let decision: NexusDecision = "KEEP";
    let reason = "";

    if (protectedByRule) {
      decision = "KEEP";
      if (sessionSet.has(p.pid)) {
        reason = p.pid === selfPid
          ? "this NEXUS invocation"
          : "ancestor of this session (protects the active run)";
      } else if (guard) {
        const rootName = byPid.get(guard.root)?.name ?? "?";
        reason =
          guard.kind === "agent"
            ? `active agent session tree (root ${guard.root} ${rootName})`
            : `active terminal session tree (root ${guard.root} ${rootName})`;
      } else if (role === "network") {
        reason = "SSH / networking / tunnel — protected (access would be cut)";
      } else if (role === "security") {
        reason = "security component — protected";
      } else if (role === "backup") {
        reason = "backup supervisor — protected (recovery points)";
      } else {
        reason = "system-critical — protected";
      }
    } else if (duplicateStop.has(p.pid)) {
      decision = "STOP";
      const dup = duplicatePorts.find((d) => d.pids.includes(p.pid) && d.pids[0] !== p.pid);
      reason = `duplicate listener${dup ? ` on :${dup.port}` : ""} — the port is already served by another pid`;
    } else if (
      RUNTIME_NAME_RE.test(p.name) &&
      p.ppid > 0 &&
      !byPid.has(p.ppid) &&
      ports.length === 0
    ) {
      decision = "STOP";
      reason = `orphaned — parent pid ${p.ppid} no longer exists and it holds no port`;
    } else if (role === "dev-server" || role === "model-runtime" || role === "indexer") {
      decision = "ON-DEMAND";
      reason =
        role === "model-runtime"
          ? "local model runtime — free its RAM/VRAM; reloads on the next request"
          : role === "indexer"
            ? "indexing service — high sustained CPU; can be paused and resumed"
            : "dev/app server — can be stopped and started again when needed";
    } else if (role === "browser") {
      // A renderer is not a stop target: killing one crashes the user's tab.
      decision = "KEEP";
      reason = "browser renderer — user-facing; close the tab instead of killing it";
    } else if (role === "agent") {
      decision = "KEEP";
      reason = "agent worker — may own an active run";
    } else if (role === "shell") {
      decision = "KEEP";
      reason = "terminal/shell host";
    } else {
      decision = "KEEP";
      reason = "no safe-stop signal — left alone";
    }

    const treeMembers = treePids.get(p.pid) ?? [];
    let treeWsMb = p.wsMb;
    let treeCpuSec = p.cpuSec;
    for (const pid of treeMembers) {
      const child = byPid.get(pid);
      if (!child) continue;
      treeWsMb += child.wsMb;
      treeCpuSec += child.cpuSec;
    }

    entries.push({
      pid: p.pid,
      ppid: p.ppid,
      name: p.name,
      wsMb: p.wsMb,
      cpuSec: p.cpuSec,
      cmd: p.cmd,
      startedAt: p.startedAt ?? null,
      role,
      decision,
      reason,
      description: ROLE_DESCRIPTIONS[role],
      protected: protectedByRule,
      ports,
      childCount: childCounts.get(p.pid) ?? 0,
      cpuPct: typeof p.cpuPct === "number" ? p.cpuPct : null,
      uptimeMin: uptimeOf(p),
      tree: { procs: treeMembers.length + 1, wsMb: treeWsMb, cpuSec: treeCpuSec },
      restart: decision === "KEEP" ? null : restartCommandFor(p, role),
    });
  }

  const byDecision: Record<NexusDecision, number> = { KEEP: 0, STOP: 0, "ON-DEMAND": 0 };
  const wsMbByDecision: Record<NexusDecision, number> = { KEEP: 0, STOP: 0, "ON-DEMAND": 0 };
  for (const e of entries) {
    byDecision[e.decision]++;
    wsMbByDecision[e.decision] += e.wsMb;
  }

  const orphanPids = entries.filter((e) => e.decision === "STOP" && e.reason.startsWith("orphaned")).map((e) => e.pid);

  // Duplicate agents: the same agent/runtime command running more than once.
  // Secured by the command line, because two `node` processes are normal but
  // two identical `freebuff`/`ollama serve` command lines are not.
  const agentGroups = new Map<string, number[]>();
  for (const e of entries) {
    if (!(e.role === "agent" || e.role === "session" || e.role === "model-runtime")) continue;
    if (!e.cmd) continue;
    const key = `${lc(e.name)} ${e.cmd}`;
    agentGroups.set(key, [...(agentGroups.get(key) ?? []), e.pid]);
  }
  const duplicateAgents = [...agentGroups.entries()]
    .filter(([, pids]) => pids.length > 1)
    .map(([key, pids]) => ({ key, pids: pids.slice().sort((a, b) => a - b) }));

  return {
    entries,
    totals: { processes: entries.length, byDecision, wsMbByDecision },
    duplicatePorts,
    orphanPids,
    sessionPids,
    duplicateAgents,
  };
}

/** Best-known way to bring a process back. Null when not safely restartable. */
export function restartCommandFor(p: NexusProc, role: NexusRole): string | null {
  if (role === "model-runtime") return "ollama serve";
  if (role === "indexer") return "start \"\" \"C:\\Program Files\\Everything\\Everything.exe\" -startup";
  if (!p.cmd) return null;
  // A dev server's command line is the safest restart instruction we have;
  // cwd is not exposed by Win32_Process, so the caller prints it rather
  // than silently starting in the wrong directory.
  if (role === "dev-server") return p.cmd;
  return p.cmd;
}

/**
 * Whether the operator may stop this entry.
 *
 * Protected entries are never stoppable. KEEP entries are not offered.
 * ON-DEMAND and STOP are allowed — the command layer still asks.
 */
export function canStop(entry: NexusEntry): { allowed: boolean; why: string } {
  if (entry.protected) return { allowed: false, why: `protected: ${entry.reason}` };
  if (entry.decision === "KEEP") return { allowed: false, why: `not a stop candidate: ${entry.reason}` };
  return { allowed: true, why: entry.reason };
}

/**
 * Ensure this invocation is present in the process table before
 * classification.
 *
 * A cached snapshot was sampled by an earlier process, so the current pid is
 * absent from it. Ancestry protection walks pid → ppid from `selfPid`; with
 * no entry for self the walk stops immediately and the report would claim
 * "0 protected" while the terminal that owns the session looks unprotected.
 */
export function ensureSelf(procs: NexusProc[], self: NexusProc): NexusProc[] {
  if (procs.some((p) => p.pid === self.pid)) return procs;
  return [...procs, self];
}

/**
 * Every descendant of `pid` in the supplied process table.
 *
 * Stopping a dev server by pid alone leaves its worker processes running —
 * exactly the orphan class NEXUS exists to prevent. The command layer uses
 * this to stop the whole tree and to prove it is gone afterwards.
 */
export function descendantsOf(
  entries: Pick<NexusEntry, "pid" | "ppid">[],
  pid: number,
): number[] {
  const children = new Map<number, number[]>();
  for (const e of entries) {
    const list = children.get(e.ppid) ?? [];
    list.push(e.pid);
    children.set(e.ppid, list);
  }
  const out: number[] = [];
  const seen = new Set<number>([pid]);
  const stack = [pid];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const child of children.get(cur) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      out.push(child);
      stack.push(child);
    }
  }
  return out;
}

/**
 * Protected descendants that must block a tree stop.
 *
 * `conhost.exe` is special: Windows creates one per console, so it appears in
 * almost every console process tree. It is protected as a process (NEXUS will
 * never target it directly), but it must not veto stopping the app that owns
 * the console — otherwise no console app tree could ever be stopped. A real
 * terminal host (WindowsTerminal/OpenConsole) or an agent root still blocks.
 */
export function blockingDescendants(
  entries: NexusEntry[],
  pid: number,
): NexusEntry[] {
  return descendantsOf(entries, pid)
    .map((d) => entries.find((e) => e.pid === d))
    .filter((e): e is NexusEntry => !!e && e.protected)
    .filter((e) => lc(e.name).replace(/\.exe$/, "") !== "conhost");
}

/** Sort order for display: stoppable first, then by memory desc. */
export function sortForDisplay(entries: NexusEntry[]): NexusEntry[] {
  const rank: Record<NexusDecision, number> = { STOP: 0, "ON-DEMAND": 1, KEEP: 2 };
  return entries.slice().sort((a, b) => {
    if (rank[a.decision] !== rank[b.decision]) return rank[a.decision] - rank[b.decision];
    return b.wsMb - a.wsMb;
  });
}

// ─── Identity revalidation ──────────────────────────────────────────

export interface LiveIdentity {
  pid: number;
  name: string;
  /** ISO start time as the OS reports it now. */
  startedAt: string | null;
  ppid: number;
}

/**
 * Prove that the pid about to be stopped is still the process NEXUS
 * classified.
 *
 * Windows reuses pids aggressively. Comparing the name catches most reuse;
 * the creation timestamp catches reuse by another process with the same name
 * (two `node.exe` instances), which is exactly the dangerous case. A parent
 * change is also reported: it means the process was re-parented since the
 * sample, so its tree totals can no longer be trusted.
 */
export function revalidateIdentity(
  entry: Pick<NexusEntry, "pid" | "name" | "startedAt" | "ppid">,
  live: LiveIdentity | null,
  toleranceMs = 2_000,
): { ok: boolean; why: string } {
  if (!live) return { ok: false, why: `pid ${entry.pid} is no longer running` };
  if (live.pid !== entry.pid) return { ok: false, why: `identity mismatch: pid ${live.pid} != ${entry.pid}` };
  if (lc(live.name) !== lc(entry.name)) {
    return { ok: false, why: `pid ${entry.pid} now belongs to ${live.name}, not ${entry.name}` };
  }
  if (entry.startedAt && live.startedAt) {
    const before = Date.parse(entry.startedAt);
    const now = Date.parse(live.startedAt);
    if (Number.isFinite(before) && Number.isFinite(now) && Math.abs(now - before) > toleranceMs) {
      return {
        ok: false,
        why: `pid ${entry.pid} was reused: start time changed from ${entry.startedAt} to ${live.startedAt}`,
      };
    }
  }
  if (entry.ppid > 0 && live.ppid > 0 && entry.ppid !== live.ppid) {
    return { ok: false, why: `pid ${entry.pid} was re-parented (${entry.ppid} → ${live.ppid})` };
  }
  return { ok: true, why: "identity confirmed (pid, name, start time, parent)" };
}

/**
 * Mask secret-looking values before a command line is displayed.
 *
 * The probe already redacts `KEY=value` pairs and truncates, but a restart
 * command can also carry a token in a URL or an Authorization header. Display
 * masking is a second line of defence — the stored command must stay intact so
 * the restart still works.
 */
export function maskSecrets(text: string): string {
  return text
    .replace(
      /\b([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASS|AUTH|CREDENTIAL)[A-Za-z0-9_]*=)([^\s"']+)/gi,
      "$1[R]",
    )
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[R]")
    .replace(/([?&](?:access_token|token|key|api_key|apikey|secret)=)[^&\s]+/gi, "$1[R]");
}

// ─── Startup applications ───────────────────────────────────────────

export type StartupVerdict = "KEEP" | "REVIEW" | "UNNECESSARY";

export interface StartupItem {
  name: string;
  command: string;
  location: string;
}

export interface StartupEntry extends StartupItem {
  verdict: StartupVerdict;
  reason: string;
}

const STARTUP_RULES: { re: RegExp; verdict: StartupVerdict; reason: string }[] = [
  {
    re: /GoogleChromeAutoLaunch|chrome\.exe.*--no-startup-window/i,
    verdict: "UNNECESSARY",
    reason: "preloads Chrome at logon with no window — pure boot cost; Chrome starts fast enough on demand",
  },
  {
    re: /updater|update\.exe/i,
    verdict: "UNNECESSARY",
    reason: "vendor updater — the app can check for updates when it actually runs",
  },
  {
    re: /tailscale/i,
    verdict: "KEEP",
    reason: "networking / remote access — required to reach this machine",
  },
  {
    re: /SecurityHealth|Defender|fshoster|endpointprotection|wscsvc/i,
    verdict: "KEEP",
    reason: "security component — protected by policy",
  },
  {
    re: /RtkAud|Waves|audio/i,
    verdict: "KEEP",
    reason: "audio driver service — needed for sound",
  },
  {
    re: /OneDrive/i,
    verdict: "REVIEW",
    reason: "cloud sync — keep only if this machine syncs files continuously",
  },
  {
    re: /Everything/i,
    verdict: "REVIEW",
    reason: "indexer — ~500 MB and sustained CPU; enable only when instant search is worth it",
  },
  {
    re: /RustDesk/i,
    verdict: "REVIEW",
    reason: "remote desktop tray — keep only if unattended access is used",
  },
  {
    re: /HidHide/i,
    verdict: "REVIEW",
    reason: "controller-hiding helper — needed only while gaming",
  },
  {
    re: /GameInput|GameBar|Xbox/i,
    verdict: "REVIEW",
    reason: "gaming helper — not needed for development work",
  },
];

/**
 * Classify startup entries without changing them.
 *
 * NEXUS never edits the Run keys or the Startup folder: removal is a system
 * change and belongs in Task Manager > Startup, where the operator can see
 * the vendor and undo it. This only says what is worth removing and why.
 */
export function classifyStartup(items: StartupItem[]): StartupEntry[] {
  const bare = (s: string) => s.replace(/\.exe$/i, "").toLowerCase();
  const counts = new Map<string, number>();
  for (const item of items) counts.set(bare(item.name), (counts.get(bare(item.name)) ?? 0) + 1);

  return items.map((item) => {
    if ((counts.get(bare(item.name)) ?? 0) > 1) {
      return { ...item, verdict: "REVIEW", reason: "duplicate startup entry — one copy is enough" };
    }
    const hit = STARTUP_RULES.find((r) => r.re.test(`${item.name} ${item.command}`));
    if (hit) return { ...item, verdict: hit.verdict, reason: hit.reason };
    if (!item.command.trim()) return { ...item, verdict: "REVIEW", reason: "entry has no command — stale leftover" };
    return { ...item, verdict: "REVIEW", reason: "unrecognized startup entry — decide from its vendor" };
  });
}
