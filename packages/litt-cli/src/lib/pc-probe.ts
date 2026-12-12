/**
 * PC probe — lightweight, on-demand system measurements for `litt pc`.
 *
 * Design contract:
 *  - On-demand only. No daemons, no polling, no background work.
 *  - Failure-tolerant. A missing tool, denied counter, or down daemon
 *    degrades to null fields — never a crash, never a fake success.
 *  - One PowerShell spawn for the expensive system query; cheap native
 *    calls (nvidia-smi is folded into that same spawn) plus one HTTP
 *    probe to the Ollama API and one tailscale CLI call.
 *  - Command lines are sanitized (secrets redacted, truncated) before
 *    they ever reach stdout or state files.
 *
 * Latency notes (measured 2026-12-11 on the i5-9300H / 32 GB box):
 *  - `Get-Counter` blocks ~1-2 s per sample; Win32_PerfFormattedData is
 *    ready immediately, so CPU now costs no extra wall time.
 *  - `Get-Process -Id` inside the per-process loop cost one provider
 *    round-trip per candidate. A single `Get-Process` snapshot map is
 *    ~5x cheaper.
 *  - `wsl.exe -l -v` can block for seconds and is not needed for a
 *    process report, so it is opt-in via `includeWsl`.
 *  - Use `probeWindowsAsync` when more than one probe runs: with
 *    spawnSync the event loop is blocked and probes serialize.
 */

import { exec } from "./utils.js";
import { execAsync } from "./exec-async.js";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface PcProc {
  pid: number;
  name: string;
  ppid: number;
  wsMb: number;
  privMb: number;
  cmd: string | null;
}

export interface PcListener {
  port: number;
  addr: string;
  pid: number;
}

export interface GpuInfo {
  name: string;
  vramUsedMb: number;
  vramTotalMb: number;
  utilPct: number;
}

export interface WinSnapshot {
  totalGb: number;
  freeGb: number;
  commitLimitGb: number;
  committedGb: number;
  pagefilePct: number | null;
  cpuPct: number | null;
  powerScheme: string | null;
  powerSchemeGuid: string | null;
  gpu: GpuInfo | null;
  procs: PcProc[];
  listeners: PcListener[];
  vmmemMb: number;
  wslText: string;
}

export interface OllamaLoaded {
  name: string;
  sizeGb: number;
  processor: string;
  context: number | null;
  expiresAt: string | null;
}

export interface OllamaSnapshot {
  reachable: boolean;
  version: string | null;
  loaded: OllamaLoaded[];
}

export interface TailscalePeer {
  name: string;
  ip: string;
  os: string;
  online: boolean;
  idle: boolean;
}

export interface TailscaleSnapshot {
  up: boolean;
  selfIp: string | null;
  peers: TailscalePeer[];
}

/**
 * PowerShell probe — single spawn, emits JSON.
 * `includeWsl` is interpolated so the wsl.exe call is not paid by callers
 * that only need process + memory numbers.
 */
