// ADB: find the binary, list devices, and run commands against one of them.
//
// Locating mirrors server/ffmpeg.mjs exactly — env override, then a bundled copy,
// then PATH — so the two external binaries the app depends on behave the same way
// and are reported the same way in the UI.
//
// The recovery behaviour is ported from ref9/MobileAgent (`services/adb_service.py`)
// and ref3/AutoGT. Both hit the same three things running several phones for hours:
//
//   1. The adb daemon dies. Every command then fails with a message that says
//      nothing about a daemon, so the failure looks like "the phone is gone".
//      `adb start-server` fixes it, and the check for it is a string match on
//      stderr because there is no exit code that means this.
//   2. Devices drop to `offline` and stay there. `adb reconnect` recovers them
//      without unplugging anything.
//   3. Concurrent pushes to several phones knock the server over. ref9 caps them
//      (MAX_CONCURRENT_ADB_PUSHES) and adds jitter; so does this.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import * as store from "./store.mjs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BUNDLED = join(ROOT, "lib", "adb");
const EXE = process.platform === "win32" ? ".exe" : "";

const DEFAULT_TIMEOUT_MS = 30_000;
// ref9's numbers. Pushing a video to four phones at once is what actually kills
// the adb server, and the jitter stops four workers hitting it on the same tick.
const MAX_CONCURRENT_PUSHES = 2;
const PUSH_JITTER_MS = 700;

function here(path) {
  try { return existsSync(path); } catch { return false; }
}

/** Resolve adb, and say HOW. An env override that points nowhere is returned
 *  anyway rather than silently falling through — same rule as ffmpeg.mjs. */
function locate() {
  const fromEnv = process.env.GENCLIP_ADB;
  if (fromEnv) return { path: fromEnv, source: "env GENCLIP_ADB", missing: !here(fromEnv) };
  const bundled = join(BUNDLED, `adb${EXE}`);
  if (here(bundled)) return { path: bundled, source: "lib/adb/", missing: false };
  return { path: `adb${EXE}`, source: "PATH", missing: false };
}

export function adbPath() { return locate().path; }

/** Run one adb command. Resolves `{ ok, stdout, stderr, code }` — never throws for
 *  a non-zero exit, because "device not found" is a normal answer here. */
/**
 * Every adb invocation goes through here, so this is the one place that can feed
 * the adb log the Manage Device page tails.
 *
 * It records the COMMAND and the failure, never the output: a `uiautomator dump`
 * is a megabyte of XML and a screen full of it teaches nobody anything. What the
 * operator needs from this log is the sequence — which phone was asked what, and
 * which ask came back empty.
 */
function noteAdb(args, out) {
  const cmd = args.join(" ").slice(0, 120);
  if (out.ok) return store.logAdb(cmd);
  const why = (out.stderr || out.stdout || `exit ${out.code}`).trim().split("\n")[0].slice(0, 110);
  return store.logAdb(`${cmd} — ${why}`, out.timedOut || out.spawnFailed ? "error" : "warn");
}

export function run(args, { timeoutMs = DEFAULT_TIMEOUT_MS, signal, quiet = false } = {}) {
  const bin = adbPath();
  return new Promise((resolve) => {
    let child;
    try {
      // Node 20+ refuses to spawn a .cmd/.bat directly and reports a bare
      // `spawn EINVAL`, which says nothing about why. Some Android tool
      // installers ship adb as exactly that kind of shim, so detect it and go
      // through the shell for those — never for a real .exe, where the shell
      // would only add a quoting problem that is not there today.
      const viaShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
      child = viaShell
        ? spawn(`"${bin}" ${args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(" ")}`,
          { windowsHide: true, shell: true })
        : spawn(bin, args, { windowsHide: true });
    } catch (err) {
      const out = { ok: false, stdout: "", stderr: String(err.message || err), code: -1, spawnFailed: true };
      if (!quiet || !out.ok) noteAdb(args, out);
      return resolve(out);
    }
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (out) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!quiet || !out.ok) noteAdb(args, out);
      resolve(out);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      finish({ ok: false, stdout, stderr: `adb ${args[0]} ไม่ตอบใน ${Math.round(timeoutMs / 1000)} วินาที`, code: -1, timedOut: true });
    }, timeoutMs);

    signal?.addEventListener?.("abort", () => {
      try { child.kill(); } catch { /* already gone */ }
      finish({ ok: false, stdout, stderr: "ยกเลิกแล้ว", code: -1, aborted: true });
    }, { once: true });

    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (err) => finish({
      ok: false, stdout, stderr: String(err.message || err), code: -1, spawnFailed: true,
    }));
    child.on("close", (code) => finish({ ok: code === 0, stdout, stderr, code }));
  });
}

