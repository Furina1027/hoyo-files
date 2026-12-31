@echo off
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\launcher.ps1" start
if errorlevel 1 (
  pause
  exit /b 1
)
exit /b 0
