#!/bin/bash
# =============================================================================
#  GenClip Studio - fetch ffmpeg/ffprobe for macOS into lib/ffmpeg/
#
#  Optional, but a build without it produces videos that never merge: the app
#  falls back to whatever is on PATH, and a stock Mac has nothing there.
#
#    ./get-ffmpeg-mac.command            fetch if missing
#    ./get-ffmpeg-mac.command --force    replace what is there
# =============================================================================

set -u
cd "$(dirname "$0")/.." || exit 1

export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

pause_and_exit() {
  echo
  read -r -p "  กด Enter เพื่อปิดหน้าต่างนี้ " _
  exit "$1"
}

if ! command -v node >/dev/null 2>&1; then
  echo
  echo "  [x] ไม่พบ Node.js — ติดตั้ง Node 20 ขึ้นไปก่อน (brew install node)"
  pause_and_exit 1
fi

node "mac/tools/get-ffmpeg-mac.mjs" "$@"
pause_and_exit $?