/** ref9's `_looks_like_adb_daemon_down`. There is no exit code for this, so the
 *  message is all there is to go on. */
function daemonDown(text) {
  return /daemon not running|cannot connect to daemon|failed to start daemon|device offline|protocol fault/i.test(text || "");
}

/** Run, and if the daemon looks dead, start it and try once more. */
async function runRecovering(args, opts) {
  const first = await run(args, opts);
  if (first.ok || !daemonDown(`${first.stderr} ${first.stdout}`)) return first;
  await run(["start-server"], { timeoutMs: 20_000 });
  const second = await run(args, opts);
  return { ...second, recovered: second.ok };
}

/**
 * Every device adb can see.
 *
 * `adb devices -l` rather than plain `devices`: the long form carries `model:` and
 * `device:`, which is the only name a freshly plugged phone has. Without it the
 * device list is a column of serial numbers and the operator has to guess which
 * physical phone each one is.
 */
export async function devices({ signal } = {}) {
  const res = await runRecovering(["devices", "-l"], { timeoutMs: 15_000, signal });
  if (!res.ok) {
    const why = res.spawnFailed
      ? `ไม่พบ adb (${locate().source}) — ติดตั้ง Android platform-tools หรือตั้ง GENCLIP_ADB`
      : (res.stderr.trim() || "adb devices ไม่สำเร็จ");
    return { ok: false, error: why, devices: [] };
  }

  const out = [];
  for (const line of res.stdout.split(/\r?\n/).slice(1)) {
    const text = line.trim();
    if (!text || text.startsWith("*")) continue;          // daemon chatter
    const [serial, state, ...rest] = text.split(/\s+/);
    if (!serial || !state) continue;
    const props = {};
    for (const kv of rest) {
      const i = kv.indexOf(":");
      if (i > 0) props[kv.slice(0, i)] = kv.slice(i + 1);
    }
    out.push({
      serial,
      // adb's own vocabulary: device | offline | unauthorized | no permissions.
      // Only `device` can actually be driven; the rest each need a different fix,
      // so they are passed through rather than flattened to "offline".
      state,
      online: state === "device",
      model: props.model || "",
      product: props.product || "",
      transport: props.transport_id || "",
    });
  }
  return { ok: true, devices: out };
}

/** Serials that can actually be driven right now. */
export async function onlineSerials(opts) {
  const got = await devices(opts);
  return got.ok ? got.devices.filter((d) => d.online).map((d) => d.serial) : [];
}

/**
 * Nudge dropped devices back.
 *
 * Best-effort by design (ref9's `_adb_quiet`): every one of these can fail for a
 * reason that does not matter — a serial that is a USB path has nothing to
 * `connect` to — and a failure here must never surface as a job failure.
 */
export async function reconnect(serials = []) {
  const tried = [];
  await run(["reconnect", "offline"], { timeoutMs: 15_000 });
  tried.push("reconnect offline");
  for (const serial of serials) {
    // Network devices (host:port) can be re-established; USB ones cannot, and the
    // failure is expected rather than interesting.
    if (!serial.includes(":")) continue;
    await run(["connect", serial], { timeoutMs: 10_000 });
    tried.push(`connect ${serial}`);
  }
  return tried;
}

/** One device's human name, best available. Falls back through the properties a
 *  phone actually sets before landing on the serial. */
export async function deviceName(serial) {
  for (const prop of ["ro.product.marketname", "ro.config.marketing_name", "ro.product.model"]) {
    const res = await run(["-s", serial, "shell", "getprop", prop], { timeoutMs: 8000 });
    const name = res.stdout.trim();
    if (res.ok && name) return name;
  }
  return serial;
}

// ── one device ──────────────────────────────────────────────────────────────
export function shell(serial, command, opts) {
  return runRecovering(["-s", serial, "shell", command], opts);
}

