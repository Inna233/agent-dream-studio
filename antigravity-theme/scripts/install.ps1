[CmdletBinding()]
param(
  [string]$AntigravityDir = (Join-Path $env:LOCALAPPDATA 'Programs\antigravity'),
  [switch]$Restart,
  [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}

$ThemeRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$ResourcesDir = Join-Path $AntigravityDir 'resources'
$AsarPath = Join-Path $ResourcesDir 'app.asar'
$OrigAsarPath = Join-Path $ResourcesDir 'app-orig.asar'
$ExePath = Join-Path $AntigravityDir 'Antigravity.exe'
$ShimDir = Join-Path $ResourcesDir 'app'
$ShimBootstrapSrc = Join-Path $ThemeRoot 'shim\bootstrap.js'

if (-not (Test-Path $ExePath)) {
  throw "未在 $AntigravityDir 找到 Antigravity.exe，请检查安装路径。"
}
if (-not (Test-Path $ShimBootstrapSrc)) {
  throw "缺少引导脚本: $ShimBootstrapSrc"
}

$hasStockAsar = Test-Path $AsarPath
$hasOrigAsar = Test-Path $OrigAsarPath
if (-not $hasStockAsar -and -not $hasOrigAsar) {
  throw "未找到 app.asar 或 app-orig.asar，安装目录可能不完整。"
}

if ($CheckOnly) {
  Write-Host "[OK] 环境检查通过: $AntigravityDir (stockAsar=$hasStockAsar, origAsar=$hasOrigAsar)" -ForegroundColor Green
  exit 0
}

# If Antigravity is running:
# - With -Restart, always close running instances so updated shim/engine takes effect cleanly.
# - Without -Restart, only block when we must rename app.asar -> app-orig.asar.
$running = @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue)
if ($running.Count -gt 0) {
  if ($Restart) {
    Write-Host "[1/4] 正在平滑关闭当前 Antigravity 进程..." -ForegroundColor Cyan
    foreach ($p in $running) {
      try { [void]$p.CloseMainWindow() } catch {}
    }
    $deadline = (Get-Date).AddSeconds(8)
    while ((Get-Date) -lt $deadline) {
      if (@(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue).Count -eq 0) { break }
      Start-Sleep -Milliseconds 300
    }
    $stillRunning = @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue)
    if ($stillRunning.Count -gt 0) {
      $stillRunning | Stop-Process -Force -ErrorAction SilentlyContinue
      Start-Sleep -Milliseconds 600
    }
  } elseif ($hasStockAsar) {
    Write-Host "[提示] 检测到 Antigravity 正在运行，且需要先将 app.asar 改名为 app-orig.asar 才能激活引导层。" -ForegroundColor Yellow
    Write-Host "       为避免打断你当前会话，本次不会强行关闭进程。"
    Write-Host "       请使用以下任一方式完成激活："
    Write-Host "       1) 双击运行: $ThemeRoot\激活主题并重启Antigravity.bat" -ForegroundColor Green
    Write-Host "       2) 或先手动退出 Antigravity，再运行: powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`"" -ForegroundColor Green
    exit 0
  }
}

# Pick authoritative source asar:
# - If stock app.asar exists (fresh install OR after an official Antigravity auto-update!), promote it to app-orig.asar.
$sourceAsarForMeta = if ($hasStockAsar) { $AsarPath } else { $OrigAsarPath }
$asarHashBefore = (Get-FileHash -Path $sourceAsarForMeta -Algorithm SHA256).Hash

$env:AGY_ASAR_PATH = $sourceAsarForMeta
$metaJson = @'
const fs = require('fs');
const asarPath = process.env.AGY_ASAR_PATH;
const fd = fs.openSync(asarPath, 'r');
const hdrLenBuf = Buffer.alloc(16);
fs.readSync(fd, hdrLenBuf, 0, 16, 0);
const headerSize = hdrLenBuf.readUInt32LE(4) + 8;
const jsonLen = hdrLenBuf.readUInt32LE(12);
const jsonBuf = Buffer.alloc(jsonLen);
fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
const header = JSON.parse(jsonBuf.toString('utf8'));
const entry = header.files && header.files['package.json'];
if (!entry || entry.offset === undefined) {
  fs.closeSync(fd);
  process.exit(2);
}
const buf = Buffer.alloc(entry.size);
fs.readSync(fd, buf, 0, entry.size, headerSize + Number(entry.offset));
fs.closeSync(fd);
const pkg = JSON.parse(buf.toString('utf8'));
console.log(JSON.stringify({
  name: pkg.name || 'antigravity',
  productName: pkg.productName || 'Antigravity',
  version: pkg.version || '2.41.1'
}));
'@ | node -
Remove-Item Env:AGY_ASAR_PATH -ErrorAction SilentlyContinue