function psProbeScript(includeWsl: boolean): string {
  const wsl = includeWsl
    ? `$wsl = (((wsl.exe -l -v 2>$null) -replace "\\0",'') | Out-String).Trim()`
    : `$wsl = ''`;
  return `
$ErrorActionPreference = 'SilentlyContinue'
$os = Get-CimInstance Win32_OperatingSystem
$cpu = $null
$perf = Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor | Where-Object { $_.Name -eq '_Total' } | Select-Object -First 1
if ($perf) { $cpu = [math]::Round([double]$perf.PercentProcessorTime, 1) }
$pf = $null
$pfRows = @(Get-CimInstance Win32_PageFileUsage)
if ($pfRows.Count -gt 0) {
  $tot = ($pfRows | Measure-Object AllocatedBaseSize -Sum).Sum
  $use = ($pfRows | Measure-Object CurrentUsage -Sum).Sum
  if ($tot -gt 0) { $pf = [math]::Round(($use / $tot) * 100, 2) }
}
$scheme = $null; $guid = $null
$schemeLine = (powercfg /getactivescheme) -join ' '
if ($schemeLine -match 'GUID:\\s*([0-9a-fA-F-]+)\\s*\\((.+)\\)') { $guid = $Matches[1]; $scheme = $Matches[2].Trim() }
$gpu = $null
$nv = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if ($nv) {
  $row = (nvidia-smi --query-gpu=name,memory.used,memory.total,utilization.gpu --format=csv,noheader,nounits) | Select-Object -First 1
  if ($row) {
    $parts = $row -split ',\\s*'
    if ($parts.Count -ge 4) { $gpu = @{ name=$parts[0]; vramUsedMb=[int]$parts[1]; vramTotalMb=[int]$parts[2]; utilPct=[int]$parts[3] } }
  }
}
# One CIM query carries the memory numbers too (WorkingSetSize /
# PrivatePageCount), so no Get-Process pass is needed at all.
$names = @('node','ollama','llama','devin','codex','vmmem','cmd','pwsh','conhost')
$procs = @()
$vmmem = 0
foreach ($c in (Get-CimInstance Win32_Process)) {
  $n = $c.Name.ToLower()
  $hit = $false
  foreach ($p in $names) { if ($n.StartsWith($p)) { $hit = $true; break } }
  if (-not $hit) { continue }
  if ($n.StartsWith('vmmem')) { $vmmem = $vmmem + [int64]$c.WorkingSetSize }
  $cl = $c.CommandLine
  if ($cl) {
    $cl = $cl -replace '(KEY|TOKEN|SECRET|PASSWORD|PASS)=([^\\s"'']+)','$1=[R]'
    if ($cl.Length -gt 140) { $cl = $cl.Substring(0,140) }
  }
  $procs += @{ pid=$c.ProcessId; name=$c.Name; ppid=$c.ParentProcessId;
     ws= $(if ($c.WorkingSetSize) { [int]($c.WorkingSetSize/1MB) } else { 0 });
     priv= $(if ($c.PrivatePageCount) { [int]($c.PrivatePageCount/1MB) } else { 0 });
     cmd=$cl }
}
# netstat is a native call (~0.1 s) — Get-NetTCPConnection cost ~2.5 s on
# this box for the same information.
$ports = @(3000,3001,3002,3003,4000,4001,5173,8000,8001,8022,8080,8443,11434)
$listeners = @()
foreach ($line in (netstat -ano)) {
  if ($line -match '^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$') {
    $lp = [int]$Matches[2]
    if ($ports -contains $lp) {
      $listeners += @{ port=$lp; addr=$Matches[1]; pid=[int]$Matches[3] }
    }
  }
}
${wsl}
@{
  totalGb=[math]::Round($os.TotalVisibleMemorySize/1MB,1);
  freeGb=[math]::Round($os.FreePhysicalMemory/1MB,1);
  commitLimitGb=[math]::Round($os.TotalVirtualMemorySize/1MB,1);
  committedGb=[math]::Round(($os.TotalVirtualMemorySize-$os.FreeVirtualMemory)/1MB,1);
  pagefilePct=$pf; cpuPct=$cpu; powerScheme=$scheme; powerSchemeGuid=$guid;
  gpu=$gpu; procs=$procs; listeners=$listeners;
  vmmemMb= $(if ($vmmem) { [int]($vmmem/1MB) } else { 0 });
  wsl=$wsl
} | ConvertTo-Json -Depth 6 -Compress
`;
}

