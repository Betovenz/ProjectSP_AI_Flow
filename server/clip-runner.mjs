// The ดึงคลิปรีวิว queue — one product at a time, from card to finished log entry.
//
// Per job: ask the extension for the product's review videos, download them,
// then have an LLM write the caption + hashtags the post step will use. The
// finished job IS the log js entry; nothing else has to be assembled later.
//
// Three things here are ports of ref4 (ref/shopee-finder src/content.js), and all
// three exist because it already learned them the hard way:
//
//   1. A verify/captcha page HALTS THE WHOLE QUEUE, it does not fail one job.
//      ref4 sets `vcHalted` and stops. Continuing would fire the next request into
//      the same wall and turn a solvable "go click the checkbox" into a ban.
//   2. The gap between products is a RANDOM RANGE, not a constant. A fixed
//      interval is the signature that trips the verify page in the first place.
//   3. A product with zero review clips is a NORMAL OUTCOME, not an error. Most
//      Shopee products have none. It gets its own stage so the retry-failed button
//      does not keep re-scanning products that will never have clips.

import { join } from "node:path";
import { mkdirSync, existsSync } from "node:fs";

import { ACTION } from "../shared/protocol.mjs";
import * as store from "./store.mjs";
import { raiseHalt, clearHalt, isHalted, isVerify, haltState } from "./shopee-halt.mjs";
import * as ext from "./ext-link.mjs";
import * as shopee from "./shopee.mjs";
import * as ai from "./ai.mjs";
import { MEDIA_DIR, downloadToFile } from "./media-store.mjs";
import { inspect } from "./ffmpeg.mjs";

const { CLIP_STAGE } = store;

let draining = false;
let stopRequested = false;
// The captcha halt used to live here, which meant a wall hit by autosearch or by
// the commission lookup left THIS queue happily pulling into it. It is one wall,
// so it is now one piece of state — see server/shopee-halt.mjs.
const jobControllers = new Map();

export function clipState() {
  const jobs = store.clipJobs();
  const count = (s) => jobs.filter((j) => j.status === s).length;
  return {
    draining,
    stopping: stopRequested,
    halted: haltState().halted,
    haltReason: haltState().reason,
    queued: count(CLIP_STAGE.QUEUED),
    running: count(CLIP_STAGE.PULLING) + count(CLIP_STAGE.CAPTIONING),
    done: count(CLIP_STAGE.DONE),
    noclip: count(CLIP_STAGE.NOCLIP),
    failed: count(CLIP_STAGE.FAILED) + count(CLIP_STAGE.CAPTCHA),
    seen: store.seenCount(),
  };
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("cancelled by user")); }, { once: true });
});

function jitter(cfg) {
  const lo = Math.max(0, Number(cfg.delayMin) || 0);
  const hi = Math.max(lo, Number(cfg.delayMax) || lo);
  return Math.round((lo + Math.random() * (hi - lo)) * 1000);
}

/**
 * Pull one product's review clips and caption them.
 * Throws only on a real failure; "no clips" returns a result saying so.
 */
