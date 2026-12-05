# pocket-pc-agent.ps1 - PC-side agent for `pocket pc` remote management.
#
# Invoked over SSH by the Termux-side `pocket-pc` script:
#   powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File pocket-pc-agent.ps1 <command> [args]
#
# Commands:
#   health            one-line structured health snapshot (KEY=VALUE lines)
#   doctor            full verification checklist (PASS/FAIL lines + summary)
#   recover <what>    bounded service recovery: ollama|wsl|tailscale|ssh|all
#   lock              lock the interactive workstation (LockWorkStation)
#   desktop-info      edition / RDP capability / RustDesk presence (JSON)
#   power <op>        sleep|restart|shutdown  (restart/shutdown only; caller confirms)
#
# Design rules (mirrors litt-pc-ai conventions):
#   - Read-only by default; `recover`/`power` are the only mutating paths.
#   - Never prints secrets; outputs are safe to relay to the phone.
#   - All checks are single-shot probes - no polling loops, no daemons.
#   - Exit code: 0 ok, 1 one or more checks failed, 2 usage error.

[CmdletBinding()]
param(
    [Parameter(Position = 0, Mandatory = $true)][string]$Command,
    [Parameter(Position = 1)][string]$Arg1,
    [Parameter(Position = 2)][string]$Arg2
)

$ErrorActionPreference = 'Continue'
$ProgressPreference    = 'SilentlyContinue'

$RuntimeRoot = if ($env:POCKET_ROOT) { $env:POCKET_ROOT } else { 'C:\LiTT\pocket-rc' }
$RuntimeRootFile = Join-Path $env:USERPROFILE '.config\pocket\runtime-root'
if (Test-Path $RuntimeRootFile) {
    $rt = (Get-Content $RuntimeRootFile -Raw).Trim()
    if ($rt) { $RuntimeRoot = $rt }
}

function Write-KV([string]$k, [string]$v) { Write-Output ("{0}={1}" -f $k, $v) }

function Test-Http([string]$url, [int]$timeoutSec = 4) {
    try {
        $r = Invoke-RestMethod -Uri $url -TimeoutSec $timeoutSec -ErrorAction Stop
        return $r
    } catch { return $null }
}

function Get-OllamaOwner {
    # Which ollama owns 127.0.0.1:11434 - WSL daemon vs Windows fallback.
    $c = Get-NetTCPConnection -State Listen -LocalPort 11434 -ErrorAction SilentlyContinue |
         Where-Object { $_.LocalAddress -eq '127.0.0.1' } | Select-Object -First 1
    if (-not $c) { return 'none' }
    $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
    if (-not $p) { return "pid:$($c.OwningProcess)?" }
    if ($p.Path -match 'ollama') { return 'windows' }
    if ($p.Name -match 'wsl|vmwp|vmmem') { return 'wsl' }
    return "$($p.Name):$($c.OwningProcess)"
}

function Get-RuntimeMeta {
    $meta = Join-Path $RuntimeRoot 'packages\litt-cli\dist\.build-meta.json'
    if (-not (Test-Path $meta)) { return $null }
    try {
        $m = Get-Content $meta -Raw | ConvertFrom-Json
        $sha = "$($m.sourceSha)".Substring(0, [Math]::Min(8, "$($m.sourceSha)".Length))
        $branch = (git -C $RuntimeRoot rev-parse --abbrev-ref HEAD 2>$null)
        $head   = (git -C $RuntimeRoot rev-parse --short HEAD 2>$null)
        if (-not $branch) { $branch = 'unknown' }
        if (-not $head)   { $head   = 'unknown' }
        return @{ sha = $sha; branch = $branch; head = $head }
    } catch { return $null }
}

function Get-BackupHealth {
    # Report scheduled-task last results + freshness of C:\LiTT\Backups.
    $out = @()
    Get-ScheduledTask -ErrorAction SilentlyContinue |
        Where-Object { $_.TaskName -match 'Backup' } |
        ForEach-Object {
            $info = $_ | Get-ScheduledTaskInfo -ErrorAction SilentlyContinue
            $out += ("{0}: last={1} result={2}" -f $_.TaskName, $info.LastRunTime, $info.LastTaskResult)
        }
    $latest = Get-ChildItem 'C:\LiTT\Backups' -Recurse -File -ErrorAction SilentlyContinue |
              Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($latest) { $out += ("newest backup file: {0} ({1})" -f $latest.Name, $latest.LastWriteTime) }
    else { $out += 'newest backup file: none found under C:\LiTT\Backups' }
    return $out
}