function parseWinSnapshot(stdout: string): WinSnapshot | null {
  if (!stdout) return null;
  try {
    const j = JSON.parse(stdout);
    return {
      totalGb: j.totalGb ?? 0,
      freeGb: j.freeGb ?? 0,
      commitLimitGb: j.commitLimitGb ?? 0,
      committedGb: j.committedGb ?? 0,
      pagefilePct: j.pagefilePct ?? null,
      cpuPct: j.cpuPct ?? null,
      powerScheme: j.powerScheme ?? null,
      powerSchemeGuid: j.powerSchemeGuid ?? null,
      gpu: j.gpu ?? null,
      procs: (Array.isArray(j.procs) ? j.procs : j.procs ? [j.procs] : []).map(
        (p: { pid?: unknown; name?: unknown; ppid?: unknown; ws?: unknown; priv?: unknown; cmd?: unknown }) => ({
          pid: Number(p.pid) || 0,
          name: String(p.name ?? ""),
          ppid: Number(p.ppid) || 0,
          wsMb: Number(p.ws) || 0,
          privMb: Number(p.priv) || 0,
          cmd: p.cmd ? String(p.cmd) : null,
        }),
      ),
      listeners: (Array.isArray(j.listeners) ? j.listeners : j.listeners ? [j.listeners] : []).map(
        (l: { port?: unknown; addr?: unknown; pid?: unknown }) => ({
          port: Number(l.port) || 0,
          addr: String(l.addr ?? ""),
          pid: Number(l.pid) || 0,
        }),
      ),
      vmmemMb: j.vmmemMb ?? 0,
      wslText: typeof j.wsl === "string" ? j.wsl : "",
    };
  } catch {
    return null;
  }
}

export function probeWindows(opts: { includeWsl?: boolean; timeout?: number } = {}): WinSnapshot | null {
  if (process.platform !== "win32") return null;
  const r = exec(psProbeScript(opts.includeWsl ?? true), { timeout: opts.timeout ?? 20_000 });
  // Don't gate on exitCode: $LASTEXITCODE in the wrapper reflects the last
  // native call inside the script (wsl -l -v), which may be nonzero while
  // the JSON payload still printed fine. stdout is the real contract.
  return parseWinSnapshot(r.stdout);
}

/** Same snapshot, non-blocking — use when probing concurrently. */
export async function probeWindowsAsync(
  opts: { includeWsl?: boolean; timeout?: number } = {},
): Promise<WinSnapshot | null> {
  if (process.platform !== "win32") return null;
  const r = await execAsync(psProbeScript(opts.includeWsl ?? true), { timeout: opts.timeout ?? 20_000 });
  return parseWinSnapshot(r.stdout);
}

export async function probeOllama(timeoutMs = 5_000): Promise<OllamaSnapshot> {
  const base = process.env.LITT_OLLAMA_URL ?? "http://127.0.0.1:11434";
  const snap: OllamaSnapshot = { reachable: false, version: null, loaded: [] };
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const ps = await fetch(`${base}/api/ps`, { signal: ctl.signal });
      if (!ps.ok) return snap;
      snap.reachable = true;
      const body = (await ps.json()) as {
        models?: {
          name?: string;
          size?: number;
          details?: { quantization_level?: string };
          expires_at?: string;
        }[];
      };
      snap.loaded = (body.models ?? []).map((m) => ({
        name: m.name ?? "unknown",
        sizeGb: Math.round(((m.size ?? 0) / 1e9) * 10) / 10,
        processor: "",
        context: null,
        expiresAt: m.expires_at ?? null,
      }));
      // /api/ps doesn't expose processor split — query each model's show for
      // context only when the caller needs it. Keep this probe cheap.
    } finally {
      clearTimeout(t);
    }
    const v = await fetch(`${base}/api/version`, { signal: AbortSignal.timeout(2_000) }).catch(() => null);
    if (v?.ok) {
      const j = (await v.json()) as { version?: string };
      snap.version = j.version ?? null;
    }
  } catch {
    /* unreachable — snap stays empty */
  }
  return snap;
}

/**
 * Resolve the Ollama binary without relying on the caller's PATH. SSH and
 * scheduled-task shells regularly omit the installer's directory, which
 * made the probe report "ollama executable not found" on a machine where
 * Ollama was running. Standard install locations are checked first.
 */