/** Screen size, as `{ width, height }`. Needed for the coordinate-tap fallback:
 *  ref9 taps by pixel when a selector cannot be clicked, and a percentage of the
 *  screen is the only portable way to express where. */
export async function screenSize(serial) {
  const res = await shell(serial, "wm size", { timeoutMs: 8000 });
  const m = res.stdout.match(/(\d+)x(\d+)/);
  return m ? { width: Number(m[1]), height: Number(m[2]) } : null;
}

/** Free bytes on the phone's shared storage.
 *
 *  `df` and not `stat`: what the Set VDO Device page is asking is "will another
 *  six clips fit", and that is a property of the filesystem the upload folder
 *  lives on, not of the folder. Reported in BYTES so the page decides how to
 *  round it — `df -h` output is not parseable the same way on every ROM.
 *
 *  Returns 0 when the phone will not answer; the page shows "—" for that rather
 *  than pretending the disk is full. */
export async function freeSpace(serial) {
  // POSIX mode: one header line, then one row whose 4th column is free 1K blocks.
  // Plain `df` on some ROMs pads with a human-readable suffix that turns "3.2G"
  // into the number 3.
  const res = await shell(serial, "df -k /sdcard", { timeoutMs: 10_000 });
  const line = (res.stdout || "").trim().split(/\r?\n/).pop() || "";
  const cols = line.trim().split(/\s+/);
  const kb = Number(cols[3]);
  return Number.isFinite(kb) && kb > 0 ? kb * 1024 : 0;
}

export function tap(serial, x, y) {
  return shell(serial, `input tap ${Math.round(x)} ${Math.round(y)}`, { timeoutMs: 10_000 });
}

export function swipe(serial, x1, y1, x2, y2, ms = 300) {
  return shell(serial, `input swipe ${Math.round(x1)} ${Math.round(y1)} ${Math.round(x2)} ${Math.round(y2)} ${ms}`, { timeoutMs: 15_000 });
}

export function key(serial, code) {
  return shell(serial, `input keyevent ${code}`, { timeoutMs: 10_000 });
}

export function launch(serial, pkg) {
  return shell(serial, `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`, { timeoutMs: 20_000 });
}

export function forceStop(serial, pkg) {
  return shell(serial, `am force-stop ${pkg}`, { timeoutMs: 15_000 });
}

/** The UI tree, as XML. This is what every "is the right screen up" check reads. */
export async function uiDump(serial, { signal } = {}) {
  // `--compressed` cuts a 2 MB tree to a few hundred KB, which matters because
  // this is read on every step of every job.
  // `quiet`: this runs about once a second for the whole length of a job, and a
  // 300-line adb log made entirely of successful dumps shows the operator nothing.
  // Failures still get through — those are the interesting ones.
  const res = await shell(serial, "uiautomator dump --compressed /sdcard/window_dump.xml >/dev/null 2>&1 && cat /sdcard/window_dump.xml", { timeoutMs: 25_000, signal, quiet: true });
  const xml = res.stdout.trim();
  if (!xml.startsWith("<")) {
    return { ok: false, error: res.stderr.trim() || "อ่าน UI hierarchy ไม่ได้", xml: "" };
  }
  return { ok: true, xml };
}

// ── push, rate-limited ──────────────────────────────────────────────────────
let pushesInFlight = 0;
const pushQueue = [];

function takePushSlot() {
  if (pushesInFlight < MAX_CONCURRENT_PUSHES) {
    pushesInFlight += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => pushQueue.push(resolve));
}

function releasePushSlot() {
  const next = pushQueue.shift();
  if (next) next();
  else pushesInFlight -= 1;
}

/**
 * Copy a file to the device, at most MAX_CONCURRENT_PUSHES at a time.
 *
 * The cap and the jitter are ref9's, and they are not tuning: several phones
 * pushed at once is what actually takes the adb server down, and once it is down
 * every device looks disconnected at the same moment.
 */
