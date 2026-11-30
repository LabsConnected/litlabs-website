# LiTT Bridge Agent runner - invoked by the "LiTT Bridge Agent" scheduled
# task. Reads %USERPROFILE%\.litt-bridge\config.json and execs the agent.
# No secrets are passed on the command line.

$ErrorActionPreference = "Stop"
$BridgeDir = Join-Path $env:USERPROFILE ".litt-bridge"
$ConfigPath = Join-Path $BridgeDir "config.json"

if (-not (Test-Path $ConfigPath)) {
  Write-Error "Bridge config not found at $ConfigPath - run install.ps1 first."
  exit 1
}

$cfg = Get-Content $ConfigPath -Raw | ConvertFrom-Json
$RepoRoot = $cfg.repoRoot
if (-not $RepoRoot -or -not (Test-Path (Join-Path $RepoRoot "terminal-server\bridge-agent.ts"))) {
  Write-Error "repoRoot in config.json is invalid: $RepoRoot"
  exit 1
}

Set-Location $RepoRoot
# Staging funnel workaround: on hosts where local TLS/WS is broken by a
# network filter, the funnel hostname must resolve to public ingress IPs.
# dns-pin-funnel.cjs rewrites dns.lookup() for that host only.
if ($cfg.relayUrl -match 'litreeceo\.tail04f279\.ts\.net') {
  $pin = Join-Path $RepoRoot "bridge-agent\dns-pin-funnel.cjs"
  if (Test-Path $pin) {
    # The NODE_OPTIONS --require path must use forward slashes: this
    # Node build's option parser consumes backslashes as escapes inside
    # the quoted value, mangling C:\... into C:... so the preload fails
    # with MODULE_NOT_FOUND (reproduced 2026-11-30 against node and
    # pnpm; the unquoted and forward-slash forms both load). Forward
    # slashes work identically in a Windows require path.
    $pinFwd = $pin -replace '\\', '/'
    $env:NODE_OPTIONS = "--require `"$pinFwd`""
  }
}
# Process-tree containment (acceptance finding, 2026-11-29 Step 5):
# Stop-ScheduledTask terminates only this runner process, and without
# containment the pnpm -> tsx -> node descendants survive as orphans and
# keep the device connected. Put the runner — and therefore every child
# it spawns — into a Windows Job Object with KILL_ON_JOB_CLOSE: when the
# runner exits or is killed, the job handle closes and Windows reaps the
# whole tree. Best-effort: if the job cannot be engaged, the agent still
# runs (behavior is then no worse than before this fix).
$LittJobSource = @'
using System;
using System.Runtime.InteropServices;
public static class LittBridgeJob {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern IntPtr CreateJobObject(IntPtr attrs, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint len);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();
  [StructLayout(LayoutKind.Sequential)]
  struct IoCounters { public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount; public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount; }
  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimits { public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)]
  struct ExtendedLimits { public BasicLimits Basic; public IoCounters IoInfo; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed; }
  static IntPtr _job = IntPtr.Zero;
  public static bool Engage() {
    _job = CreateJobObject(IntPtr.Zero, null);
    if (_job == IntPtr.Zero) return false;
    var limits = new ExtendedLimits();
    limits.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    int size = Marshal.SizeOf(typeof(ExtendedLimits));
    IntPtr ptr = Marshal.AllocHGlobal(size);
    try {
      Marshal.StructureToPtr(limits, ptr, false);
      if (!SetInformationJobObject(_job, 9, ptr, (uint)size)) return false; // JobObjectExtendedLimitInformation
    } finally { Marshal.FreeHGlobal(ptr); }
    return AssignProcessToJobObject(_job, GetCurrentProcess());
  }
}
'@
try {
  Add-Type -TypeDefinition $LittJobSource -Language CSharp -ErrorAction Stop
  if (-not [LittBridgeJob]::Engage()) {
    Write-Warning "bridge job object: engage failed; continuing without tree containment"
  }
} catch {
  Write-Warning "bridge job object unavailable: $($_.Exception.Message); continuing without tree containment"
}

# pairingCode may live in config.json only until the device is claimed;
# it is never echoed to logs.
& pnpm exec tsx terminal-server/bridge-agent.ts --config $ConfigPath
exit $LASTEXITCODE
