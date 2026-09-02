// GenClip Studio — macOS entry point.
//
// This is the ONLY file the mac build points Electron at. It exists so nothing
// under electron/ or server/ has to grow a `process.platform === "darwin"`
// branch: everything mac-shaped lives here, and the Windows code stays exactly
// as it is.
//
// It does three things the shared main process cannot do for itself:
//
//   1. Keeps the app's writable state OUT of the .app bundle. A macOS bundle is
//      a signed, read-only-by-convention folder — and one dragged out of a DMG
//      or into /Applications frequently is read-only in fact. server/store.mjs
//      defaults DATA_DIR to <app>/data, which on Windows is the portable folder
//      and is correct there; here it would be inside the bundle. GENCLIP_DATA_DIR
//      is set before anything imports the store, so the store never sees the
//      default.
//   2. Puts a real menu bar back. electron/main.js calls
//      Menu.setApplicationMenu(null) — on Windows that just hides a menu nobody
//      used, but on macOS the menu bar is where Cmd+Q, Cmd+C and Cmd+V come
//      from, so removing it leaves a window you cannot copy out of or quit.
//      The import below runs main.js first, so this replaces its null.
//   3. Gives the dock the GenClip mark when running unpackaged (from source);
//      the packaged build gets it from the bundle's .icns instead.
//
// The import is STATIC, not `await import(...)`, on purpose: a top-level await
// here would let Electron's `ready` event fire while this module is still
// evaluating, and every listener electron/main.js registers would miss it.

import { app, Menu, nativeImage } from "electron";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import "../../electron/main.js";

const HERE = dirname(fileURLToPath(import.meta.url));

// ── where the writable state lives ──────────────────────────────────────────
/**
 * Portable first, per-user second.
 *
 * The mac build ships a `GenClipStudio-Data` folder NEXT TO the .app, which
 * gives the same property the Windows portable folder has: copy the folder to
 * another machine and the settings, the API keys and the queue go with it. Drag
 * the .app out of that folder on its own (into /Applications, say) and there is
 * nothing next to it any more, so it falls back to the standard per-user
 * location instead of writing into the bundle.
 *
 * `app.isPackaged` is false when running from source (`run-mac.command`), where
 * the repo's own data/ is the right answer and this must not interfere.
 */
function chooseDataDir() {
  if (process.env.GENCLIP_DATA_DIR) return "";            // operator's choice wins
  if (!app.isPackaged) return "";                          // dev: repo data/
  // <bundle>/Contents/MacOS/<exe> -> the folder the .app sits in.
  const beside = resolve(dirname(process.execPath), "..", "..", "..");
  const portable = join(beside, "GenClipStudio-Data");
  if (existsSync(portable)) return portable;
  return join(homedir(), "Library", "Application Support", "GenClip Studio", "data");
}

const dataDir = chooseDataDir();
if (dataDir) {
  try { mkdirSync(dataDir, { recursive: true }); } catch { /* reported on first write */ }
  process.env.GENCLIP_DATA_DIR = dataDir;
}

// ── menu bar ────────────────────────────────────────────────────────────────
// Only the roles a document-less app actually needs. Every item here is a
// standard role, so macOS supplies the label in the system language and the
// shortcut users already expect — nothing is hand-wired.
function macMenu() {
  const appName = "GenClip Studio";
  return Menu.buildFromTemplate([
    {
      label: appName,
      submenu: [
        { role: "about", label: `เกี่ยวกับ ${appName}` },
        { type: "separator" },
        { role: "hide", label: `ซ่อน ${appName}` },
        { role: "hideOthers", label: "ซ่อนหน้าต่างอื่น" },
        { role: "unhide", label: "แสดงทั้งหมด" },
        { type: "separator" },
        { role: "quit", label: `ออกจาก ${appName}` },
      ],
    },
    {
      label: "แก้ไข",
      submenu: [
        { role: "undo", label: "เลิกทำ" },
        { role: "redo", label: "ทำซ้ำ" },
        { type: "separator" },
        { role: "cut", label: "ตัด" },
        { role: "copy", label: "คัดลอก" },
        { role: "paste", label: "วาง" },
        { role: "selectAll", label: "เลือกทั้งหมด" },
      ],
    },
    {
      label: "มุมมอง",
      submenu: [
        { role: "reload", label: "โหลดหน้าใหม่" },
        { role: "toggleDevTools", label: "เครื่องมือนักพัฒนา" },
        { type: "separator" },
        { role: "resetZoom", label: "ขนาดปกติ" },
        { role: "zoomIn", label: "ขยาย" },
        { role: "zoomOut", label: "ย่อ" },
        { type: "separator" },
        { role: "togglefullscreen", label: "เต็มจอ" },
      ],
    },
    {
      label: "หน้าต่าง",
      submenu: [
        { role: "minimize", label: "ย่อหน้าต่าง" },
        { role: "zoom", label: "ขยายหน้าต่าง" },
        { role: "close", label: "ปิดหน้าต่าง" },
      ],
    },
  ]);
}

Menu.setApplicationMenu(macMenu());

app.setAboutPanelOptions({
  applicationName: "GenClip Studio",
  applicationVersion: app.getVersion(),
  copyright: "BMKode",
});

// Running from source there is no bundle to take a dock icon from, so the dock
// shows Electron's own. Packaged runs get it from Contents/Resources.
if (!app.isPackaged) {
  const png = join(HERE, "..", "assets", "logo-512.png");
  if (existsSync(png)) {
    try { app.dock?.setIcon(nativeImage.createFromPath(png)); } catch { /* cosmetic */ }
  }
}
