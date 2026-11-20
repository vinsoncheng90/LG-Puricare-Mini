@echo off
setlocal
cd /d "%~dp0"
title PuriCare Mini Web Server

if not exist "%~dp0index.html" (
  echo ERROR: index.html was not found.
  echo Extract the complete ZIP folder before running this file.
  goto finish
)

if not exist "%~dp0server.ps1" (
  echo ERROR: server.ps1 was not found.
  goto finish
)

set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS%" (
  echo ERROR: Windows PowerShell was not found.
  goto finish
)

echo Starting PuriCare Mini Web server...
echo Keep this window open while using the website.
echo URL: http://localhost:8000/
echo.
"%PS%" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0server.ps1"
echo.
echo Server process ended. Exit code: %ERRORLEVEL%

:finish
echo.
echo Press any key to close this window.
pause >nul
endlocal