export async function push(serial, localPath, remotePath, { signal } = {}) {
  await takePushSlot();
  try {
    await new Promise((r) => setTimeout(r, Math.random() * PUSH_JITTER_MS));
    const dir = remotePath.slice(0, remotePath.lastIndexOf("/"));
    if (dir) await shell(serial, `mkdir -p "${dir}"`, { timeoutMs: 10_000 });
    const res = await runRecovering(["-s", serial, "push", localPath, remotePath], {
      timeoutMs: 180_000, signal,
    });
    if (!res.ok) return { ok: false, error: res.stderr.trim() || "push ไม่สำเร็จ" };
    // Tell the media scanner, or the file is on disk but invisible to the gallery
    // the upload flow is about to open.
    await shell(serial, `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://${remotePath}`, { timeoutMs: 15_000 });
    return { ok: true, remotePath };
  } finally {
    releasePushSlot();
  }
}

export async function remove(serial, remotePath) {
  const res = await shell(serial, `rm -f "${remotePath}"`, { timeoutMs: 10_000 });
  // Removing the file is only half of it: the media store keeps its own row and
  // the gallery keeps showing a clip that is no longer there.
  await shell(serial, `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://${remotePath}`, { timeoutMs: 10_000 });
  return res.ok;
}

/** Is the device actually on the internet? ref9 probes before blaming a selector —
 *  a phone that dropped wifi looks exactly like a UI that changed. */
export async function hasInternet(serial) {
  const res = await shell(serial, "ping -c 1 -W 2 8.8.8.8", { timeoutMs: 12_000 });
  return /1 (packets )?received|1 received/i.test(res.stdout);
}

/** Which package is in the foreground. Used to notice the app being swapped out
 *  from under a running job. */
export async function foregroundPackage(serial) {
  const res = await shell(serial, "dumpsys window | grep -E 'mCurrentFocus|mFocusedApp'", { timeoutMs: 12_000 });
  const m = res.stdout.match(/([a-zA-Z][a-zA-Z0-9_.]+)\/[a-zA-Z0-9_.]+/);
  return m ? m[1] : "";
}

// ── maintenance ─────────────────────────────────────────────────────────────

/** Wake and unlock-to-lockscreen. Two keys, not one: WAKEUP alone leaves some
 *  phones on a black screen that is technically awake. */
export async function wake(serial) {
  await key(serial, "KEYCODE_WAKEUP");
  await key(serial, "KEYCODE_MENU");
  return true;
}

/**
 * Bounce the adb server.
 *
 * kill-server can report failure when no server was running, which is not an
 * error for this purpose — the goal is "a server is running now", so only
 * start-server decides the result.
 */
export async function restartServer() {
  await run(["kill-server"], { timeoutMs: 15_000 });
  const up = await run(["start-server"], { timeoutMs: 25_000 });
  return { ok: up.ok, error: up.ok ? "" : (up.stderr || up.stdout || "").trim() };
}

/**
 * Drop network-attached devices.
 *
 * USB devices cannot be disconnected this way and adb says so; that is reported
 * rather than swallowed, because "ถอนการเชื่อมต่อ" quietly doing nothing to a
 * USB phone is worse than being told it does not apply.
 */
export async function disconnect(serial = "") {
  const out = await run(serial ? ["disconnect", serial] : ["disconnect"], { timeoutMs: 15_000 });
  return { ok: out.ok, message: (out.stdout || out.stderr || "").trim() };
}

/** Delete anything this app left in its upload folders. Both are named here on
 *  purpose: a phone can have served Shopee jobs and TikTok jobs. */
export async function clearUploads(serial) {
  let removed = 0;
  for (const dir of ["/sdcard/Movies/ShopeeUpload", "/sdcard/Movies/GenClipUpload"]) {
    const ls = await shell(serial, `ls "${dir}" 2>/dev/null | wc -l`, { timeoutMs: 10_000 });
    const n = parseInt((ls.stdout || "").trim(), 10);
    if (Number.isFinite(n) && n > 0) {
      await shell(serial, `rm -f "${dir}"/*`, { timeoutMs: 20_000 });
      removed += n;
    }
  }
  return removed;
}

/** Status for the UI: is adb usable, where did it come from, how many devices. */
export async function status() {
  const where = locate();
  const got = await devices();
  return {
    path: where.path,
    source: where.source,
    ok: got.ok,
    error: got.ok ? "" : got.error,
    devices: got.devices,
    online: got.devices.filter((d) => d.online).length,
  };
}