async function runClipJob(job, onChange, signal) {
  const cfg = store.settings().remix || {};
  const limit = Math.max(1, Math.min(20, Number(cfg.videoCount) || 6));
  const setJob = (patch) => { store.updateClipJob(job.id, patch); onChange(); };

  store.log(`clips: ${job.name?.slice(0, 44) || job.itemid} - ขอ ${limit} คลิป`, "info", {
    stage: "clips.pull", itemid: job.itemid, limit,
  });

  const payload = await ext.command(ACTION.SHOPEE_REVIEWS, {
    shopid: job.shopid, itemid: job.itemid, limit,
  }, 120_000);

  const found = Array.isArray(payload?.videos) ? payload.videos : [];
  const scannedRatings = Number(payload?.scannedRatings) || 0;
  setJob({ scannedRatings, foundCount: found.length });

  if (!found.length) {
    return { videos: [], scannedRatings, noclip: true };
  }

  // Downloaded here, now, rather than at merge time: Shopee's clip URLs are
  // short-lived signed links and a merge queued from this pool may not run for
  // an hour.
  const dir = join(MEDIA_DIR, "review-clips", `${job.shopid}_${job.itemid}`);
  mkdirSync(dir, { recursive: true });

  const videos = [];
  const failed = [];
  for (let i = 0; i < found.length; i += 1) {
    if (signal.aborted) throw new Error("cancelled by user");
    const v = found[i];
    const dest = join(dir, `rv-${String(i + 1).padStart(2, "0")}.mp4`);
    try {
      if (!existsSync(dest)) await downloadToFile(v.url, dest, signal);
      const info = await inspect(dest, signal);
      videos.push({
        url: v.url,
        path: dest,
        file: `rv-${String(i + 1).padStart(2, "0")}.mp4`,
        seconds: Math.max(1, Math.round(info.duration || v.duration || 8)),
        hasAudio: Boolean(info.hasAudio),
        stars: Number(v.stars) || 0,
        comment: String(v.comment || ""),
        author: String(v.author || ""),
        cover: shopee.imageUrl(v.cover || ""),
      });
    } catch (err) {
      if (signal.aborted) throw err;
      failed.push({ url: v.url, reason: err.message });
    }
    setJob({ videos, pulled: videos.length });
  }

  if (!videos.length) {
    // Every download failed. That is a real error, not "this product has none" —
    // the clips exist, we just could not get them.
    throw new Error(`โหลดคลิปไม่สำเร็จทั้ง ${found.length} อัน — ${failed[0]?.reason || "ไม่ทราบสาเหตุ"}`);
  }

  // Caption last, so a caption failure never costs the clips that were already
  // downloaded — the job lands as done-without-caption and one button rewrites it.
  setJob({ status: CLIP_STAGE.CAPTIONING, failedDownloads: failed.length });
  let caption = "";
  let hashtags = [];
  let captionBy = "";
  let captionError = "";
  try {
    const out = await ai.caption({
      product: { name: job.name, itemid: job.itemid, categories: job.categories || [] },
      comments: videos.map((v) => v.comment),
      signal,
    });
    caption = out.caption;
    hashtags = out.hashtags;
    captionBy = `${out.provider}/${out.model}`;
  } catch (err) {
    if (signal.aborted) throw err;
    captionError = err.message;
    store.log(`clips: เขียนแคปชั่นไม่สำเร็จ (${job.itemid}) - ${err.message}`, "warn", { stage: "clips.caption.failed" });
  }

  return { videos, scannedRatings, caption, hashtags, captionBy, captionError, failedDownloads: failed.length };
}

