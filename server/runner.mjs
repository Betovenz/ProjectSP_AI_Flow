// Job runner — drains the generate queue through up to `concurrency` parallel lanes
// (1-150, shared/catalog.mjs's MAX_CONCURRENCY), each pulling jobs and running them
// independently through the extension.
//
// Checked ref1's ACTUAL concurrency code for this (bridge/project-runner.mjs's
// startProjectRunners()): for its Google Flow provider it claims up to 150 queued
// items at once (lib/data/queue.ts's claimQueueItemsForRun(), `LIMIT 150` — the
// source of the 150 cap here too) and fires every one of them immediately —
// `for (const context of contexts) void run(context)`, no stagger, no ramp-up delay
// at all. (Its Grok provider is the opposite: DB-enforced strictly one-at-a-time.
// Flow and Grok are NOT treated the same.) So for Flow, ref1's own safety net
// against a burst tripping PUBLIC_ERROR_UNUSUAL_ACTIVITY isn't pacing — it's the
// error-classification retry in bridge/flow-engine.mjs, ported below as
// withFlowErrorModel(): a captcha/permission/unusual-activity/403 error mints a fresh
// captcha and retries once; a 429/rate-limit backs off 1s and retries once; anything
// else still fails the job immediately. Lanes here start with zero stagger to match
// (LANE_STARTUP_STAGGER_MS defaults to 0) — each lane keeps its own inter-job gap
// once running, same as before. Each JOB also gets its own fresh Flow project (not
// reused across jobs even within one lane) — ref1's projects are one-per-video too,
// recoverable via `scene.recovery.flowProjectId`. Every model may run at any
// concurrency; the model allow-list that used to gate this was GenClip's own guess
// and was removed on the operator's instruction (shared/catalog.mjs).

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { ACTION, JOB } from "../shared/protocol.mjs";
import {
  videoModel, DEFAULT_VIDEO_MODEL, DEFAULT_IMAGE_MODEL, DEFAULT_TEXT_MODE, MAX_CONCURRENCY, characterMode,
  sceneMode, MAX_EXTENDED_SCENES, extendedModelFor,
} from "../shared/catalog.mjs";
import { buildPrompt, buildCharacterPrompt, resolveSceneVideoPrompt, promptSetsFrom } from "../shared/prompt.mjs";
import * as store from "./store.mjs";
import * as ext from "./ext-link.mjs";
import * as flow from "./flow-client.mjs";
import { orderPaths, downloadToFile, writeConnectLog, readConnectLog, mediaUrlFor, sourceOf, MEDIA_DIR } from "./media-store.mjs";
import { ffmpegPath, ffprobePath, run as runTool, inspect } from "./ffmpeg.mjs";
// The same per-clip normalise + concat the merge page runs on review footage
// every day — reused, not re-written, so there is ONE filter recipe to debug.
import { normaliseShot, concatShots } from "./merge-runner.mjs";

const GAP_BETWEEN_JOBS_MS = Number(process.env.GENCLIP_JOB_GAP_MS || 8000);
// 0 by default — ref1 fires every concurrent slot immediately with no ramp-up (see
// the header comment above), so this does too. Set GENCLIP_LANE_STAGGER_MS if you
// want a ramp-up anyway; it's not what ref1 actually does for Flow.
const LANE_STARTUP_STAGGER_MS = Number(process.env.GENCLIP_LANE_STAGGER_MS || 0);
// A lane used to exit the instant claimNextQueued() came back empty — fine for the
// original "submit everything, then click รันคิว once" flow (the queue is fully
// populated before any lane starts), but wrong for the "เริ่มคิวอัตโนมัติ" toggle:
// that fires startQueue() right after EACH job submit, so with concurrency=10 the
// first submit spins up 10 lanes, 1 claims the lone job and the other 9 find
// nothing and exit immediately — draining stays true (lane 0 is still busy), so
// startQueue() on the NEXT auto-submit is a no-op, and that job just sits queued
// until lane 0's own loop happens to pick it up. Only ever 1 job actually running
// at a time regardless of the concurrency setting — "10 slots" degrading to "1 at
// a time" is exactly what got reported. A lane now waits (polling) for new work
// instead of exiting on the first empty check, giving up only after genuinely
// idling this long — long enough to catch a drip-fed batch, short enough that an
// actually-finished run still reports "หยุดคิวแล้ว" in a reasonable time.
const LANE_IDLE_TIMEOUT_MS = Number(process.env.GENCLIP_LANE_IDLE_MS || 20_000);
const LANE_IDLE_POLL_MS = 1_000;
// 6s stays the default: a Flow clip takes minutes, so polling faster only adds
// requests to the account that produced "unusual activity" errors in the first
// place. Overridable purely so tools/check-runner-robust.mjs can drive a whole job
// through the poll loop without spending 6s per scene doing nothing.
const POLL_INTERVAL_MS = Number(process.env.GENCLIP_POLL_MS || 6000);
const POLL_TIMEOUT_MS = 12 * 60 * 1000;   // a Flow clip can legitimately take minutes

// Each LANE gets its own Flow project, created once per lane and reused for every
// job that lane runs (a project is meant to hold many generations, so re-creating
// one per job would litter the account) — NOT one project shared across all lanes.
// With `concurrency` lanes starting staggered, this means up to `concurrency`
// projects come into existence in parallel as the queue ramps up, one per lane,
// instead of every lane serializing on a single shared room-creation call.
// testGenerateImage() (the Setting-Prompt preview button) is a one-off outside the
// lane system, so it keeps its own small separate cache below. The room is
// named after the product, so a test on a different product opens a new one.
const testImageProjectCache = { projectId: null, roomTitle: "" };

// No URL that reaches a persisted field may be a `data:` URI. The guard was
// written when the multi-scene merge still went through flow.concatenateVideos(),
// which could hand the merged clip back as `data:video/mp4;base64,...` (Flow's own
// inline-encode fallback) — tens of MEGABYTES of base64 text. Storing that raw in
// the job record, in History (server/store.mjs's recordHistory) and in the
// "job.done" log line's meta bloated data/genclip.json to 100+MB (every write
// re-serializes the WHOLE db) and crashed the bridge with a JS heap OOM.
//
// That merge is gone from this file (mergeSceneVideos() joins the scene files on
// disk with ffmpeg, and a merged video now has NO remote URL at all), so today
// nothing on this path produces a data: URI. The guard stays on every persisted
// URL anyway: it costs one string test, and the bug it stops is a crash of the
// whole bridge, which is not a thing to make depend on nobody ever adding an
// inline-encode fallback to a scene URL.
function sanitizeStoredUrl(url) {
  return typeof url === "string" && url.startsWith("data:") ? "" : url;
}

/** The per-scene rows a running job publishes to the UI. One definition because
 *  there are three writers (the separate loop, the extended chain's first scene,
 *  and each extended hop) and a field added to one of them only would show a job
 *  whose scene list changed shape halfway through. `mediaName` is deliberately not
 *  among them — it is checkpointed separately, by checkpointSubmittedMedia().
 *  `imageFile`/`videoFile` are the LOCAL copies persistScene() made the moment the
 *  scene finished — "" until then, and "" for good if that download failed (the
 *  URL beside it is what a later recovery starts from). */
function sceneRows(scenes) {
  return scenes.map(({ index, imageUrl, videoUrl, imageFile = "", videoFile = "" }) => ({
    index, imageUrl, videoUrl, imageFile, videoFile,
  }));
}

/** ยกเลิก during a download or an encode surfaces as fetch's AbortError ("This
 *  operation was aborted") or ffmpeg's own message — neither of which matches
 *  the /cancelled/ test runLane() files a job under CANCELLED by. Every catch on
 *  the local-file path rethrows through this so a cancel is recorded as one. */
function asCancelled(err, signal) {
  return signal?.aborted ? new Error("cancelled by user") : err;
}

// ---- scene files on disk, and the local merge ----
//
// Every clip a job pays for goes to disk THE MOMENT its URL arrives, and a
// multi-scene job is joined with the bundled ffmpeg — NOT with Flow's
// runVideoFxConcatenation. Two real jobs decided this. That Flow operation failed
// 4 times out of 4 across them (59s, then 109s + 89s + 61s of waiting, the last
// run ending in HTTP 500 `{"status":"INTERNAL","message":"Internal error
// encountered."}` after 4m20s), and because the scene files used to be downloaded
// only AFTER the concat, the job that died there left NOTHING on disk for two
// clips that had been generated and billed — the operator recovered them by hand
// from CDN links that expire. The same two clips joined locally took 10 seconds
// (15.0s h264/aac 720x1280). So: download first, merge on this machine, and keep
// the remote URL only as a fallback reference.

/** The ffmpeg readiness check. Run BEFORE any Flow call on a multi-scene job: a
 *  missing lib/ffmpeg/ found out at the merge is three paid scenes that cannot be
 *  joined, found out here it is a job that failed for free. Both tools are needed
 *  — inspect() is ffprobe — and the check is a real spawn rather than
 *  existsSync(ffmpegPath()), because ffmpegPath() falls through to a bare "ffmpeg"
 *  on PATH that only a spawn can tell is absent. Not cached across jobs: two
 *  `-version` spawns cost well under a second against a job that takes minutes,
 *  and a cache would let a binary removed mid-batch fail the NEXT job at its
 *  merge, after its scenes were paid for. Exported for tools/check-localmerge.mjs. */
export async function ensureLocalMergeTools(sceneCount, signal) {
  for (const [bin, name] of [[ffmpegPath(), "ffmpeg"], [ffprobePath(), "ffprobe"]]) {
    try {
      await runTool(bin, ["-version"], { label: `${name} -version`, signal });
    } catch (err) {
      if (signal?.aborted) throw asCancelled(err, signal);
      throw new Error(`งานนี้มี ${sceneCount} ฉาก ต้องใช้ ${name} รวมคลิปในเครื่อง แต่เรียกใช้ไม่ได้ — `
        + "รัน `npm run get-ffmpeg` (หรือใส่ ffmpeg/ffprobe ไว้ใน lib/ffmpeg/) แล้วรันงานนี้ใหม่ "
        + `ยังไม่ได้เจนฉากใด จึงไม่เสียเครดิต · ${err.message}`);
    }
  }
}

