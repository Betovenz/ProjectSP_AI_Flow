// Drains the posting queue: one job at a time per DESTINATION.
//
// Why per-destination and not one global lane: TikTok Web drives the operator's
// own Chrome, and the two ADB destinations drive phones. Those are independent
// resources — a Chrome upload has no reason to wait behind a phone — but two jobs
// aimed at the SAME phone must never overlap, which is what the per-serial claim
// below enforces.
//
// Shaped after server/clip-runner.mjs: a drain loop, an AbortController per job,
// and every state change written through the store so a crash mid-run leaves a
// queue that reconciles rather than a queue that lies.

import * as store from "./store.mjs";
import * as adb from "./adb.mjs";
import * as tiktok from "./tiktok.mjs";
import { shopeePost } from "./post-shopee.mjs";
import { tiktokAppPost } from "./post-tiktok-app.mjs";

const { POST_DEST, POST_STATUS } = store;

/** One in-flight job per lane. A lane is a destination, except for the two ADB
 *  destinations where it is the phone — see the header. */
const running = new Map();      // lane -> { jobId, controller }

/**
 * When each lane is allowed to start its next job.
 *
 * This is what `เว้นระยะต่อโพสต์` does. Posting a dozen clips back to back from one
 * account inside five minutes is the pattern that gets it rate limited, so the
 * operator can ask for a rest between posts and the queue honours it PER PHONE —
 * spacing one phone's posts is the point, making a second phone wait for the
 * first is not.
 *
 * In memory, not in the store: a rest that survived a restart would silently
 * block a queue the operator just came back to start, and the reason would be
 * invisible.
 */
const laneFreeAt = new Map();  // lane -> epoch ms

const SPACING = {
  none: () => 0,
  // ref8 randomises inside a window rather than posting on a metronome, and an
  // exact interval is itself a signal.
  random8_20: () => (8 + Math.random() * 12) * 60_000,
  fixed15: () => 15 * 60_000,
};

function restAfterPost() {
  const how = store.settings().post?.spacing || "none";
  return (SPACING[how] || SPACING.none)();
}

let draining = false;
let stopRequested = false;
let onChange = () => {};

export function registerChangeHook(fn) { onChange = fn || (() => {}); }

function laneFor(job) {
  return job.dest === POST_DEST.TIKTOK_WEB ? "web" : `adb:${job.serial}`;
}

export function postRunnerState() {
  const now = Date.now();
  return {
    draining,
    stopRequested,
    running: [...running.entries()].map(([lane, r]) => ({ lane, jobId: r.jobId })),
    // Lanes that are resting rather than working. Reported so the page can say
    // "พักอยู่ 6 นาที" instead of showing an idle queue with no explanation.
    resting: [...laneFreeAt.entries()]
      .filter(([, at]) => at > now)
      .map(([lane, at]) => ({ lane, until: at, secondsLeft: Math.round((at - now) / 1000) })),
  };
}

/** Jobs that could start right now: queued, and their lane is free. */
function claimable() {
  const busy = new Set(running.keys());
  const paused = new Set(store.devices().filter((d) => d.paused).map((d) => d.serial));
  const now = Date.now();
  const out = [];
  const taken = new Set();
  // Oldest first — the queue is drained in the order the operator built it.
  for (const job of [...store.postJobs()].reverse()) {
    if (job.status !== POST_STATUS.QUEUED) continue;
    const lane = laneFor(job);
    if (busy.has(lane) || taken.has(lane)) continue;
    // Still resting from its last post. Skipped, never failed — the job is fine,
    // the phone is just not due yet.
    if ((laneFreeAt.get(lane) || 0) > now) continue;
    if (job.dest !== POST_DEST.TIKTOK_WEB) {
      if (!job.serial) continue;
      // A paused device is skipped, not failed: the operator paused it on purpose
      // and expects the work to still be there when they un-pause it.
      if (paused.has(job.serial)) continue;
    }
    taken.add(lane);
    out.push(job);
  }
  return out;
}

async function runOne(job) {
  const lane = laneFor(job);
  const controller = new AbortController();
  running.set(lane, { jobId: job.id, controller });
  store.updatePostJob(job.id, {
    status: POST_STATUS.RUNNING,
    startedAt: Date.now(),
    attempts: (job.attempts || 0) + 1,
    note: "",
  });
  onChange();

  const say = (note) => { store.updatePostJob(job.id, { note }); onChange(); };

  try {
    let result;
    if (job.dest === POST_DEST.TIKTOK_WEB) {
      // The absolute URL is built once, when the job is queued (bridge.mjs knows
      // the bound port); reconstructing it here would need the port again and get
      // it wrong on any run that fell forward to a different one.
      if (!job.mediaUrl) throw new Error("งานนี้ไม่มี mediaUrl — สร้างคิวใหม่อีกครั้ง");
      result = await tiktok.publish({
        mediaUrl: job.mediaUrl,
        caption: job.caption,
        hashtags: job.hashtags,
        productId: job.productId,
        productCta: job.productCta,
        finalize: job.finalize || "",
        signal: controller.signal,
      });
    } else if (job.dest === POST_DEST.TIKTOK) {
      result = await tiktokAppPost(job, { signal: controller.signal, say });
    } else {
      result = await shopeePost(job, { signal: controller.signal, say });
    }

    // A destination can succeed at reaching the screen and still stop for a human.
    // That is a THIRD outcome, and flattening it into done/failed is what makes an
    // operator retry a captcha wall over and over.
    if (result?.needsAttention) {
      store.updatePostJob(job.id, {
        status: POST_STATUS.NEEDS_ATTENTION,
        endedAt: Date.now(),
        note: result.note || "ต้องให้คนเข้าไปจัดการที่เครื่อง",
      });
      store.log(`[post] ${job.title}: ${result.note || "ต้องให้คนจัดการ"}`, "warn");
    } else {
      store.updatePostJob(job.id, {
        status: POST_STATUS.DONE,
        endedAt: Date.now(),
        note: result?.note || "",
      });
      store.recordVideoPost(job.videoId, job.dest, {
        serial: job.serial || "",
        posted: Boolean(result?.posted),
      });
      store.log(`[post] ${job.title} → ${job.dest}${job.serial ? ` (${job.serial})` : ""} สำเร็จ`);
    }
    for (const w of result?.warnings || []) store.log(`[post] ${w}`, "warn");
  } catch (err) {
    const cancelled = controller.signal.aborted;
    store.updatePostJob(job.id, {
      status: cancelled ? POST_STATUS.CANCELLED : POST_STATUS.FAILED,
      endedAt: Date.now(),
      note: String(err.message || err),
    });
    if (!cancelled) store.log(`[post] ${job.title} ล้มเหลว: ${err.message || err}`, "error");
  } finally {
    running.delete(lane);
    // The rest starts when the post ENDS, not when it starts: the gap that matters
    // to the platform is between two posts landing, and a job that took four
    // minutes has already used four minutes of any gap measured from its start.
    const rest = restAfterPost();
    if (rest > 0) {
      laneFreeAt.set(lane, Date.now() + rest);
      store.log(`[post] ${lane} พัก ${Math.round(rest / 60_000)} นาทีก่อนงานถัดไป`);
    }
    onChange();
  }
}

