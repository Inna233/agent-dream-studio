@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install.ps1" -Restart %*
set "EC=%ERRORLEVEL%"
if not "%EC%"=="0" (
  echo.
  echo [ERROR] Install failed with exit code %EC%.
  pause
  exit /b %EC%
)
ping -n 3 127.0.0.1 >nul
exit /b 0
