/**
 * NEXUS live snapshot — one PowerShell spawn for the whole machine view.
 *
 * Unlike the `pc` probe (which trims to a known name set and a fixed port
 * list), NEXUS needs the full process table and every listening socket:
 * duplicate listeners, dead parents and duplicate agents are only visible
 * when nothing is filtered out.
 *
 * Read-only. This module never stops, starts or reconfigures anything.
 */

import { execAsync } from "./exec-async.js";
import type { NexusListener, NexusProc } from "./nexus-classify.js";

export interface NexusStartup {
  name: string;
  command: string;
  location: string;
}

export interface NexusSnapshot {
  generatedAt: string;
  cpuPct: number | null;
  ramTotalMb: number;
  ramUsedMb: number;
  commitUsedMb: number;
  commitLimitMb: number;
  uptimeMin: number;
  /** Busy time of the system disk during the sample window (0-100). */
  diskPct: number | null;
  gpu: { name: string; vramUsedMb: number; vramTotalMb: number; utilPct: number } | null;
  disks: { drive: string; sizeGb: number; freeGb: number }[];
  procs: NexusProc[];
  listeners: NexusListener[];
  startup: NexusStartup[];
  /** Local model lane — which models are resident and how much VRAM they hold. */
  ollama: { reachable: boolean; models: { name: string; vramMb: number }[] } | null;
}

const PS_NEXUS = `
$ErrorActionPreference = 'SilentlyContinue'
$os = Get-CimInstance Win32_OperatingSystem
$perf = Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor | Where-Object { $_.Name -eq '_Total' } | Select-Object -First 1
$cpu = $null
if ($perf) { $cpu = [math]::Round([double]$perf.PercentProcessorTime, 1) }
$gpu = $null
if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) {
  $row = (nvidia-smi --query-gpu=name,memory.used,memory.total,utilization.gpu --format=csv,noheader,nounits) | Select-Object -First 1
  if ($row) {
    $parts = $row -split ',\\s*'
    if ($parts.Count -ge 4) { $gpu = @{ name=$parts[0]; vramUsedMb=[int]$parts[1]; vramTotalMb=[int]$parts[2]; utilPct=[int]$parts[3] } }
  }
}
$disks = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object {
  @{ drive=$_.DeviceID; sizeGb=[math]::Round($_.Size/1GB,1); freeGb=[math]::Round($_.FreeSpace/1GB,1) }
})
# Two Get-Process passes over a short window give live per-process CPU.
# The first pass also supplies start times for uptime.
$cpuTime = @{}
$started = @{}
foreach ($p in (Get-Process)) {
  $cpuTime[[int]$p.Id] = [math]::Round($p.CPU, 1)
  try { $started[[int]$p.Id] = $p.StartTime.ToString('o') } catch {}
}
$sw = [Diagnostics.Stopwatch]::StartNew()
Start-Sleep -Milliseconds 350
$sw.Stop()
$windowSec = [math]::Max(0.05, $sw.Elapsed.TotalSeconds)
$cpuTime2 = @{}
foreach ($p in (Get-Process)) { $cpuTime2[[int]$p.Id] = [math]::Round($p.CPU, 1) }
$cores = [Environment]::ProcessorCount
$diskPct = $null
$disk = Get-CimInstance Win32_PerfFormattedData_PerfDisk_LogicalDisk | Where-Object { $_.Name -eq '_Total' } | Select-Object -First 1
if ($disk) { $diskPct = [int]$disk.PercentDiskTime }
$procs = @(Get-CimInstance Win32_Process | ForEach-Object {
  $cl = $_.CommandLine
  if ($cl) {
    $cl = $cl -replace '(KEY|TOKEN|SECRET|PASSWORD|PASS)=([^\\s"'']+)','$1=[R]'
    if ($cl.Length -gt 300) { $cl = $cl.Substring(0,300) }
  }
  $id = [int]$_.ProcessId
  $pct = $null
  if ($cpuTime.ContainsKey($id) -and $cpuTime2.ContainsKey($id)) {
    $delta = [double]$cpuTime2[$id] - [double]$cpuTime[$id]
    if ($delta -lt 0) { $delta = 0 }
    $pct = [math]::Round((($delta / $windowSec) / $cores) * 100, 1)
  }
  @{ pid=$id; ppid=$_.ParentProcessId; name=$_.Name;
     ws= $(if ($_.WorkingSetSize) { [int]($_.WorkingSetSize/1MB) } else { 0 });
     cpu= $(if ($cpuTime.ContainsKey($id)) { [double]$cpuTime[$id] } else { 0 });
     pct=$pct;
     cmd=$cl; started=$(if ($started[$id]) { $started[$id] } else { $null }) }
})
$listeners = @()
foreach ($line in (netstat -ano)) {
  if ($line -match '^\\s*TCP\\s+(\\S+):(\\d+)\\s+\\S+\\s+LISTENING\\s+(\\d+)\\s*$') {
    $listeners += @{ port=[int]$Matches[2]; addr=$Matches[1]; pid=[int]$Matches[3] }
  }
}
$startup = @(Get-CimInstance Win32_StartupCommand | ForEach-Object {
  @{ name=$_.Name; command=$_.Command; location=$_.Location }
})
@{
  generatedAt=(Get-Date).ToString('o');
  cpuPct=$cpu;
  ramTotalMb=[math]::Round($os.TotalVisibleMemorySize/1024,0);
  ramUsedMb=[math]::Round(($os.TotalVisibleMemorySize-$os.FreePhysicalMemory)/1024,0);
  commitUsedMb=[math]::Round(($os.TotalVirtualMemorySize-$os.FreeVirtualMemory)/1024,0);
  commitLimitMb=[math]::Round($os.TotalVirtualMemorySize/1024,0);
  uptimeMin=[math]::Round(((Get-Date)-$os.LastBootUpTime).TotalMinutes,0);
  diskPct=$diskPct;
  gpu=$gpu; disks=$disks; procs=$procs; listeners=$listeners; startup=$startup
} | ConvertTo-Json -Depth 6 -Compress
`;

