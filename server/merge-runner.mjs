// Merge runner — turns a set of finished scene clips into one video per group.
//
// Shaped like server/runner.mjs (the generate queue): one AbortController per
// job so cancel kills the encode immediately rather than at the next checkpoint,
// progress written back to the store as it goes, every step logged. It is a
// SEPARATE runner rather than more branches inside that one because the two
// share no state — a Flow job talks to the extension and the network, a merge
// job talks to ffmpeg and the disk — and folding them together would mean one
// queue's stall blocking the other.
//
// The filter recipe is ported from ref3/AutoGT's Shopee remix (server.js
// 4301-4463), which is the one version of this known to survive real Shopee
// footage: clips arrive at different resolutions, framerates, and some with no
// audio track at all.
//
// SOURCE AUDIO IS DISCARDED. Every shot is encoded against generated silence and
// the only sound in the output is what this runner adds — music, voiceover, sfx.
// Review clips are filmed in kitchens and car parks by a different person each
// time: the levels jump, the rooms do not match, and one clip in six has someone
// talking over the top. The silent track is still ENCODED rather than dropped,
// because concat and xfade both expect every input to have one and a missing
// stream turns into a desync rather than an error.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import * as store from "./store.mjs";
import { ffmpegPath, inspect, parseProgress, run } from "./ffmpeg.mjs";
import { MEDIA_DIR, genOrderNumber, mediaUrlFor, orderPaths, writeConnectLog, SOURCE } from "./media-store.mjs";
import {
  readFx, rngFrom, shotDurations, fitDurations, MIN_SHOT, motionFilter, pickMotion, flashFilter,
  frameFilter, progressFilter, xfadeGraph, textOverlayFilter, kineticSteps,
  pickTemplate, pickSfx, sfxSource, FX_LABEL,
} from "./fx.mjs";
import { renderTextCard, canRenderText, TEMPLATES } from "./text-render.mjs";
import { pickFrame, pickFile, SOUND_DIR } from "./frames.mjs";
import * as tts from "./tts.mjs";

/** An intro/outro card's screen time. Charged against ความยาวสูงสุด like any shot. */
const CARD_SECONDS = 2;

/** `95` -> "1:35", `40` -> "40s". Used in logs and errors about the cap. */
function fmtSeconds(n) {
  const s = Math.round(n);
  return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : `${s}s`;
}

/**
 * This job's row in the "Connect" log — the file the phone-posting side reads to
 * fill Shopee's post form (see writeConnectLog in media-store.mjs).
 *
 * Same key set as the one server/runner.mjs writes for a Flow job, so a reader
 * never has to know which pipeline produced the video. The fields a re-cut
 * genuinely does not have are present and EMPTY rather than absent: a missing key
 * and an empty one read the same to a form filler, but only the empty one proves
 * the writer knew about it.
 *
 * aiLabel is FALSE here and that is the point of the whole file. Every frame in a
 * merged video was filmed by a real buyer; only Flow output is generated. Shopee's
 * post form has a "ครีเอเตอร์เพิ่มป้ายกำกับ AI ไปยังเนื้อหานี้" switch, and
 * ticking it for footage a person shot — or leaving it untouched for footage a
 * model produced — is a false declaration to the platform, not a display detail.
 *
 * Exported so the shape can be checked without running an encode
 * (tools/check-connectlog.mjs); runMergeJob is the only caller in the app.
 */
export function mergeConnectPayload(job, { clips = [], finalVideo = "", finishedAt = Date.now() } = {}) {
  return {
    // Copied off the JOB, never looked up here. The product row can be deleted
    // (and "ลบคลิปต้นทางหลัง merge" can clear the clip pool) while this job is
    // still in the queue — the link has to survive that, so the bridge writes it
    // onto the job at queue time.
    productId: job.productId || "",
    productName: job.productName || job.title || "",
    productUrl: job.productUrl || "",
    // Nothing was generated: no model, no prompt, no on-screen-text decision.
    videoModel: "",
    textMode: "",
    character: "",
    // A merged video's "scenes" are the buyer clips it was cut from — the closest
    // equivalent it has, and the only record of where the footage came from once
    // the pool entry is gone.
    sceneCount: clips.length,
    scenes: clips.map((c, i) => ({ index: i + 1, image: "", video: c.path || "" })),
    finalVideo,
    caption: job.postCaption || "",
    aiLabel: false,
    status: "done",
    createdAt: job.createdAt || finishedAt,
    finishedAt,
  };
}

const EXPORTS = {
  "1080x1920@30": { w: 1080, h: 1920, fps: 30 },
  "1080x1920@60": { w: 1080, h: 1920, fps: 60 },
  "720x1280@30": { w: 720, h: 1280, fps: 30 },
};

let draining = false;
let stopRequested = false;
const jobControllers = new Map();

