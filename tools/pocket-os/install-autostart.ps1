# install-autostart.ps1 — PocketOS unattended service startup (Phase 3).
#
# Run ELEVATED on the PC:
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-autostart.ps1
#
# What it does (idempotent — safe to re-run):
#   1. "PocketOS-Ollama-Boot"  — AtStartup task, runs as litbi with S4U
#      ("run whether user is logged on or not", NO stored password), invokes
#      the existing loopback-guarded Ollama starter. Re-runs every 5 min
#      for the first hour via a repetition on a second trigger so a slow
#      boot still converges; the starter itself is a no-op when :11434
#      already answers.
#   2. Verifies sshd / Tailscale / WslService are Automatic+Running.
#   3. Prints a verification block; does NOT reboot or sign out.
#
# What it deliberately does NOT do:
#   - No auto-logon, no stored credentials, no new listeners.
#   - WSL distro auto-start pre-logon is NOT configured: WSL requires an
#     interactive user session on this build; the Windows Ollama fallback
#     (same :11434 contract) covers pre-logon inference instead.
#   - Existing "LiTT - Ollama 11434 *" logon tasks are left untouched —
#     they remain the post-logon path and are harmless duplicates of the
#     same guarded starter.

[CmdletBinding(SupportsShouldProcess)]
param()

$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

$Starter = 'C:\Users\litbi\LiTTTools\start-ollama-11434-loopback.ps1'
$TaskName = 'PocketOS-Ollama-Boot'

if (-not (Test-Path $Starter)) { throw "starter missing: $Starter" }

# --- 1. boot task (S4U, no password) ---
$action  = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Starter`""
$trigger = New-ScheduledTaskTrigger -AtStartup
# repetition: retry every 5 min for 1h so a slow boot still converges
$trigger.Repetition = (New-ScheduledTaskTrigger -Once -At (Get-Date) `
    -RepetitionInterval (New-TimeSpan -Minutes 5) `
    -RepetitionDuration (New-TimeSpan -Hours 1)).Repetition
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" `
    -LogonType S4U -RunLevel Limited
$settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
    -Principal $principal -Settings $settings -Force | Out-Null
Write-Output "task: $TaskName registered (AtStartup, S4U, retry 5min x1h)"

# --- 2. verify base services ---
foreach ($svc in 'sshd','Tailscale','WslService') {
    $s = Get-Service $svc -ErrorAction SilentlyContinue
    if ($s) { Write-Output ("svc {0,-12} {1,-10} {2}" -f $svc, $s.Status, $s.StartType) }
    else    { Write-Output "svc $svc MISSING" }
}

# --- 3. immediate convergence check (runs the starter once now) ---
& powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Starter
Start-Sleep -Seconds 2
$up = $false
try { $up = [bool](Invoke-RestMethod -Uri 'http://127.0.0.1:11434/api/version' -TimeoutSec 5) } catch {}
Write-Output ("ollama 127.0.0.1:11434 now: " + $(if ($up) { 'UP' } else { 'DOWN' }))
Write-Output 'done. Reboot test is Phase 7 and requires explicit approval.'
