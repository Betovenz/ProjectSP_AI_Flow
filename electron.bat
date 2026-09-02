@echo off
rem ===========================================================================
rem  GenClip Studio - Electron desktop app launcher
rem
rem  ASCII ONLY. Do not put Thai (or any non-ASCII) text in this file: cmd.exe
rem  parses a .bat with whatever codepage is active and seeks by BYTE offset,
rem  so a `chcp 65001` partway through makes it mis-split every multi-byte line
rem  after it and try to run the fragments as commands.
rem
rem  Thin wrapper around watchdog.bat's "app" mode (Electron window hosting
rem  its own bridge) so double-clicking this file launches the desktop app.
rem ===========================================================================

setlocal EnableExtensions
cd /d "%~dp0"

call "watchdog.bat" app %*
exit /b %ERRORLEVEL%
