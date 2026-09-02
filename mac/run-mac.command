#!/bin/bash
# =============================================================================
#  GenClip Studio - run from source on macOS
#
#  The counterpart of electron.bat / watchdog.bat. Runs the app straight out of
#  the repo (no build step), restarting it when server/ or shared/ changes.
#
#  Usage:
#    ./run-mac.command            Electron desktop app  (hosts its own bridge)
#    ./run-mac.command web        bridge + open the browser
#    ./run-mac.command headless   bridge only, no window
#    ./run-mac.command dev        like web, plus per-fetch debug logging
#
#  tools/watchdog.mjs is shared with Windows and already knows how to open a
#  browser with `open` on macOS, so there is no mac-only copy of it. What this
#  wrapper adds is the parts a .bat cannot carry: the login-shell PATH, the
#  Windows-node_modules check, and defaulting to app mode.
#
#  Note: running from source uses the repo's own data/ folder, NOT the one a
#  built .app uses. The two never share settings - see mac/app/main-mac.js.
# =============================================================================

set -u
cd "$(dirname "$0")/.." || exit 1

export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

pause_and_exit() {
  echo
  read -r -p "  กด Enter เพื่อปิดหน้าต่างนี้ " _
  exit "$1"
}

if [ "$(uname)" != "Darwin" ]; then
  echo
  echo "  [x] ไฟล์นี้สำหรับ macOS เท่านั้น — บน Windows ใช้ electron.bat"
  pause_and_exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo
  echo "  [x] ไม่พบ Node.js — ติดตั้ง Node 20 ขึ้นไปก่อน"
  echo "      brew install node       (หรือโหลดจาก https://nodejs.org)"
  pause_and_exit 1
fi

MODE="${1:-app}"

if [ "$MODE" = "app" ] && [ ! -d "node_modules/electron/dist/Electron.app" ]; then
  echo
  echo "  [!] ยังไม่มี Electron ของ macOS - กำลังรัน npm install"
  echo
  if [ -f "node_modules/electron/dist/electron.exe" ]; then
    echo "  [!] node_modules ที่มีอยู่เป็นของ Windows - ลบทิ้งก่อน"
    rm -rf node_modules
  fi
  npm install || { echo; echo "  [x] npm install ไม่สำเร็จ"; pause_and_exit 1; }
fi

# The dock icon for source runs comes from mac/assets/logo-512.png; generate it
# once if this is a fresh clone.
[ -f "mac/assets/logo-512.png" ] || node "mac/tools/make-icns.mjs"

node "tools/watchdog.mjs" "$MODE"
CODE=$?

echo
if [ "$CODE" -eq 0 ]; then
  echo "  [watchdog] หยุดแล้ว - ปิดหน้าต่างนี้ได้ หรือรัน run-mac.command ใหม่"
else
  echo "  [watchdog] จบด้วยรหัส $CODE - ดู error ด้านบน"
fi
pause_and_exit "$CODE"