function Get-WslHealth {
    # wsl.exe emits UTF-16LE; under powershell -File the captured string
    # keeps interleaved NULs, so strip them before matching.
    $status = ((wsl.exe --status 2>$null) -join ' ') -replace "`0", ''
    $status = ($status -replace '\s+', ' ').Trim()
    $list = ((wsl.exe -l -v 2>$null) -join "`n") -replace "`0", ''
    $running = ($list -match 'Running')
    return @{ status = $status; running = $running }
}

function Get-GpuHealth {
    $smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
    if (-not $smi) { return 'nvidia-smi not found' }
    $q = & nvidia-smi --query-gpu=name,driver_version,memory.total,memory.used,temperature.gpu --format=csv,noheader 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $q) { return 'nvidia-smi query failed' }
    return ($q -replace '\s+', ' ')
}

function Get-NetHealth {
    $eth = Get-NetAdapter -Name 'Ethernet 2' -ErrorAction SilentlyContinue
    $gwOk = Test-Connection -ComputerName '192.168.0.1' -Count 1 -Quiet -ErrorAction SilentlyContinue
    $ts = $null
    try { $ts = (tailscale status --json 2>$null | ConvertFrom-Json).Self } catch {}
    return @{
        ethStatus = if ($eth) { $eth.Status } else { 'missing' }
        ethLink   = if ($eth) { $eth.LinkSpeed } else { '-' }
        gwPing    = [bool]$gwOk
        tsOnline  = if ($ts) { $ts.Online } else { $false }
        tsIp      = if ($ts) { $ts.TailscaleIPs[0] } else { '-' }
    }
}

function Get-OllamaHealth {
    $ver = Test-Http 'http://127.0.0.1:11434/api/version' 4
    if (-not $ver) { return @{ up = $false; owner = (Get-OllamaOwner); version = '-' } }
    $tags = Test-Http 'http://127.0.0.1:11434/api/tags' 4
    $models = 0
    if ($tags -and $tags.models) { $models = @($tags.models).Count }
    return @{ up = $true; owner = (Get-OllamaOwner); version = "$($ver.version)"; models = $models }
}

function Get-SshdHealth {
    $svc = Get-Service sshd -ErrorAction SilentlyContinue
    $listen = Get-NetTCPConnection -State Listen -LocalPort 2222 -ErrorAction SilentlyContinue |
              Select-Object -First 1
    return @{ running = ($svc -and $svc.Status -eq 'Running'); port2222 = [bool]$listen }
}

function Restart-ServiceChecked([string]$name, [string]$display) {
    $svc = Get-Service -Name $name -ErrorAction SilentlyContinue
    if (-not $svc) { return "$display`: service '$name' not found" }
    if ($svc.Status -ne 'Running') {
        try { Restart-Service -Name $name -Force -ErrorAction Stop; Start-Sleep -Seconds 2 }
        catch { return "$display`: restart failed - $($_.Exception.Message)" }
    }
    $svc2 = Get-Service -Name $name -ErrorAction SilentlyContinue
    if ($svc2.Status -eq 'Running') { return "$display`: OK (running)" }
    return "$display`: FAILED (status $($svc2.Status))"
}

# ---------------- commands ----------------

