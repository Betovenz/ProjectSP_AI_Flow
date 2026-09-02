@echo off
rem ===========================================================================
rem  GenClip Studio - watchdog launcher
rem
rem  ASCII ONLY. Do not put Thai (or any non-ASCII) text in this file: cmd.exe
rem  parses a .bat with whatever codepage is active and seeks by BYTE offset,
rem  so a `chcp 65001` partway through makes it mis-split every multi-byte line
rem  after it and try to run the fragments as commands. All human-facing text
rem  lives in tools/watchdog.mjs, which Node prints as UTF-8 at runtime.
rem
rem  Usage:
rem    watchdog.bat            bridge + open the browser  (default)
rem    watchdog.bat app        Electron desktop app       (hosts its own bridge)
rem    watchdog.bat headless   bridge only, no window
rem    watchdog.bat dev        like default, plus per-fetch debug logging
rem ===========================================================================

setlocal EnableExtensions
cd /d "%~dp0"

rem UTF-8 console so the Thai log lines Node prints render instead of turning
rem into mojibake. If they still show as boxes the console FONT lacks Thai
rem glyphs - use Windows Terminal rather than the legacy console host.
chcp 65001 >nul 2>&1

where node >nul 2>&1
if errorlevel 1 (
  echo.
  echo   [x] Node.js not found. Install Node 20+ from https://nodejs.org
  echo.
  pause
  exit /b 1
)

node "tools\watchdog.mjs" %*
set "CODE=%ERRORLEVEL%"

rem ALWAYS hold the window. It used to pause only on a non-zero exit, which meant
rem any clean stop made the window vanish the instant it happened - indistinguishable
rem from "it closed itself", with the reason scrolled away before it could be read.
rem A stop worth making is a stop worth seeing.
echo.
if "%CODE%"=="0" (
  echo   [watchdog] stopped. Close this window, or run watchdog.bat again to restart.
) else (
  echo   [watchdog] exited with code %CODE% - see the error above.
)
pause
exit /b %CODE%
