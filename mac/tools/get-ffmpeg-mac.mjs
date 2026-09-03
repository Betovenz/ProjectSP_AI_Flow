// Fetch a static ffmpeg/ffprobe for macOS into lib/ffmpeg/ so the app carries
// its own copy.
//
//   node mac/tools/get-ffmpeg-mac.mjs [--force]
//
// English output, like every other terminal-facing script here.
//
// Separate from tools/get-ffmpeg.mjs because nothing about the two overlaps
// beyond the word "download": that one pulls a single Windows zip from gyan.dev
// containing both binaries, this one pulls two separate archives, has to pick
// between an arm64 and an x86_64 build, has to restore the executable bit that
// the archive loses, and has to strip the quarantine flag or macOS kills the
// binary the first time ffmpeg is spawned. lib/ffmpeg/ is shared with the
// Windows build — the mac binaries have no .exe suffix, so both can sit in it.
//
// Why bundle rather than require an install: the merge pipeline is useless
// without ffmpeg, and "install ffmpeg first" is a support problem that recurs on
// every machine. server/ffmpeg.mjs still checks PATH last, so an operator who
// prefers Homebrew's build keeps it — see the PATH fallback at the end.

import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEST = join(ROOT, "lib", "ffmpeg");
const TMP = join(ROOT, ".tmp-ffmpeg-mac");
const WANTED = ["ffmpeg", "ffprobe"];

// Each source ships the two binaries as two separate archives, so a source is a
// pair of URLs rather than one.
//
// evermeet.cx is the long-standing macOS static build. It is x86_64 only, which
// on Apple Silicon means Rosetta 2 — fine for a video encoder in practice, and
// noted after the install so nobody is guessing about why it is slower than
// expected. osxexperts publishes native arm64 builds but at version-pinned URLs
// that move with every release, so they are tried first and allowed to 404.
// osxexperts publishes a NATIVE build for both architectures, so each target
// gets its own list and evermeet is the shared fallback underneath. Leaving x64
// with evermeet as its only source is what broke the Intel CI build: one flaky
// personal server, no second chance, and the download step is the one step
// allowed to fail — so it failed quietly and the Intel bundle shipped without
// ffmpeg while the arm64 one beside it had it.
//
// The URLs carry a version number that moves with every release. Older ones stay
// up (7.1.1 still serves), so a list that ages is worth more than a clever guess
// at the current filename, and a 404 only costs the next entry in the list.
const OSXEXPERTS = {
  arm64: [
    {
      name: "osxexperts arm64 (ffmpeg 9)",
      arch: "arm64",
      ffmpeg: "https://www.osxexperts.net/ffmpeg9arm.zip",
      ffprobe: "https://www.osxexperts.net/ffprobe9arm.zip",
    },
    {
      name: "osxexperts arm64 (ffmpeg 7.1.1)",
      arch: "arm64",
      ffmpeg: "https://www.osxexperts.net/ffmpeg711arm.zip",
      ffprobe: "https://www.osxexperts.net/ffprobe711arm.zip",
    },
  ],
  x64: [
    {
      name: "osxexperts Intel (ffmpeg 8.0)",
      arch: "x86_64",
      ffmpeg: "https://www.osxexperts.net/ffmpeg80intel.zip",
      ffprobe: "https://www.osxexperts.net/ffprobe80intel.zip",
    },
  ],
};

const EVERMEET = {
  name: "evermeet.cx (x86_64)",
  arch: "x86_64",
  ffmpeg: "https://evermeet.cx/ffmpeg/getrelease/ffmpeg/zip",
  ffprobe: "https://evermeet.cx/ffmpeg/getrelease/ffprobe/zip",
};

// Which Mac the binaries are FOR — not which one is running this script. The two
// differ when CI builds the Intel download on an Apple Silicon runner, and that
// is fine because nothing here compiles anything: the archives are prebuilt, and
// the host's own architecture decides exactly one thing, which is whether the
// downloaded binary can be TEST-RUN before it is kept.
const ARCH_ARG = (process.argv.find((a) => a.startsWith("--arch=")) || "").split("=")[1] || "";
if (ARCH_ARG && !["arm64", "x64"].includes(ARCH_ARG)) {
  console.error(`--arch must be arm64 or x64, not "${ARCH_ARG}"`);
  process.exit(1);
}
const TARGET = ARCH_ARG || process.arch;
const CROSS = TARGET !== process.arch;

/** node's name for an architecture -> lipo's name for the same one. */
const LIPO_NAME = { arm64: "arm64", x64: "x86_64" };

const SOURCES = [...OSXEXPERTS[TARGET], EVERMEET];

const force = process.argv.includes("--force");

function human(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

async function download(url, dest, label) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const total = Number(res.headers.get("content-length")) || 0;
  let seen = 0;
  let lastPrint = 0;

  const body = Readable.fromWeb(res.body);
  body.on("data", (chunk) => {
    seen += chunk.length;
    // Rewrite one line rather than spamming — this runs for a while.
    if (Date.now() - lastPrint < 400) return;
    lastPrint = Date.now();
    const pct = total ? ` (${Math.round((seen / total) * 100)}%)` : "";
    process.stdout.write(`\r  ${label}: ${human(seen)}${total ? ` / ${human(total)}` : ""}${pct}   `);
  });
  await pipeline(body, createWriteStream(dest));
  process.stdout.write(`\r  ${label}: ${human(seen)} downloaded                    \n`);
}

/** ditto is macOS's own archive tool and the only one guaranteed present — no
 *  unzip, no tar-that-reads-zip assumption, and it keeps the resource forks the
 *  signed binaries inside these archives carry. */
function unzip(file, into) {
  mkdirSync(into, { recursive: true });
  run("/usr/bin/ditto", ["-x", "-k", file, into]);
}

