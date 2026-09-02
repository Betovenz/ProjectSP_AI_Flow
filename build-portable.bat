@echo off
rem ===========================================================================
rem  GenClip Studio - portable build
rem
rem  ASCII ONLY. Do not put Thai (or any non-ASCII) text in this file: cmd.exe
rem  parses a .bat with whatever codepage is active and seeks by BYTE offset,
rem  so a `chcp 65001` partway through makes it mis-split every multi-byte line
rem  after it and try to run the fragments as commands. All human-facing text
rem  lives in tools/build-portable.mjs, which Node prints as UTF-8 at runtime.
rem
rem  Produces dist\GenClipStudio\ - a folder that runs on a PC with no Node,
rem  no npm and no Electron installed. Copy the whole folder anywhere.
rem
rem  Usage:
rem    build-portable.bat            build
rem    build-portable.bat --verify   re-check an existing build, change nothing
rem ===========================================================================

setlocal EnableExtensions
cd /d "%~dp0"

chcp 65001 >nul 2>&1

where node >nul 2>&1
if errorlevel 1 (
  echo.
  echo   [x] Node.js not found. Install Node 20+ from https://nodejs.org
  echo.
  pause
  exit /b 1
)

rem Electron lives in node_modules and is the base of the portable folder.
if not exist "node_modules\electron\dist\electron.exe" (
  echo.
  echo   [!] Electron is missing - running npm install first.
  echo.
  call npm install
  if errorlevel 1 (
    echo.
    echo   [x] npm install failed - see the error above.
    echo.
    pause
    exit /b 1
  )
)

rem Regenerate the logo so the exe icon, the window icon and the extension
rem button can never drift apart from tools/make-logo.mjs.
node "tools\make-logo.mjs"
if errorlevel 1 goto :died

rem Same syntax check the repo runs in `npm run check`. Shipping a build that
rem cannot parse is the one failure worth catching before copying 300 MB.
call npm run check
if errorlevel 1 (
  echo.
  echo   [x] npm run check failed - build stopped. Fix the errors above.
  echo.
  pause
  exit /b 1
)

node "tools\build-portable.mjs" %*
set "CODE=%ERRORLEVEL%"
if not "%CODE%"=="0" goto :died

echo.
pause
exit /b 0

:died
echo.
echo   [x] build failed - see the error above.
echo.
pause
exit /b 1