export function mergeState() {
  return { draining, stopRequested, running: [...jobControllers.keys()] };
}

export function cancelMergeJob(id) {
  const c = jobControllers.get(id);
  if (!c) return false;
  c.abort();
  return true;
}

export function stopMerge() {
  if (!draining) return false;
  stopRequested = true;
  for (const c of jobControllers.values()) c.abort();
  store.log("merge: stop requested - aborting running encodes", "warn");
  return true;
}

/**
 * Per-clip normalise, straight from ref3's recipe.
 *
 * Every input is forced to the SAME resolution, framerate, pixel format, sample
 * rate and channel layout before anything is concatenated. Skipping this is what
 * makes a concat produce a video that plays the first clip and then freezes:
 * the demuxer's stream-copy path requires identical parameters, and even the
 * filter path desynchronises audio when sample rates differ.
 *
 * `tpad` + `trim` together are what let a shot be a fixed length regardless of
 * whether the source is longer OR shorter than it — tpad clones the last frame
 * to pad a short clip, trim cuts a long one.
 */
function videoFilter({ w, h, fps }, seconds) {
  return [
    `scale=${w}:${h}:force_original_aspect_ratio=decrease`,
    `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`,
    `fps=${fps}`,
    `tpad=stop_mode=clone:stop_duration=${seconds}`,
    `trim=duration=${seconds}`,
    "setpts=PTS-STARTPTS",
    "format=yuv420p",
  ].join(",");
}

/**
 * The silent track every shot carries. No loudnorm here: there is nothing to
 * normalise, and running it on pure silence only invites the filter to go
 * looking for something to lift. The real mix is levelled once at the end, where
 * the music and the voiceover actually meet.
 */
function audioFilter(seconds) {
  return [
    "aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo",
    "aresample=async=1:first_pts=0",
    "apad",
    `atrim=duration=${seconds}`,
    "asetpts=PTS-STARTPTS",
  ].join(",");
}

/**
 * Encode one shot to its own file. `extraVideo` carries the per-shot effects
 * (motion, flash) so they run in the SAME pass as the normalise — a second pass
 * would re-encode footage that was already re-encoded, for no gain.
 *
 * Exported for server/runner.mjs, which joins a multi-scene Flow job's clips
 * with the same recipe (see mergeSceneVideos there). The ONE difference it asks
 * for is `keepAudio`: a Flow scene's audio is the generated speech — the whole
 * point of the clip — so it maps the source's own track instead of the silence
 * below. The default is false and every caller in this file leaves it there,
 * which keeps the review-clip path byte-for-byte what it was: same inputs, same
 * filter graph, same encoder flags. A caller passing `keepAudio: true` for a
 * source with NO audio stream gets an ffmpeg mapping error, so the runner probes
 * first and only asks for it when inspect() says the stream exists.
 */
export async function normaliseShot({ src, dest, startSeconds, seconds, preset, extraVideo = [], isStill = false, keepAudio = false }, signal) {
  const args = ["-hide_banner", "-loglevel", "error", "-y"];
  // `-ss` BEFORE `-i` is input seeking: ffmpeg jumps in the container rather
  // than decoding and discarding everything up to that point. Far faster, and
  // less precise — which is the right trade for picking an arbitrary moment out
  // of a review clip. ref3 does the same.
  if (startSeconds > 0) args.push("-ss", String(startSeconds));
  // A still has no duration of its own; loop it and let -t decide the length.
  if (isStill) args.push("-loop", "1", "-t", String(seconds));
  args.push("-i", src);

  // Generated silence, ALWAYS (for review clips) — the source clip's own track
  // is never mapped, so whatever the reviewer's phone picked up never reaches
  // the output. Using a real silent input rather than `-an` keeps every shot the
  // same shape for the concat that follows. Only the runner's `keepAudio` opts
  // out, and then the source's first audio stream takes the silence's place in
  // the same filter chain.
  if (!keepAudio) args.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100");

  const aIn = keepAudio ? "[0:a:0]" : "[1:a:0]";
  const vChain = [...extraVideo, videoFilter(preset, seconds)].filter(Boolean).join(",");
  args.push(
    "-filter_complex",
    `[0:v:0]${vChain}[v];${aIn}${audioFilter(seconds)}[a]`,
    "-map", "[v]", "-map", "[a]",
    "-t", String(seconds),
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
    "-c:a", "aac", "-b:a", "128k", "-ar", "44100",
    "-movflags", "+faststart",
    dest,
  );
  await run(ffmpegPath(), args, { signal });
  return dest;
}

/**
 * Join the normalised shots. Stream-copy first (instant, no quality loss, and
 * valid precisely because normaliseShot made every input identical); fall back
 * to a re-encoding concat if the demuxer still refuses.
 *
 * Exported for server/runner.mjs (same reason as normaliseShot above). `shots`
 * is joined in ARRAY ORDER — the caller owns the ordering.
 */
