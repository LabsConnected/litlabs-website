# openssh-rollback.ps1 - restore Win32-OpenSSH 10.0p2 after the 10.4
# post-quantum upgrade (C:\Program Files\OpenSSH.bak-10.0p2).
#
# Run elevated (or via an elevated scheduled task / WMI) on the PC:
#   powershell -NoProfile -ExecutionPolicy Bypass -File openssh-rollback.ps1
#
# Mirror of the upgrade path: stop sshd -> robocopy backup over the live
# dir -> sshd -t config test -> start sshd -> log proof. Existing SSH
# sessions survive the listener stop (sshd-session.exe children are
# independent), so the invoking session completes the restore.
#
# Re-upgrade afterwards with Downloads\openssh-swap.ps1 (also logged).

$ErrorActionPreference = "Continue"
$log = "C:\Users\litbi\Downloads\openssh-rollback.log"
$bak = "C:\Program Files\OpenSSH.bak-10.0p2"
$dst = "C:\Program Files\OpenSSH"

"START $(Get-Date)" | Out-File $log
if (-not (Test-Path "$bak\sshd.exe")) { "FAIL: backup missing at $bak" | Out-File $log -Append; exit 1 }
$bv = (Get-Item "$bak\sshd.exe").VersionInfo.ProductVersion
"backup sshd.exe: $bv" | Out-File $log -Append

Stop-Service sshd -Force -ErrorAction SilentlyContinue
Get-Process sshd,sshd-session,sshd-auth -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 3
robocopy $bak $dst /E /R:2 /W:1 /NFL /NDL /NJH /NJS *>&1 | Out-File $log -Append
& "$dst\sshd.exe" -t *>&1 | Out-File $log -Append
"TEST_EXIT=$LASTEXITCODE" | Out-File $log -Append
if ($LASTEXITCODE -ne 0) { "FAIL: sshd -t rejected restored config - NOT starting service" | Out-File $log -Append; exit 1 }
try { Start-Service sshd -ErrorAction Stop; "STARTED" | Out-File $log -Append }
catch { "START_FAIL: $_" | Out-File $log -Append; exit 1 }
Start-Sleep -Seconds 2
Get-Process sshd -ErrorAction SilentlyContinue | Select-Object Id,Path | Out-File $log -Append
(Get-Item "$dst\sshd.exe").VersionInfo.ProductVersion | Out-File $log -Append
"DONE $(Get-Date)" | Out-File $log -Append