/** Is anything queued whose lane is only resting? Distinguishes "the queue is
 *  finished" from "the queue is waiting out a gap". */
function queuedBehindRest() {
  const now = Date.now();
  return store.postJobs().some((j) => j.status === POST_STATUS.QUEUED
    && (laneFreeAt.get(laneFor(j)) || 0) > now);
}

/** The loop currently running, so a caller can wait for it to WIND DOWN rather
 *  than assume it already has. */
let loop = Promise.resolve();

/**
 * Start draining. Safe to call repeatedly.
 *
 * The two guards here are both about the same moment: pressing เริ่ม straight
 * after หยุด. A stop does not end the loop by itself — it raises a flag the loop
 * notices on its next pass, and until then `draining` is still true.
 *
 *   Without the first guard, the new call sees `draining` and returns, the old
 *   loop then observes the stop and exits, and the queue is left stopped with a
 *   button that says it is running.
 *
 *   Without the second, the same call can land in the sliver where the loop has
 *   already broken out and is in its `finally` — clearing the flag is too late
 *   for a loop that is no longer reading it — so the restart is chained onto the
 *   old loop's exit instead.
 *
 * This mattered much more once posts could be spaced: a loop that used to live
 * for seconds now stays up for the length of a fifteen-minute rest, so the window
 * to press stop-then-start inside it went from unlikely to ordinary.
 */
export function drain() {
  if (draining) {
    stopRequested = false;
    // If the loop already saw the stop, reviving the flag cannot bring it back —
    // wait for it to finish and start a fresh one.
    return loop.then(() => (draining ? undefined : drain()));
  }
  loop = runDrain();
  return loop;
}

async function runDrain() {
  draining = true;
  stopRequested = false;
  onChange();
  try {
    for (;;) {
      if (stopRequested) break;
      const next = claimable();
      if (!next.length) {
        // Nothing startable. Something in flight may free a lane; a lane that is
        // RESTING will free itself on a timer. Either way the queue is not done —
        // exiting here would leave queued jobs sitting behind a rest that nothing
        // is left to wake up from.
        const waiting = queuedBehindRest();
        if (!running.size && !waiting) break;
        await new Promise((r) => setTimeout(r, running.size ? 400 : 2000));
        continue;
      }
      // Start every free lane at once; they are independent resources.
      await Promise.race([
        Promise.all(next.map(runOne)),
        // Do not wait for ALL of them before looking for more work: one lane
        // finishing early should be refilled immediately.
        new Promise((r) => setTimeout(r, 500)),
      ]);
    }
  } finally {
    draining = false;
    stopRequested = false;
    onChange();
  }
}

/** Stop the drain and abort what is in flight. */
export function stop() {
  stopRequested = true;
  // A stop cancels the rests too. Leaving them would mean pressing เริ่ม right
  // after หยุด does nothing for eight minutes, with nothing on screen saying why.
  laneFreeAt.clear();
  for (const { controller } of running.values()) controller.abort();
  onChange();
}

export function cancelJob(id) {
  const job = store.postJob(id);
  if (!job) return false;
  for (const [, r] of running) {
    if (r.jobId === id) { r.controller.abort(); return true; }
  }
  if (job.status === POST_STATUS.QUEUED) {
    store.updatePostJob(id, { status: POST_STATUS.CANCELLED, endedAt: Date.now(), note: "ยกเลิกโดยผู้ใช้" });
    onChange();
    return true;
  }
  return false;
}

export function retryJob(id) {
  const job = store.postJob(id);
  if (!job) return false;
  if ([POST_STATUS.RUNNING].includes(job.status)) return false;
  store.updatePostJob(id, { status: POST_STATUS.QUEUED, note: "", endedAt: 0 });
  onChange();
  return true;
}

/** Which devices could take a job right now — used by the UI to explain an idle
 *  queue ("3 jobs waiting, every phone is paused" is a different problem from
 *  "3 jobs waiting, nothing is running"). */
export async function capacity() {
  const online = new Set(await adb.onlineSerials());
  const rows = store.devices();
  return {
    devices: rows.length,
    online: rows.filter((d) => online.has(d.serial)).length,
    usable: rows.filter((d) => online.has(d.serial) && !d.paused).length,
    paused: rows.filter((d) => d.paused).length,
  };
}
