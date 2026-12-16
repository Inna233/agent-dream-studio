param(
  [switch]$Uninstall,
  [switch]$CheckOnly,
  [string]$DesktopDir = [Environment]::GetFolderPath('Desktop'),
  [string]$StartMenuDir = (Join-Path ([Environment]::GetFolderPath('StartMenu')) 'Programs')
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$vbsPath = Join-Path $root 'scripts\launch-silent.vbs'
$iconPath = Join-Path $root 'assets\codex-dream.ico'
$wscriptPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
$shortcutName = 'Codex Dream.lnk'

$targets = @(
  @{ Scope = 'Desktop'; Path = (Join-Path $DesktopDir $shortcutName) },
  @{ Scope = 'StartMenu'; Path = (Join-Path $StartMenuDir $shortcutName) }
)

if ($CheckOnly) {
  $wsh = New-Object -ComObject WScript.Shell
  $result = @()
  foreach ($t in $targets) {
    $exists = Test-Path -LiteralPath $t.Path
    $entry = [ordered]@{
      scope = $t.Scope
      path = $t.Path
      exists = $exists
      targetPath = $null
      arguments = $null
      iconLocation = $null
      workingDirectory = $null
    }
    if ($exists) {
      $sc = $wsh.CreateShortcut($t.Path)
      $entry.targetPath = $sc.TargetPath
      $entry.arguments = $sc.Arguments
      $entry.iconLocation = $sc.IconLocation
      $entry.workingDirectory = $sc.WorkingDirectory
    }
    $result += $entry
  }
  Write-Output ($result | ConvertTo-Json -Depth 4)
  exit 0
}

if ($Uninstall) {
  foreach ($t in $targets) {
    if (Test-Path -LiteralPath $t.Path) {
      Remove-Item -LiteralPath $t.Path -Force
      Write-Host ("[REMOVED] " + $t.Scope + ": " + $t.Path) -ForegroundColor Yellow
    } else {
      Write-Host ("[SKIP] Not present (" + $t.Scope + "): " + $t.Path) -ForegroundColor DarkGray
    }
  }
  exit 0
}

if (-not (Test-Path -LiteralPath $vbsPath)) {
  throw "Missing silent launcher wrapper: $vbsPath"
}

# If assets\codex-dream.ico is not present (e.g. fresh git clone), try extracting the native Codex app icon locally
if (-not (Test-Path -LiteralPath $iconPath)) {
  try {
    $pkg = Get-AppxPackage -Name '*Codex*' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($pkg -and $pkg.InstallLocation) {
      $codexExe = Join-Path $pkg.InstallLocation 'app\Codex.exe'
      if (Test-Path -LiteralPath $codexExe) {
        Add-Type -AssemblyName System.Drawing
        $ico = [System.Drawing.Icon]::ExtractAssociatedIcon($codexExe)
        if ($ico) {
          New-Item -ItemType Directory -Force -Path (Split-Path -Parent $iconPath) | Out-Null
          $fs = [System.IO.File]::Open($iconPath, [System.IO.FileMode]::Create)
          try { $ico.Save($fs) } finally { $fs.Dispose(); $ico.Dispose() }
        }
      }
    }
  } catch {
    # Optional native icon extraction failed; fall back cleanly to default icon
  }
}

$wsh = New-Object -ComObject WScript.Shell
foreach ($t in $targets) {
  $parentDir = Split-Path -Parent $t.Path
  if (-not (Test-Path -LiteralPath $parentDir)) {
    New-Item -ItemType Directory -Force -Path $parentDir | Out-Null
  }
  $sc = $wsh.CreateShortcut($t.Path)
  $sc.TargetPath = $wscriptPath
  $sc.Arguments = ('//Nologo "' + $vbsPath + '"')
  $sc.WorkingDirectory = $root
  $sc.Description = 'Codex Dream Studio (Themed Codex Desktop)'
  $sc.WindowStyle = 1
  if (Test-Path -LiteralPath $iconPath) {
    $sc.IconLocation = ($iconPath + ',0')
  }
  $sc.Save()
  Write-Host ("[OK] Installed " + $t.Scope + " shortcut: " + $t.Path) -ForegroundColor Green
}