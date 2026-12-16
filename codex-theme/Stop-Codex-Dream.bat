@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js was not found in PATH.
  pause
  exit /b 1
)
node "%~dp0scripts\launch-codex-dream.mjs" --stop
set "EC=%ERRORLEVEL%"
if not "%EC%"=="0" (
  echo [ERROR] Stop failed with exit code %EC%.
  pause
  exit /b %EC%
)
ping -n 3 127.0.0.1 >nul
exit /b 0