switch ($Command) {

'health' {
    $n  = Get-NetHealth
    $s  = Get-SshdHealth
    $o  = Get-OllamaHealth
    $w  = Get-WslHealth
    $m  = Get-RuntimeMeta
    Write-KV 'net.eth'        $n.ethStatus
    Write-KV 'net.ethLink'    $n.ethLink
    Write-KV 'net.gateway'    $n.gwPing
    Write-KV 'net.tailscale'  $n.tsOnline
    Write-KV 'net.tsIp'       $n.tsIp
    Write-KV 'ssh.running'    $s.running
    Write-KV 'ssh.port2222'   $s.port2222
    Write-KV 'ollama.up'      $o.up
    Write-KV 'ollama.owner'   $o.owner
    Write-KV 'ollama.version' $o.version
    Write-KV 'ollama.models'  $(if ($o.ContainsKey('models')) { $o.models } else { 0 })
    Write-KV 'wsl.status'     $w.status
    Write-KV 'gpu'            (Get-GpuHealth)
    if ($m) {
        Write-KV 'runtime.root'   $RuntimeRoot
        Write-KV 'runtime.sha'    $m.sha
        Write-KV 'runtime.branch' $m.branch
        Write-KV 'runtime.head'   $m.head
    } else {
        Write-KV 'runtime.root'   $RuntimeRoot
        Write-KV 'runtime.sha'    'UNVERIFIED'
        Write-KV 'runtime.branch' '-'
        Write-KV 'runtime.head'   '-'
    }
    exit 0
}

'doctor' {
    $fails = 0
    function Check([string]$name, [bool]$ok, [string]$detail) {
        if ($ok) { Write-Output ("  PASS  {0,-22} {1}" -f $name, $detail) }
        else     { Write-Output ("  FAIL  {0,-22} {1}" -f $name, $detail); $script:fails++ }
    }
    Write-Output '== pocket pc doctor =='

    $n = Get-NetHealth
    Check 'network (ethernet)' ($n.ethStatus -eq 'Up' -and $n.gwPing) "eth=$($n.ethStatus) gw=$($n.gwPing)"
    Check 'tailscale'           $n.tsOnline                              "ip=$($n.tsIp) online=$($n.tsOnline)"

    $s = Get-SshdHealth
    Check 'sshd'                ($s.running -and $s.port2222)            "svc=$($s.running) :2222=$($s.port2222)"

    $o = Get-OllamaHealth
    Check 'ollama api'          $o.up                                    "v$($o.version) owner=$($o.owner) models=$($o.models)"

    # Ollama must never bind a wildcard/LAN address - tailnet reach is via
    # `tailscale serve` -> 127.0.0.1 only, and a firewall rule blocks LAN.
    $wild = Get-NetTCPConnection -State Listen -LocalPort 11434 -ErrorAction SilentlyContinue |
            Where-Object { $_.LocalAddress -notin '127.0.0.1','::1' -and $_.LocalAddress -notmatch '^100\.|^fd7a:' }
    Check 'ollama no LAN bind'  ($null -eq $wild)                        $(if ($wild) { ($wild.LocalAddress -join ',') } else { 'loopback+tailnet-serve only' })
    $fw = Get-NetFirewallRule -DisplayName 'LiTT Block Ollama LAN 11434' -ErrorAction SilentlyContinue
    Check 'ollama lan block'    ($fw -and $fw.Enabled -eq 'True')        $(if ($fw) { $fw.Action } else { 'rule MISSING' })

    $gpu = Get-GpuHealth
    Check 'gpu'                 ($gpu -notmatch 'not found|failed')       $gpu

    $w = Get-WslHealth
    Check 'wsl runtime'         ($null -ne $w.status -and $w.status -ne '') "running=$($w.running)"

    $m = Get-RuntimeMeta
    if ($m) {
        Check 'runtime sha'      ($m.sha -ne 'unknown')                   "$($m.sha)… on $($m.branch) (HEAD $($m.head)) @ $RuntimeRoot"
    } else {
        Check 'runtime sha'      $false                                    "unverified - $RuntimeRoot"
    }

    # Workspace mapping: the canonical repo must exist where litt-pc-ai maps it.
    $wsOk = Test-Path 'C:\LiTT\Canonical-2026\package.json'
    Check 'workspace mapping'   $wsOk                                    'C:\LiTT\Canonical-2026'

    Write-Output '-- backup health --'
    foreach ($line in (Get-BackupHealth)) { Write-Output "  INFO  $line" }

    if ($script:fails -eq 0) { Write-Output 'doctor: ALL CHECKS PASSED'; exit 0 }
    Write-Output "doctor: $($script:fails) check(s) FAILED"; exit 1
}

'recover' {
    $what = "$Arg1".ToLower()
    if (-not $what) { $what = 'all' }
    $results = @()
    switch -Wildcard ($what) {
        '*ollama*' {
            # Ollama is not a service - it is spawned by the logon task or
            # runs as a user process. Recovery = verify API; if down, relaunch
            # the same loopback-guarded start the logon task uses.
            $o = Get-OllamaHealth
            if ($o.up) { $results += 'ollama: already healthy' }
            else {
                $script = 'C:\Users\litbi\LiTTTools\start-ollama-11434-loopback.ps1'
                if (Test-Path $script) {
                    & powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script
                    # Ollama cold start (serve + runner spawn) takes ~5-15s;
                    # a single 3s check false-negatives a successful relaunch.
                    # Bounded poll: 3s interval, 30s ceiling.
                    $o2 = $null
                    for ($i = 0; $i -lt 10; $i++) {
                        Start-Sleep -Seconds 3
                        $o2 = Get-OllamaHealth
                        if ($o2.up) { break }
                    }
                    $results += $(if ($o2 -and $o2.up) { "ollama: recovered (v$($o2.version), owner=$($o2.owner))" }
                                  else { 'ollama: FAILED - still unreachable after relaunch' })
                } else { $results += "ollama: FAILED - start script missing ($script)" }
            }
        }
        '*wsl*' {
            $w = Get-WslHealth
            if ($w.running) { $results += 'wsl: distro already running' }
            else {
                wsl.exe -d Ubuntu -e true 2>$null
                Start-Sleep -Seconds 4
                $w2 = Get-WslHealth
                $results += $(if ($w2.running) { 'wsl: recovered (Ubuntu running)' } else { 'wsl: FAILED - distro did not start' })
            }
        }
        '*tailscale*' { $results += (Restart-ServiceChecked 'Tailscale' 'tailscale') }
        '*ssh*'      { $results += (Restart-ServiceChecked 'sshd' 'sshd') }
        'all' {
            foreach ($sub in 'ollama','wsl','tailscale','ssh') {
                & $PSCommandPath recover $sub | ForEach-Object { $results += $_ }
            }
        }
        default { Write-Output "recover: unknown target '$what' (ollama|wsl|tailscale|ssh|all)"; exit 2 }
    }
    $results | ForEach-Object { Write-Output "  $_" }
    if ($results -match 'FAILED') { exit 1 }
    exit 0
}

'lock' {
    # LockWorkStation only works in the interactive window station; an SSH
    # session cannot call it directly. The PocketOS-Lock scheduled task
    # (interactive token, litbi) performs the lock in the console session.
    $t = Get-ScheduledTask -TaskName 'PocketOS-Lock' -ErrorAction SilentlyContinue
    if (-not $t) { Write-Output 'lock: PocketOS-Lock task missing — run install-autostart.ps1'; exit 1 }
    Start-ScheduledTask -TaskName 'PocketOS-Lock'
    Start-Sleep -Milliseconds 800
    $info = Get-ScheduledTask -TaskName 'PocketOS-Lock' | Get-ScheduledTaskInfo
    if ($info.LastTaskResult -eq 0 -or $info.LastTaskResult -eq 267009) { Write-Output 'locked'; exit 0 }
    Write-Output "lock: task result $($info.LastTaskResult)"; exit 1
}

'desktop-info' {
    $os  = Get-CimInstance Win32_OperatingSystem
    $sku = $os.OperatingSystemSKU
    $edition = switch ($sku) {
        48  { 'Windows 11 Pro' } 100 { 'Windows 11 Home' } 101 { 'Windows 11 Home' }
        4   { 'Windows 10 Pro' }  5   { 'Windows 10 Home' }
        default { "SKU $sku" }
    }
    $ts = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server' -Name fDenyTSConnections -ErrorAction SilentlyContinue
    $term = Get-Service TermService -ErrorAction SilentlyContinue
    $rdpEnabled = ($term -and $term.Status -eq 'Running' -and $ts -and $ts.fDenyTSConnections -eq 0)
    $rustdesk = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
                'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
                Where-Object { $_.DisplayName -eq 'RustDesk' } | Select-Object -First 1
    $obj = [ordered]@{
        edition       = $edition
        sku           = $sku
        rdpHost       = [bool]$rdpEnabled
        termService   = if ($term) { "$($term.Status)/$($term.StartType)" } else { 'absent' }
        rustDesk      = if ($rustdesk) { $rustdesk.DisplayVersion } else { $null }
        tailscaleIp   = (Get-NetIPAddress -AddressFamily IPv4 -InterfaceAlias 'Tailscale' -ErrorAction SilentlyContinue).IPAddress
    }
    $obj | ConvertTo-Json -Compress
    exit 0
}

'power' {
    # Disruptive - the Termux caller must pass --yes; we still require the
    # exact op word and never accept extra args.
    if ($Arg2) { Write-Output 'power: too many arguments'; exit 2 }
    switch ("$Arg1".ToLower()) {
        'sleep' {
            # SetSuspendState(0,1,0): S3 sleep. Hibernation is disabled on
            # this host so this cannot accidentally hibernate.
            & rundll32.exe powrprof.dll,SetSuspendState 0,1,0
            Write-Output 'sleep: suspend requested'
            exit 0
        }
        'restart' {
            shutdown.exe /r /t 5 /c 'pocket pc restart'
            Write-Output 'restart: scheduled in 5s'
            exit 0
        }
        'shutdown' {
            shutdown.exe /s /t 5 /c 'pocket pc shutdown'
            Write-Output 'shutdown: scheduled in 5s'
            exit 0
        }
        default { Write-Output "power: unknown op '$Arg1' (sleep|restart|shutdown)"; exit 2 }
    }
}

default {
    Write-Output "pocket-pc-agent: unknown command '$Command' (health|doctor|recover|lock|desktop-info|power)"
    exit 2
}
}
