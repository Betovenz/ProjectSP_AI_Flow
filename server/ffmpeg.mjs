// ffmpeg/ffprobe plumbing: find the binaries, run them, read media metadata,
// and turn `-progress` output into a percentage.
//
// Locating mirrors ref3/AutoGT's findAdbExecutable() — an explicit env override
// first, then a copy bundled with the project, then whatever is on PATH. The
// order matters: an operator who deliberately points GENCLIP_FFMPEG at their own
// build must win over the bundled one, and the bundled one must win over PATH so
// the app behaves the same on a machine that happens to have an ancient ffmpeg
// installed.
//
// Nothing here builds a filter graph — that is server/merge-runner.mjs's job.
// This file is the transport, kept thin so a broken command is diagnosable from
// one place.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BUNDLED = join(ROOT, "lib", "ffmpeg");
const EXE = process.platform === "win32" ? ".exe" : "";

function here(path) {
  try { return existsSync(path); } catch { return false; }
}

/**
 * Resolve one tool, and say HOW it was resolved.
 *
 * An env override that points at a file which is not there is returned anyway,
 * NOT skipped. Falling through to the bundled copy in that case looks helpful
 * and is the opposite: the operator asked for a specific binary, silently got a
 * different one, and the report said "from env GENCLIP_FFMPEG" while running
 * lib/ffmpeg — so a wrong path stayed invisible and every result was attributed
 * to the wrong build. Handing back the bad path makes run() fail with the
 * missing-binary message, which names the path and is the actual fix.
 */
function locate(tool, envVar) {
  const fromEnv = process.env[envVar];
  if (fromEnv) return { path: fromEnv, source: `env ${envVar}`, missing: !here(fromEnv) };
  const bundled = join(BUNDLED, `${tool}${EXE}`);
  if (here(bundled)) return { path: bundled, source: "lib/ffmpeg/", missing: false };
  return { path: tool, source: "PATH", missing: false };   // let the OS resolve it
}

export function ffmpegPath() { return locate("ffmpeg", "GENCLIP_FFMPEG").path; }
export function ffprobePath() { return locate("ffprobe", "GENCLIP_FFPROBE").path; }

/** Windows hands back an unsigned 32-bit exit code, so ffmpeg's own -2 prints as
 *  4294967294 and reads like a crash. Same trap as tools/watchdog.mjs. */
function describeExit(code, sig) {
  if (sig) return `signal ${sig}`;
  if (code > 0x7FFFFFFF) return `exit ${code - 0x100000000}`;
  return `exit ${code}`;
}

// ffmpeg prints a fixed banner — version, build flags, one line per library —
// before anything useful. Taking a plain tail of stderr spends most of it on
// that, so the banner is dropped first and the real complaint kept.
const BANNER = /^\s*(ffmpeg|ffprobe) version |^\s*built with |^\s*configuration:|^\s*lib(av|sw|postproc)\w*\s+\d|^\s*$/;

/** The lines worth showing: anything that looks like a diagnosis, else the tail. */
function errorTail(stderr, max = 5) {
  const lines = String(stderr).split(/\r?\n/).filter((l) => !BANNER.test(l));
  const flagged = lines.filter((l) => /error|invalid|failed|unable|no such|not found|denied|unsupported/i.test(l));
  const pick = flagged.length ? flagged : lines;
  return pick.slice(-max).join("\n").trim();
}

/**
 * Run a tool to completion.
 *
 * ffmpeg writes everything — progress, warnings, the actual error — to stderr,
 * and a failed run's only useful output is the last few meaningful lines of it.
 * The whole stream is kept but only that is put in the thrown message, because a
 * full ffmpeg stderr is hundreds of lines of banner and stream mapping that
 * buries the one line that matters.
 *
 * `onLine` is called once per complete stderr line — that is what `-progress
 * pipe:2` needs, and a raw chunk handler would split a progress record across
 * two callbacks and lose it.
 *
 * `signal` makes a run abortable, so cancelling a merge job kills the encode
 * instead of waiting minutes for something nobody wants.
 */
