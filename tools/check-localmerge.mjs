// The local scene merge, against REAL ffmpeg.
//
// tools/check-runner-robust.mjs drives the whole job through a stubbed ffmpeg and
// reads the arguments; this file is the other half — the arguments have to
// produce a playable file of the right shape, in the right order, and an abort
// has to actually kill the encoder. Three synthetic scenes are built with lavfi
// so the check owns every property that matters: different lengths (an extend
// hop is 7s where scene 1 is 8s), a different framerate, one scene with NO audio
// track, one in the wrong orientation. Each is a solid colour, so the order of
// the joined video can be read straight off its pixels.
//
// Skips itself (exit 0, says so) on a machine with no ffmpeg — the mac CI runner
// may be one — because a suite that fails for a missing tool hides a suite that
// fails for a bug.
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";

const dir = mkdtempSync(join(tmpdir(), "genclip-localmerge-"));
process.env.GENCLIP_DATA_DIR = dir;
process.env.GENCLIP_MEDIA_DIR = join(dir, "media");
process.env.GENCLIP_CONSOLE_LOG = "0";

let pass = 0; const fails = [];
const ok = (n, c, x = "") => { if (c) { pass += 1; return; } fails.push(n); console.log("  FAIL " + n + (x ? ` — ${x}` : "")); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const finish = () => {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* windows file locks */ }
  console.log(`localmerge: ${pass} ตรวจผ่าน`);
  for (const f of fails) console.log("  x " + f);
  process.exit(fails.length ? 1 : 0);
};

const ff = await import(new URL("../server/ffmpeg.mjs", import.meta.url));
try {
  await ff.run(ff.ffmpegPath(), ["-version"], { label: "ffmpeg -version" });
  await ff.run(ff.ffprobePath(), ["-version"], { label: "ffprobe -version" });
} catch (err) {
  console.log(`localmerge: ข้าม — ไม่มี ffmpeg/ffprobe ในเครื่องนี้ (${err.message.split("\n")[0]})`);
  console.log("           การรวมคลิปถูกตรวจผ่าน stub ใน check-runner-robust แล้ว; รัน `npm run get-ffmpeg` เพื่อตรวจกับตัวจริง");
  finish();
}

const runner = await import(new URL("../server/runner.mjs", import.meta.url));

