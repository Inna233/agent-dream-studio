[CmdletBinding()]
param(
  [string]$AntigravityDir = (Join-Path $env:LOCALAPPDATA 'Programs\antigravity'),
  [switch]$Restart,
  [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}

$ResourcesDir = Join-Path $AntigravityDir 'resources'
$ShimDir = Join-Path $ResourcesDir 'app'
$AsarPath = Join-Path $ResourcesDir 'app.asar'
$OrigAsarPath = Join-Path $ResourcesDir 'app-orig.asar'
$ExePath = Join-Path $AntigravityDir 'Antigravity.exe'

if ($CheckOnly) {
  Write-Host "[OK] 卸载脚本检查通过: $AntigravityDir" -ForegroundColor Green
  exit 0
}

$running = @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue)
if ($running.Count -gt 0) {
  if ($Restart) {
    Write-Host "[1/3] 正在关闭 Antigravity..." -ForegroundColor Cyan
    foreach ($p in $running) { try { [void]$p.CloseMainWindow() } catch {} }
    $deadline = (Get-Date).AddSeconds(8)
    while ((Get-Date) -lt $deadline) {
      if (@(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue).Count -eq 0) { break }
      Start-Sleep -Milliseconds 300
    }
    @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue) | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 600
  } else {
    throw "检测到 Antigravity 正在运行。请先关闭 Antigravity，或加 -Restart 参数（或直接双击 一键卸载恢复原版.bat）。"
  }
}

if (Test-Path $ShimDir) {
  $markerA = Join-Path $ShimDir 'theme-root.json'
  $markerB = Join-Path $ShimDir 'bootstrap.js'
  if (-not (Test-Path $markerA) -and -not (Test-Path $markerB)) {
    throw "安全中止: $ShimDir 中未发现 Dream Studio 引导层标记，拒绝删除。"
  }
  Remove-Item -Path $ShimDir -Recurse -Force
}

if (Test-Path $OrigAsarPath) {
  if (Test-Path $AsarPath) {
    # A newer stock app.asar was already installed by auto-update; keep it and remove old backup.
    Remove-Item -Path $OrigAsarPath -Force
  } else {
    $restored = $false
    $lastErr = $null
    for ($attempt = 1; $attempt -le 12; $attempt++) {
      try {
        Move-Item -Path $OrigAsarPath -Destination $AsarPath -Force -ErrorAction Stop
        $restored = $true
        break
      } catch {
        $lastErr = $_
        if ($Restart) {
          @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue) | Stop-Process -Force -ErrorAction SilentlyContinue
        }
        Start-Sleep -Milliseconds 450
      }
    }
    if (-not $restored) {
      throw "无法将 app-orig.asar 恢复为 app.asar: $($lastErr.Exception.Message)"
    }
  }
}

if (-not (Test-Path $AsarPath)) {
  throw "警告: 未找到 $AsarPath，请检查 Antigravity 安装完整性。"
}

Write-Host "[OK] 已彻底卸载引导层并恢复 100% 原版 app.asar。" -ForegroundColor Green
Write-Host "     你的主题库与配置保存在工作区，未被删除。"

if ($Restart -and (Test-Path $ExePath)) {
  Write-Host "[3/3] 正在重新启动原版 Antigravity..." -ForegroundColor Cyan
  Start-Process -FilePath $ExePath | Out-Null
}
