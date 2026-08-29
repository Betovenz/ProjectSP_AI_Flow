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
// recoverable via `scene.recovery.flowProjectId`. Concurrency above 1 also restricts
// which models are selectable at all (server.mjs's handleJobSubmit, shared/
// catalog.mjs's CONCURRENT_SAFE_MODELS) — that restriction is GenClip's own call,
// not ref1's — ref1 doesn't restrict models under concurrency at all.

import { join } from "node:path";
import { ACTION, JOB } from "../shared/protocol.mjs";
import { videoModel, DEFAULT_IMAGE_MODEL, DEFAULT_TEXT_MODE, MAX_CONCURRENCY } from "../shared/catalog.mjs";
import { buildPrompt } from "../shared/prompt.mjs";
import * as store from "./store.mjs";
import * as ext from "./ext-link.mjs";
import * as flow from "./flow-client.mjs";
import { orderPaths, downloadToFile, writeConnectLog, mediaUrlFor } from "./media-store.mjs";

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
const POLL_INTERVAL_MS = 6000;
const POLL_TIMEOUT_MS = 12 * 60 * 1000;   // a Flow clip can legitimately take minutes

// Each LANE gets its own Flow project, created once per lane and reused for every
// job that lane runs (a project is meant to hold many generations, so re-creating
// one per job would litter the account) — NOT one project shared across all lanes.
// With `concurrency` lanes starting staggered, this means up to `concurrency`
// projects come into existence in parallel as the queue ramps up, one per lane,
// instead of every lane serializing on a single shared createProject() call.
// testGenerateImage() (the Setting-Prompt preview button) is a one-off outside the
// lane system, so it keeps its own small separate cache below.
const testImageProjectCache = { projectId: null };

