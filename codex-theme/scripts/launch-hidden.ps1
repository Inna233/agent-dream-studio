param(
  [switch]$Silent,
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$ExtraArgs
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$script = Join-Path $root 'scripts\launch-codex-dream.mjs'
$statusFile = Join-Path $root 'cache\runtime-status.json'
$logFile = Join-Path $root 'cache\launcher.log'

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  if (-not $Silent) {
    Write-Host '[ERROR] Node.js was not found in PATH. Please install Node.js 22+ first.' -ForegroundColor Red
  }
  exit 1
}

# Forward explicit control flags (--check / --stop / --activate-existing) directly without hidden spawn
$isControlMode = $false
$profileArgs = @()
if ($ExtraArgs -and $ExtraArgs.Count -gt 0) {
  for ($idx = 0; $idx -lt $ExtraArgs.Count; $idx++) {
    $a = [string]$ExtraArgs[$idx]
    if ($a -ieq '--check' -or $a -ieq '--stop' -or $a -ieq '--activate-existing') {
      $isControlMode = $true
    }
    if ($a -ieq '--profile' -and ($idx + 1) -lt $ExtraArgs.Count) {
      $profileArgs = @('--profile', [string]$ExtraArgs[$idx + 1])
    }
  }
}

if ($isControlMode) {
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $nodeCmd.Source $script @ExtraArgs
    exit $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevPref
  }
}

# Preflight check (scope ErrorActionPreference=Continue around native CLI so stderr warnings never throw in PS 5.1)
try {
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $chkRaw = & $nodeCmd.Source $script --check @profileArgs 2>$null
  } finally {
    $ErrorActionPreference = $prevPref
  }
  if ($chkRaw) {
    $chk = ($chkRaw -join "`n") | ConvertFrom-Json
    if ($chk.activeDream -and $chk.activeDream.launcherAlive) {
      if (-not $Silent) {
        Write-Host ("[OK] Codex Dream Studio is already running on 127.0.0.1:" + $chk.activeDream.cdpPort + " (PID=" + $chk.activeDream.codexPid + "). Bringing window to front...") -ForegroundColor Green
      }
      $prevPref2 = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        & $nodeCmd.Source $script --activate-existing @profileArgs 2>$null
      } finally {
        $ErrorActionPreference = $prevPref2
      }
      if (-not $Silent) {
        Start-Sleep -Seconds 2
      }
      exit 0
    }
    if ($chk.officialCodexCount -gt 0 -and -not $Silent) {
      Write-Host '[NOTE] Official Codex is currently running. Launching Codex Dream Studio in isolated CDP profile (official instance untouched).' -ForegroundColor Yellow
      Write-Host '[TIP] To avoid "open in another app" lock banners, quit official Codex (including its tray icon) or pass --replace-official.' -ForegroundColor Yellow
    }
  }
} catch {
  # Non-fatal preflight check
}

if (-not $Silent) {
  Write-Host '[Codex Dream Studio] Starting Codex Desktop with CDP theme engine...' -ForegroundColor Cyan
}

$rawArgs = @($script, '--quiet')
if ($ExtraArgs -and $ExtraArgs.Count -gt 0) {
  $rawArgs += $ExtraArgs
}
# Quote arguments safely for Windows PowerShell 5.1 Start-Process (handles spaces & quotes in paths)
$quotedArgString = ($rawArgs | ForEach-Object {
  $s = [string]$_
  if ($s -match '[\s"]') {
    '"' + ($s -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
  } else {
    $s
  }
}) -join ' '

$proc = Start-Process -FilePath $nodeCmd.Source -ArgumentList $quotedArgString -WorkingDirectory $root -WindowStyle Hidden -PassThru
# Cache Handle immediately so PowerShell 5.1 always populates $proc.ExitCode upon exit
$null = $proc.Handle

$ok = $false
# Poll up to 34s (85 * 400ms), safely exceeding launch-codex-dream.mjs's 30s CDP startup timeout
for ($i = 0; $i -lt 85; $i++) {
  Start-Sleep -Milliseconds 400
  if ($proc.HasExited) {
    # ExitCode 0 means launcher focused an already-running Dream instance and exited cleanly
    if ($proc.ExitCode -eq 0) {
      $ok = $true
    }
    break
  }
  if (Test-Path $statusFile) {
    try {
      $st = Get-Content $statusFile -Raw | ConvertFrom-Json
      if ($st.running -eq $true -and ($st.starting -ne $true) -and $st.launcherPid -eq $proc.Id) {
        $ok = $true
        break
      }
    } catch {
      # File may be mid-rename
    }
  }
}

if ($ok) {
  if (-not $Silent) {
    Write-Host '[OK] Codex Dream Studio is active! Press Alt+T in Codex for panel, Alt+P for Peek.' -ForegroundColor Green
    Start-Sleep -Seconds 2
  }
  exit 0
}

if (-not $Silent) {
  Write-Host '[ERROR] Codex Dream Studio failed to initialize.' -ForegroundColor Red
  if (Test-Path $logFile) {
    Write-Host '--- Recent launcher.log ---' -ForegroundColor Yellow
    Get-Content $logFile -Tail 25
  }
}
exit 1