function resolveOllamaExe(): string | null {
  const candidates: string[] = [];
  if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, "Programs", "Ollama", "ollama.exe"));
  const pf = process.env.ProgramFiles ?? process.env.PROGRAMFILES;
  const pf86 = process.env["ProgramFiles(x86)"] ?? process.env["PROGRAMFILES(X86)"];
  if (pf) candidates.push(join(pf, "Ollama", "ollama.exe"));
  if (pf86) candidates.push(join(pf86, "Ollama", "ollama.exe"));
  candidates.push(join(homedir(), "bin", "ollama"), join(homedir(), ".local", "bin", "ollama"));
  if (process.env.PREFIX) candidates.push(join(process.env.PREFIX, "bin", "ollama"));
  candidates.push("/usr/local/bin/ollama", "/usr/bin/ollama");
  return candidates.find((p) => existsSync(p)) ?? null;
}

type OllamaPsRow = { name: string; processor: string; context: number | null };

function parseOllamaPs(stdout: string): OllamaPsRow[] {
  const rows: OllamaPsRow[] = [];
  for (const line of stdout.split(/\r?\n/).slice(1)) {
    const cols = line.trim().split(/\s{2,}/);
    if (cols.length < 5) continue;
    const ctx = parseInt(cols[4] ?? "", 10);
    rows.push({
      name: cols[0] ?? "",
      processor: cols[3] ?? "",
      context: Number.isFinite(ctx) ? ctx : null,
    });
  }
  return rows;
}

/** Processor split + context from `ollama ps` text (CLI knows both; API doesn't split CPU/GPU). */
export function probeOllamaPsCli(): OllamaPsRow[] {
  const exe = resolveOllamaExe();
  if (!exe) return [];
  const r = spawnSync(exe, ["ps"], { encoding: "utf8", timeout: 8_000, windowsHide: true });
  if (r.status !== 0 || !r.stdout) return [];
  return parseOllamaPs(r.stdout);
}

const execFileAsync = promisify(execFile);

/**
 * Async variant used when other probes run concurrently. The synchronous
 * spawn blocked the event loop for ~1.2s, which expired the 1.5s AbortSignal
 * on the parallel HTTP probe and produced a false "Ollama not reachable"
 * report on a healthy daemon.
 */
export async function probeOllamaPsCliAsync(): Promise<OllamaPsRow[]> {
  const exe = resolveOllamaExe();
  if (!exe) return [];
  try {
    const { stdout } = await execFileAsync(exe, ["ps"], {
      encoding: "utf8",
      timeout: 8_000,
      windowsHide: true,
    });
    return parseOllamaPs(stdout);
  } catch {
    return [];
  }
}

export function probeTailscale(): TailscaleSnapshot {
  const snap: TailscaleSnapshot = { up: false, selfIp: null, peers: [] };
  const r = exec("tailscale status --json", { timeout: 8_000 });
  if (r.exitCode !== 0 || !r.stdout) return snap;
  try {
    const j = JSON.parse(r.stdout) as {
      BackendState?: string;
      Self?: { TailscaleIPs?: string[] };
      Peer?: Record<string, {
        HostName?: string;
        TailscaleIPs?: string[];
        OS?: string;
        Online?: boolean;
        Idle?: boolean;
      }>;
    };
    snap.up = j.BackendState === "Running";
    snap.selfIp = j.Self?.TailscaleIPs?.[0] ?? null;
    for (const p of Object.values(j.Peer ?? {})) {
      snap.peers.push({
        name: p.HostName ?? "?",
        ip: p.TailscaleIPs?.[0] ?? "?",
        os: p.OS ?? "",
        online: p.Online ?? false,
        idle: p.Idle ?? true,
      });
    }
  } catch {
    /* malformed json — degrade */
  }
  return snap;
}