/**
 * Save one finished scene's image and clip beside the order's other files, and
 * record the paths on the scene row (`imageFile`/`videoFile`).
 *
 * A download that fails is a WARNING and the job goes on — the URL stays on the
 * job record, so the file can still be fetched later — but it is not forgotten:
 * mergeSceneVideos() refuses to run with a scene file missing and names it, so
 * a lost download surfaces there as "ฉาก 2 ไม่อยู่ในเครื่อง" and never as a
 * silently shorter video.
 *
 * A single-scene job's clip IS its final video, saved by runJob under the final
 * name — no per-scene copy, or the same bytes would sit on disk twice (web/app.js's
 * merge clip pool counts on one file per single-scene job).
 */
async function persistScene({ job, orderNumber, paths, scene, sceneCount, signal }) {
  const n = scene.index + 1;
  if (scene.imageUrl) {
    const dest = join(paths.imagesDir, `${orderNumber}-scene-${n}.jpg`);
    try { await downloadToFile(scene.imageUrl, dest, signal); scene.imageFile = dest; }
    catch (err) {
      if (signal?.aborted) throw asCancelled(err, signal);
      store.log(`${job.title}: บันทึกรูปฉาก ${n} ไม่สำเร็จ (ลิงก์ยังอยู่ในงาน): ${err.message}`, "warn");
    }
  }
  if (sceneCount > 1 && scene.videoUrl) {
    const dest = join(paths.videoDir, `${orderNumber}-scene-${n}.mp4`);
    try {
      await downloadToFile(scene.videoUrl, dest, signal);
      scene.videoFile = dest;
      store.log(`${job.title}: บันทึกคลิปฉาก ${n} ลงเครื่องแล้ว — ${basename(dest)}`);
    } catch (err) {
      if (signal?.aborted) throw asCancelled(err, signal);
      store.log(`${job.title}: บันทึกคลิปฉาก ${n} ไม่สำเร็จ (ลิงก์ยังอยู่ในงาน จะกู้ทีหลังได้): ${err.message}`, "warn");
    }
  }
}

/**
 * Join a job's scene files, in scene order, into `finalVideoPath`.
 *
 * Refuses — by scene number — if any scene has no file on disk. The alternative,
 * joining whatever is there, produces a video that plays and is simply missing
 * a scene the operator paid for, which nobody notices until it is posted.
 *
 * Every clip is normalised first (merge-runner's normaliseShot: one resolution,
 * one framerate, H.264 + AAC at one sample rate) and only then concatenated
 * (concatShots: stream-copy, re-encode fallback). Flow's clips measured 720x1280
 * 24fps every time so far, but an extend hop is 7s where a first scene is 8s,
 * nothing guarantees the framerate stays put, and a concat of mismatched inputs
 * does not fail — it plays the first clip and freezes. The output shape follows
 * scene 1 (the clip every hop continues from), with `fallbackPreset` for a file
 * ffprobe cannot size.
 *
 * `signal` reaches every ffprobe/ffmpeg spawn, so ยกเลิก kills the encode
 * instead of leaving it to finish for nobody. The work dir is removed on every
 * exit path; the scene files themselves are never touched.
 *
 * Exported for tools/check-localmerge.mjs, which drives it against real ffmpeg.
 */
