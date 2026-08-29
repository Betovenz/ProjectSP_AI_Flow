// GenClip watchdog — keeps the bridge (or the Electron app) alive, streams its
// log to this terminal, and reopens it if it dies.
//
// All output here is ENGLISH on purpose. The console font on a stock Windows
// install (Consolas) has no Thai glyphs, so Thai text renders as a row of empty
// boxes — see the note in README. The app's own UI stays Thai; only what lands
// in a terminal is written in English.
//
// This is deliberately Node rather than batch. cmd.exe cannot hold non-ASCII text
// safely (it parses a .bat by byte offset under whatever codepage is active, so a
// mid-file `chcp 65001` mis-splits every line after it), and `timeout /t` fails
// outright the moment stdin is redirected — which is exactly what happens when
// anything captures the watchdog's output. Node is already a hard dependency
// here, so the launcher stays a thin ASCII .bat and all the logic lives here.
//
// Realtime visibility comes from two pieces working together: server/store.mjs
// mirrors every log line to stdout, and the child is spawned with stdio "inherit"
// so those lines land in this console unbuffered.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT_FILE = join(ROOT, "data", "bridge-port");

// A child that dies this fast never finished booting — restarting it just
// reproduces the same failure, so those are counted separately and give up.
const FAST_FAIL_MS = 10_000;
const MAX_FAST_FAILS = 5;
const PORT_WAIT_MS = 60_000;

const MODES = {
  web: { electron: false, openBrowser: true, debug: false },
  dev: { electron: false, openBrowser: true, debug: true },
  app: { electron: true, openBrowser: false, debug: false },
  headless: { electron: false, openBrowser: false, debug: false },
};

const modeName = (process.argv[2] || "web").toLowerCase();
const mode = MODES[modeName];
if (!mode) {
  console.error(`Unknown mode "${modeName}". Valid modes: ${Object.keys(MODES).join(" / ")}`);
  process.exit(1);
}

const COLOR = Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined;
const dim = (s) => (COLOR ? `\x1b[90m${s}\x1b[0m` : s);
const bold = (s) => (COLOR ? `\x1b[1m${s}\x1b[0m` : s);
const red = (s) => (COLOR ? `\x1b[31m${s}\x1b[0m` : s);
const yellow = (s) => (COLOR ? `\x1b[33m${s}\x1b[0m` : s);

function say(msg) {
  console.log(`${dim("[watchdog]")} ${msg}`);
}

/** Windows reports an externally-killed process as an unsigned 32-bit value, so a
 *  plain taskkill prints as "exit code 4294967295" — which reads like a bug in the
 *  app rather than what it is. Say what actually happened. */
function describeExit(code) {
  if (code === 0xFFFFFFFF || code === -1) return "was killed from outside (taskkill / Stop-Process / window closed)";
  if (code > 0x7FFFFFFF) return `exited with status 0x${code.toString(16).toUpperCase()}`;
  return `exited with code ${code}`;
}

function banner() {
  const what = mode.electron
    ? "app - Electron hosts the bridge in-process"
    : `${modeName} - node server/bridge.mjs`;
  console.log("");
  console.log(bold("  GenClip Studio - watchdog"));
  console.log(dim("  ---------------------------------------------------------"));
  console.log(`  mode   : ${what}`);
  if (mode.openBrowser) console.log("  ui     : browser, opened once the bridge is listening");
  if (mode.debug) console.log("  log    : debug - one line per fetch");
  console.log("  stop   : Ctrl+C");
  console.log(dim("  ---------------------------------------------------------"));
  console.log("");
}

/** Resolve Electron's real executable path. The `electron` package's main export
 *  IS that path, so this needs no shell and no .cmd shim — and it fails loudly
 *  with an actionable message when the package simply isn't installed. */
function electronBinary() {
  try {
    return createRequire(import.meta.url)("electron");
  } catch {
    console.error("");
    console.error(red("  [x] Electron is not installed."));
    console.error("      Run  npm install  first, or use web mode instead:  watchdog.bat");
    console.error("");
    process.exit(1);
  }
}