export async function concatShots(shots, dest, preset, totalSeconds, signal, onProgress) {
  const listFile = `${dest}.txt`;
  // The concat demuxer resolves each path relative to the list file and treats
  // `'` specially, so quote and escape rather than interpolating raw.
  writeFileSync(listFile, shots.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join("\n"), "utf8");

  const progress = (line) => {
    const p = parseProgress(line);
    if (p?.seconds != null && totalSeconds > 0) onProgress(Math.min(99, (p.seconds / totalSeconds) * 100));
  };

  try {
    await run(ffmpegPath(), [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "concat", "-safe", "0", "-i", listFile,
      "-c", "copy", "-movflags", "+faststart",
      "-progress", "pipe:2", "-nostats",
      dest,
    ], { signal, onLine: progress });
  } catch (err) {
    if (/cancelled by user/i.test(err.message)) throw err;
    store.log(`merge: stream-copy concat failed (${err.message.slice(0, 120)}) - re-encoding`, "warn");
    const inputs = shots.flatMap((f) => ["-i", f]);
    const chains = shots.map((_, i) => `[${i}:v:0][${i}:a:0]`).join("");
    await run(ffmpegPath(), [
      "-hide_banner", "-loglevel", "error", "-y",
      ...inputs,
      "-filter_complex", `${chains}concat=n=${shots.length}:v=1:a=1[v][a]`,
      "-map", "[v]", "-map", "[a]",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
      "-c:a", "aac", "-b:a", "128k", "-ar", "44100",
      "-movflags", "+faststart",
      "-progress", "pipe:2", "-nostats",
      dest,
    ], { signal, onLine: progress });
  } finally {
    try { rmSync(listFile, { force: true }); } catch { /* best effort */ }
  }
  return dest;
}

/**
 * Join shots with xfade instead of a hard cut (fx_transition).
 *
 * Every join OVERLAPS by TRANSITION_SECONDS, so the result is shorter than the
 * sum of its parts — xfadeGraph works the offsets out and reports the real
 * length, which the caller needs for the progress bar and its own reporting.
 */
async function xfadeShots(shots, durations, dest, rng, preset, signal, onProgress) {
  const { filter, total } = xfadeGraph(durations, rng, preset.fps);
  // The tracks being joined are silence (see the header), so this concat exists
  // only to hand the muxer one continuous stream of the right length.
  const aIn = shots.map((_, i) => `[${i}:a]`).join("");
  await run(ffmpegPath(), [
    "-hide_banner", "-loglevel", "error", "-y",
    ...shots.flatMap((f) => ["-i", f]),
    "-filter_complex", `${filter};${aIn}concat=n=${shots.length}:v=0:a=1[ax]`,
    "-map", "[vx]", "-map", "[ax]",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
    "-c:a", "aac", "-b:a", "128k", "-ar", "44100",
    "-movflags", "+faststart",
    "-progress", "pipe:2", "-nostats",
    dest,
  ], {
    signal,
    onLine: (line) => {
      const p = parseProgress(line);
      if (p?.seconds != null && total > 0) onProgress(Math.min(99, (p.seconds / total) * 100));
    },
  });
  return { file: dest, seconds: total };
}

/**
 * The whole-video pass: effects that only make sense across the finished cut
 * (frame, progress bar, timed caption cards) plus the audio bed (music,
 * voiceover, opening sfx).
 *
 * One pass, not one per effect: each re-encode costs quality and minutes, and
 * every one of these is a filter that composes with the others.
 */