// flow.concatenateVideos() can hand back the merged clip as a `data:video/mp4;
// base64,...` URI instead of a hosted URL (Flow's own inline-encode fallback when
// it doesn't return one) — that's tens of MEGABYTES of base64 text. downloadToFile()
// needs the real value to actually save the file, but nothing downstream should
// ever PERSIST it: it's already on disk (finalVideoPath/finalVideoUrl), so the
// remote videoUrl is only kept around as a fallback reference. Storing the raw
// data: URI instead — in the job record, in History (server/store.mjs's
// recordHistory), and in the "job.done" log line's meta — bloated
// data/genclip.json to 100+MB (every write re-serializes the WHOLE db) and
// crashed the bridge outright with a JS heap OOM. Strip it at every point that
// persists rather than just downloads.
function sanitizeStoredUrl(url) {
  return typeof url === "string" && url.startsWith("data:") ? "" : url;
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

async function mintCaptcha(action, signal) {
  const { token } = await ext.command(ACTION.FLOW_MINT_CAPTCHA, { action }, 30_000, signal);
  return token;
}

/** Run `attempt(captchaToken)` with a freshly-minted captcha; on a captcha- or
 *  rate-limit-class error, refresh what's needed and retry exactly once more —
 *  anything else (or a second failure) still propagates and fails the job, same as
 *  before this existed. A "session" class doesn't retry the call itself (the stale
 *  accessToken is captured in the caller's closure — retrying here would just fail
 *  the same way again) — it drops the shared Flow session cache below so the NEXT
 *  job re-harvests instead of every remaining job repeating the same dead token. */
async function withFlowErrorModel(captchaAction, attempt, label, signal) {
  let captcha = await mintCaptcha(captchaAction, signal);
  try {
    return await attempt(captcha);
  } catch (err) {
    const cls = classifyFlowError(err.message);
    if (cls === "session") {
      invalidateSharedFlowSession();
      store.log(`${label}: session/cookie no longer valid - cleared the cache so the next job re-harvests`, "warn");
      throw err;
    }
    if (!cls) throw err;
    if (cls === "captcha") {
      store.log(`${label}: captcha/unusual-activity - minting a fresh captcha and retrying once`, "warn");
      captcha = await mintCaptcha(captchaAction, signal);
    } else {
      store.log(`${label}: rate limited - waiting 1s and retrying once`, "warn");
      await sleep(1000, signal);
    }
    return await attempt(captcha);
  }
}

/** Same retry model, for the (captcha-less) calls — poll and concat. */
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
  await ext.command(ACTION.FLOW_ENSURE_TAB, {}, 60_000, signal);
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
// so the job keeps going instead of failing outright. No cap on how many rooms one
// step can open — ref1's own comment: "keeps opening new rooms and retrying for as
// long as the run itself is alive (only an abort actually stops it)".
const MAX_RETRIES_PER_STEP = 10;
const STEP_RETRY_DELAY_MS = 2000;

async function openNewFlowRoom(session, label, signal) {
  const projectId = await flow.createProject(session.cookieHeader, "GenClip", signal);
  session.projectId = projectId;
  store.log(`${label}: opened a new Flow room after exhausting retries in the old one - ${projectId}`, "warn");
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
      if (signal?.aborted || /cancelled/i.test(err.message)) throw err;
      if (attemptsInRoom < MAX_RETRIES_PER_STEP - 1) {
        attemptsInRoom += 1;
        store.log(`${label}: failed in the same room (${attemptsInRoom}/${MAX_RETRIES_PER_STEP - 1}) - ${err.message}`, "warn");
        await sleep(STEP_RETRY_DELAY_MS * attemptsInRoom, signal);
        continue;
      }
      await openNewFlowRoom(session, label, signal);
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
async function ensureFlowSession(projectCache, signal) {
  const { accessToken, cookieHeader } = await getSharedFlowSession(signal);
  if (!projectCache.projectId) {
    projectCache.projectId = await flow.createProject(cookieHeader, "GenClip", signal);
    store.log(`created a new Flow project: ${projectCache.projectId}`);
  }
  return { accessToken, cookieHeader, projectId: projectCache.projectId };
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

    await run("tab", "เปิด/หาแท็บ labs.google", () => ext.command(ACTION.FLOW_ENSURE_TAB, {}, 60_000),
      (p) => (p?.hasRecaptcha ? "แท็บพร้อม + เจอ grecaptcha" : "แท็บพร้อม (ยังไม่เจอ grecaptcha)"));

    const cookieHeader = await run("cookie", "อ่าน session cookie ของ labs.google", async () => {
      const { cookieHeader: c } = await ext.command(ACTION.FLOW_HARVEST_COOKIES, {}, 30_000);
      if (!c) throw new Error("ไม่ได้ cookie กลับมา — ยังไม่ได้ล็อกอิน labs.google?");
      return c;
    }, (c) => `${c.split(";").length} คุกกี้`);

    await run("session", "แลก cookie เป็น access token", () => flow.getAccessToken(cookieHeader),
      (t) => `token ${String(t).slice(0, 10)}…`);

    await run("project", "สร้างโปรเจกต์ Flow", () => flow.createProject(cookieHeader, "GenClip"),
      (id) => String(id));

    await run("captcha", "ขอ reCAPTCHA token", async () => {
      const { token } = await ext.command(ACTION.FLOW_MINT_CAPTCHA, { action: "IMAGE_GENERATION" }, 30_000);
      if (!token) throw new Error("ไม่ได้ token กลับมา");
      return token;
    }, (t) => `token ${String(t).slice(0, 10)}…`);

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
export async function testGenerateImage({ product, direction, imageModel, aspect, extraPrompt }) {
  if (!product) throw new Error("pick a product first");
  const referenceImages = (product.images || []).slice(0, 3);
  if (!referenceImages.length) throw new Error("this product has no images to use as reference");

  // Always builds the "withText" (AI-composed header banner) prompt regardless of
  // the operator's current global textMode setting — this button exists specifically
  // to preview that image, so forcing it here means the preview stays meaningful
  // even while "ไม่มีข้อความ" is selected (which would otherwise never build one).
  const prompts = buildPrompt({
    product, direction: direction || {},
    videoModel: DEFAULT_IMAGE_MODEL, extraPrompt: extraPrompt || "", textMode: "withText",
  });

  flow.resetTrace();
  try {
    store.log(`test image: ${product.name}`, "info", { stage: "test-image.started" });
    const { accessToken, projectId } = await ensureFlowSession(testImageProjectCache);
    const mediaIds = await uploadReferences(accessToken, projectId, referenceImages, "ทดสอบสร้างรูป: ");

    const model = imageModel || DEFAULT_IMAGE_MODEL;
    const { token: imageCaptcha } = await ext.command(ACTION.FLOW_MINT_CAPTCHA, { action: "IMAGE_GENERATION" }, 30_000);
    const image = await flow.generateImage({
      accessToken, projectId, recaptchaToken: imageCaptcha,
      prompt: prompts.imagePrompt, aspect: aspect || "portrait",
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
 * The operator guidance for ONE scene: the preset's global "Prompt เพิ่มเติม"
 * plus that scene row's own text from the Setting Prompt page's scene list.
 * Both are optional and both land in the same place shared/prompt.mjs already
 * reserves for operator input (`extraPrompt`) — the per-scene line goes last so
 * it reads as the more specific instruction. A scene with no text of its own
 * behaves exactly as before this existed.
 *
 * Reads `job.scenePlan` (the preset's scene rows, copied onto the job at submit),
 * NOT `job.scenes` — the latter is the RESULT list runJob() writes back as each
 * scene finishes, and reusing one field for both would have the first completed
 * scene overwrite the plan the remaining scenes still need.
 */
function sceneExtraPrompt(job, sceneIndex) {
  const scene = (job.scenePlan || [])[sceneIndex] || {};
  const parts = [String(job.extraPrompt || "").trim()];
  const own = String(scene.text || "").trim();
  if (own) parts.push(scene.role ? `ฉากนี้ (${scene.role}): ${own}` : own);
  // Joined with " · " rather than a newline: shared/prompt.mjs's clean() collapses
  // all whitespace, so a newline here silently becomes a space and the two
  // instructions read as one run-on sentence.
  return parts.filter(Boolean).join(" · ");
}

/**
 * Phase 1 of the two-phase scene pipeline (runJob() calls this for EVERY scene
 * before phase 2/runSceneVideo touches any of them) — generates ONE scene's start
 * frame under "มีข้อความ" (withText). Two operator corrections layered in here:
 * (1) product images for every scene must all exist FIRST, then video generation
 * runs over them, in order — the old single-loop version generated
 * image[0]→video[0]→image[1]→video[1]→..., interleaved scene by scene; (2) EVERY
 * model generates this image now, R2V included — R2V used to skip straight to
 * video off the raw product photos, but the operator wants R2V's video built from
 * the same AI-composed (with header banner) image I2V uses, so the banner text
 * actually appears in R2V's output too.
 *
 * "ไม่มีข้อความ" (noText) is EXPLICITLY UNCHANGED for every model family — it never
 * calls Flow here (skips straight to the raw product photo as the reference), per
 * the operator's instruction to leave noText exactly as it already is; don't fold
 * it together with withText's behavior.
 *
 * `state` is a plain {} the caller owns, one per scene — this function writes
 * imagePrompt/videoPrompt, imageUrl, startImageMediaId onto it for phase 2 to read.
 */
async function runSceneImage({ job, product, model, textMode, referenceImages, sceneIndex, sceneCount, session, signal, state }, onChange) {
  const label = sceneCount > 1 ? `${job.title} [ฉาก ${sceneIndex + 1}/${sceneCount}]` : job.title;

  // Fresh buildPrompt() call per scene so the random background/camera pick
  // (shared/prompt.mjs) varies scene to scene; cached on `state` so phase 2 reuses
  // the SAME prompt for this scene's video instead of re-rolling it.
  state.prompts = buildPrompt({
    product, direction: job.direction || {}, videoModel: job.videoModel,
    extraPrompt: sceneExtraPrompt(job, sceneIndex), textMode,
  });
  if (sceneIndex === 0) store.updateJob(job.id, { prompts: state.prompts });

  if (textMode === "noText") {
    if (model.family === "i2v") {
      // I2V still needs SOME start frame — feed the product's own (already-
      // uploaded) photo straight in, same as R2V does with reference images, just
      // for the I2V call shape.
      store.log(`${label}: skipping image generation - using the raw product photo as the start frame`);
      state.imageUrl = referenceImages[0];
      state.startImageMediaId = session.mediaIds[0];
    }
    // R2V + noText: nothing to generate here at all — phase 2 uses
    // session.mediaIds (the raw reference photos) directly, unchanged.
  } else {
    // "มีข้อความ" — generate the AI-composed (header-banner) image, for I2V AND
    // R2V alike. I2V uses it as its start frame; R2V uses it as its (sole)
    // reference image in phase 2 instead of the raw product photos, so the banner
    // text actually appears in the generated video.
    const imageModelId = job.imageModel || DEFAULT_IMAGE_MODEL;
    store.log(`${label}: generating start frame (${imageModelId})`);
    const image = await withRoomAutoRecovery(session, label, signal, () =>
      withFlowErrorModel("IMAGE_GENERATION", (captcha) => flow.generateImage({
        accessToken: session.accessToken, projectId: session.projectId, recaptchaToken: captcha,
        prompt: state.prompts.imagePrompt, aspect: job.aspect || "portrait",
        model: imageModelId, referenceMediaIds: session.mediaIds, signal,
      }), label, signal), async () => {
        session.mediaIds = await uploadReferences(session.accessToken, session.projectId, referenceImages, `${label}: ย้ายห้อง — `, signal);
      });
    state.imageUrl = image.url;
    state.startImageMediaId = image.mediaId;
    if (!state.startImageMediaId) throw new Error("Flow returned no media id for the start frame");
  }
  if (sceneIndex === 0) { store.updateJob(job.id, { imageUrl: state.imageUrl || "", startImageMediaId: state.startImageMediaId || "" }); onChange(); }
}

/**
 * Phase 2 — generates ONE scene's video from whatever phase 1 (runSceneImage)
 * produced for it (a generated withText image for any model, the raw product
 * photo for I2V+noText, or nothing for R2V+noText, which references the product
 * photos directly). Runs for every scene only after ALL scenes have finished
 * phase 1.
 */
async function runSceneVideo({ job, model, referenceImages, sceneIndex, sceneCount, session, signal, state }, onChange) {
  const { accessToken, cookieHeader } = session;   // stable across room switches — only session.projectId/mediaIds move
  const label = sceneCount > 1 ? `${job.title} [ฉาก ${sceneIndex + 1}/${sceneCount}]` : job.title;
  const imageUrl = state.imageUrl || "";
  let startImageMediaId = state.startImageMediaId || "";

  store.log(`${label}: generating video with ${model.label}`);
  let mediaName = "";
  const videoUrl = await withRoomAutoRecovery(session, label, signal, async () => {
    mediaName = await withFlowErrorModel("VIDEO_GENERATION", (captcha) => model.family === "r2v"
      ? flow.submitR2V({
          accessToken, projectId: session.projectId, recaptchaToken: captcha,
          prompt: state.prompts.videoPrompt, videoModel: model.id, aspect: job.aspect || "portrait",
          // A phase-1-generated (withText) image becomes R2V's sole reference —
          // otherwise (noText) fall back to the raw product reference photos.
          referenceMediaIds: startImageMediaId ? [startImageMediaId] : session.mediaIds, signal,
        })
      : flow.startVideoFromImage({
          accessToken, projectId: session.projectId, recaptchaToken: captcha,
          prompt: state.prompts.videoPrompt, videoModel: model.id, aspect: job.aspect || "portrait",
          startImageMediaId, signal,
        }), label, signal);
    return pollUntilDone({ accessToken, cookieHeader, projectId: session.projectId, mediaName }, job, onChange, label, signal);
  }, async () => {
    // Carried-forward artifact on a room switch: whatever phase 1 produced (the
    // generated withText image, or I2V+noText's raw-photo passthrough) gets
    // re-uploaded and its mediaId swapped in — the old room's mediaId is invalid
    // in the new one. Only R2V+noText (no phase-1 image at all) falls back to
    // re-uploading the full raw reference-photo set instead.
    if (imageUrl) {
      startImageMediaId = await flow.uploadReferenceImage(session.accessToken, session.projectId, imageUrl, signal);
      store.log(`${label}: re-uploaded the start frame into the new room`, "warn");
    } else {
      session.mediaIds = await uploadReferences(session.accessToken, session.projectId, referenceImages, `${label}: ย้ายห้อง — `, signal);
    }
  });
  state.mediaName = mediaName;
  state.videoUrl = videoUrl;
}

async function runJob(job, onChange, projectCache, signal) {
  const product = store.product(job.productId);
  if (!product) throw new Error("product for this job not found (deleted?)");

  const model = videoModel(job.videoModel);
  if (!model) throw new Error(`unknown model ${job.videoModel}`);

  const referenceImages = (job.referenceImages?.length ? job.referenceImages : product.images).slice(0, 3);
  if (!referenceImages.length) throw new Error("this product has no images to use as reference");

  const textMode = job.textMode === "noText" ? "noText" : DEFAULT_TEXT_MODE;
  const sceneCount = Math.max(1, Number(job.sceneCount) || 1);
  const orderNumber = job.orderNumber || `LEGACY-${job.id}`;

  flow.resetTrace();
  try {
    const session = await ensureFlowSession(projectCache, signal);
    session.mediaIds = await uploadReferences(session.accessToken, session.projectId, referenceImages, `${job.title}: `, signal);

    // Two phases, not one interleaved loop: every scene's product image must exist
    // BEFORE any scene's video generation starts (operator's explicit correction —
    // see runSceneImage's header comment). Applies to every model under "มีข้อความ"
    // (I2V and R2V both generate an image in phase 1 now); "ไม่มีข้อความ" never
    // generates one regardless of model, so phase 1 is a no-op for it either way.
    const sceneStates = Array.from({ length: sceneCount }, () => ({}));
    for (let i = 0; i < sceneCount; i += 1) {
      await runSceneImage({
        job, product, model, textMode, referenceImages,
        sceneIndex: i, sceneCount, session, signal, state: sceneStates[i],
      }, onChange);
    }
    const scenes = [];
    for (let i = 0; i < sceneCount; i += 1) {
      await runSceneVideo({
        job, model, referenceImages,
        sceneIndex: i, sceneCount, session, signal, state: sceneStates[i],
      }, onChange);
      scenes.push({ index: i, imageUrl: sceneStates[i].imageUrl || "", mediaName: sceneStates[i].mediaName, videoUrl: sceneStates[i].videoUrl });
      store.updateJob(job.id, { scenes: scenes.map(({ index, imageUrl, videoUrl }) => ({ index, imageUrl, videoUrl })) });
      onChange();
    }

    // ---- merge (only when there's more than one scene to merge) ----
    let final;
    if (scenes.length === 1) {
      final = { mediaId: scenes[0].mediaName, url: scenes[0].videoUrl };
    } else {
      store.log(`${job.title}: concatenating ${scenes.length} scenes into one video`);
      final = await withRateLimitRetry(() => flow.concatenateVideos({
        accessToken: session.accessToken, cookieHeader: session.cookieHeader,
        mediaIds: scenes.map((s) => s.mediaName), clipSeconds: model.seconds, signal,
      }), job.title, signal);
    }

    // ---- save everything locally, organized by order number ----
    const paths = orderPaths(orderNumber);
    const sceneFiles = [];
    for (const s of scenes) {
      const entry = { index: s.index + 1, image: "", video: "" };
      if (s.imageUrl) {
        const dest = join(paths.imagesDir, `${orderNumber}-scene-${s.index + 1}.jpg`);
        try { await downloadToFile(s.imageUrl, dest, signal); entry.image = dest; }
        catch (err) { store.log(`${job.title}: could not save scene ${s.index + 1} image: ${err.message}`, "warn"); }
      }
      if (scenes.length > 1) {
        const dest = join(paths.videoDir, `${orderNumber}-scene-${s.index + 1}.mp4`);
        try { await downloadToFile(s.videoUrl, dest, signal); entry.video = dest; }
        catch (err) { store.log(`${job.title}: could not save scene ${s.index + 1} video: ${err.message}`, "warn"); }
      }
      sceneFiles.push(entry);
    }
    const finalVideoPath = join(paths.videoFinalDir, `${orderNumber}-final.mp4`);
    await downloadToFile(final.url, finalVideoPath, signal);

    writeConnectLog(orderNumber, {
      productId: product.id, productName: product.name, productUrl: product.url || "",
      videoModel: model.id, sceneCount: scenes.length, textMode,
      scenes: sceneFiles, finalVideo: finalVideoPath,
      status: "done", createdAt: job.createdAt, finishedAt: Date.now(),
    });

    return {
      imageUrl: scenes[scenes.length - 1].imageUrl,
      videoUrl: sanitizeStoredUrl(final.url),
      finalVideoPath,
      finalVideoUrl: mediaUrlFor(finalVideoPath),   // local file, served by server.mjs's /media/* route
      scenes: scenes.map(({ index, imageUrl, videoUrl }) => ({ index, imageUrl, videoUrl: sanitizeStoredUrl(videoUrl) })),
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
