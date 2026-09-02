#!/bin/bash
# =============================================================================
#  GenClip Studio - portable build for macOS
#
#  The counterpart of build-portable.bat. Double-click it in Finder, or run it
#  from a terminal. Produces dist/GenClipStudio-mac/ - a folder holding
#  "GenClip Studio.app" that runs on a Mac with no Node, no npm and no Electron
#  installed. Copy the whole folder anywhere.
#
#  Unlike the .bat this file is allowed to hold Thai: a shell script is read as
#  UTF-8 text, not seeked through by byte offset under a codepage. The human-
#  facing output still lives in mac/tools/build-portable-mac.mjs, so both
#  platforms print the same words from the same place.
#
#  Usage:
#    ./build-portable-mac.command             build
#    ./build-portable-mac.command --verify    re-check an existing build
#    ./build-portable-mac.command --dry-run   list what would ship, write nothing
#    ./build-portable-mac.command --no-sign   skip the ad-hoc signature
# =============================================================================

set -u
cd "$(dirname "$0")/.." || exit 1

# Finder launches this with a login shell, but a Homebrew node installed after
# the shell profile was last written can still be missing from PATH.
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

pause_and_exit() {
  echo
  read -r -p "  กด Enter เพื่อปิดหน้าต่างนี้ " _
  exit "$1"
}

if [ "$(uname)" != "Darwin" ]; then
  echo
  echo "  [x] ไฟล์นี้สำหรับ macOS เท่านั้น — บน Windows ใช้ build-portable.bat"
  pause_and_exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo
  echo "  [x] ไม่พบ Node.js — ติดตั้ง Node 20 ขึ้นไปก่อน"
  echo "      brew install node       (หรือโหลดจาก https://nodejs.org)"
  pause_and_exit 1
fi

# Electron lives in node_modules and is the base of the .app. A node_modules
# copied over from a Windows machine has electron.exe and no Electron.app, which
# is why this checks for the bundle rather than for the folder.
if [ ! -d "node_modules/electron/dist/Electron.app" ]; then
  echo
  echo "  [!] ยังไม่มี Electron ของ macOS - กำลังรัน npm install"
  echo
  if [ -f "node_modules/electron/dist/electron.exe" ]; then
    echo "  [!] node_modules ที่มีอยู่เป็นของ Windows - ลบทิ้งก่อน"
    rm -rf node_modules
  fi
  npm install || { echo; echo "  [x] npm install ไม่สำเร็จ - ดู error ด้านบน"; pause_and_exit 1; }
fi

# Regenerate the icon so the .app, the dock and the bundle can never drift apart
# from mac/tools/make-icns.mjs.
node "mac/tools/make-icns.mjs" || { echo; echo "  [x] สร้างไอคอนไม่สำเร็จ"; pause_and_exit 1; }

# The same syntax check the repo runs on Windows, plus the mac-only files that
# `npm run check` does not know about. Shipping a build that cannot parse is the
# one failure worth catching before copying 300 MB.
npm run check || { echo; echo "  [x] npm run check ไม่ผ่าน - แก้ error ด้านบนก่อน"; pause_and_exit 1; }
for f in mac/app/main-mac.js mac/tools/*.mjs; do
  node --check "$f" || { echo; echo "  [x] $f มี syntax error"; pause_and_exit 1; }
done

node "mac/tools/build-portable-mac.mjs" "$@" || pause_and_exit 1

pause_and_exit 0