async function finishVideo({ src, dest, preset, seconds, fx, cards, frames = [], music, voice, sfx, signal, onProgress }) {
  const inputs = ["-i", src];
  const vFilters = [];
  const overlays = [];

  // Caption cards: a transparent band per card, with its own on-screen window.
  //
  // `-loop 1 -t` is not optional. A bare `-i card.png` is a ONE-FRAME stream, and
  // fade=alpha computes that frame's alpha from its own timestamp — at st=0 that
  // is the very start of the fade-in, i.e. fully transparent. overlay then
  // repeats that frame for the whole window, so the caption is composited
  // perfectly and is invisible. Looping gives the fade real frames to animate
  // across.
  let inputCount = 1;

  // Operator-supplied PNG frames (shop branding). Composited BEFORE the caption
  // cards so a caption is never hidden under the artwork — the frame is the
  // stage, the caption is what is said on it. Static for the whole video, so no
  // fade and no enable window.
  frames.forEach((frame) => {
    inputs.push("-loop", "1", "-t", String(seconds.toFixed(3)), "-i", frame.path);
    overlays.push({
      idx: inputCount,
      // Scaled to the frame's width; `-1` keeps the artwork's own aspect ratio so
      // a banner is never stretched. A "full" frame is forced to the exact output
      // size instead, because that is what it is for.
      pre: frame.mode === "full"
        ? `scale=${preset.w}:${preset.h},format=rgba,setpts=PTS-STARTPTS`
        : `scale=${preset.w}:-1,format=rgba,setpts=PTS-STARTPTS`,
      enable: "",
      y: frame.mode === "bottom" ? `main_h-overlay_h` : 0,
    });
    inputCount += 1;
  });

  cards.forEach((card) => {
    inputs.push("-loop", "1", "-t", String(card.duration.toFixed(3)), "-i", card.path);
    const t = textOverlayFilter({ start: card.start, duration: card.duration });
    overlays.push({ idx: inputCount, pre: t.pre, enable: t.enable, y: card.y || 0 });
    inputCount += 1;
  });

  if (fx.frame) vFilters.push(frameFilter(preset));
  if (fx.progress) vFilters.push(progressFilter(preset, seconds));

  // Audio: only what this runner adds. [0:a] is the concatenated silence, kept in
  // the mix as the length reference (amix duration=first) rather than as a sound.
  // Everything is loudnorm'd once here at the end — normalising each source
  // separately and then mixing them undoes the normalisation.
  const aParts = [];
  const aLabels = ["[0:a]"];
  if (music) {
    inputs.push("-stream_loop", "-1", "-i", music);
    const idx = (inputs.filter((x) => x === "-i").length) - 1;
    aParts.push(`[${idx}:a]volume=0.18,atrim=duration=${seconds.toFixed(3)},asetpts=PTS-STARTPTS[mus]`);
    aLabels.push("[mus]");
  }
  if (voice) {
    inputs.push("-i", voice);
    const idx = (inputs.filter((x) => x === "-i").length) - 1;
    // Voice sits ON TOP of the music: it is the thing being said.
    aParts.push(`[${idx}:a]volume=1.35,adelay=300|300,apad,atrim=duration=${seconds.toFixed(3)},asetpts=PTS-STARTPTS[voi]`);
    aLabels.push("[voi]");
  }
  if (sfx) {
    inputs.push("-f", "lavfi", "-i", sfx);
    const idx = (inputs.filter((x) => x === "-i").length) - 1;
    aParts.push(`[${idx}:a]volume=0.5,apad,atrim=duration=${seconds.toFixed(3)},asetpts=PTS-STARTPTS[sfx]`);
    aLabels.push("[sfx]");
  }

  // Build the video chain: base filters, then each overlay in turn.
  const graph = [];
  let vLabel = "[0:v]";
  if (vFilters.length) {
    graph.push(`${vLabel}${vFilters.join(",")}[vb]`);
    vLabel = "[vb]";
  }
  overlays.forEach((o, i) => {
    graph.push(`[${o.idx}:v]${o.pre}[ov${i}]`);
    const out = i === overlays.length - 1 ? "[vout]" : `[vo${i}]`;
    const when = o.enable ? `:enable='${o.enable}'` : "";
    graph.push(`${vLabel}[ov${i}]overlay=0:${o.y}${when}${out}`);
    vLabel = out;
  });
  if (vLabel !== "[vout]") {
    graph.push(`${vLabel}null[vout]`);
  }

  graph.push(...aParts);
  if (aLabels.length > 1) {
    graph.push(`${aLabels.join("")}amix=inputs=${aLabels.length}:duration=first:dropout_transition=0,loudnorm=I=-16:TP=-1.5:LRA=11[aout]`);
  } else {
    graph.push("[0:a]anull[aout]");
  }

  await run(ffmpegPath(), [
    "-hide_banner", "-loglevel", "error", "-y",
    ...inputs,
    "-filter_complex", graph.join(";"),
    "-map", "[vout]", "-map", "[aout]",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
    "-c:a", "aac", "-b:a", "128k", "-ar", "44100",
    "-movflags", "+faststart",
    "-t", String(seconds),
    "-progress", "pipe:2", "-nostats",
    dest,
  ], {
    signal,
    onLine: (line) => {
      const p = parseProgress(line);
      if (p?.seconds != null && seconds > 0) onProgress(Math.min(99, (p.seconds / seconds) * 100));
    },
  });
  return dest;
}

/** Fisher-Yates, as ref3 does — so re-running the same selection gives a
 *  different edit rather than the identical video twice. */
