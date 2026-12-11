# Approved startup cleanup — elevated only for HKLM Run and the scheduled task.
# Reversible: the exported .reg restores the value; the task is disabled, not deleted.
$ErrorActionPreference = "Continue"
$bk = "C:\Users\litbi\.litt\backups\startup-20261211"
$log = Join-Path $bk "apply-cleanup.log"
function Write-Log([string]$m) {
  "$(Get-Date -Format o)  $m" | Tee-Object -FilePath $log -Append | Out-Null
}

Write-Log "start elevated cleanup (pid $PID)"

# Everything: the service already starts it; remove only the redundant Run value.
try {
  & reg export "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Run" "$bk\run-hklm.reg" /y | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "reg export exited $LASTEXITCODE" }
  Write-Log "backup HKLM Run -> run-hklm.reg"
  & reg delete "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Run" /v Everything /f | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "reg delete exited $LASTEXITCODE" }
  Write-Log "Everything Run value removed (disabled); service untouched"
} catch {
  Write-Log "Everything FAILED: $($_.Exception.Message)"
}

# Ollama duplicate: disable only, never delete.
try {
  $task = Get-ScheduledTask -TaskName "LiTT - Ollama 11434 Startup" -ErrorAction Stop
  Disable-ScheduledTask -TaskName $task.TaskName -ErrorAction Stop | Out-Null
  $state = (Get-ScheduledTask -TaskName $task.TaskName).State
  Write-Log "Ollama duplicate task disabled; state=$state"
} catch {
  Write-Log "Ollama disable FAILED: $($_.Exception.Message)"
}

Write-Log "done"
