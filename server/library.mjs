// The finished-video library: what is actually on disk in video-final/.
//
// Read from the FILESYSTEM, not from the job history. Those two disagree in both
// directions and only one of them is what the operator can post:
//
//   - a job can be recorded "done" and its file later moved or deleted by hand,
//     leaving a library row that plays nothing;
//   - a file can arrive without a job — an older run, a manual render, a copy
//     from another machine — and would never appear in a history-driven list.
//
// The history is still joined in where it exists, because it carries the product
// name and the source path that a bare filename cannot.

import { readdirSync, statSync, rmSync } from "node:fs";
import { basename, extname, join } from "node:path";
import * as store from "./store.mjs";
import { allOrderPaths, mediaUrlFor } from "./media-store.mjs";

const VIDEO_EXT = new Set([".mp4", ".mov", ".webm", ".m4v"]);

/** Order number as it appears in a filename: `AB-0012-345-merge.mp4`. */
function orderFromName(name) {
  const m = name.match(/^([A-Z]{2}-\d{4}-\d{3})/);
  return m ? m[1] : "";
}

/**
 * Every finished video, newest first.
 *
 * `posted` is a per-destination record kept in the store, because "has this clip
 * gone out" is the one question the page exists to answer and it cannot be
 * derived from the file: the same video is posted to Shopee and TikTok
 * separately, and re-posting one is a normal thing to want.
 */
export function list() {
  // Both sources, because the folders are split (video-final-SP / video-final-TTK)
  // and this page is the one place that shows everything. A row remembers WHICH
  // folder it came from, so a delete or a reveal goes to the right one — deriving
  // it from the filename later would be guessing.
  const found = [];
  for (const { source, videoFinalDir } of allOrderPaths()) {
    let names = [];
    try { names = readdirSync(videoFinalDir); } catch { continue; }
    for (const name of names) found.push({ source, dir: videoFinalDir, name });
  }
  if (!found.length) return [];       // the folders appear on the first render

  const byOrder = new Map();
  for (const h of store.history()) {
    if (h.orderNumber && !byOrder.has(h.orderNumber)) byOrder.set(h.orderNumber, h);
  }
  const posts = store.videoPosts();

  const rows = [];
  for (const { source, dir, name } of found) {
    if (!VIDEO_EXT.has(extname(name).toLowerCase())) continue;
    const path = join(dir, name);
    let st;
    try { st = statSync(path); } catch { continue; }
    if (!st.isFile()) continue;

    const orderNumber = orderFromName(name);
    const job = byOrder.get(orderNumber);
    rows.push({
      id: name,                      // the filename IS the identity here
      name,
      path,
      url: mediaUrlFor(path),
      bytes: st.size,
      madeAt: st.mtimeMs,
      orderNumber,
      // Whatever the job knew, when there is a job. A file with no history row is
      // listed with an empty title rather than hidden.
      title: job?.productName || job?.name || "",
      // WHERE THE PRODUCT CAME FROM — "SP" or "TTK" — taken from the folder the
      // file is actually in, not from the job history: a file can outlive its job
      // row, and the folder is the thing that is still true.
      source,
      posted: posts[name] || {},
    });
  }
  return rows.sort((a, b) => b.madeAt - a.madeAt);
}

export function find(id) {
  return list().find((r) => r.id === id) || null;
}

/** Delete the file. Returns false when it was already gone, which is not an
 *  error — two windows deleting the same row is a race, not a failure. */
export function remove(id) {
  const row = find(id);
  if (!row) return false;
  try {
    rmSync(row.path, { force: true });
  } catch (err) {
    throw new Error(`ลบไฟล์ไม่สำเร็จ: ${err.message}`);
  }
  store.clearVideoPost(id);
  store.log(`ลบวิดีโอ ${basename(row.path)}`);
  return true;
}

/** Record that a clip went out to one destination. */
export function markPosted(id, where, extra = {}) {
  const row = find(id);
  if (!row) throw new Error("ไม่พบวิดีโอนี้");
  return store.recordVideoPost(id, where, extra);
}

/** Counts for the page header, computed from the same rows the table shows so the
 *  two can never disagree. */
export function summary() {
  const rows = list();
  const bytes = rows.reduce((n, r) => n + r.bytes, 0);
  return {
    total: rows.length,
    bytes,
    posted: rows.filter((r) => Object.keys(r.posted).length).length,
    unposted: rows.filter((r) => !Object.keys(r.posted).length).length,
  };
}
