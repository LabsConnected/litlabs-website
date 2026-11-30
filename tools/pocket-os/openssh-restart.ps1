$log = 'C:\Users\litbi\Downloads\openssh-restart.log'
"START $(Get-Date)" | Out-File $log
Stop-Service sshd -Force -ErrorAction SilentlyContinue
Get-Process sshd,sshd-session,sshd-auth -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 3
try { Start-Service sshd -ErrorAction Stop; "STARTED" | Out-File $log -Append }
catch { "START_FAIL: $_" | Out-File $log -Append }
Start-Sleep -Seconds 2
Get-Process sshd -ErrorAction SilentlyContinue | Select-Object Id,Path | Out-File $log -Append
"DONE $(Get-Date)" | Out-File $log -Append