export function run(bin, args, { label = "ffmpeg", signal, onLine } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("cancelled by user"));

    const child = spawn(bin, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    let pending = "";

    const onAbort = () => { try { child.kill("SIGKILL"); } catch { /* already gone */ } };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (c) => { stdout += c.toString("utf8"); });
    child.stderr?.on("data", (c) => {
      const text = c.toString("utf8");
      stderr += text;
      if (!onLine) return;
      // ffmpeg ends progress records with \r, plain messages with \n.
      pending += text;
      const parts = pending.split(/\r\n|\r|\n/);
      pending = parts.pop() ?? "";
      for (const line of parts) if (line) onLine(line);
    });

    child.on("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      // ENOENT here means the binary is missing, which is by far the most common
      // failure and deserves the fix rather than the errno.
      if (err.code === "ENOENT") {
        return reject(new Error(`ไม่พบ ${bin} — รัน \`npm run get-ffmpeg\` หรือใส่ ffmpeg ไว้ใน lib/ffmpeg/`));
      }
      reject(err);
    });

    child.on("close", (code, sig) => {
      signal?.removeEventListener("abort", onAbort);
      if (onLine && pending) onLine(pending);
      if (signal?.aborted) return reject(new Error("cancelled by user"));
      if (code === 0) return resolve({ stdout, stderr });
      reject(new Error(`${label} ล้มเหลว (${describeExit(code, sig)})\n${errorTail(stderr)}`));
    });
  });
}

export function ffmpeg(args, opts = {}) {
  return run(ffmpegPath(), args, { label: "ffmpeg", ...opts });
}

/**
 * Media facts for one file. `duration` is the number the shot builder needs:
 * asking a clip for 8 seconds when it is only 3 long yields five seconds of
 * frozen frame rather than an error, so every trim is clamped against this.
 *
 * `signal` is positional here to match how merge-runner.mjs calls it.
 */
export async function inspect(file, signal) {
  const { stdout } = await run(ffprobePath(), [
    "-v", "error",
    "-print_format", "json",
    "-show_format",
    "-show_streams",
    file,
  ], { label: "ffprobe", signal });

  let json;
  try { json = JSON.parse(stdout); } catch { throw new Error(`ffprobe ตอบไม่ใช่ JSON: ${file}`); }

  const video = (json.streams || []).find((s) => s.codec_type === "video");
  const audio = (json.streams || []).find((s) => s.codec_type === "audio");
  // Prefer the container duration; a stream can lack one and some review clips
  // report only per-stream timing.
  const duration = Number(json.format?.duration) || Number(video?.duration) || 0;

  return {
    file,
    duration,
    width: Number(video?.width) || 0,
    height: Number(video?.height) || 0,
    fps: parseFps(video?.avg_frame_rate || video?.r_frame_rate),
    hasVideo: Boolean(video),
    // Drives whether a shot needs a silent track synthesised — a Shopee review
    // clip with no audio makes the concat filter fail on a missing input pad.
    hasAudio: Boolean(audio),
    sizeBytes: Number(json.format?.size) || 0,
  };
}

/** ffprobe reports frame rate as a rational string ("30000/1001"). */
function parseFps(rate) {
  if (!rate || typeof rate !== "string") return 0;
  const [num, den] = rate.split("/").map(Number);
  if (!num || !den) return 0;
  return Math.round((num / den) * 1000) / 1000;
}

/**
 * One line of `ffmpeg -progress` output -> how far in it is. Returns null for
 * lines that carry no position.
 *
 * Note `out_time_ms` is MICROseconds despite the name — a long-standing ffmpeg
 * quirk. Reading it as milliseconds makes every encode look 1000x further along
 * than it is, so it is divided the same as out_time_us.
 */