/** Start draining the clip queue. Safe to call repeatedly. */
export function startClips(onChange = () => {}, onProductDone = () => {}) {
  if (draining) return false;
  if (isHalted()) return false;
  draining = true;
  stopRequested = false;
  store.log("clips: queue started");
  onChange();

  (async () => {
    let first = true;
    for (;;) {
      if (stopRequested || isHalted()) break;
      const job = store.claimNextClipJob();
      if (!job) break;

      const controller = new AbortController();
      jobControllers.set(job.id, controller);
      onChange();

      try {
        // Space out the products, but not before the first one — the operator
        // just pressed start and should see it move.
        if (!first) await sleep(jitter(store.settings().remix || {}), controller.signal);
        first = false;

        const out = await runClipJob(job, onChange, controller.signal);
        const cfg = store.settings().remix || {};

        if (out.noclip) {
          store.updateClipJob(job.id, {
            status: CLIP_STAGE.NOCLIP, finishedAt: Date.now(),
            error: `สแกนรีวิว ${out.scannedRatings} รายการ ไม่มีคลิปเลย`,
          });
          store.markSeenItem(job.itemid);
          store.log(`clips: ${job.name?.slice(0, 40) || job.itemid} - ไม่มีคลิปรีวิว (สแกน ${out.scannedRatings})`, "warn",
            { stage: "clips.noclip", itemid: job.itemid });
          // Nothing downstream can use a product with no footage. Dropping it
          // keeps the queue readable instead of accumulating dead cards.
          if (cfg.dropNoClip) store.clearClipJobs([job.id]);
        } else {
          store.updateClipJob(job.id, {
            status: CLIP_STAGE.DONE, finishedAt: Date.now(),
            videos: out.videos, caption: out.caption, hashtags: out.hashtags,
            captionBy: out.captionBy, captionError: out.captionError,
            scannedRatings: out.scannedRatings, failedDownloads: out.failedDownloads,
          });
          store.markSeenItem(job.itemid);
          // Clips also join the shared review pool, so the Merge page sees them
          // exactly like anything pulled by hand.
          store.addReviewClips(out.videos.map((v) => ({
            productId: job.productId || "", productName: job.name,
            shopid: job.shopid, itemid: job.itemid,
            url: v.url, path: v.path, seconds: v.seconds, hasAudio: v.hasAudio,
            stars: v.stars, comment: v.comment, author: v.author, cover: v.cover,
          })));
          store.log(`clips: ${job.name?.slice(0, 40) || job.itemid} - ${out.videos.length} คลิป${out.caption ? " + แคปชั่น" : ""}`,
            "info", { stage: "clips.done", itemid: job.itemid, videos: out.videos.length });
          // The clips are in the shared pool now, so a card exists on the Merge
          // page. Whether that card starts rendering immediately is the bridge's
          // call (auto-merge), not this runner's.
          try { onProductDone(job); } catch { /* a hook must never kill the queue */ }
        }
      } catch (err) {
        const cancelled = /cancelled/i.test(err.message);
        const verify = !cancelled && isVerify(err.message);
        store.updateClipJob(job.id, {
          status: cancelled ? CLIP_STAGE.QUEUED : (verify ? CLIP_STAGE.CAPTCHA : CLIP_STAGE.FAILED),
          error: cancelled ? "" : err.message,
          finishedAt: cancelled ? undefined : Date.now(),
        });
        if (verify) {
          // ref4's rule: stop everything. The next request would hit the same
          // wall, and hammering a verify page is how an account gets banned.
          raiseHalt(err.message, "ดึงคลิปรีวิว");
          store.log(`clips: หยุดทั้งคิว — Shopee ขอยืนยันตัวตน (${job.itemid}). เปิดแท็บ shopee.co.th ยืนยันแล้วกด "ดึงข้อมูลต่อ"`,
            "error", { stage: "clips.captcha", itemid: job.itemid });
        } else if (!cancelled) {
          store.log(`clips: ${job.name?.slice(0, 40) || job.itemid} - ${err.message}`, "error",
            { stage: "clips.failed", itemid: job.itemid });
        }
      }
      jobControllers.delete(job.id);
      onChange();
    }
    draining = false;
    stopRequested = false;
    jobControllers.clear();
    store.log(isHalted() ? "clips: queue halted" : "clips: queue idle", "warn");
    onChange();
  })();

  return true;
}

export function stopClips() {
  if (!draining) return false;
  stopRequested = true;
  for (const c of jobControllers.values()) c.abort();
  store.log("clips: stopping…", "warn");
  return true;
}

export function cancelClipJob(id) {
  const c = jobControllers.get(id);
  if (!c) return false;
  c.abort();
  return true;
}

/**
 * Clear the captcha halt. Called after the operator says they have verified —
 * the halt is a deliberate wall, so only an explicit action takes it down.
 */
export function resumeClips(onChange = () => {}, onProductDone = () => {}) {
  if (!isHalted()) return false;
  clearHalt();
  // The job that hit the wall goes back in the queue with everything else.
  store.retryClipJobs();
  store.log("clips: ทำต่อหลังยืนยันตัวตน", "info", { stage: "clips.resume" });
  startClips(onChange, onProductDone);
  return true;
}

/** Rewrite one finished job's caption, e.g. because the first one missed. */
export async function recaptionClipJob(id) {
  const job = store.clipJob(id);
  if (!job) throw new Error("ไม่พบงานนี้ในคิว");
  if (!job.videos?.length) throw new Error("งานนี้ยังไม่มีคลิป — เขียนแคปชั่นไม่ได้");
  const out = await ai.caption({
    product: { name: job.name, itemid: job.itemid, categories: job.categories || [] },
    comments: job.videos.map((v) => v.comment),
  });
  return store.updateClipJob(id, {
    caption: out.caption, hashtags: out.hashtags,
    captionBy: `${out.provider}/${out.model}`, captionError: "",
  });
}