if ($LASTEXITCODE -ne 0 -or -not $metaJson) {
  throw "无法从原版 asar 读取版本元数据。"
}
$meta = $metaJson | ConvertFrom-Json

# Move stock app.asar -> app-orig.asar with backup + retry for brief Windows handle release delay
if ($hasStockAsar) {
  $moved = $false
  $lastErr = $null
  $backupOrigPath = "$OrigAsarPath.bak"
  for ($attempt = 1; $attempt -le 12; $attempt++) {
    $backedUp = $false
    try {
      if (Test-Path $backupOrigPath) {
        Remove-Item -Path $backupOrigPath -Force -ErrorAction Stop
      }
      if (Test-Path $OrigAsarPath) {
        Move-Item -Path $OrigAsarPath -Destination $backupOrigPath -Force -ErrorAction Stop
        $backedUp = $true
      }
      Move-Item -Path $AsarPath -Destination $OrigAsarPath -Force -ErrorAction Stop
      if ($backedUp -and (Test-Path $backupOrigPath)) {
        Remove-Item -Path $backupOrigPath -Force -ErrorAction SilentlyContinue
      }
      $moved = $true
      break
    } catch {
      $lastErr = $_
      if ($backedUp -and -not (Test-Path $OrigAsarPath) -and (Test-Path $backupOrigPath)) {
        try { Move-Item -Path $backupOrigPath -Destination $OrigAsarPath -Force -ErrorAction Stop } catch {}
      }
      if ($Restart) {
        @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue) | Stop-Process -Force -ErrorAction SilentlyContinue
      }
      Start-Sleep -Milliseconds 450
    }
  }
  if (-not $moved) {
    throw "无法将 app.asar 改名为 app-orig.asar（文件可能仍被占用）: $($lastErr.Exception.Message)"
  }
}

# Write minimal 3-file shim in resources\app\
New-Item -ItemType Directory -Force -Path $ShimDir | Out-Null

$shimPkg = [ordered]@{
  name        = $meta.name
  productName = $meta.productName
  version     = $meta.version
  description = 'Antigravity Dream Studio - Zero-Touch Bootstrap Shim'
  main        = 'bootstrap.js'
}
$shimPkgJson = ($shimPkg | ConvertTo-Json -Depth 4) + "`n"
[System.IO.File]::WriteAllText((Join-Path $ShimDir 'package.json'), $shimPkgJson, (New-Object System.Text.UTF8Encoding($false)))

$pointerJson = (([ordered]@{ themeRoot = $ThemeRoot } | ConvertTo-Json -Depth 2)) + "`n"
[System.IO.File]::WriteAllText((Join-Path $ShimDir 'theme-root.json'), $pointerJson, (New-Object System.Text.UTF8Encoding($false)))

Copy-Item -Path $ShimBootstrapSrc -Destination (Join-Path $ShimDir 'bootstrap.js') -Force

$asarHashAfter = (Get-FileHash -Path $OrigAsarPath -Algorithm SHA256).Hash
if ($asarHashBefore -ne $asarHashAfter) {
  throw "校验异常: 原版 asar 哈希发生变化！"
}

Write-Host "[OK] Antigravity Dream Studio 零侵入引导层已激活！" -ForegroundColor Green
Write-Host "     引导目录 : $ShimDir"
Write-Host "     原版归档 : $OrigAsarPath (内容 0 字节改动, SHA256 前 16 位: $($asarHashAfter.Substring(0, 16)))"
Write-Host "     同步版本 : $($meta.productName) $($meta.version)"

if ($Restart) {
  Write-Host "[4/4] 正在正常启动 Antigravity（无需任何启动参数）..." -ForegroundColor Cyan
  Start-Process -FilePath $ExePath | Out-Null
}