// ── fixtures: three solid-colour scenes ────────────────────────────────────
const scenesDir = join(dir, "scenes"); mkdirSync(scenesDir, { recursive: true });
async function makeScene(file, { colour, size, fps, seconds, audio }) {
  const args = ["-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `color=c=${colour}:size=${size}:rate=${fps}`];
  if (audio) args.push("-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000");
  args.push("-t", String(seconds), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p");
  if (audio) args.push("-c:a", "aac", "-b:a", "64k");
  args.push(file);
  await ff.run(ff.ffmpegPath(), args, { label: "fixture" });
  return file;
}
const red = await makeScene(join(scenesDir, "red.mp4"), { colour: "red", size: "720x1280", fps: 24, seconds: 1.0, audio: true });
const green = await makeScene(join(scenesDir, "green.mp4"), { colour: "green", size: "720x1280", fps: 30, seconds: 0.7, audio: false });
const blue = await makeScene(join(scenesDir, "blue.mp4"), { colour: "blue", size: "1280x720", fps: 24, seconds: 0.5, audio: true });
const probeGreen = await ff.inspect(green);
ok("fixture: the silent scene really has no audio stream (or the keepAudio branch is untested)", probeGreen.hasAudio === false);
ok("fixture: the framerates differ", (await ff.inspect(red)).fps === 24 && probeGreen.fps === 30, `${probeGreen.fps}`);

/** The dominant colour at the centre of the frame at `t` seconds. Written to a
 *  file rather than piped: run() decodes stdout as UTF-8, which mangles raw bytes. */
let sampleSeq = 0;
async function centreColour(file, t) {
  const out = join(dir, `sample-${++sampleSeq}.rgb`);
  await ff.run(ff.ffmpegPath(), [
    "-hide_banner", "-loglevel", "error", "-y", "-ss", String(t), "-i", file,
    "-frames:v", "1", "-vf", "crop=64:64:(iw-64)/2:(ih-64)/2,scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", out,
  ], { label: "sample" });
  const [r, g, b] = readFileSync(out);
  if (r > g && r > b) return "red";
  if (g > r && g > b) return "green";
  if (b > r && b > g) return "blue";
  return `rgb(${r},${g},${b})`;
}

// ── 1. the merge: order, shape, length, audio ──────────────────────────────
const finalDir = join(dir, "media", "video-final-SP"); mkdirSync(finalDir, { recursive: true });
const finalPath = join(finalDir, "SPLOCAL-final.mp4");
const workDir = join(dir, "media", "merge-work", "SPLOCAL-scenes");
// Handed over OUT of order on purpose — the merge sorts by scene index, not by
// the order the caller happened to push them in.
const scenes = [
  { index: 2, videoFile: blue },
  { index: 0, videoFile: red },
  { index: 1, videoFile: green },
];
const t0 = Date.now();
const result = await runner.mergeSceneVideos({
  label: "SPLOCAL", scenes, finalVideoPath: finalPath, workDir,
  fallbackPreset: { w: 720, h: 1280, fps: 24 }, signal: new AbortController().signal,
});
ok("the merge produced the final file", existsSync(finalPath), finalPath);
ok("…and reports three scenes", result.sceneCount === 3, JSON.stringify(result));
const final = await ff.inspect(finalPath);
ok("the output follows scene 1's shape: 720x1280", final.width === 720 && final.height === 1280, `${final.width}x${final.height}`);
ok("…at scene 1's framerate, the 30fps scene resampled to it", final.fps === 24, String(final.fps));
ok("…H.264 + AAC with ONE audio track even though a scene had none", final.hasVideo && final.hasAudio);
ok("…and runs the sum of the three scenes (1.0 + 0.7 + 0.5), give or take a frame",
  Math.abs(final.duration - 2.2) < 0.15, `${final.duration}s`);
ok("scene ORDER is by index: red, then green, then blue",
  (await centreColour(finalPath, 0.3)) === "red" && (await centreColour(finalPath, 1.3)) === "green" && (await centreColour(finalPath, 1.95)) === "blue",
  `${await centreColour(finalPath, 0.3)} / ${await centreColour(finalPath, 1.3)} / ${await centreColour(finalPath, 1.95)}`);
ok("the landscape scene was letterboxed into place, not stretched (its centre is still blue)",
  (await centreColour(finalPath, 1.95)) === "blue");
ok("the scratch dir is gone afterwards", !existsSync(workDir));
ok("…and the scene files are untouched", [red, green, blue].every((f) => existsSync(f)));
console.log(`  (merge of three synthetic scenes took ${Date.now() - t0}ms)`);

// ── 2. a missing scene file refuses by name — never a shorter video ────────
const finalPath2 = join(finalDir, "SPLOCAL2-final.mp4");
let refused = null;
try {
  await runner.mergeSceneVideos({
    label: "SPLOCAL2",
    scenes: [{ index: 0, videoFile: red }, { index: 1, videoFile: join(scenesDir, "never-downloaded.mp4") }, { index: 2, videoFile: "" }],
    finalVideoPath: finalPath2, workDir: join(dir, "media", "merge-work", "SPLOCAL2-scenes"),
    fallbackPreset: { w: 720, h: 1280, fps: 24 },
  });
} catch (err) { refused = err; }
ok("a scene with no file on disk makes the merge throw", Boolean(refused), "joined what was there instead");
ok("…naming BOTH missing scenes, by scene number", /ไฟล์ฉาก 2, 3 ไม่อยู่ในเครื่อง/.test(refused?.message || ""), refused?.message);
ok("…and not the one that exists", !/ฉาก 1[, ]/.test(refused?.message || ""), refused?.message);
ok("…without writing a final file", !existsSync(finalPath2));
ok("…and without spawning anything (no scratch dir was even made)", !existsSync(join(dir, "media", "merge-work", "SPLOCAL2-scenes")));

// ── 3. abort kills the encoder ─────────────────────────────────────────────
// A scene long enough that the normalise pass is still running when the abort
// lands; the check waits for ffmpeg to have opened its output before aborting.
const long = await makeScene(join(scenesDir, "long.mp4"), { colour: "yellow", size: "720x1280", fps: 24, seconds: 40, audio: true });
const countFfmpeg = () => {
  try {
    if (process.platform === "win32") {
      const out = execSync('tasklist /FI "IMAGENAME eq ffmpeg.exe" /FO CSV /NH', { encoding: "utf8" });
      return out.split(/\r?\n/).filter((l) => /ffmpeg\.exe/i.test(l)).length;
    }
    return Number(execSync("pgrep -x ffmpeg | wc -l", { encoding: "utf8" }).trim()) || 0;
  } catch { return -1; }
};
const baseline = countFfmpeg();
const controller = new AbortController();
const workDir3 = join(dir, "media", "merge-work", "SPLOCAL3-scenes");
const finalPath3 = join(finalDir, "SPLOCAL3-final.mp4");
const merging = runner.mergeSceneVideos({
  label: "SPLOCAL3", scenes: [{ index: 0, videoFile: long }, { index: 1, videoFile: long }],
  finalVideoPath: finalPath3, workDir: workDir3, fallbackPreset: { w: 720, h: 1280, fps: 24 }, signal: controller.signal,
}).then(() => ({ settled: "resolved" }), (err) => ({ settled: "rejected", message: err.message }));
{
  const until = Date.now() + 15_000;
  while (Date.now() < until && !existsSync(join(workDir3, "scene-01.mp4"))) await wait(20);
}
ok("the encoder was mid-way through scene 1 when the abort was sent", existsSync(join(workDir3, "scene-01.mp4")));
const during = countFfmpeg();
ok("…and an ffmpeg process was really running", baseline < 0 || during > baseline, `${baseline} -> ${during} (process count; -1 = could not count on this OS)`);
const abortAt = Date.now();
controller.abort();
const outcome = await Promise.race([merging, wait(5_000).then(() => ({ settled: "still running after 5s" }))]);
ok("the merge rejected as a cancel, promptly", outcome.settled === "rejected" && /cancelled by user/.test(outcome.message || "") && Date.now() - abortAt < 2_000,
  `${JSON.stringify(outcome)} after ${Date.now() - abortAt}ms`);
await wait(400);
const after = countFfmpeg();
ok("…and the ffmpeg process is gone, not orphaned", baseline < 0 || after <= baseline, `${baseline} -> ${during} -> ${after}`);
ok("…no final file was left behind", !existsSync(finalPath3));
ok("…and the scratch dir was cleaned up even on the abort path", !existsSync(workDir3));

// ── 4. the readiness check names the fix, in Thai, and never runs Flow ─────
let ready = true;
try { await runner.ensureLocalMergeTools(2); } catch { ready = false; }
ok("real tools pass the readiness check", ready);
const saved = process.env.GENCLIP_FFMPEG;
process.env.GENCLIP_FFMPEG = join(dir, "no-such-dir", "ffmpeg");
let notReady = null;
try { await runner.ensureLocalMergeTools(3); } catch (err) { notReady = err; }
if (saved === undefined) delete process.env.GENCLIP_FFMPEG; else process.env.GENCLIP_FFMPEG = saved;
ok("a missing ffmpeg fails the readiness check", Boolean(notReady));
ok("…in Thai, with the scene count and the command to run",
  /งานนี้มี 3 ฉาก/.test(notReady?.message || "") && /npm run get-ffmpeg/.test(notReady?.message || "") && /ไม่เสียเครดิต/.test(notReady?.message || ""),
  notReady?.message);

finish();