/** The archives nest the binary under a folder that changes with every release,
 *  so find it by name instead of assuming a layout. */
function findBinary(dir, name) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = findBinary(full, name);
      if (hit) return hit;
    } else if (entry.name === name) return full;
  }
  return null;
}

/** The two things a downloaded Mach-O needs before it will run: the executable
 *  bit (zip preserves it, ditto's extraction of some of these archives does not)
 *  and no quarantine flag (or the first spawn dies with SIGKILL and no message
 *  that names the cause). */
function makeRunnable(path) {
  chmodSync(path, 0o755);
  try { run("/usr/bin/xattr", ["-d", "com.apple.quarantine", path]); } catch { /* not quarantined */ }
}

/** Actually run it. A 404 page saved as a .zip, a truncated download and an
 *  arm64-only binary on an Intel Mac all pass every check up to this point. */
function works(path) {
  const res = spawnSync(path, ["-version"], { encoding: "utf8" });
  return res.status === 0 ? String(res.stdout).split("\n")[0] : "";
}

function archOf(path) {
  try { return run("/usr/bin/lipo", ["-archs", path]).trim(); } catch { return "?"; }
}

function onPath(name) {
  const res = spawnSync("/usr/bin/which", [name], { encoding: "utf8" });
  return res.status === 0 ? String(res.stdout).trim() : "";
}

async function tryOne(source) {
  console.log(`\nTrying ${source.name}`);
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });

  const staged = [];
  for (const name of WANTED) {
    const zip = join(TMP, `${name}.zip`);
    await download(source[name], zip, name);
    const into = join(TMP, name);
    unzip(zip, into);
    const found = findBinary(into, name);
    if (!found) throw new Error(`archive has no ${name}`);
    makeRunnable(found);
    const arch = archOf(found);
    const banner = works(found);
    // Test-running it is the check that catches everything at once — a 404 page
    // saved as a .zip, a truncated download, the wrong architecture. When the
    // binary is for a DIFFERENT Mac than this one there is nothing to run, so
    // lipo reading the Mach-O header stands in: weaker, but it still refuses a
    // download that is not the binary it claims to be.
    if (!banner && !CROSS) throw new Error(`${name} downloaded but will not run on this Mac (${arch})`);
    if (CROSS && !arch.includes(LIPO_NAME[TARGET])) {
      throw new Error(`${name} is ${arch}, but this build is for ${TARGET} (${LIPO_NAME[TARGET]})`);
    }
    staged.push({ name, path: found, banner, arch });
  }

  mkdirSync(DEST, { recursive: true });
  for (const { name, path, arch } of staged) {
    const target = join(DEST, name);
    rmSync(target, { force: true });
    renameSync(path, target);
    makeRunnable(target);
    console.log(`  ${name} -> lib/ffmpeg/${name}  ${human(statSync(target).size)}  [${arch}]`);
  }
  if (staged[0].banner) console.log(`  ${staged[0].banner}`);
  else console.log(`  (not run — built for ${TARGET}, this is ${process.arch})`);

  if (TARGET === "arm64" && staged.every((s) => !s.arch.includes("arm64"))) {
    console.log("\n  Note: this is an Intel build running through Rosetta 2. It works, just");
    console.log("  slower than a native one. If macOS says Rosetta is not installed, run:");
    console.log("    softwareupdate --install-rosetta --agree-to-license");
  }
  return true;
}

async function main() {
  if (process.platform !== "darwin") {
    console.error("This script is for macOS. On Windows run:  npm run get-ffmpeg");
    return 1;
  }

  console.log(`target: ${TARGET}${CROSS ? `  (cross-building on ${process.arch})` : ""}`);

  const already = WANTED.every((n) => existsSync(join(DEST, n)));
  if (already && !force) {
    console.log(`ffmpeg is already in ${DEST} — pass --force to replace it.`);
    for (const n of WANTED) {
      const p = join(DEST, n);
      // Only claim it runs when this Mac is the one it was built for.
      const state = CROSS ? "" : `  ${works(p) ? "ok" : "DOES NOT RUN"}`;
      console.log(`  ${n}  ${human(statSync(p).size)}  [${archOf(p)}]${state}`);
    }
    return 0;
  }

  let lastError = null;
  for (const source of SOURCES) {
    try {
      await tryOne(source);
      rmSync(TMP, { recursive: true, force: true });
      console.log("\nDone. Run `npm run ffmpeg:check` to verify.\n");
      return 0;
    } catch (err) {
      lastError = err;
      console.error(`  failed: ${err.message}`);
    }
  }
  rmSync(TMP, { recursive: true, force: true });

  // Nothing downloaded — but a Mac with Homebrew very often already has one, and
  // server/ffmpeg.mjs falls back to PATH, so this may be nothing to fix at all.
  const found = WANTED.map((n) => [n, onPath(n)]);
  if (found.every(([, p]) => p)) {
    console.log("\nCould not download a static build, but ffmpeg is already on PATH:");
    for (const [n, p] of found) console.log(`  ${n}  ${p}`);
    console.log("\nThe app will use those. Note that they will NOT be copied into a portable");
    console.log("build — a Mac without ffmpeg installed would need `brew install ffmpeg` too.\n");
    return 0;
  }

  console.error("\nCould not fetch ffmpeg from any source.");
  console.error(`Last error: ${lastError?.message}`);
  console.error("\nInstall it yourself instead, any of these works:");
  console.error("  - brew install ffmpeg");
  console.error(`  - put ffmpeg/ffprobe in ${DEST}`);
  console.error("  - set GENCLIP_FFMPEG / GENCLIP_FFPROBE to the binaries\n");
  return 1;
}

process.exitCode = await main();