export function parseProgress(line) {
  const text = String(line || "").trim();
  let match = /^out_time_us=(\d+)/.exec(text) || /^out_time_ms=(\d+)/.exec(text);
  if (match) return { seconds: Number(match[1]) / 1_000_000 };

  match = /^out_time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  if (match) {
    return { seconds: (Number(match[1]) * 3600) + (Number(match[2]) * 60) + Number(match[3]) };
  }
  if (/^progress=end/.test(text)) return { done: true };
  return null;
}

/**
 * Capability check, step by step — the ffmpeg counterpart of runner.mjs's
 * checkFlowConnection(). Reports WHICH piece is missing rather than a single
 * pass/fail, because "ffmpeg is broken" and "this build has no AAC encoder"
 * need completely different fixes.
 *
 * Run before queueing work: a merge job otherwise spends minutes downloading and
 * normalising clips only to die at the encode on a codec this build never had.
 * Encodes nothing, so it costs nothing to press.
 */
export async function probe() {
  const found = locate("ffmpeg", "GENCLIP_FFMPEG");
  const foundProbe = locate("ffprobe", "GENCLIP_FFPROBE");
  const bin = found.path;
  const probeBin = foundProbe.path;

  const steps = [];
  const out = { ok: false, bin, ffprobeBin: probeBin, version: "", source: found.source, error: "", steps };

  const step = async (name, detail, fn) => {
    const startedAt = Date.now();
    try {
      const info = await fn();
      steps.push({ name, detail, ok: true, ms: Date.now() - startedAt, info: info || "" });
      return true;
    } catch (err) {
      steps.push({ name, detail, ok: false, ms: Date.now() - startedAt, error: err.message });
      if (!out.error) out.error = err.message;
      return false;
    }
  };

  const ffmpegOk = await step("ffmpeg", "เรียก ffmpeg ได้", async () => {
    const { stdout, stderr } = await run(bin, ["-version"], { label: "ffmpeg -version" });
    // -version goes to stdout, but a few builds put the banner on stderr.
    const first = String(stdout || stderr).split(/\r?\n/)[0] || "";
    out.version = first.replace(/^ffmpeg version\s*/i, "").split(" ")[0] || first;
    return out.version;
  });
  if (!ffmpegOk) return out;

  // ffmpeg alone is not enough — shots cannot be clamped to their real length
  // without durations, and an over-long trim is silent frozen video, not an error.
  const probeOk = await step("ffprobe", "เรียก ffprobe ได้", async () => {
    const { stdout, stderr } = await run(probeBin, ["-version"], { label: "ffprobe -version" });
    const first = String(stdout || stderr).split(/\r?\n/)[0] || "";
    return first.replace(/^ffprobe version\s*/i, "").split(" ")[0] || first;
  });

  // The exact encoders/filters merge-runner.mjs asks for. A build missing any of
  // them fails at the very end of a long job, which is the worst time to find out.
  let encoders = "";
  const listedOk = await step("encoders", "อ่านรายการ encoder", async () => {
    const { stdout } = await run(bin, ["-hide_banner", "-encoders"], { label: "ffmpeg -encoders" });
    encoders = stdout;
    return `${stdout.split(/\r?\n/).length} รายการ`;
  });

  if (listedOk) {
    await step("libx264", "encoder วิดีโอ libx264", async () => {
      if (!/\blibx264\b/.test(encoders)) throw new Error("build นี้ไม่มี libx264 — ต้องใช้ build ที่รวม x264");
      return "พร้อม";
    });
    await step("aac", "encoder เสียง aac", async () => {
      if (!/\saac\s/.test(encoders)) throw new Error("build นี้ไม่มี encoder aac");
      return "พร้อม";
    });
  }

  await step("loudnorm", "ฟิลเตอร์ loudnorm", async () => {
    const { stdout } = await run(bin, ["-hide_banner", "-filters"], { label: "ffmpeg -filters" });
    if (!/\bloudnorm\b/.test(stdout)) throw new Error("build นี้ไม่มีฟิลเตอร์ loudnorm — เพลงกับเสียงพากย์จะดังไม่เท่ากัน");
    return "พร้อม";
  });

  out.ok = probeOk && steps.every((s) => s.ok);
  return out;
}