function arr<T>(x: T | T[] | null | undefined): T[] {
  if (x === null || x === undefined) return [];
  return Array.isArray(x) ? x : [x];
}

/**
 * Ask the local Ollama daemon which models are resident. Bounded and
 * best-effort: an absent daemon is a normal, non-fatal answer. Runs in
 * parallel with the PowerShell probe, so it adds no wall time.
 */
export async function probeOllamaPs(): Promise<{ reachable: boolean; models: { name: string; vramMb: number }[] }> {
  const base = process.env.LITT_OLLAMA_URL ?? "http://127.0.0.1:11434";
  try {
    const res = await fetch(`${base.replace(/\/$/, "")}/api/ps`, {
      signal: AbortSignal.timeout(900),
    });
    if (!res.ok) return { reachable: false, models: [] };
    const body = (await res.json()) as { models?: { name?: string; size_vram?: number }[] };
    return {
      reachable: true,
      models: (body.models ?? []).map((m) => ({
        name: String(m.name ?? "unknown"),
        vramMb: Math.round((Number(m.size_vram) || 0) / (1024 * 1024)),
      })),
    };
  } catch {
    return { reachable: false, models: [] };
  }
}

export async function probeNexus(): Promise<NexusSnapshot | null> {
  if (process.platform !== "win32") return null;
  const [r, ollama] = await Promise.all([
    execAsync(PS_NEXUS, { timeout: 60_000 }),
    probeOllamaPs(),
  ]);
  if (!r.stdout) return null;
  try {
    const j = JSON.parse(r.stdout);
    return {
      generatedAt: typeof j.generatedAt === "string" ? j.generatedAt : new Date().toISOString(),
      cpuPct: j.cpuPct ?? null,
      ramTotalMb: Number(j.ramTotalMb) || 0,
      ramUsedMb: Number(j.ramUsedMb) || 0,
      commitUsedMb: Number(j.commitUsedMb) || 0,
      commitLimitMb: Number(j.commitLimitMb) || 0,
      uptimeMin: Number(j.uptimeMin) || 0,
      diskPct: typeof j.diskPct === "number" ? j.diskPct : null,
      gpu: j.gpu ?? null,
      disks: arr<Record<string, unknown>>(j.disks as never).map((d) => ({
        drive: String(d.drive ?? ""),
        sizeGb: Number(d.sizeGb) || 0,
        freeGb: Number(d.freeGb) || 0,
      })),
      procs: arr<Record<string, unknown>>(j.procs as never).map((p) => ({
        pid: Number(p.pid) || 0,
        ppid: Number(p.ppid) || 0,
        name: String(p.name ?? ""),
        wsMb: Number(p.ws) || 0,
        cpuSec: Number(p.cpu) || 0,
        cpuPct: typeof p.pct === "number" ? p.pct : null,
        cmd: p.cmd ? String(p.cmd) : null,
        startedAt: p.started ? String(p.started) : null,
      })),
      listeners: arr<Record<string, unknown>>(j.listeners as never).map((l) => ({
        port: Number(l.port) || 0,
        addr: String(l.addr ?? ""),
        pid: Number(l.pid) || 0,
      })),
      startup: arr<Record<string, unknown>>(j.startup as never).map((s) => ({
        name: String(s.name ?? ""),
        command: String(s.command ?? ""),
        location: String(s.location ?? ""),
      })),
      ollama,
    };
  } catch {
    return null;
  }
}

/**
 * Re-read one pid's identity immediately before a stop.
 *
 * One PowerShell spawn, read-only. Returns null when the pid is gone, so the
 * caller never mistakes "gone" for "same process" (both must be handled).
 */
export async function probeIdentity(
  pid: number,
): Promise<{ pid: number; name: string; ppid: number; startedAt: string | null; cpuSec: number | null } | null> {
  if (process.platform !== "win32") return null;
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"
if (-not $p) { 'null' } else {
  $proc = Get-Process -Id ${pid}
  $st = $null; $cpu = $null
  try { $st = $proc.StartTime.ToString('o') } catch {}
  try { $cpu = [math]::Round($proc.CPU, 2) } catch {}
  @{ pid=[int]$p.ProcessId; name=$p.Name; ppid=[int]$p.ParentProcessId; startedAt=$st; cpuSec=$cpu } | ConvertTo-Json -Compress
}`;
  const r = await execAsync(script, { timeout: 10_000 });
  if (!r.stdout || r.stdout === "null") return null;
  try {
    const j = JSON.parse(r.stdout) as Record<string, unknown>;
    return {
      pid: Number(j.pid) || 0,
      name: String(j.name ?? ""),
      ppid: Number(j.ppid) || 0,
      startedAt: j.startedAt ? String(j.startedAt) : null,
      cpuSec: typeof j.cpuSec === "number" ? j.cpuSec : null,
    };
  } catch {
    return null;
  }
}

/** Group listeners by port, keeping one row per (port, pid). */
export function listenerOwnerPids(snapshot: NexusSnapshot): Map<number, number[]> {
  const byPort = new Map<number, number[]>();
  for (const l of snapshot.listeners) {
    if (!l.pid) continue;
    const list = byPort.get(l.port) ?? [];
    if (!list.includes(l.pid)) list.push(l.pid);
    byPort.set(l.port, list);
  }
  return byPort;
}
