$log = 'C:\Users\litbi\Downloads\openssh-swap.log'
"START $(Get-Date)" | Out-File $log
Stop-Service sshd -Force -ErrorAction SilentlyContinue
Get-Process sshd,sshd-session,sshd-auth -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 3
robocopy 'C:\Users\litbi\Downloads\openssh-10.4\OpenSSH-Win64' 'C:\Program Files\OpenSSH' /E /R:2 /W:1 /NFL /NDL /NJH /NJS *>&1 | Out-File $log -Append
& 'C:\Program Files\OpenSSH\sshd.exe' -t *>&1 | Out-File $log -Append
"TEST_EXIT=$LASTEXITCODE" | Out-File $log -Append
try { Start-Service sshd -ErrorAction Stop; "STARTED" | Out-File $log -Append }
catch { "START_FAIL: $_" | Out-File $log -Append }
"DONE $(Get-Date)" | Out-File $log -Append