export async function mergeSceneVideos({ label, scenes, finalVideoPath, workDir, fallbackPreset, signal, onProgress = () => {} }) {
  const ordered = [...scenes].sort((a, b) => a.index - b.index);
  const missing = ordered.filter((s) => !s.videoFile || !existsSync(s.videoFile)).map((s) => s.index + 1);
  if (missing.length) {
    throw new Error(`${label}: รวมคลิปไม่ได้ — ไฟล์ฉาก ${missing.join(", ")} ไม่อยู่ในเครื่อง `
      + "(ดาวน์โหลดไม่สำเร็จ) ลิงก์ของฉากยังอยู่ในงาน กู้ไฟล์จากลิงก์ก่อนแล้วค่อยรวมใหม่");
  }
  if (signal?.aborted) throw new Error("cancelled by user");

  mkdirSync(workDir, { recursive: true });
  try {
    const infos = [];
    for (const s of ordered) {
      const info = await inspect(s.videoFile, signal);
      if (!info.hasVideo || !(info.duration > 0)) {
        throw new Error(`${label}: ไฟล์ฉาก ${s.index + 1} ไม่ใช่วิดีโอที่อ่านได้ (${basename(s.videoFile)})`);
      }
      infos.push(info);
    }
    const first = infos[0];
    const preset = {
      w: first.width || fallbackPreset.w, h: first.height || fallbackPreset.h, fps: first.fps || fallbackPreset.fps,
    };

    const shots = [];
    let total = 0;
    for (let i = 0; i < ordered.length; i += 1) {
      if (signal?.aborted) throw new Error("cancelled by user");
      const info = infos[i];
      // The clip's own length, to the millisecond: tpad+trim inside normaliseShot
      // then neither pad nor cut it, and a 7s hop stays 7s.
      const seconds = Math.round(info.duration * 1000) / 1000;
      const dest = join(workDir, `scene-${String(ordered[i].index + 1).padStart(2, "0")}.mp4`);
      store.log(`${label}: normalise ฉาก ${ordered[i].index + 1}/${ordered.length} `
        + `(${seconds.toFixed(1)}s ${info.width}x${info.height}@${info.fps}${info.hasAudio ? "" : " ไม่มีเสียง"})`, "debug");
      // keepAudio: the scene's audio is the generated speech. A silent clip
      // (hasAudio false) takes merge-runner's synthesised silence instead so the
      // concat still sees one audio track per input.
      await normaliseShot({
        src: info.file, dest, startSeconds: 0, seconds, preset, keepAudio: info.hasAudio,
      }, signal);
      shots.push(dest);
      total += seconds;
    }

    store.log(`${label}: รวม ${shots.length} ฉากด้วย ffmpeg ในเครื่อง (${preset.w}x${preset.h}@${preset.fps}, ${total.toFixed(1)}s)`);
    await concatShots(shots, finalVideoPath, preset, total, signal, onProgress);
    if (!existsSync(finalVideoPath)) throw new Error(`${label}: ffmpeg จบแล้วแต่ไม่มีไฟล์ ${basename(finalVideoPath)}`);
    return { seconds: total, preset, sceneCount: shots.length };
  } catch (err) {
    throw asCancelled(err, signal);
  } finally {
    try { rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/**
 * Record a SUBMITTED clip on the job before anything waits on it.
 *
 * The moment flow.submitR2VDetailed()/startVideoFromImageDetailed(), or the
 * extension's ACTION.FLOW_EXTEND_SUBMIT, hands back a `mediaName`/`mediaId`,
 * Flow has accepted the generation and the operator's credits are
 * already spent — the clip will finish whether or not this process is still here
 * to poll for it. Until this existed the runner went straight into pollUntilDone()
 * and the only copy of that `mediaName` lived in a local variable: close the app,
 * lose power, or hit the OOM crash the data: URI bloat used to cause, and the paid
 * clip became unfindable. `projectId` is stored with it because pollStatus() takes
 * both, and the room can change under a job (openNewFlowRoom) — the name alone is
 * not enough to go back and fetch it.
 *
 * Append-only, including for a re-submitted scene: the abandoned submission was
 * paid for too, and dropping its row to keep the list tidy throws away the only
 * pointer to a clip that Flow will still deliver. Read the LAST row for a scene
 * to get the current one.
 *
 * flushNow() rather than the usual 250ms-debounced write: this is the one record
 * whose entire purpose is surviving the next tick, and a crash inside the debounce
 * window is exactly the crash it is for. It costs one db serialization per
 * submitted clip (a handful per job), not one per poll tick.
 */
function checkpointSubmittedMedia(job, { sceneIndex, projectId, mediaName, kind = "scene" }) {
  if (!mediaName) return;
  const fresh = store.job(job.id);
  const previous = Array.isArray(fresh?.mediaCheckpoints) ? fresh.mediaCheckpoints : [];
  store.updateJob(job.id, {
    mediaCheckpoints: [...previous, { sceneIndex, kind, projectId, mediaName, submittedAt: Date.now() }],
  });
  store.flushNow();
  store.log(`${job.title || job.id}: checkpoint scene ${sceneIndex + 1} -> ${mediaName} (${projectId})`, "debug");
}

/**
 * A per-job, per-scene seed instead of flow-client's `Math.floor(Math.random() *
 * 1_000_000)`, so re-running an order number reproduces the same generation while
 * debugging ("it came out wrong for TTK-000412") instead of a new roll every time.
 * Derived (FNV-1a over orderNumber + scene + kind) rather than stored, so it needs
 * no new job field and an old job re-run later still lands on its own seed.
 *
 * flow-client.mjs now honours what it is handed — generateImage(),
 * submitR2VDetailed() and startVideoFromImageDetailed() all take `seed =
 * randomSeed()` (server/flow-client.mjs:246, :327, :364) and put that value on the
 * wire — so every call below that passes one really is reproducible.
 *
 * NOTE: the "ต่อเนื่อง (Extended)" hops are the ONE path that is not, and cannot be
 * made so from here. Their submit is the page-side Boq RPC `fZytfe`, and the
 * captured request has no seed slot anywhere in it: extension/src/background.js
 * says so in as many words and DROPS any `seed` handed to it. So the extend hops
 * below deliberately compute none — sending one would only make the code look
 * reproducible while Flow rolled its own. Re-running an order number reproduces
 * scene 1 exactly; every continuation after it is a fresh roll until someone
 * captures an Extend request made with a fixed seed.
 */
/** The order number a job is filed under. One definition, because it is both the
 *  media folder name and the seed input — two different fallbacks for a job queued
 *  before order numbers existed would file it in one place and seed it as another. */
function orderNumberOf(job) {
  return job.orderNumber || `LEGACY-${job.id}`;
}

export function seedForJob(orderNumber, sceneIndex = 0, kind = "video") {
  let h = 0x811c9dc5;
  for (const ch of `${orderNumber}|${sceneIndex}|${kind}`) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % 1_000_000;
}

/** Forward flow-client's per-request trace to the bridge log — same shape/levels
 *  as ext-link's extension trace, so the Log dock's Dev mode shows both uniformly. */
function reportFlowTrace() {
  for (const entry of flow.currentTrace()) {
    const ms = entry.ms != null ? ` (${entry.ms}ms)` : "";
    const tag = entry.label ? `[${entry.label}] ` : "";
    if (entry.ok) store.log(`${tag}ok ${entry.url}${ms}`, "debug");
    else store.log(`${tag}x ${entry.url}${ms} - ${entry.error}`, "error");
  }
  flow.resetTrace();
}

// ---- ref1's error-classification retry model (bridge/flow-engine.mjs) ----
// Exported for test/runner-error-model.test.mjs — getting this classification wrong
// either means a transient error kills a job that should have retried, or a
// non-retryable error gets silently retried and hides the real failure.
export function classifyFlowError(message = "") {
  if (/captcha|recaptcha|permission.denied|unusual activity|\b403\b/i.test(message)) return "captcha";
  if (/\b429\b|rate limit|resource_exhausted/i.test(message)) return "rateLimit";
  // Added alongside the shared-session cache below: once a cookie/access token is
  // reused across every concurrent lane instead of harvested fresh per job, it CAN
  // actually go stale mid-batch (unlike before, when every job started with its own
  // brand-new harvest) — so unlike captcha/rateLimit this class doesn't retry the
  // call itself, it just tells ensureFlowSession() to drop the shared cache so the
  // NEXT job re-harvests instead of repeating the same dead token forever.
  if (/unauthori[sz]ed|session expired|access token|\b401\b|cookie rejected/i.test(message)) return "session";
  return null;
}

// 90s, not 30s. The extension waits up to 20s for Flow's lazily-loaded
// grecaptcha and retries once, so a genuine mint can legitimately take ~42s. At
// 30s the bridge gave up first and reported "extension ไม่ตอบ", which hides the
// real answer — the extension's own error names the page it failed on.
const MINT_TIMEOUT_MS = 90_000;

// Room creation opens/parks a Flow tab first, which can include a 15s warm-up and
// a page load, so it needs more than the default. Measured at well under a second
// once the tab is up (ref1: 10 rooms in 0.6-0.9s); this budget is for the tab.
const ROOM_TIMEOUT_MS = 90_000;

// 120s, and it is the largest of the three for a reason: this command does strictly
// MORE than room creation before it makes its request. ensureFlowProjectTab() may
// open/revive a Flow tab (the same up-to-15s warm-up plus a page load that
// ROOM_TIMEOUT_MS's 90s is sized for), then navigate it to /project/<id> and wait up
// to a further 15s for that load, and only then does the fZytfe POST go out. A
// budget equal to the room's would fail on the first cold tab, and a lost hop costs
// the whole chain after it — each hop is generated from the previous clip and
// nothing else can recreate it.
const VIDEO_SUBMIT_TIMEOUT_MS = 120_000;
const EXTEND_SUBMIT_TIMEOUT_MS = 120_000;

// Minting is SERIALIZED across the whole process, one request at a time.
//
// There is one Flow tab and one `grecaptcha` object in it, and a mint is
// `grecaptcha.enterprise.execute()` inside that single page — N lanes minting at
// once are N calls queueing on the same page anyway, except the bridge no longer
// knows how long any of them has really been waiting, and the same pile-up that
// produced "คำสั่ง flow.harvestCookies หมดเวลา (30s)" for the cookie harvest
// applies here (see the shared-session cache below: that fixed the harvest by
// sharing one result; a captcha token can't be shared — it is single-use and
// action-scoped — so this one is fixed by queueing instead).
//
// The queue holds only the ORDER of the calls; MINT_TIMEOUT_MS starts when a
// request actually reaches the extension, not when it joins the queue, so a lane
// waiting its turn can never be failed by someone else's slow mint.
let mintQueue = Promise.resolve();

// `projectId` is not decoration: Flow only loads reCAPTCHA once the tab is inside
// a project, so the extension needs somewhere to go. Every caller already has one
// — the session opens a project before it does anything else.
function mintCaptcha(action, signal, projectId = "") {
  const run = async () => {
    // Checked at the FRONT of the queue, not when queued: a job cancelled while
    // its mint was still waiting behind three others must not spend a round trip
    // on a token nobody will use.
    if (signal?.aborted) throw new Error("cancelled by user");
    const { token } = await ext.command(ACTION.FLOW_MINT_CAPTCHA, { action, projectId }, MINT_TIMEOUT_MS, signal);
    if (!token) throw new Error("ไม่ได้ reCAPTCHA token กลับมาจาก extension");
    return token;
  };
  // Same handler for both settle paths, and the chain is advanced by a swallowed
  // copy: one failed mint must not reject every mint queued behind it.
  const next = mintQueue.then(run, run);
  mintQueue = next.then(() => {}, () => {});
  return next;
}

/** Run `attempt(captchaToken)` with a freshly-minted captcha; on a captcha- or
 *  rate-limit-class error, refresh what's needed and retry exactly once more —
 *  anything else (or a second failure) still propagates and fails the job, same as
 *  before this existed. A "session" class doesn't retry the call itself (the stale
 *  accessToken is captured in the caller's closure — retrying here would just fail
 *  the same way again) — it drops the shared Flow session cache below so the NEXT
 *  job re-harvests instead of every remaining job repeating the same dead token. */
async function withFlowErrorModel(captchaAction, attempt, label, signal, projectId = "") {
  let captcha = await mintCaptcha(captchaAction, signal, projectId);
  try {
    return await attempt(captcha);
  } catch (err) {
    // Flow has already made an account-risk decision. A fresh token or another
    // room does not undo it; repeated submits only amplify the unusual activity.
    if (/PUBLIC_ERROR_UNUSUAL_ACTIVITY|USER_QUOTA_REACHED/i.test(err.message)) throw err;
    const cls = classifyFlowError(err.message);
    if (cls === "session") {
      invalidateSharedFlowSession();
      store.log(`${label}: session/cookie no longer valid - cleared the cache so the next job re-harvests`, "warn");
      throw err;
    }
    if (!cls) throw err;
    if (cls === "captcha") {
      store.log(`${label}: captcha/unusual-activity - minting a fresh captcha and retrying once`, "warn");
      captcha = await mintCaptcha(captchaAction, signal, projectId);
    } else {
      store.log(`${label}: rate limited - waiting 1s and retrying once`, "warn");
      await sleep(1000, signal);
    }
    return await attempt(captcha);
  }
}

/** Same retry model, for the (captcha-less) call — the status poll. (The concat
 *  used to be the other caller; the merge is local now, see mergeSceneVideos.) */
async function withRateLimitRetry(attempt, label, signal) {
  try {
    return await attempt();
  } catch (err) {
    const cls = classifyFlowError(err.message);
    if (cls === "session") invalidateSharedFlowSession();
    if (cls !== "rateLimit") throw err;
    store.log(`${label}: rate limited - waiting 1s and retrying once`, "warn");
    await sleep(1000, signal);
    return await attempt();
  }
}

// ---- shared Flow cookie/access-token cache ----
// ref1's actual model for this (C:\Users\Blue\Documents\Blue Viral Beta\bridge\
// server.mjs's selectRunnerFlowAccount(), lines 580-608): the account's cookie is
// read from a cached/stored record, not harvested fresh from the browser per job —
// it's only re-harvested reactively when the cached one looks stale or a specific
// error says so. ensureFlowSession() used to do the opposite: harvest cookies +
// mint an access token FRESH on every single job via ext.command(FLOW_HARVEST_
// COOKIES). With `concurrency` lanes all starting jobs around the same time, that
// meant up to `concurrency` simultaneous cookie-harvest requests hitting the ONE
// shared Flow tab's content script (queueing — "คำสั่ง flow.harvestCookies
// หมดเวลา (30s)") and up to `concurrency` simultaneous fetch() calls to labs.google's
// session endpoint (some coming back as raw "fetch failed" connection failures) —
// exactly the errors reported piling up in the Queue at concurrency 10. Harvest
// once, share it across every lane/job, and re-harvest only when a session-class
// error says the cached one died (see classifyFlowError/withFlowErrorModel above).
// sessionRefresh de-dupes concurrent callers hitting an empty/invalidated cache at
// once into a single harvest instead of one per caller.
let sharedSession = null;    // {cookieHeader, accessToken} | null
let sessionRefresh = null;   // in-flight Promise<{cookieHeader, accessToken}> | null

async function harvestFlowSession(signal) {
  // 90s (the spec's ensureFlowTab budget), not 60s. The extension may have to
  // revive a tab Chrome discarded — reload, wait for the load, then let it warm
  // up — and a caller whose timeout equals the callee's worst case fails on the
  // first slow path instead of tolerating it.
  await ext.command(ACTION.FLOW_ENSURE_TAB, {}, 90_000, signal);
  const { cookieHeader } = await ext.command(ACTION.FLOW_HARVEST_COOKIES, {}, 30_000, signal);
  const accessToken = await flow.getAccessToken(cookieHeader, signal);
  return { cookieHeader, accessToken };
}

function invalidateSharedFlowSession() {
  sharedSession = null;
}

async function getSharedFlowSession(signal) {
  if (sharedSession) return sharedSession;
  if (!sessionRefresh) {
    sessionRefresh = harvestFlowSession(signal)
      .then((session) => { sharedSession = session; return session; })
      .finally(() => { sessionRefresh = null; });
  }
  return sessionRefresh;
}

// ---- ref1's per-step "room" fallback (bridge/project-runner.mjs's
// runStepWithAutoRecovery/openNewFlowRoom — verified against the LIVE ref1 source
// at C:\Users\Blue\Documents\Blue Viral Beta, not the older exported zip, which
// only had the single-retry model above and doesn't have this layer at all) ----
// This sits ABOVE withFlowErrorModel: a step (image generation, or video
// submit+poll) first exhausts withFlowErrorModel's own inline captcha/rate-limit
// recovery, and only once THAT still fails does this layer engage. One "step"
// retries in the SAME Flow project up to MAX_RETRIES_PER_STEP-1 (9) times, 2s *
// attempt-count apart; once that's exhausted it opens a brand-new Flow project and
// re-uploads whatever artifact the next attempt needs (the product reference
// photos, or — for I2V's video step — the already-generated start frame) into it,
// so the job keeps going instead of failing outright.
//
// ref1 puts NO cap on how many rooms one step may open ("keeps opening new rooms
// and retrying for as long as the run itself is alive (only an abort actually
// stops it)"). GenClip does, and deliberately: ref1's runs are watched from a
// dashboard, GenClip's are left to drain overnight. A fault that is not transient
// at all — the account out of credits, signed out for good, the model pulled from
// the account's tier — fails every attempt in every room identically, so the
// uncapped loop never fails the job: the lane stays occupied forever, the Queue
// keeps showing "กำลังทำงาน", and the only thing that ends it is the operator
// pressing หยุด. A cap turns that into a real failure with a real message, which
// is the difference between "GenClip is stuck" and "Flow refused 50 times".
// 5 rooms x 10 attempts is already ~8 minutes of retrying before it gives up, so
// nothing that is genuinely transient gets cut short by it.
const MAX_RETRIES_PER_STEP = 10;
const MAX_ROOMS_PER_JOB = Number(process.env.GENCLIP_MAX_ROOMS || 5);
// Env-overridable only so the room-cap path can be exercised without waiting out
// the real 2+4+...+18s ladder per room; production default is unchanged.
const STEP_RETRY_DELAY_MS = Number(process.env.GENCLIP_STEP_RETRY_MS || 2000);

/**
 * A new Flow room.
 *
 * Goes through the EXTENSION, not through the bridge: the REST endpoint the
 * bridge used to call is gone (404), and the RPC that replaced it needs page
 * tokens that only exist inside a loaded Flow tab. See the note where
 * createProject used to live in server/flow-client.mjs.
 */
/** The Flow room is named after the product so the operator can find a job's
 *  clips in Flow's own project list. Flow shows the name in a narrow column, so
 *  it is trimmed; a product with no name falls back to the old fixed label. */
export function flowRoomTitle(product) {
  const name = String(product?.name || "").replace(/\s+/g, " ").trim();
  return name ? name.slice(0, 80) : "GenClip";
}

async function createFlowRoom(signal, title = "GenClip") {
  const { projectId } = await ext.command(ACTION.FLOW_ROOM_CREATE, { title }, ROOM_TIMEOUT_MS, signal);
  if (!projectId) throw new Error("สร้างห้อง Flow ไม่สำเร็จ — extension ไม่ได้ส่ง projectId กลับมา");
  return projectId;
}

/**
 * The Thai failure an exhausted job reports. Built here rather than inline so the
 * count is guaranteed to be in it: "เปิดห้องใหม่แล้วยังไม่ได้" without a number
 * reads as one unlucky room, when what actually happened is five rooms x ten
 * attempts — the operator needs to see that it is the account, not the room.
 * Exported for tools/check-runner-robust.mjs.
 */
export function roomCapMessage(label, roomsOpened, lastError) {
  const because = lastError?.message ? ` ครั้งล่าสุด: ${lastError.message}` : "";
  return `${label}: เปิดห้อง Flow ใหม่ไปแล้ว ${roomsOpened} ห้อง (เพดาน ${MAX_ROOMS_PER_JOB} ห้องต่องาน) `
    + `ลองซ้ำห้องละ ${MAX_RETRIES_PER_STEP} ครั้งแล้วยังไม่สำเร็จ — หยุดงานนี้ไว้ก่อน`
    + `${because}`;
}

/**
 * `session.roomsOpened` is the counter, and `session` is created fresh by
 * ensureFlowSession() once per JOB — so the cap is per job, which is the unit the
 * operator cancels and retries. Counting per step instead would let a 3-scene job
 * open 3x the rooms for the same broken account.
 */
async function openNewFlowRoom(session, label, signal, lastError) {
  const opened = session.roomsOpened || 0;
  if (opened >= MAX_ROOMS_PER_JOB) throw new Error(roomCapMessage(label, opened, lastError));
  const projectId = await createFlowRoom(signal, session.roomTitle);
  session.projectId = projectId;
  session.roomsOpened = opened + 1;
  store.log(`${label}: opened a new Flow room after exhausting retries in the old one (${session.roomsOpened}/${MAX_ROOMS_PER_JOB}) - ${projectId}`, "warn");
  return projectId;
}

/**
 * Runs `attempt()` with room-fallback resilience. `onRoomSwitch()` (if given) is
 * called right after a new room opens, before the next attempt — it re-uploads
 * whatever reference artifact that step needs into the new project (mutating
 * `session.mediaIds` and/or whatever local the caller's `attempt` closure reads),
 * so the retried call has valid mediaIds for the new room instead of stale ones
 * from the old project.
 */
async function withRoomAutoRecovery(session, label, signal, attempt, onRoomSwitch) {
  let attemptsInRoom = 0;
  for (;;) {
    try {
      return await attempt();
    } catch (err) {
      if (signal?.aborted || /cancelled|PUBLIC_ERROR_UNUSUAL_ACTIVITY|USER_QUOTA_REACHED/i.test(err.message)) throw err;
      if (attemptsInRoom < MAX_RETRIES_PER_STEP - 1) {
        attemptsInRoom += 1;
        store.log(`${label}: failed in the same room (${attemptsInRoom}/${MAX_RETRIES_PER_STEP - 1}) - ${err.message}`, "warn");
        await sleep(STEP_RETRY_DELAY_MS * attemptsInRoom, signal);
        continue;
      }
      // `err` is handed on so the cap failure carries WHY every attempt failed —
      // the cap itself is never the diagnosis, the repeated error is.
      await openNewFlowRoom(session, label, signal, err);
      if (onRoomSwitch) await onRoomSwitch();
      attemptsInRoom = 0;
    }
  }
}

let draining = false;
let stopRequested = false;
let queueController = null;   // aborts non-job-specific waits (lane stagger, inter-job gap)
const currentJobIds = new Set();
// Per-RUNNING-job AbortController — lets "หยุด"/"ยกเลิก" cut an in-flight fetch or
// ext command immediately instead of waiting for the next poll-loop checkpoint
// (matches ref1's own controller.abort() pattern in bridge/project-runner.mjs).
const jobControllers = new Map();

export function runnerState() {
  return { draining, stopRequested, currentJobIds: [...currentJobIds] };
}

/** Abort one job's in-flight Flow work right now — used by "ยกเลิก" on a running
 *  job. A no-op if that job isn't currently running (nothing to abort). */
export function cancelJob(jobId) {
  const controller = jobControllers.get(jobId);
  if (!controller) return false;
  controller.abort();
  return true;
}

export function requestStop() {
  if (!draining) return false;
  stopRequested = true;
  queueController?.abort();
  for (const controller of jobControllers.values()) controller.abort();
  store.log("stop requested - aborting every running job immediately", "warn");
  return true;
}

/** Start draining the queue across `concurrency` (1-150) parallel lanes. Safe to
 *  call repeatedly; a second call while already draining is a no-op. */
export function startQueue(onChange = () => {}) {
  if (draining) return false;
  draining = true;
  stopRequested = false;
  queueController = new AbortController();
  const concurrency = Math.min(MAX_CONCURRENCY, Math.max(1, Number(store.activePreset().concurrency) || 1));
  store.log(`queue started (${concurrency} concurrent lane(s))`);
  onChange();
  const lanes = Array.from({ length: concurrency }, (_, i) => runLane(onChange, i));
  Promise.allSettled(lanes).then((results) => {
    for (const r of results) if (r.status === "rejected") store.log(`queue stopped on error: ${r.reason?.message}`, "error");
  }).finally(() => {
    draining = false;
    stopRequested = false;
    queueController = null;
    currentJobIds.clear();
    store.log("queue stopped", "warn");
    onChange();
  });
  return true;
}

/** Atomically claim the oldest queued job — marks it RUNNING in the same tick it's
 *  picked, so N lanes racing this concurrently can never grab the same job (no
 *  `await` happens between the scan and the claim, and Node is single-threaded). */
function claimNextQueued() {
  const all = store.jobs();   // newest-first
  for (let i = all.length - 1; i >= 0; i -= 1) {
    if (all[i].status === JOB.QUEUED) {
      const job = all[i];
      store.updateJob(job.id, { status: JOB.RUNNING, error: "", startedAt: Date.now() });
      return store.job(job.id);
    }
  }
  return null;
}

/** Web UI's History page (web/app.js's renderHistory()) reads store.history(),
 *  which is append-only and untouched by the Queue page's "ล้างงานที่จบแล้ว" clear
 *  button — see store.mjs's recordHistory() header comment for why that split
 *  exists. Only jobs with an order number qualify, matching what renderHistory()
 *  itself has always shown (older jobs from before that feature never had one). */
function recordJobHistory(job) {
  if (!job?.orderNumber) return;
  store.recordHistory({
    jobId: job.id, orderNumber: job.orderNumber, title: job.title,
    textMode: job.textMode, sceneCount: job.sceneCount, status: job.status,
    startedAt: job.startedAt, finishedAt: job.finishedAt,
    finalVideoPath: job.finalVideoPath, finalVideoUrl: job.finalVideoUrl,
    videoUrl: job.videoUrl, thumb: job.thumb, error: job.error || "",
  });
}

async function runLane(onChange, laneIndex) {
  if (laneIndex > 0) await sleep(laneIndex * LANE_STARTUP_STAGGER_MS, queueController?.signal).catch(() => {});
  let first = true;
  let idleSince = null;
  for (;;) {
    if (stopRequested) break;
    const job = claimNextQueued();
    if (!job) {
      if (idleSince === null) idleSince = Date.now();
      if (Date.now() - idleSince >= LANE_IDLE_TIMEOUT_MS) break;   // genuinely nothing coming — give the slot up
      try { await sleep(LANE_IDLE_POLL_MS, queueController?.signal); }
      catch { break; }   // stop was requested during the idle wait
      continue;
    }
    idleSince = null;
    if (!first) {
      try { await sleep(GAP_BETWEEN_JOBS_MS, queueController?.signal); }
      catch { break; }   // stop was requested during the gap — don't start another job
    }
    first = false;

    currentJobIds.add(job.id);
    const controller = new AbortController();
    jobControllers.set(job.id, controller);
    store.log(`job started: ${job.title || job.id}`, "info", {
      stage: "job.started", videoModel: job.videoModel, aspect: job.aspect, direction: job.direction,
    });
    onChange();
    try {
      // Fresh Flow project per JOB (not reused across jobs, even within the same
      // lane) — matches ref1's actual model: each of its "projects" (one GenClip
      // job = one ref1 project = one final video) owns its own Flow project id,
      // recoverable via `scene.recovery.flowProjectId` in its queue snapshot. A
      // project is scoped to one video, not shared across unrelated products.
      const result = await runJob(job, onChange, { projectId: null }, controller.signal);
      const finished = store.updateJob(job.id, { status: JOB.DONE, ...result, finishedAt: Date.now() });
      recordJobHistory(finished);
      store.log(`job done: ${job.title || job.id}`, "info", {
        stage: "job.done", videoModel: job.videoModel, credits: result.credits, videoUrl: result.videoUrl,
      });
    } catch (err) {
      const cancelled = /cancelled/i.test(err.message);
      const finished = store.updateJob(job.id, {
        status: cancelled ? JOB.CANCELLED : JOB.FAILED,
        error: err.message,
        finishedAt: Date.now(),
      });
      recordJobHistory(finished);
      store.log(`job ${cancelled ? "cancelled" : "failed"}: ${job.title || job.id} - ${err.message}`, cancelled ? "warn" : "error", {
        stage: cancelled ? "job.cancelled" : "job.failed", videoModel: job.videoModel, error: err.message,
      });
    }
    jobControllers.delete(job.id);
    currentJobIds.delete(job.id);
    onChange();
  }
}

/** Ensure a Flow tab, session, and project — the setup every real call to Flow
 *  needs. The tab/cookie/access-token part comes from the shared cache above (one
 *  harvest serves every concurrent caller); `projectCache` is a `{projectId}` box
 *  the caller owns: a fresh `{projectId: null}` per JOB (matches ref1 — one Flow
 *  project per video, not shared across jobs) or testImageProjectCache for the
 *  standalone "ทดสอบสร้างรูป" test, which is a one-off outside the job/queue system. */
async function ensureFlowSession(projectCache, signal, roomTitle = "GenClip") {
  const { accessToken, cookieHeader } = await getSharedFlowSession(signal);
  if (!projectCache.projectId) {
    projectCache.projectId = await createFlowRoom(signal, roomTitle);
    store.log(`created a new Flow project "${roomTitle}": ${projectCache.projectId}`);
  }
  // Carried on the session so openNewFlowRoom() names a replacement room the same way.
  return { accessToken, cookieHeader, projectId: projectCache.projectId, roomTitle };
}

async function uploadReferences(accessToken, projectId, urls, label = "", signal) {
  if (label) store.log(`${label}uploading ${urls.length} reference image(s)`);
  const mediaIds = [];
  for (const url of urls) mediaIds.push(await flow.uploadReferenceImage(accessToken, projectId, url, signal));
  return mediaIds;
}

/**
 * Walk the Flow handshake one step at a time and report where it breaks.
 *
 * "ทดสอบสร้างรูป" fails as a single toast carrying whichever error surfaced last,
 * which is the wrong end of a five-step chain: an extension that never opened a
 * tab, a cookie that was never harvested, a session that is signed out, and a
 * reCAPTCHA that would not mint all read the same from the outside. Each step
 * here is reported on its own so the answer is "step 3 failed", not "it failed".
 *
 * Deliberately does NOT generate anything — it costs no credits, so it is safe to
 * press before spending any.
 */
export async function checkFlowConnection() {
  const steps = [];
  // Each step runs ONCE and hands its value to the next — `info` is only a label
  // for the UI, never a reason to repeat the call (a second cookie harvest or
  // token exchange would be a real round trip, and could even succeed where the
  // first failed, hiding the fault this exists to find).
  const run = async (name, detail, fn, describe = () => "") => {
    const startedAt = Date.now();
    try {
      const value = await fn();
      steps.push({ name, detail, ok: true, ms: Date.now() - startedAt, info: describe(value) });
      return value;
    } catch (err) {
      steps.push({ name, detail, ok: false, ms: Date.now() - startedAt, error: err.message });
      throw err;
    }
  };

  flow.resetTrace();
  try {
    await run("extension", "ต่อกับ GenClip Extension", async () => {
      const status = ext.extStatus();
      if (!status.online) throw new Error("extension ยังไม่ได้เชื่อมต่อ — เปิด Chrome และโหลด extension");
      return status;
    }, (s) => `v${s.version || "?"}`);

    await run("tab", "เปิด/หาแท็บ Flow", () => ext.command(ACTION.FLOW_ENSURE_TAB, {}, 60_000),
      (p) => [
        p?.hasRecaptcha ? "เจอ grecaptcha" : "ยังไม่เจอ grecaptcha",
        p?.signedIn == null ? "" : (p.signedIn ? "ล็อกอินแล้ว" : "ยังไม่ล็อกอิน"),
        p?.scripts == null ? "" : `recaptcha script ${p.scripts} ตัว`,
        p?.ready ? `readyState=${p.ready}` : "",
        p?.href || p?.url || "",
        p?.probeError ? `probe: ${p.probeError}` : "",
      ].filter(Boolean).join(" · "));

    const cookieHeader = await run("cookie", "อ่าน session cookie ของ labs.google", async () => {
      const { cookieHeader: c } = await ext.command(ACTION.FLOW_HARVEST_COOKIES, {}, 30_000);
      if (!c) throw new Error("ไม่ได้ cookie กลับมา — ยังไม่ได้ล็อกอิน labs.google?");
      return c;
    }, (c) => `${c.split(";").length} คุกกี้`);

    await run("session", "แลก cookie เป็น access token", () => flow.getAccessToken(cookieHeader),
      (t) => `token ${String(t).slice(0, 10)}…`);

    const projectId = await run("project", "สร้างห้อง Flow (RPC ในหน้าเว็บ)", () => createFlowRoom(undefined),
      (id) => String(id));

    // Through mintCaptcha() like every other mint, not a raw ext.command: "ตรวจ
    // Flow" is pressed while the queue may be running, and a check that jumped
    // the queue would be a second mint racing the lane that is mid-generation on
    // the same tab — the exact contention the queue exists to remove.
    await run("captcha", "ขอ reCAPTCHA token", () => mintCaptcha("IMAGE_GENERATION", undefined, projectId),
      (t) => `token ${String(t).slice(0, 10)}…`);

    store.log("Flow connection check: ผ่านทุกขั้น", "info", { stage: "flow-check.ok" });
    return { ok: true, steps };
  } catch (err) {
    const failed = steps.find((s) => !s.ok);
    store.log(`Flow connection check: ตกที่ขั้น "${failed?.detail || "?"}" — ${err.message}`, "error", {
      stage: "flow-check.failed", step: failed?.name, error: err.message,
    });
    return { ok: false, steps, error: err.message };
  } finally {
    reportFlowTrace();
  }
}

/**
 * Generate ONLY the I2V start frame, for the "ทดสอบสร้างรูป" button on the Setting
 * Prompt page — lets the operator see what the image step actually produces before
 * committing a whole video job to it. Runs the exact same generateImage() call a
 * real job would, just without any of the video/poll steps after it.
 */
export async function testGenerateImage({
  product, direction, imageModel, aspect, videoModel, sceneIndex, textMode,
  textRulesPrompt, speechRulesPrompt, extraPrompt, imageContentPrompt, imageTextPrompt, imageMandatoryPrompt,
}) {
  if (!product) throw new Error("pick a product first");
  const referenceImages = (product.images || []).slice(0, 3);
  if (!referenceImages.length) throw new Error("this product has no images to use as reference");

  const prompts = buildPrompt({
    product, direction: direction || {},
    videoModel: videoModel || DEFAULT_VIDEO_MODEL, textMode,
    sceneIndex,
    textRulesPrompt, speechRulesPrompt, extraPrompt, imageContentPrompt, imageTextPrompt, imageMandatoryPrompt,
  });

  flow.resetTrace();
  try {
    store.log(`test image: ${product.name}`, "info", { stage: "test-image.started" });
    const roomTitle = flowRoomTitle(product);
    if (testImageProjectCache.roomTitle !== roomTitle) {
      testImageProjectCache.projectId = null;
      testImageProjectCache.roomTitle = roomTitle;
    }
    const { accessToken, projectId } = await ensureFlowSession(testImageProjectCache, undefined, roomTitle);
    const mediaIds = await uploadReferences(accessToken, projectId, referenceImages, "ทดสอบสร้างรูป: ");

    const model = imageModel || DEFAULT_IMAGE_MODEL;
    // Also through mintCaptcha(): same queue, same 90s budget, and it finally
    // passes the projectId — this call site used to mint with none, which is the
    // one case where Flow has no project loaded and reCAPTCHA may not exist on
    // the page at all (see mintCaptcha's note above).
    const imageCaptcha = await mintCaptcha("IMAGE_GENERATION", undefined, projectId);
    const image = await flow.generateImage({
      accessToken, projectId, recaptchaToken: imageCaptcha,
      prompt: prompts.imagePrompt, aspect: aspect || "portrait",
      // No orderNumber on this path (it is not a job) — the preview is allowed to
      // roll a new image every press, which is what "ทดสอบ" is for.
      model, referenceMediaIds: mediaIds,
    });
    store.log(`test image ok: ${product.name}`, "info", { stage: "test-image.done", mediaId: image.mediaId, url: image.url });
    return { url: image.url, mediaId: image.mediaId, prompt: prompts.imagePrompt };
  } catch (err) {
    store.log(`test image failed: ${err.message}`, "error", { stage: "test-image.failed", error: err.message });
    throw err;
  } finally {
    reportFlowTrace();
  }
}

/**
 * Phase 0 — one character portrait, generated BEFORE any scene, then referenced by
 * every scene so the same person appears throughout the clip.
 *
 * Without this, `character` was only a line of text in each scene's prompt and
 * Flow invented a new face per scene: a 3-scene clip showed three different
 * people. Generated once per JOB (not cached across jobs — the operator asked for
 * a fresh character per product), and the portrait carries no product and no text
 * so nothing but the person leaks into the scenes that reference it.
 *
 * Writes `session.characterMediaId` (valid only in the CURRENT room) and
 * `session.characterUrl` (stable — what a room switch re-uploads from).
 *
 * Runs only under characterMode "same". The default, "random", is the behaviour
 * GenClip always had — no portrait, a new face per scene — and it stays the
 * default because it is one fewer image call per job. Both text modes can
 * generate a character portrait when this mode is selected.
 */
async function runCharacterImage({ job, product, textMode, session, signal }, onChange) {
  session.characterMediaId = "";
  session.characterUrl = "";

  const wanted = characterMode(job.characterMode) === "same";
  const prompt = wanted ? buildCharacterPrompt({
    product, direction: job.direction || {}, videoModel: job.videoModel,
  }) : null;
  if (!prompt) {
    // Clear rather than leave alone: a retried job whose character pick was
    // removed would otherwise keep showing the portrait from the earlier attempt.
    if (job.characterImageUrl) { store.updateJob(job.id, { characterImageUrl: "" }); onChange(); }
    return;
  }

  const label = `${job.title} [ตัวละคร]`;
  const imageModelId = job.imageModel || DEFAULT_IMAGE_MODEL;
  store.log(`${label}: generating the character sheet (${imageModelId})`);

  // No reference images at all: the product must not appear in the sheet, and the
  // product photo is the only reference this job has.
  const image = await withRoomAutoRecovery(session, label, signal, () =>
    withFlowErrorModel("IMAGE_GENERATION", (captcha) => flow.generateImage({
      accessToken: session.accessToken, projectId: session.projectId, recaptchaToken: captcha,
      prompt, aspect: job.aspect || "portrait", model: imageModelId,
      // Same order number, same portrait: re-running a job to debug why the face
      // came out wrong must not hand back a different person to compare against.
      seed: seedForJob(orderNumberOf(job), 0, "character"),
      // `referenceMediaIds: [], signal,` is kept verbatim on one line — that exact
      // text is what tools/check-character.mjs reads to prove the sheet carries no
      // product reference.
      referenceMediaIds: [], signal,
    }), label, signal, session.projectId), async () => {
      session.mediaIds = await uploadReferences(session.accessToken, session.projectId,
        resolveReferences(job, store.product(job.productId) || {}), `${label}: ย้ายห้อง — `, signal);
    });

  if (!image.mediaId) throw new Error("Flow returned no media id for the character sheet");
  session.characterMediaId = image.mediaId;
  session.characterUrl = image.url || "";
  store.updateJob(job.id, { characterImageUrl: session.characterUrl });
  onChange();
}

/**
 * The reference images ONE scene is generated from: the character sheet first (the
 * prompt's "CHARACTER FIDELITY" line says "the FIRST reference image"), then the
 * product photos.
 *
 * Capped at 3 total. `settings.refImages` allows 3 product photos on its own, and
 * a Shopee product really does carry three — adding a fourth slot for the
 * character would push past what Flow's image call is known to accept, so the
 * character takes a slot rather than adding one.
 */
function sceneReferenceMediaIds(session) {
  const product = session.mediaIds || [];
  if (!session.characterMediaId) return product;
  return [session.characterMediaId, ...product].slice(0, 3);
}

/**
 * Phase 1 generates a start frame for each scene before video generation begins.
 * The storyboard image keeps its fixed opening and background hint, then
 * composes the editable style, with-text overlay, and mandatory blocks.
 */
async function runSceneImage({ job, product, model, textMode, referenceImages, sceneIndex, sceneCount, session, signal, state }, onChange) {
  const label = sceneCount > 1 ? `${job.title} [ฉาก ${sceneIndex + 1}/${sceneCount}]` : job.title;

  state.prompts = buildPrompt({
    product, direction: job.direction || {}, videoModel: job.videoModel,
    ...promptSetsFrom(job), textMode, sceneIndex,
  });
  if (session.characterMediaId) {
    state.prompts.imagePrompt += "\n\nCHARACTER IDENTITY — STRICT: The first reference image is the approved character identity. Reproduce exactly the same adult person in this scene: same face, hairstyle, apparent age, body proportions, and clothing. The remaining reference image is the real product and must remain exact.";
  }
  state.baseVideoPrompt = state.prompts.videoPrompt;
  state.prompts.videoPrompt = resolveSceneVideoPrompt({
    basePrompt: state.baseVideoPrompt,
    baseInstruction: state.prompts.videoScenePrompt,
    sceneInstruction: job.sceneVideoPrompts?.[sceneIndex] || "",
    sceneIndex, sceneCount,
    sceneMode: sceneMode(job.sceneMode) === "extended" ? "continuous" : "independent",
    videoModel: job.videoModel, product,
  });
  if (sceneIndex === 0) store.updateJob(job.id, { prompts: state.prompts });

  {
    // Both text modes use their own AutomateTik image template. The selected
    // template creates the start frame for every scene that needs one.
    const imageModelId = job.imageModel || DEFAULT_IMAGE_MODEL;
    store.log(`${label}: generating start frame (${imageModelId})`);
    const image = await withRoomAutoRecovery(session, label, signal, () =>
      withFlowErrorModel("IMAGE_GENERATION", (captcha) => flow.generateImage({
        accessToken: session.accessToken, projectId: session.projectId, recaptchaToken: captcha,
        prompt: state.prompts.imagePrompt, aspect: job.aspect || "portrait",
        // Read INSIDE the retried closure, not captured before it: a room switch
        // replaces both the character and the product media ids, and a list built
        // outside would keep pointing at the dead room's uploads.
        model: imageModelId, referenceMediaIds: sceneReferenceMediaIds(session),
        seed: seedForJob(orderNumberOf(job), sceneIndex, "image"), signal,
      }), label, signal, session.projectId), async () => {
        session.mediaIds = await uploadReferences(session.accessToken, session.projectId, referenceImages, `${label}: ย้ายห้อง — `, signal);
        // The character sheet is an upload too, and its id died with the old room.
        // Missing this is the same bug that already bit the start frame.
        if (session.characterUrl) {
          session.characterMediaId = await flow.uploadReferenceImage(session.accessToken, session.projectId, session.characterUrl, signal);
          store.log(`${label}: re-uploaded the character sheet into the new room`, "warn");
        }
      });
    state.imageUrl = image.url;
    state.startImageMediaId = image.mediaId;
    if (!state.startImageMediaId) throw new Error("Flow returned no media id for the start frame");
  }
  if (sceneIndex === 0) { store.updateJob(job.id, { imageUrl: state.imageUrl || "", startImageMediaId: state.startImageMediaId || "" }); onChange(); }
}

/**
 * Phase 2 generates one video from the scene image created in phase 1.
 * Every selected model receives the generated frame as its reference.
 */
async function runSceneVideo({ job, model, referenceImages, sceneIndex, sceneCount, session, signal, state }, onChange) {
  const { accessToken, cookieHeader } = session;   // stable across room switches — only session.projectId/mediaIds move
  const label = sceneCount > 1 ? `${job.title} [ฉาก ${sceneIndex + 1}/${sceneCount}]` : job.title;
  const imageUrl = state.imageUrl || "";
  let startImageMediaId = state.startImageMediaId || "";

  store.log(`${label}: generating video with ${model.label}`);
  // The captured MZZa6b request has no seed slot; do not imply the clip is reproducible.
  let mediaName = "";
  // A submitted clip has TWO ids, and only one of them is the media name. The
  // workflowId is what Flow keys a Scene on, and flow.createFlowScene() takes it
  // and nothing else (server/flow-client.mjs:440-475) — while the poll reply
  // carries none at all, so the submit reply below is the only place it is ever
  // visible. Dropping it here is what kept the ต่อเนื่อง chain from being able to
  // start. Left "" for every ordinary job, which never needs one.
  let workflowId = "";
  const videoUrl = await withRoomAutoRecovery(session, label, signal, async () => {
    // Match Flow's current Generate button: every selected model goes through
    // MZZa6b with the generated frame as a reference ingredient.
    const referenceMediaIds = startImageMediaId ? [startImageMediaId] : session.mediaIds;
    const submitted = await withFlowErrorModel("VIDEO_GENERATION", (captcha) =>
      ext.command(ACTION.FLOW_VIDEO_SUBMIT, {
        projectId: session.projectId,
        referenceMediaIds,
        prompt: state.prompts.videoPrompt,
        captchaToken: captcha,
        videoModel: model.id,
        aspect: job.aspect || "portrait",
      }, VIDEO_SUBMIT_TIMEOUT_MS, signal), label, signal, session.projectId);
    // Both assigned INSIDE this closure, exactly as `mediaName` already was: a room
    // switch re-runs the whole thing, and the ids of the attempt that actually
    // submitted have to be the ones that win. Assigning outside would leave the
    // Scene keyed on a workflow in a room that no longer exists.
    mediaName = submitted.mediaName;
    workflowId = submitted.workflowId;
    // BEFORE the poll, never after: from here on the clip exists on Flow's side
    // and has been paid for, so it has to be findable even if this process dies
    // during the (multi-minute) wait.
    checkpointSubmittedMedia(job, { sceneIndex, projectId: session.projectId, mediaName, kind: "scene" });
    return pollUntilDone({ accessToken, cookieHeader, projectId: session.projectId, mediaName }, job, onChange, label, signal);
  }, async () => {
    // A room switch invalidates the media id, so upload the generated start
    // frame again in the new room before retrying video generation.
    if (imageUrl) {
      startImageMediaId = await flow.uploadReferenceImage(session.accessToken, session.projectId, imageUrl, signal);
      store.log(`${label}: re-uploaded the start frame into the new room`, "warn");
    } else {
      session.mediaIds = await uploadReferences(session.accessToken, session.projectId, referenceImages, `${label}: ย้ายห้อง — `, signal);
    }
  });
  state.mediaName = mediaName;
  state.workflowId = workflowId;
  state.videoUrl = videoUrl;
}

/** The reference images to actually upload: the local copy where it still
 *  exists, the URL it was copied from where it does not. */
function resolveReferences(job, product) {
  const files = job.referenceImages?.length ? job.referenceImages : [];
  if (!files.length) return (product.images || []).slice(0, 3);
  const urls = job.referenceUrls || [];
  return files.map((file, i) => {
    if (/^https?:/i.test(file) || existsSync(file)) return file;
    const url = urls[i] || "";
    if (url) {
      store.log(`สำเนารูปสินค้าหายไปจากเครื่อง ใช้ลิงก์เดิมแทน: ${file}`, "warn");
      return url;
    }
    return file;                       // uploadReferenceImage reports the missing file
  }).slice(0, 3);
}

/**
 * A stand-in product row rebuilt from what the job itself carries, for when the
 * real row is gone. Returns null when the job carries nothing usable either.
 *
 * Everything a run genuinely needs was copied onto the job at submit time
 * (bridge.mjs handleJobSubmit: productUrl, productName, referenceImages as real
 * files on disk), precisely because the row can be deleted while the job waits.
 * What is lost with the row is prompt colour only — brand, category, selling
 * points, variations — all of which shared/prompt.mjs already treats as optional.
 *
 * No `source` is set: both writers below read `job.source` first, and the legacy
 * jobs that have none still carry the `tiktok_` id prefix that sourceOf() reads.
 */
function productFromJob(job) {
  const images = [...(job.referenceImages || []), ...(job.referenceUrls || [])].filter(Boolean);
  const url = job.productUrl || "";
  if (!images.length && !url) return null;
  return { id: job.productId || "", name: job.productName || "", url, images: images.slice(0, 3) };
}

async function runJob(job, onChange, projectCache, signal) {
  // A deleted product row used to fail the job outright. But the Products page is
  // cleared and re-scraped while a long queue is still draining — the row going
  // away is routine, and the job waiting behind it is not at fault. Rebuild the
  // minimum from the copies the job took when it was queued and carry on; only a
  // job that has neither a link nor an image left is genuinely unrunnable.
  let product = store.product(job.productId);
  if (!product) {
    product = productFromJob(job);
    if (!product) {
      throw new Error("ไม่พบสินค้าของงานนี้ (แถวถูกลบไปแล้ว) และงานไม่มีสำเนาไว้ใช้แทน — "
        + "ขาดทั้งลิงก์สินค้าและรูปอ้างอิง จึงรันต่อไม่ได้");
    }
    store.log(`${job.title}: แถวสินค้าถูกลบไปแล้ว ใช้สำเนาที่บันทึกไว้บนงานแทน`
      + `${product.name ? ` (${product.name})` : ""}`, "warn", { stage: "job.productMissing", jobId: job.id });
  }

  const model = videoModel(job.videoModel);
  if (!model) throw new Error(`unknown model ${job.videoModel}`);

  // Local copies, taken when the job was queued (server/bridge.mjs). A copy that
  // has since been deleted from disk falls back to the original URL rather than
  // failing the job — the copy is an improvement on fetching live, not a new way
  // to lose a job. `product.images` is the last resort, for jobs queued by a
  // build that predates the copies.
  const referenceImages = resolveReferences(job, product);
  if (!referenceImages.length) throw new Error("this product has no images to use as reference");

  const textMode = job.textMode === "noText" ? "noText" : DEFAULT_TEXT_MODE;
  const sceneCount = Math.max(1, Number(job.sceneCount) || 1);
  const orderNumber = orderNumberOf(job);

  // Where everything this job produces is filed, resolved up front because the
  // first file lands the moment the first scene finishes (persistScene), not at
  // the end. The job's own source decides the folder set; falls back to the
  // product record for a job queued before jobs carried it.
  const logSource = job.source || sourceOf(product);
  const paths = orderPaths(orderNumber, logSource);

  // BEFORE the Flow session, before any credit is spent: a multi-scene job that
  // cannot be joined must fail here, not after three paid scenes.
  if (sceneCount > 1) await ensureLocalMergeTools(sceneCount, signal);

  flow.resetTrace();
  try {
    const session = await ensureFlowSession(projectCache, signal, flowRoomTitle(product));
    session.mediaIds = await uploadReferences(session.accessToken, session.projectId, referenceImages, `${job.title}: `, signal);

    // Phase 0 — the character sheet, before any scene, so every scene can
    // reference the same face. No-op when no character was picked.
    await runCharacterImage({ job, product, textMode, session, signal }, onChange);

    // Saved beside the scenes it produces, as soon as it exists. Worth keeping:
    // it is the one frame that explains why every scene looks the way it does,
    // and Flow's own URL for it expires.
    let characterFile = "";
    if (session.characterUrl) {
      const dest = join(paths.imagesDir, `${orderNumber}-character.jpg`);
      try { await downloadToFile(session.characterUrl, dest, signal); characterFile = dest; }
      catch (err) {
        if (signal?.aborted) throw asCancelled(err, signal);
        store.log(`${job.title}: could not save the character sheet: ${err.message}`, "warn");
      }
    }

    // Decided BEFORE phase 1, because phase 1's shape depends on it (below).
    const chained = sceneMode(job.sceneMode) === "extended" && sceneCount > 1;

    // Two phases, not one interleaved loop: every scene's product image must exist
    // BEFORE any scene's video generation starts (operator's explicit correction —
    // see runSceneImage's header comment). Applies to every model under "มีข้อความ"
    // (I2V and R2V both generate an image in phase 1); No Text uses the same
    // Storyboard step with a no-overlay image prompt.
    //
    // ต่อเนื่อง (chained) IS THE ONE EXCEPTION: only scene 1 gets an image. The
    // rule above is the SEPARATE mode's rule — there, every scene is generated from
    // its own start frame, so every frame has to exist up front. A hop is not
    // generated from an image at all: it continues the PREVIOUS CLIP (the extend
    // RPC takes a sourceMediaId and nothing else — see the hop loop), and the
    // operator has ruled that scene 2+ carries no text either ("กรณีใช้โหมดฉากต่อเนื่อง
    // ไม่ต้องสร้างฉาก 2"). Before this branch existed the loop generated an image for
    // every scene and then never used any but the first — two real jobs showed
    // `scenes[1].imageUrl === ""` with only scene-1.jpg on disk. Each of those was
    // a paid Flow call for a file nobody looked at.
    //
    // `sceneStates` keeps its full length in both modes: the chained path reads
    // sceneStates[0] only, the separate path reads sceneStates[i] for every i.
    const sceneStates = Array.from({ length: sceneCount }, () => ({}));
    const imagesToMake = chained ? 1 : sceneCount;
    for (let i = 0; i < imagesToMake; i += 1) {
      await runSceneImage({
        job, product, model, textMode, referenceImages,
        sceneIndex: i, sceneCount, session, signal, state: sceneStates[i],
      }, onChange);
    }
    const scenes = [];

    // ── ต่อเนื่อง (Extended) ──────────────────────────────────────────────
    //
    // Scene 1 is generated exactly as it always was. Every scene after it is made
    // by handing Flow the PREVIOUS CLIP and asking it to continue from that clip's
    // last frame, which is what keeps one person and one room across the whole
    // video. Ported from EXTENDED_FUNCTION_GUIDE.md; three of its rules are
    // load-bearing and are enforced here rather than left to the prompt:
    //
    //   * each hop extends the clip BEFORE it — hop 2 uses hop 1's mediaId and
    //     never the Original's. Getting this wrong yields two clips that both
    //     continue scene 1, and a video that jumps backwards in the middle.
    //   * one hop at a time: the next hop's input does not exist until this one
    //     has finished, so these cannot run in parallel the way separate scenes can.
    //   * the chain is capped at MAX_EXTENDED_SCENES — Flow's limit, not ours.
    //
    // The clips are still concatenated in order at the end, so the merge step below
    // is shared with the separate path.
    if (chained) {
      // Resolved BEFORE scene 1 is generated, not inside the hop loop. Flow decides
      // the hop model from the family the first scene was generated in, so a model
      // with no `extendModel` in the catalog is a chain that cannot be built —
      // finding that out after scene 1 has been submitted means the operator has
      // already paid for a clip the job is about to abandon.
      const extendModel = extendedModelFor(model.id);

      await runSceneVideo({
        job, model, referenceImages,
        sceneIndex: 0, sceneCount, session, signal, state: sceneStates[0],
      }, onChange);
      scenes.push({
        index: 0, imageUrl: sceneStates[0].imageUrl || "",
        mediaName: sceneStates[0].mediaName, videoUrl: sceneStates[0].videoUrl,
      });
      // On disk first, then on the record — the paid clip must exist here
      // before the chain does anything else with it.
      await persistScene({ job, orderNumber, paths, scene: scenes[0], sceneCount, signal });
      // Written HERE, not only inside the hop loop below. The separate path saves
      // after every scene; this one used to save only once a hop had finished, so a
      // failure — or a ยกเลิก — during createFlowScene or the first hop erased scene
      // 1 from the job record entirely, even though it had finished generating and
      // the operator had already paid for it.
      store.updateJob(job.id, { scenes: sceneRows(scenes) });
      onChange();

      const hops = Math.min(sceneCount, MAX_EXTENDED_SCENES) - 1;
      store.log(`${job.title}: โหมดต่อเนื่อง — ต่อคลิปอีก ${hops} ครั้งจากคลิปแรก`);

      // Checkpointed under the guide's own names, so an inspected job shows which
      // hop it reached rather than only how many scenes exist.
      const extendedVideos = [sceneStates[0].mediaName];
      const sceneVideoPrompts = [];

      // A Scene is keyed on the first clip's WORKFLOW, never on its media id:
      // createFlowScene() posts `{ workflowIds: [workflowId] }` and has no
      // `primaryMediaId` parameter at all (server/flow-client.mjs:440 — it RETURNS
      // one at :474, which is what the old call here confused it with), so the
      // media id arrived as `workflowIds: [undefined]` and :443 refused it with
      // "ไม่มี workflowId ของคลิปแรก" before it ever reached Flow — i.e. ต่อเนื่อง
      // failed on EVERY job. runSceneVideo() now keeps the workflowId off the
      // submit reply for exactly this line.
      const scene = await flow.createFlowScene({
        projectId: session.projectId,
        workflowId: sceneStates[0].workflowId,
        accessToken: session.accessToken,
        signal,
      });
      store.updateJob(job.id, { extendedScenes: [scene] });

      for (let hop = 1; hop <= hops; hop += 1) {
        const label = `${job.title} [ฉาก ${hop + 1}/${sceneCount}]`;
        const prompt = resolveSceneVideoPrompt({
          basePrompt: sceneStates[0].baseVideoPrompt,
          baseInstruction: sceneStates[0].prompts.videoScenePrompt,
          sceneInstruction: job.sceneVideoPrompts?.[hop] || "",
          sceneIndex: hop, sceneCount, sceneMode: "continuous",
          videoModel: extendModel, product,
        });
        sceneVideoPrompts.push(prompt);
        store.log(label + ": ต่อคลิป");
        // The SOURCE is whatever the previous hop produced — index hop-1. Reading
        // extendedVideos[0] here instead is the mistake the guide calls out.
        const sourceMediaId = extendedVideos[hop - 1];
        // Through the EXTENSION, not flow-client: the extend submit is the Boq RPC
        // `fZytfe` on flow.google.com and needs `at`/`f.sid`/`bl`, which exist only
        // inside the loaded page (shared/protocol.mjs's FLOW_EXTEND_SUBMIT note,
        // and the long comment above submitFlowExtendInPage() in the extension's
        // background.js). Node cannot make this call at all.
        //
        // The captcha comes from withFlowErrorModel's argument, i.e. the same
        // serialized mintCaptcha() queue every other submit uses — the extension
        // deliberately does NOT mint one of its own, because minting inside the RPC
        // would burn a token on each retry. No `seed`: the captured request has no
        // slot for one and the page code drops it (see seedForJob's header above).
        const submitted = await withRoomAutoRecovery(session, label, signal, () =>
          withFlowErrorModel("VIDEO_GENERATION", (captcha) => ext.command(ACTION.FLOW_EXTEND_SUBMIT, {
            projectId: session.projectId,
            sourceMediaId,
            sceneId: scene?.sceneId,
            prompt,
            captchaToken: captcha,
            // The hop model FOLLOWS THE JOB'S OWN MODEL — an Omni Flash clip is
            // continued with abra_extension, a Veo one with a veo extension, and
            // the free `_low_priority` lane stays on the free extension. This was a
            // single constant, which meant every Omni Flash chain asked Flow to
            // continue an abra clip with a veo model.
            videoModel: extendModel,
            position: hop,
            // Without this the page defaults to portrait for every job, so a
            // landscape chain would continue in the wrong shape from hop 1 on.
            aspect: job.aspect || "portrait",
          }, EXTEND_SUBMIT_TIMEOUT_MS, signal), label, signal, session.projectId));
        // An object now, not a string. `mediaId` and `mediaName` are the same value
        // under the two names the two sides use (the RPC calls it a media id; every
        // poll/checkpoint here calls it a media name) — read both so one side
        // renaming its half does not silently checkpoint an empty string.
        const mediaName = submitted?.mediaName || submitted?.mediaId || "";
        if (!mediaName) throw new Error(`${label}: ต่อฉากสำเร็จแต่ไม่ได้ media id กลับมา`);

        // Same rule as the separate path, and it matters MORE here: a lost hop
        // costs the whole chain after it, since each hop is generated from the
        // previous clip's mediaName and nothing else can recreate it.
        checkpointSubmittedMedia(job, { sceneIndex: hop, projectId: session.projectId, mediaName, kind: "extended" });

        const videoUrl = await pollUntilDone(
          { accessToken: session.accessToken, cookieHeader: session.cookieHeader, projectId: session.projectId, mediaName },
          job, onChange, label, signal,
        );
        extendedVideos.push(mediaName);
        scenes.push({ index: hop, imageUrl: "", mediaName, videoUrl });
        await persistScene({ job, orderNumber, paths, scene: scenes[scenes.length - 1], sceneCount, signal });
        store.updateJob(job.id, {
          extendedVideos,
          sceneVideoPrompts,
          scenes: sceneRows(scenes),
        });
        onChange();
      }
    } else for (let i = 0; i < sceneCount; i += 1) {
      await runSceneVideo({
        job, model, referenceImages,
        sceneIndex: i, sceneCount, session, signal, state: sceneStates[i],
      }, onChange);
      scenes.push({ index: i, imageUrl: sceneStates[i].imageUrl || "", mediaName: sceneStates[i].mediaName, videoUrl: sceneStates[i].videoUrl });
      await persistScene({ job, orderNumber, paths, scene: scenes[scenes.length - 1], sceneCount, signal });
      store.updateJob(job.id, { scenes: sceneRows(scenes) });
      onChange();
    }

    // ---- the final file ----
    // Every scene is already on disk (persistScene, above). A single scene is
    // the final video itself; more than one is joined HERE, with ffmpeg, from
    // those files — never with flow.concatenateVideos (see the note above
    // ensureLocalMergeTools for the two real jobs that retired it).
    const finalVideoPath = join(paths.videoFinalDir, `${orderNumber}-final.mp4`);
    let final;
    if (scenes.length === 1) {
      final = { mediaId: scenes[0].mediaName, url: scenes[0].videoUrl };
      try { await downloadToFile(final.url, finalVideoPath, signal); }
      catch (err) { throw asCancelled(err, signal); }
    } else {
      // No remote URL and no Flow media id exist for a locally-merged file.
      final = { mediaId: "", url: "" };
      store.log(`${job.title}: ดาวน์โหลดครบ ${scenes.length} ฉากแล้ว กำลังรวมเป็นคลิปเดียวในเครื่อง`);
      let lastStep = -1;
      await mergeSceneVideos({
        label: job.title, scenes, finalVideoPath,
        // Under MEDIA_DIR like the merge page's own scratch space, suffixed so a
        // review-clip merge filed under the same order can never share it.
        workDir: join(MEDIA_DIR, "merge-work", `${orderNumber}-scenes`),
        fallbackPreset: job.aspect === "landscape" ? { w: 1280, h: 720, fps: 24 } : { w: 720, h: 1280, fps: 24 },
        signal,
        onProgress: (pct) => {
          const step = Math.floor(pct / 25);
          if (step > lastStep) { lastStep = step; store.log(`${job.title}: รวมคลิป ${Math.round(pct)}%`, "debug"); }
        },
      });
    }

    // What the connect log lists per scene: the local copies persistScene made.
    const sceneFiles = scenes.map((s) => ({ index: s.index + 1, image: s.imageFile || "", video: s.videoFile || "" }));

    // The caption the phone will type into Shopee's box, resolved HERE rather than
    // read off the `job` this function was handed. Two timings, both real:
    //   - typed before or DURING the run (POST /api/jobs/caption): store.updateJob()
    //     replaces the row object, so this closure's snapshot never sees it, and
    //     that route only PATCHES an existing log file — this job's does not exist
    //     until the write below. Nothing but this line carries such a caption to
    //     disk, so a stale read loses it silently.
    //   - typed after an earlier run of the same order already produced a log: the
    //     file is the last resort, so re-running an order cannot wipe a caption the
    //     operator already has (writeConnectLog replaces the file wholesale).
    const captionNow = store.job(job.id)?.postCaption ?? job.postCaption;
    const caption = captionNow || readConnectLog(orderNumber, logSource)?.caption || "";

    writeConnectLog(orderNumber, {
      // The copies taken at queue time (bridge.mjs) come first: they exist exactly
      // so a product row deleted while the job waited cannot empty the link that
      // the post is FOR. `product` may itself be the rebuilt stand-in above.
      productId: product.id, productName: job.productName || product.name || "",
      productUrl: job.productUrl || product.url || "",
      caption,
      videoModel: model.id, sceneCount: scenes.length, textMode,
      // Every clip that leaves this runner was generated by Flow, i.e. it IS AI
      // video — so the Shopee post step must switch on "ครีเอเตอร์เพิ่มป้ายกำกับ AI"
      // for it. Written per order rather than decided at post time because the
      // poster only ever sees the finished file, and a merged clip of real review
      // footage (server/merge-runner.mjs) writes the same field as false.
      aiLabel: true,
      character: characterFile,
      scenes: sceneFiles, finalVideo: finalVideoPath,
      status: "done", createdAt: job.createdAt, finishedAt: Date.now(),
    }, logSource);   // the same source the caption was read back from, so the two cannot diverge

    return {
      imageUrl: scenes[scenes.length - 1].imageUrl,
      videoUrl: sanitizeStoredUrl(final.url),
      finalVideoPath,
      finalVideoUrl: mediaUrlFor(finalVideoPath),   // local file, served by server.mjs's /media/* route
      scenes: sceneRows(scenes).map((row) => ({ ...row, videoUrl: sanitizeStoredUrl(row.videoUrl) })),
      mediaId: final.mediaId,
      credits: model.credits * scenes.length,
    };
  } finally {
    reportFlowTrace();
    onChange();
  }
}

/** Bridge-side poll loop — no extension round trip per tick, only the initial
 *  cookie harvest + captcha mint needed a real browser tab. */
async function pollUntilDone({ accessToken, cookieHeader, projectId, mediaName }, job, onChange, label = job.title, signal) {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let ticks = 0;
  while (Date.now() < deadline) {
    if (stopRequested) throw new Error("cancelled by user");
    const fresh = store.job(job.id);
    if (fresh?.cancelRequested) throw new Error("cancelled by user");

    await sleep(POLL_INTERVAL_MS, signal);
    ticks += 1;
    const status = await withRateLimitRetry(() => flow.pollStatus(accessToken, projectId, mediaName, signal), label, signal);
    if (status.done) {
      const url = await flow.resolveVideoUrl(cookieHeader, mediaName, signal);
      if (!url) throw new Error("Flow reported success but returned no video URL");
      return url;
    }
    if (ticks % 5 === 0) {
      store.log(`${label}: waiting ${Math.round(ticks * POLL_INTERVAL_MS / 1000)}s...`);
      reportFlowTrace();
      onChange();
    }
  }
  throw new Error("timed out waiting for Flow");
}

// Abortable — a plain setTimeout sleep would let "หยุด"/"ยกเลิก" sit unnoticed for
// up to a full poll interval or inter-job gap, which is exactly what was reported
// as not stopping right away.
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("cancelled by user"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Error("cancelled by user")); }, { once: true });
  });
}