function shuffled(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Render one text card to PNG, or return null with the reason logged. */
async function makeCard(dest, opts, job) {
  try {
    return await renderTextCard(dest, opts);
  } catch (err) {
    store.log(`merge ${job.orderNumber}: ข้ามข้อความ — ${err.message}`, "warn", { stage: "merge.notext" });
    return null;
  }
}

async function runMergeJob(job, onChange, signal) {
  const cfg = store.settings().merge || {};
  const preset = EXPORTS[cfg.export] || EXPORTS["1080x1920@30"];
  const fx = readFx(cfg.fancyFx === false ? {} : cfg.fx);
  // Seeded from the order number, not Math.random(): re-running a job to chase a
  // bug then produces the SAME cut rather than a new one to chase instead.
  const rng = rngFrom(job.orderNumber);
  // A merge job inherits the source of the clips it is merging — they were all
  // generated for one product, so they are all in one source's folders.
  const paths = orderPaths(job.orderNumber, job.source || SOURCE.SHOPEE);
  const work = join(MEDIA_DIR, "merge-work", job.orderNumber);
  mkdirSync(work, { recursive: true });

  const setJob = (patch) => { store.updateMergeJob(job.id, patch); onChange(); };
  const used = [];

  try {
    const sources = cfg.shuffle ? shuffled(job.clips) : job.clips;

    // Probe first: a shot cannot be longer than its source, and a missing file
    // has to fail here with a clear name rather than inside a filter graph.
    setJob({ stage: "probe", progress: 2 });
    const probed = [];
    for (const clip of sources) {
      if (signal.aborted) throw new Error("cancelled by user");
      if (!existsSync(clip.path)) {
        store.log(`merge: missing source ${basename(clip.path)} - skipped`, "warn");
        continue;
      }
      const info = await inspect(clip.path, signal);
      probed.push({ ...clip, info });
    }
    if (!probed.length) throw new Error("ไม่มีไฟล์คลิปต้นทางที่ใช้ได้เลย");

    // ── ความยาวสูงสุด ────────────────────────────────────────────────────────
    // A hard ceiling on the finished video. It is a MAXIMUM, not a target: under
    // the cap nothing changes at all, and the shorter result xfade produces is
    // still fine.
    //
    // The intro/outro cards are charged against the same budget, because they are
    // real shots with real seconds — a 30s cap that quietly returns 34s because
    // two cards were "extra" is not a cap.
    const cap = Math.max(0, Number(cfg.maxSeconds) || 0);
    let fitted = probed;
    let budget = 0;
    if (cap > 0) {
      // Only charge for cards that can actually be made. Outside Electron there
      // is no Chromium to shape Thai text, makeCard() returns null, and reserving
      // their seconds anyway would hand back a video four seconds under the cap
      // for no reason.
      const cardsPossible = canRenderText();
      const cardCost = cardsPossible ? ((fx.intro ? CARD_SECONDS : 0) + (fx.outro ? CARD_SECONDS : 0)) : 0;
      // One frame of headroom. x264 quantises each shot's length up to a whole
      // frame, and six shots of rounding put a 20s cap at 20.02s — under a second,
      // but "ห้ามเกิน" that comes back over is not a limit.
      budget = cap - cardCost - (1 / preset.fps);
      if (budget < MIN_SHOT) {
        throw new Error(`ความยาวสูงสุด ${cap}s ไม่พอสำหรับการ์ดเปิด/ปิด (${cardCost}s) — เพิ่มเวลา หรือปิดการ์ด`);
      }
      // Below a point there is no "shorter", only "more clips than seconds". Drop
      // the tail rather than grinding every clip into a frame nobody can read.
      const maxShots = Math.max(1, Math.floor(budget / MIN_SHOT));
      if (fitted.length > maxShots) {
        store.log(`merge ${job.orderNumber}: จำกัด ${fmtSeconds(cap)} — ใช้ ${maxShots} คลิปแรก ตัดออก ${fitted.length - maxShots}`,
          "warn", { stage: "merge.capped", cap, kept: maxShots, dropped: fitted.length - maxShots });
        fitted = fitted.slice(0, maxShots);
      }
    }

    // fx_rhythm: uneven shot lengths, rescaled so the total is unchanged.
    const naturalBase = fitted.reduce((n, c) => n + (c.seconds || 8), 0) / fitted.length;
    const base = budget > 0 ? Math.min(naturalBase, budget / fitted.length) : naturalBase;
    let planned = shotDurations(fitted.length, base, fx.rhythm, rng);
    // shotDurations' own floor can push the total back over the budget, so the
    // squeeze happens after it, not instead of it.
    if (budget > 0) planned = fitDurations(planned, budget);
    if (fx.rhythm) used.push("rhythm");

    setJob({ stage: "normalise", progress: 5, clipCount: fitted.length });
    const shots = [];
    const durations = [];
    for (let i = 0; i < fitted.length; i += 1) {
      if (signal.aborted) throw new Error("cancelled by user");
      const clip = fitted[i];
      // Never ask for more than the source has; a 3s clip padded to 8s is eight
      // seconds of frozen frame, which looks broken rather than intentional.
      const seconds = Math.max(1, Math.min(planned[i], clip.info.duration || planned[i]));
      const dest = join(work, `shot-${String(i + 1).padStart(2, "0")}.mp4`);

      const extra = [];
      // fx_motions is a Ken Burns move, which only makes sense on a STILL. Run
      // it over video and the crop wanders across moving footage — it reads as a
      // rendering fault, so it is skipped rather than applied badly (ref7 uses it
      // on images only for the same reason).
      const isStill = !clip.info.hasVideo || (clip.info.duration || 0) < 0.2;
      if (fx.motions && isStill) { extra.push(motionFilter(pickMotion(rng), preset, seconds)); used.push("motions"); }
      if (fx.flash) extra.push(flashFilter(seconds, preset.fps));

      store.log(`merge ${job.orderNumber}: normalise ${i + 1}/${fitted.length} (${seconds.toFixed(1)}s)`);
      await normaliseShot({
        src: clip.path, dest, startSeconds: 0, seconds,
        preset, extraVideo: extra, isStill,
      }, signal);
      shots.push(dest);
      durations.push(seconds);
      setJob({ progress: 5 + (i + 1) / fitted.length * 45 });
    }
    if (fx.flash) used.push("flash");

    // fx_intro / fx_outro are extra SHOTS, not overlays — they occupy their own
    // time rather than sitting on top of footage, so they join the shot list.
    const title = job.title || "";
    const template = fx.templates ? pickTemplate(rng, TEMPLATES) : "bottomBar";
    if (fx.intro) {
      const card = await makeCard(join(work, "intro.png"), {
        lines: [title.slice(0, 60)], sub: "รีวิวจากผู้ซื้อจริง",
        template: "centerQuote", width: preset.w, height: preset.h,
      }, job);
      if (card) {
        const dest = join(work, "shot-00-intro.mp4");
        await normaliseShot({ src: card.path, dest, startSeconds: 0, seconds: CARD_SECONDS, preset, isStill: true }, signal);
        shots.unshift(dest);
        durations.unshift(CARD_SECONDS);
        used.push("intro");
      }
    }
    if (fx.outro) {
      const card = await makeCard(join(work, "outro.png"), {
        lines: ["กดลิงก์ใต้คลิป"], sub: title.slice(0, 40),
        template: "centerQuote", width: preset.w, height: preset.h,
      }, job);
      if (card) {
        const dest = join(work, "shot-99-outro.mp4");
        await normaliseShot({ src: card.path, dest, startSeconds: 0, seconds: CARD_SECONDS, preset, isStill: true }, signal);
        shots.push(dest);
        durations.push(CARD_SECONDS);
        used.push("outro");
      }
    }

    setJob({ stage: "concat", progress: 52 });
    const joined = join(work, "joined.mp4");
    let totalSeconds = durations.reduce((a, b) => a + b, 0);
    if (fx.transition && shots.length > 1) {
      store.log(`merge ${job.orderNumber}: xfade ${shots.length} shot(s)`);
      const r = await xfadeShots(shots, durations, joined, rng, preset, signal,
        (pct) => setJob({ progress: 52 + pct * 0.2 }));
      totalSeconds = r.seconds;
      used.push("transition");
    } else {
      store.log(`merge ${job.orderNumber}: concatenating ${shots.length} shot(s)`);
      await concatShots(shots, joined, preset, totalSeconds, signal,
        (pct) => setJob({ progress: 52 + pct * 0.2 }));
    }

    // Caption cards, timed against the FINISHED length.
    const caption = String(job.caption || job.clips.find((c) => c.comment)?.comment || "").trim();
    const cards = [];
    if (caption && (fx.kinetic || fx.textfade)) {
      setJob({ stage: "overlay", progress: 74 });
      if (fx.kinetic) {
        // Word-by-word: a card per cumulative group, all in the same layout so
        // nothing re-flows between them (which would read as jitter).
        const window = Math.min(totalSeconds * 0.55, 6);
        const steps = kineticSteps(caption, window);
        for (let i = 0; i < steps.length; i += 1) {
          const card = await makeCard(join(work, `kin-${i}.png`), {
            lines: [steps[i].text], template, width: preset.w, height: preset.h,
          }, job);
          if (!card) break;
          cards.push({ path: card.path, y: card.y, start: 0.8 + steps[i].start, duration: steps[i].duration + 0.15 });
        }
        if (cards.length) used.push("kinetic");
      } else {
        const card = await makeCard(join(work, "cap.png"), {
          lines: caption.split(/\n/).slice(0, 3), template, width: preset.w, height: preset.h,
        }, job);
        if (card) {
          cards.push({ path: card.path, y: card.y, start: 0.8, duration: Math.min(totalSeconds - 1.2, 5) });
          used.push("textfade");
        }
      }
      if (cards.length && fx.templates) used.push("templates");
    }

    let voicePath = job.voice || "";
    if (cfg.voiceover && !voicePath) {
      setJob({ stage: "voice", progress: 76 });
      try {
        const line = await tts.script({
          product: { name: job.title || "" },
          comments: job.clips.map((c) => c.comment).filter(Boolean),
          seconds: totalSeconds,
          signal,
        });
        const spoken = await tts.speak({ text: line, destPath: join(work, "voice"), signal });
        voicePath = spoken.path;
        store.log(`merge ${job.orderNumber}: เสียงพากย์ ${spoken.provider}/${spoken.voice} (${Math.round(spoken.bytes / 1024)} KB)`,
          "info", { stage: "merge.voice" });
        used.push("voiceover");
      } catch (err) {
        if (signal.aborted) throw err;
        // A voiceover failure must not cost the video — the cut is already made.
        store.log(`merge ${job.orderNumber}: ข้ามเสียงพากย์ — ${err.message}`, "warn", { stage: "merge.voice.failed" });
      }
    }

    // Operator-supplied frames. A path that no longer exists is reported rather
    // than silently dropped — the whole point of this feature is that the video
    // carries the shop's branding, so a missing file is a defect in the output,
    // not a detail.
    const ov = cfg.overlay || {};
    const frames = [];
    if (ov.mode === "manual" || ov.mode === "auto") {
      // ORDER IS Z-ORDER. finishVideo() composites these in array order, so the
      // full-screen frame goes down first and the two banners land on top of it —
      // a full frame drawn last would cover the banners it is supposed to sit
      // behind, which is exactly the mistake this ordering exists to prevent.
      for (const slot of ["full", "top", "bottom"]) {
        // Seeded per SLOT rather than off the shared job stream. Sharing it would
        // make the artwork depend on how many rng() calls the enabled effects
        // happened to consume before this point — so toggling an unrelated
        // effect would silently change the frame, and "งานเดิมได้รูปเดิม" would
        // only hold while the fx panel was untouched.
        const path = ov.mode === "auto"
          ? pickFrame(ov[`${slot}Dir`], rngFrom(`${job.orderNumber}:${slot}`))
          : String(ov[slot] || "").trim();

        if (!path) {
          const what = ov.mode === "auto" ? "โฟลเดอร์" : "ไฟล์";
          store.log(`merge ${job.orderNumber}: ยังไม่ได้เลือก${what}กรอบ "${slot}" — ข้าม`,
            "warn", { stage: "merge.overlay.missing", slot });
          continue;
        }
        if (!existsSync(path)) {
          store.log(`merge ${job.orderNumber}: ไม่พบไฟล์กรอบ ${basename(path)} — ข้าม`,
            "warn", { stage: "merge.overlay.missing", slot });
          continue;
        }
        frames.push({ mode: slot, path });
        if (ov.mode === "auto") {
          store.log(`merge ${job.orderNumber}: กรอบ ${slot} สุ่มได้ ${basename(path)}`,
            "info", { stage: "merge.overlay.picked", slot });
        }
      }
      if (frames.length) used.push("overlay");
    }

    // เพลงประกอบ. Seeded per job like the overlay frames, and off its own stream so
    // the track does not change when an unrelated effect is toggled.
    let musicPath = "";
    if (cfg.music === "system" || cfg.music === "folder") {
      const dir = cfg.music === "system" ? SOUND_DIR : String(cfg.musicDir || "").trim();
      musicPath = pickFile(dir, rngFrom(`${job.orderNumber}:music`), "audio");
      if (musicPath) {
        store.log(`merge ${job.orderNumber}: เพลงประกอบ ${basename(musicPath)}`, "info", { stage: "merge.music" });
      } else {
        // Silent-but-configured is the failure worth naming: the operator asked
        // for music and the video will come out without any.
        store.log(cfg.music === "system"
          ? `merge ${job.orderNumber}: ยังไม่มีไฟล์เพลงใน sound/ — วิดีโอนี้จะไม่มีเพลง`
          : `merge ${job.orderNumber}: ไม่มีไฟล์เพลงในโฟลเดอร์ที่เลือก — วิดีโอนี้จะไม่มีเพลง`,
        "warn", { stage: "merge.music.missing" });
      }
    }

    const needFinish = cards.length || frames.length || fx.frame || fx.progress || musicPath || voicePath || fx.introSfx;
    const outFile = join(paths.videoFinalDir, `${job.orderNumber}-merge.mp4`);
    if (needFinish) {
      setJob({ stage: "finish", progress: 78 });
      const sfx = fx.introSfx ? sfxSource(pickSfx(rng)) : "";
      if (fx.frame) used.push("frame");
      if (fx.progress) used.push("progress");
      if (sfx) used.push("introSfx");
      await finishVideo({
        src: joined, dest: outFile, preset, seconds: totalSeconds, fx, cards, frames,
        music: musicPath, voice: voicePath, sfx,
        signal, onProgress: (pct) => setJob({ progress: 78 + pct * 0.2 }),
      });
    } else {
      // Nothing to add — move the join rather than re-encoding it identically.
      renameSync(joined, outFile);
    }

    const final = await inspect(outFile, signal);
    if (cfg.deleteSource && !job.test) {
      for (const clip of probed) {
        try { rmSync(clip.path, { force: true }); } catch { /* best effort */ }
      }
      // Drop them from the pool too, not just from disk. Leaving the records
      // behind keeps a product card on the Merge page that still advertises
      // "3 คลิป" and can only ever fail with "no usable source files" — the pool
      // has to describe what is actually there.
      store.clearReviewClips(probed.map((c) => c.id).filter(Boolean));
      store.log(`merge ${job.orderNumber}: deleted ${probed.length} source clip(s)`, "warn");
    }

    // ── the connect log ──────────────────────────────────────────────────────
    // Written here for the same reason server/runner.mjs writes one at the end of
    // a Flow job: it is what the posting side reads. Until this existed the merge
    // path wrote NO log at all (`grep -c writeConnectLog server/merge-runner.mjs`
    // was 0), so a merged video reached the phone with no link, no caption, and
    // nothing to say it was not AI — the post form then had to guess all three.
    //
    // Only on success, matching runner.mjs: a log says "this order produced this
    // file", and a failed encode produced no file to post.
    //
    // The source paths are checked rather than assumed: "ลบคลิปต้นทางหลัง merge"
    // has just run above, and a record pointing at a file that is not there reads
    // as corruption instead of as a deliberate cleanup.
    if (!job.test) {
      const usedClips = fitted.map((c) => ({ path: existsSync(c.path) ? c.path : "" }));
      writeConnectLog(job.orderNumber, mergeConnectPayload(job, {
        clips: usedClips, finalVideo: outFile, finishedAt: Date.now(),
      }), job.source || SOURCE.SHOPEE);
    }
    // A test render is a preview of the fx settings, not an order — it is kept off
    // the product cards for that reason (bridge.mjs /api/merge/test), and a connect
    // log for it would put a throwaway file in front of the posting side as if it
    // were something to publish.

    const fxList = [...new Set(used)];
    return {
      file: outFile,
      url: mediaUrlFor(outFile),
      // Says how many clips were USED, and names the ones the cap left out — the
      // difference between "this product only had 4 clips" and "the cap took 5".
      meta: `${fitted.length} คลิป`
        + (fitted.length < probed.length ? ` (ตัดออก ${probed.length - fitted.length} เพราะจำกัดความยาว)` : "")
        + ` → ${new Date(final.duration * 1000).toISOString().slice(14, 19)} · x264 crf23`
        + (fxList.length ? ` · fx: ${fxList.map((k) => FX_LABEL[k] || k).join(", ")}` : ""),
      seconds: final.duration,
      fxUsed: fxList,
    };
  } finally {
    // The per-shot files are only inputs to the concat; keeping them doubles the
    // disk cost of every merge for no benefit.
    try { rmSync(work, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/** Start draining queued merge jobs. Safe to call repeatedly. */
export function startMerge(onChange = () => {}) {
  if (draining) return false;
  draining = true;
  stopRequested = false;
  store.log("merge: queue started");
  onChange();

  (async () => {
    for (;;) {
      if (stopRequested) break;
      const job = store.claimNextMergeJob();
      if (!job) break;

      const controller = new AbortController();
      jobControllers.set(job.id, controller);
      store.log(`merge started: ${job.title}`, "info", { stage: "merge.started", clips: job.clips.length });
      onChange();

      try {
        const result = await runMergeJob(job, onChange, controller.signal);
        store.updateMergeJob(job.id, {
          status: "done", progress: 100, stage: "done",
          file: result.file, url: result.url, meta: result.meta,
          // The finished length, so a product card can report what came OUT
          // rather than the raw material that went in.
          seconds: result.seconds, fxUsed: result.fxUsed,
          finishedAt: Date.now(),
        });
        store.log(`merge done: ${job.title} - ${result.meta}`, "info", { stage: "merge.done", file: result.file });
      } catch (err) {
        const cancelled = /cancelled/i.test(err.message);
        store.updateMergeJob(job.id, {
          status: cancelled ? "cancelled" : "failed",
          error: err.message, finishedAt: Date.now(),
        });
        store.log(`merge ${cancelled ? "cancelled" : "failed"}: ${job.title} - ${err.message}`,
          cancelled ? "warn" : "error", { stage: cancelled ? "merge.cancelled" : "merge.failed" });
      }
      jobControllers.delete(job.id);
      onChange();
    }
    draining = false;
    stopRequested = false;
    jobControllers.clear();
    store.log("merge: queue idle", "warn");
    onChange();
  })();

  return true;
}
