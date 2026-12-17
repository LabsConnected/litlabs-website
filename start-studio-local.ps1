<#
  Local testing launcher — studio-truth-lane-20261216 candidate.

  Starts the Studio dev server (and the terminal server, if it is not
  already running) on this worktree's dedicated ports (3101 / 4101),
  local-only: unsets every cloud AI provider key for the launched
  process so the local/small lane (litt-coder:32k via Ollama) is the
  only route, and pins TERMINAL_WORKSPACE_ROOT explicitly — a
  Windows user-level env var was previously found to win over the
  .env.local value for the terminal server's workspace-root constant,
  which is resolved at module load time before dotenv can act.

  Usage: right-click -> Run with PowerShell, or:
    pwsh -File start-studio-local.ps1
#>

$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$DevPort = 3101
$TerminalPort = 4101
$WorkspaceRoot = "$env:LOCALAPPDATA\Temp\littree-workspaces-studio-truth-lane-20261216"

function Stop-Port([int]$Port) {
    $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    foreach ($c in $conns) {
        try {
            Write-Host "Stopping process $($c.OwningProcess) on port $Port..."
            Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
        } catch {}
    }
}

Write-Host "=== LiTT Studio local testing candidate ==="
Write-Host "Worktree: $PSScriptRoot"
Write-Host ""

# --- Dev server (3101) ---------------------------------------------
Write-Host "Stopping anything on port $DevPort..."
Stop-Port -Port $DevPort
Start-Sleep -Seconds 1

Remove-Item ".dev-$DevPort.log" -ErrorAction SilentlyContinue
New-Item -ItemType File -Path ".dev-$DevPort.log" | Out-Null

# Local-only: no cloud AI provider keys reach this process, so the
# local/small lane is the only eligible route.
Remove-Item Env:\GEMINI_API_KEY -ErrorAction SilentlyContinue
Remove-Item Env:\GOOGLE_API_KEY -ErrorAction SilentlyContinue
Remove-Item Env:\GROQ_API_KEY -ErrorAction SilentlyContinue
Remove-Item Env:\OPENAI_API_KEY -ErrorAction SilentlyContinue
$env:TERMINAL_WORKSPACE_ROOT = $WorkspaceRoot

Write-Host "Starting dev server on port $DevPort (local-only)..."
$devProc = Start-Process -FilePath "node" `
    -ArgumentList "scripts/dev-network.mjs", "--turbo", "-p", "$DevPort" `
    -RedirectStandardOutput ".dev-$DevPort.log" -RedirectStandardError ".dev-$DevPort.log.err" `
    -PassThru -NoNewWindow

$ready = $false
for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 1
    if ((Get-Content ".dev-$DevPort.log" -ErrorAction SilentlyContinue) -match "Ready in") {
        $ready = $true
        break
    }
}
if (-not $ready) {
    Write-Warning "Dev server did not report ready within 30s — check .dev-$DevPort.log"
} else {
    Write-Host "Dev server ready (pid $($devProc.Id))."
}

# --- Terminal server (4101) -----------------------------------------
$terminalUp = Get-NetTCPConnection -LocalPort $TerminalPort -State Listen -ErrorAction SilentlyContinue
if ($terminalUp) {
    Write-Host "Terminal server already running on port $TerminalPort — leaving it as is."
} else {
    Write-Host "Starting terminal server on port $TerminalPort..."
    $env:TERMINAL_SERVER_PORT = "$TerminalPort"
    Start-Process -FilePath "pnpm" -ArgumentList "terminal:dev" `
        -RedirectStandardOutput ".terminal-server-$TerminalPort.log" -RedirectStandardError ".terminal-server-$TerminalPort.log.err" `
        -NoNewWindow
    Start-Sleep -Seconds 3
}

Write-Host ""
Write-Host "=== Ready ==="
Write-Host "Studio:  http://localhost:$DevPort"
Write-Host "Sign in with your own account in the browser."
Write-Host "Logs:    .dev-$DevPort.log  /  .terminal-server-$TerminalPort.log"
Write-Host ""
Write-Host "To stop: Stop-Process -Id $($devProc.Id)  (and the terminal server process, if you started it)"
