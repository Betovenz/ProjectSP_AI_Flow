// Fetch a static ffmpeg/ffprobe into lib/ffmpeg/ so the app carries its own copy.
//
//   node tools/get-ffmpeg.mjs [--force]
//
// English output, like every other terminal-facing script here — see the note in
// tools/watchdog.mjs about Thai glyphs in a stock Windows console.
//
// Why bundle rather than require an install: the merge pipeline is useless
// without ffmpeg, and "install ffmpeg and put it on PATH" is a support problem
// that recurs on every machine and every version. server/ffmpeg.mjs still checks
// PATH last, so an operator who prefers their own build keeps it.

import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEST = join(ROOT, "lib", "ffmpeg");
const TMP = join(ROOT, ".tmp-ffmpeg");

// gyan.dev's "essentials" build is the smaller of the two well-known Windows
// static builds and carries both binaries we need. BtbN is the fallback because
// gyan.dev is one person's server and has been down before.
const SOURCES = [
  { name: "gyan.dev essentials", url: "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip" },
  { name: "BtbN win64-gpl", url: "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip" },
];

const WANTED = process.platform === "win32"
  ? ["ffmpeg.exe", "ffprobe.exe"]
  : ["ffmpeg", "ffprobe"];

const force = process.argv.includes("--force");

function human(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function download(url, dest) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const total = Number(res.headers.get("content-length")) || 0;
  let seen = 0;
  let lastPrint = 0;

  const body = Readable.fromWeb(res.body);
  body.on("data", (chunk) => {
    seen += chunk.length;
    // Rewrite one line rather than spamming — this runs for a couple of minutes.
    if (Date.now() - lastPrint < 400) return;
    lastPrint = Date.now();
    const pct = total ? ` (${Math.round((seen / total) * 100)}%)` : "";
    process.stdout.write(`\r  downloading ${human(seen)}${total ? ` / ${human(total)}` : ""}${pct}   `);
  });
  await pipeline(body, createWriteStream(dest));
  process.stdout.write(`\r  downloaded ${human(seen)}                              \n`);
}

/** Unzip without adding a dependency. Windows ships bsdtar as `tar` since 1803
 *  and it reads zip; PowerShell's Expand-Archive is the fallback for older ones. */
function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: ROOT, windowsHide: true });
    let err = "";
    child.stderr?.on("data", (c) => { err += c.toString(); });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `${cmd} exited ${code}`))));
  });
}

async function unzip(file, into) {
  mkdirSync(into, { recursive: true });
  try {
    await run("tar", ["-xf", file, "-C", into]);
  } catch {
    if (process.platform !== "win32") throw new Error("no usable unzip tool (tried tar)");
    await run("powershell", ["-NoProfile", "-Command",
      `Expand-Archive -LiteralPath '${file}' -DestinationPath '${into}' -Force`]);
  }
}

/** The archives nest the binaries under a versioned folder that changes with
 *  every release, so find them by name instead of assuming a layout. */
function findBinaries(dir, found = new Map()) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) findBinaries(full, found);
    else if (WANTED.includes(entry.name) && !found.has(entry.name)) found.set(entry.name, full);
  }
  return found;
}

async function main() {
  const already = WANTED.every((n) => existsSync(join(DEST, n)));
  if (already && !force) {
    console.log(`ffmpeg is already in ${DEST} — pass --force to replace it.`);
    for (const n of WANTED) console.log(`  ${n}  ${human(statSync(join(DEST, n)).size)}`);
    return 0;
  }

  mkdirSync(DEST, { recursive: true });
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
  const zip = join(TMP, "ffmpeg.zip");

  let lastError = null;
  for (const source of SOURCES) {
    console.log(`\nTrying ${source.name}`);
    console.log(`  ${source.url}`);
    try {
      await download(source.url, zip);
      console.log("  extracting...");
      await unzip(zip, TMP);
      const found = findBinaries(TMP);
      const missing = WANTED.filter((n) => !found.has(n));
      if (missing.length) throw new Error(`archive has no ${missing.join(", ")}`);
      for (const name of WANTED) {
        const target = join(DEST, name);
        rmSync(target, { force: true });
        renameSync(found.get(name), target);
        console.log(`  ${name} -> lib/ffmpeg/${name}  ${human(statSync(target).size)}`);
      }
      rmSync(TMP, { recursive: true, force: true });
      console.log("\nDone. Run `npm run ffmpeg:check` to verify.\n");
      return 0;
    } catch (err) {
      lastError = err;
      console.error(`  failed: ${err.message}`);
    }
  }

  rmSync(TMP, { recursive: true, force: true });
  console.error("\nCould not fetch ffmpeg from any source.");
  console.error(`Last error: ${lastError?.message}`);
  console.error("\nInstall it yourself instead, either way works:");
  console.error(`  - put ffmpeg/ffprobe in ${DEST}`);
  console.error("  - or install ffmpeg on PATH");
  console.error("  - or set GENCLIP_FFMPEG to the ffmpeg binary\n");
  return 1;
}

process.exitCode = await main();