function openBrowser(url) {
  // No cross-platform opener in Node. Windows is the target; the other two are
  // here so running this from WSL/mac during development still works.
  const [cmd, args] = process.platform === "win32"
    ? ["cmd.exe", ["/c", "start", "", url]]
    : process.platform === "darwin"
      ? ["open", [url]]
      : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { detached: true, stdio: "ignore" }).unref();
  } catch {
    say(`could not open a browser automatically - open it yourself: ${url}`);
  }
}

/** Wait for the bridge to publish the port it actually bound (server/bridge.mjs's
 *  publishPort). Reading the file rather than assuming 24342 matters: the bridge
 *  walks the port range on a collision, and guessing is how you end up opening a
 *  browser at some unrelated server that happened to grab the default. */
async function waitForPort(signal) {
  const deadline = Date.now() + PORT_WAIT_MS;
  while (Date.now() < deadline) {
    if (signal.stopped) return null;
    if (existsSync(PORT_FILE)) {
      const port = Number(readFileSync(PORT_FILE, "utf8").trim());
      if (Number.isInteger(port) && port > 0) return port;
    }
    await sleep(400);
  }
  return null;
}

// ──────────────────────────────────────────────────────────── run loop
const signal = { stopped: false };
let child = null;

process.on("SIGINT", () => {
  signal.stopped = true;
  console.log("");
  say("stopping...");
  // Ctrl+C in a console already reaches the whole process group, so the child is
  // most likely shutting down on its own — this only covers the case where it
  // isn't (e.g. SIGINT delivered programmatically).
  if (child && child.exitCode === null) child.kill();
});

async function runOnce() {
  const [cmd, args] = mode.electron
    ? [electronBinary(), ["."]]
    : [process.execPath, [join(ROOT, "server", "bridge.mjs")]];

  child = spawn(cmd, args, {
    cwd: ROOT,
    // "inherit" is what makes the log realtime — the child writes straight to
    // this console with no pipe to buffer it and nothing to forward.
    stdio: "inherit",
    env: {
      ...process.env,
      ...(mode.debug ? { GENCLIP_CONSOLE_LOG: "debug" } : {}),
    },
  });

  return new Promise((resolve) => {
    child.on("error", (err) => {
      console.error(red(`  [x] failed to launch: ${err.message}`));
      resolve(1);
    });
    child.on("exit", (code, sig) => {
      child = null;
      // A signalled exit (Ctrl+C, taskkill) is an intentional stop, not a crash.
      resolve(sig ? 0 : code ?? 1);
    });
  });
}

async function main() {
  banner();

  // Drop a stale port file up front: if the previous run was force-killed the
  // file survives, and the opener below would race to a port nothing is on.
  try { rmSync(PORT_FILE, { force: true }); } catch { /* best effort */ }

  if (mode.openBrowser) {
    waitForPort(signal).then((port) => {
      if (port && !signal.stopped) {
        const url = `http://127.0.0.1:${port}/`;
        say(`opening ${url}`);
        openBrowser(url);
      } else if (!signal.stopped) {
        say(yellow("bridge did not come up within 60s - not opening a browser"));
      }
    });
  }

  let restarts = 0;
  let fastFails = 0;

  for (;;) {
    const startedAt = Date.now();
    const code = await runOnce();
    const uptime = Math.round((Date.now() - startedAt) / 1000);

    if (signal.stopped || code === 0) {
      console.log("");
      say(`stopped cleanly after ${uptime}s`);
      return 0;
    }

    restarts += 1;
    fastFails = Date.now() - startedAt < FAST_FAIL_MS ? fastFails + 1 : 0;

    console.log("");
    say(red(`process ${describeExit(code)} after ${uptime}s (restart #${restarts})`));

    if (fastFails >= MAX_FAST_FAILS) {
      say(red(`died during startup ${MAX_FAST_FAILS} times in a row - giving up`));
      console.log("      Read the error above, or the recent log in data/genclip.json");
      console.log("      Port conflict? Close any other bridge still running first.");
      console.log("");
      return 1;
    }

    const wait = Math.min(15, Math.max(3, fastFails * 3));
    say(`restarting in ${wait}s (Ctrl+C to stop)`);
    await sleep(wait * 1000);
    if (signal.stopped) return 0;
    console.log("");
  }
}

process.exitCode = await main();
