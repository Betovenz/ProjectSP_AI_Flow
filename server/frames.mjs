// Overlay frame artwork — the operator's own PNGs, either one file per slot or a
// folder per slot that a frame is drawn from at random.
//
// Two capabilities live here because both need something the plain-browser build
// cannot do:
//
//   • listing a folder — the server can read any path, but the RENDERER cannot
//     hand it one. A browser's <input type="file" webkitdirectory> gives file
//     objects and a relative path, never the absolute directory, so the path has
//     to come from somewhere else: either typed, or from a native dialog.
//   • the native dialog itself, which only exists when the bridge is running
//     inside the Electron main process (see electron/main.js).
//
// The picker is registered the same way the text renderer is, so `npm run bridge`
// keeps working — it just asks the operator to paste the path instead.

import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The app's own music folder. Ships with the code so "เสียงจากระบบ" needs no setup
 *  beyond dropping files in — see sound/README.md. */
export const SOUND_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "sound");

/** What counts as frame artwork. PNG for banners (they need a transparent middle);
 *  the rest are allowed because a full-frame background legitimately has none. */
const FRAME_EXT = new Set([".png", ".webp", ".jpg", ".jpeg"]);

/** What counts as background music. Whatever ffmpeg will decode without fuss. */
const AUDIO_EXT = new Set([".mp3", ".m4a", ".aac", ".wav", ".ogg", ".opus", ".flac"]);

const KINDS = { frame: FRAME_EXT, audio: AUDIO_EXT };

let folderPicker = null;

/** Called once by the Electron main process with a folder-chooser. */
export function registerFolderPicker(fn) {
  folderPicker = fn;
}

export function canPickFolder() {
  return Boolean(folderPicker);
}

export const NO_PICKER_REASON =
  "โหมดนี้เปิดหน้าต่างเลือกโฟลเดอร์ไม่ได้ — พิมพ์หรือวาง path ของโฟลเดอร์ลงในช่องแทน "
  + "(คัดลอกได้จากแถบที่อยู่ของ File Explorer) หรือเปิดใหม่ด้วย  watchdog.bat app";

export async function pickFolder(current = "") {
  if (!folderPicker) throw new Error(NO_PICKER_REASON);
  return folderPicker(current);
}

// Opening a folder in the file manager is the other thing only the host can do.
// Registered separately from the picker because a build could plausibly have one
// without the other, and because "canOpenFolder" is what the UI actually asks.
let folderOpener = null;

export function registerFolderOpener(fn) {
  folderOpener = fn;
}

export function canOpenFolder() {
  return Boolean(folderOpener);
}

export async function openFolder(dir) {
  if (!folderOpener) throw new Error("โหมดนี้เปิดโฟลเดอร์ให้ไม่ได้ — คัดลอก path ไปวางใน File Explorer แทน");
  return folderOpener(dir);
}

/**
 * Every usable frame file in a folder, sorted by name.
 *
 * Sorted rather than left in directory order because the random pick is seeded
 * from the order number: re-running a job has to land on the same artwork, and
 * readdir order is not a promise any filesystem makes.
 */
export function listFiles(dir, kind = "frame") {
  const exts = KINDS[kind] || FRAME_EXT;
  const path = String(dir || "").trim();
  if (!path) return [];
  if (!existsSync(path) || !statSync(path).isDirectory()) return [];
  return readdirSync(path)
    .filter((name) => exts.has(extname(name).toLowerCase()))
    .sort()
    .map((name) => join(path, name));
}

export const listFrames = (dir) => listFiles(dir, "frame");

/** Describe a folder for the UI: does it exist, and how much is in it. */
export function inspectFolder(dir, kind = "frame") {
  const path = String(dir || "").trim();
  if (!path) return { path: "", ok: false, count: 0, reason: "" };
  if (!existsSync(path)) return { path, ok: false, count: 0, reason: "ไม่พบโฟลเดอร์นี้" };
  if (!statSync(path).isDirectory()) return { path, ok: false, count: 0, reason: "ไม่ใช่โฟลเดอร์" };
  const count = listFiles(path, kind).length;
  const want = kind === "audio" ? ".mp3 .m4a .wav .ogg" : ".png .webp .jpg";
  return {
    path, count, ok: count > 0,
    reason: count ? "" : `ไม่มีไฟล์ที่ใช้ได้ในโฟลเดอร์นี้ (รองรับ ${want})`,
  };
}

/**
 * Pick one file out of a folder using the job's own seeded RNG.
 *
 * Seeded rather than freshly random so a job re-run to chase a bug produces the
 * same video — the same rule every other fx here follows. Different products get
 * different artwork because each job seeds from its own order number.
 */
export function pickFile(dir, rng, kind = "frame") {
  const files = listFiles(dir, kind);
  if (!files.length) return "";
  return files[Math.floor(rng() * files.length) % files.length];
}

export const pickFrame = (dir, rng) => pickFile(dir, rng, "frame");
