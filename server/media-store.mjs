// Local media output — order numbers, per-order folders, and the "Connect" log that
// ties an order number back to its product/link/final file. Kept separate from
// store.mjs (that's the app's own JSON db) because this module writes real media
// files to a user-visible folder, not the app's internal state.

import { writeFileSync, readFileSync, mkdirSync, existsSync, readdirSync, rmSync, renameSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { homedir } from "node:os";
import * as store from "./store.mjs";

// Overridable so a throwaway test bridge never writes into the operator's real
// Documents folder — same pattern as store.mjs's DATA_DIR.
export const MEDIA_DIR = process.env.GENCLIP_MEDIA_DIR
  || join(homedir(), "Documents", "GenClip Studio", "Generated Media");

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

function randomLetters(n) {
  let out = "";
  for (let i = 0; i < n; i += 1) out += LETTERS[Math.floor(Math.random() * LETTERS.length)];
  return out;
}

function randomDigits(n) {
  let out = "";
  for (let i = 0; i < n; i += 1) out += Math.floor(Math.random() * 10);
  return out;
}

/**
 * `XX-XXXX-XXX` — 2 random English letters, a persisted 4-digit sequence (so files
 * sort in creation order), 3 random digits (collision safety — two orders created in
 * the same tick still get distinct numbers). English letters/digits only, no Thai, so
 * the number is always a safe filename/folder name on any filesystem.
 */
export function genOrderNumber() {
  const seq = store.nextOrderSeq();
  return `${randomLetters(2)}-${String(seq).padStart(4, "0")}-${randomDigits(3)}`;
}

// Where a clip came from. Two values only, and they are the folder suffix as well
// as the label, so there is one spelling of this in the whole app rather than a
// mapping table to keep in step.
export const SOURCE = Object.freeze({ SHOPEE: "SP", TIKTOK: "TTK" });
const SOURCES = [SOURCE.SHOPEE, SOURCE.TIKTOK];

/** A product's source, from whatever the record happens to carry. Shopee is the
 *  default because everything predating the showcase page is Shopee. */
export function sourceOf(product) {
  if (!product) return SOURCE.SHOPEE;
  if (product.source === "tiktok-showcase") return SOURCE.TIKTOK;
  if (String(product.id || "").startsWith("tiktok_")) return SOURCE.TIKTOK;
  return SOURCE.SHOPEE;
}

export function normaliseSource(value) {
  return String(value || "").toUpperCase() === SOURCE.TIKTOK ? SOURCE.TIKTOK : SOURCE.SHOPEE;
}

/**
 * Per-source folder paths, created on demand.
 *
 * Category-first (matches ref1's shipped layout), files inside named by order
 * number — not one subfolder per order. The `-SP` / `-TTK` suffix splits the two
 * product sources apart at every level, so a Shopee clip and a TikTok clip never
 * share a folder: they are posted to different places, by different pages, and
 * mixing them means every list has to filter before it can show anything.
 */
export function orderPaths(orderNumber, source = SOURCE.SHOPEE) {
  const sfx = normaliseSource(source);
  const paths = {
    imagesDir: join(MEDIA_DIR, `images-${sfx}`),
    videoDir: join(MEDIA_DIR, `video-${sfx}`),
    videoFinalDir: join(MEDIA_DIR, `video-final-${sfx}`),
    connectDir: join(MEDIA_DIR, `connect-${sfx}`),
  };
  for (const dir of Object.values(paths)) mkdirSync(dir, { recursive: true });
  return paths;
}

/** Every source's paths at once — for readers (the library, cleanup) that have to
 *  look everywhere rather than at one product's folder. */
export function allOrderPaths() {
  return SOURCES.map((s) => ({ source: s, ...orderPaths("", s) }));
}

/**
 * Move anything left in the old un-suffixed folders into the Shopee set.
 *
 * Everything that existed before the split was Shopee — the showcase page is
 * newer than every file in there. Run once at boot; a second run finds nothing.
 * Files are MOVED, never copied: two copies of the same clip in two folders is
 * how a library ends up double-counting and a delete leaves half of it behind.
 */
export function migrateLegacyMediaFolders() {
  const moved = [];
  const failed = [];
  const pairs = [
    ["images", `images-${SOURCE.SHOPEE}`],
    ["video", `video-${SOURCE.SHOPEE}`],
    ["video-final", `video-final-${SOURCE.SHOPEE}`],
    ["connect", `connect-${SOURCE.SHOPEE}`],
  ];
  for (const [from, to] of pairs) {
    const src = join(MEDIA_DIR, from);
    if (!existsSync(src)) continue;
    let names = [];
    try { names = readdirSync(src); } catch { continue; }
    if (!names.length) continue;
    const dest = join(MEDIA_DIR, to);
    mkdirSync(dest, { recursive: true });
    for (const name of names) {
      const target = join(dest, name);
      // Never overwrite: a name already in the destination is the same order
      // number, and the newer file is the one already in the new layout.
      if (existsSync(target)) continue;
      try {
        renameSync(join(src, name), target);
        moved.push(`${from}/${name}`);
      } catch (err) {
        // NOT a bare catch. The first version swallowed everything here, and what
        // it swallowed was a ReferenceError for renameSync — so the migration
        // reported "moved 0 files" and looked like there had been nothing to move.
        failed.push(`${from}/${name}: ${err.message || err}`);
      }
    }
  }
  return { moved, failed };
}

// ── reference photos ────────────────────────────────────────────────────────
// The photos a job generates from are Shopee CDN URLs. Generating straight from
// those makes the job depend on Shopee still serving that exact file at the
// moment it runs — which can be hours after it was queued, and is not true if the
// seller swapped the photo or the listing came down. It also re-fetches the same
// three images on every Flow "room switch", several times per job.
//
// So a copy is taken once, when the job is queued, and everything downstream
// reads the local file. The URL is kept beside it purely as a fallback for a copy
// that later goes missing.
//
// THE COPY BELONGS TO THE JOB, keyed by order number — not to the product.
// The first version keyed it by product and deleted it with the product, which
// broke the ordinary way of working: search, send to the queue, clear the search
// list. That last step took the photos out from under jobs that were still
// waiting to run, from behind a confirm box that says it only removes the product
// from the app's own list. A queued job now owns its photos outright and nothing
// on the ค้นหาสินค้า page can touch them.
const REF_IMAGES = "ref-images";

/** Where reference copies live. Flat and named by order number, matching the
 *  layout orderPaths() uses for everything else. */
export function refImagesDir() {
  const dir = join(MEDIA_DIR, REF_IMAGES);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** An order number is app-generated (`AB-0012-345`), but it reaches this module
 *  as a string and a filename is not the place to find out it was not. */
function safeSegment(id) {
  return String(id || "unknown").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "unknown";
}

function extensionFor(url, contentType = "") {
  const fromType = /jpeg|jpg/i.test(contentType) ? ".jpg"
    : /png/i.test(contentType) ? ".png"
      : /webp/i.test(contentType) ? ".webp" : "";
  if (fromType) return fromType;
  const m = String(url).split("?")[0].match(/\.(jpe?g|png|webp)$/i);
  return m ? `.${m[1].toLowerCase()}` : ".jpg";
}

/**
 * Copy this job's reference photos to disk and return their paths.
 *
 * A URL that cannot be fetched THROWS, naming the image. The caller is the submit
 * path and refusing there is the entire point: a failure the operator is looking
 * at beats one they find in a log three hours later.
 */
export async function ensureJobImages(orderNumber, urls = [], signal) {
  const dir = refImagesDir();
  const stem = safeSegment(orderNumber);
  const out = [];
  for (let i = 0; i < urls.length; i += 1) {
    const url = String(urls[i] || "").trim();
    if (!url) continue;
    // Already a local file — a record written by hand, or a re-queue that was
    // handed paths rather than URLs.
    if (!/^https?:|^data:/i.test(url)) {
      if (existsSync(url)) { out.push(url); continue; }
      throw new Error(`ไฟล์รูปสินค้าหายไปจากเครื่อง: ${url}`);
    }
    let res;
    try {
      res = await fetch(url, { signal });
    } catch (err) {
      throw new Error(`โหลดรูปสินค้าไม่ได้ (${err.message || err}): ${url}`);
    }
    if (!res.ok) throw new Error(`โหลดรูปสินค้าไม่ได้ (HTTP ${res.status}): ${url}`);
    const dest = join(dir, `${stem}-${i + 1}${extensionFor(url, res.headers.get("content-type") || "")}`);
    writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
    out.push(dest);
  }
  return out;
}

/** Drop one job's reference copies. Called when the JOB is removed from the
 *  queue — never when a product is deleted, which is the whole point of keying
 *  them this way. */
export function removeJobImages(orderNumber) {
  const stem = `${safeSegment(orderNumber)}-`;
  let removed = 0;
  try {
    for (const name of readdirSync(join(MEDIA_DIR, REF_IMAGES))) {
      if (!name.startsWith(stem)) continue;
      try { rmSync(join(MEDIA_DIR, REF_IMAGES, name), { force: true }); removed += 1; } catch { /* locked */ }
    }
  } catch { /* folder not created yet */ }
  return removed;
}

/** Download a remote URL (or decode a `data:` URI) straight to a local file. No
 *  manual redirect/SSRF handling needed — unlike a public-facing app, every URL here
 *  was just handed back to us by Google's own Flow API, not supplied by an outside
 *  user, and Node's fetch already follows redirects by default. */
export async function downloadToFile(url, destPath, signal) {
  if (url.startsWith("data:")) {
    const comma = url.indexOf(",");
    const meta = url.slice(5, comma);
    const bytes = meta.includes("base64")
      ? Buffer.from(url.slice(comma + 1), "base64")
      : Buffer.from(decodeURIComponent(url.slice(comma + 1)), "utf8");
    writeFileSync(destPath, bytes);
    return destPath;
  }
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`download failed (HTTP ${res.status}): ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  writeFileSync(destPath, buf);
  return destPath;
}

/** Turn an absolute path under MEDIA_DIR into the `/media/...` URL server.mjs serves
 *  it at — lets the video-preview popup play the LOCAL downloaded file (what the
 *  operator actually asked for) instead of the remote Flow URL, which can expire or
 *  need a Google-authed tab to open. Empty string if the path isn't under MEDIA_DIR
 *  at all (shouldn't happen — every caller here builds paths from orderPaths()). */
export function mediaUrlFor(absolutePath) {
  const rel = relative(MEDIA_DIR, absolutePath);
  if (!rel || rel.startsWith("..") || rel.startsWith(sep)) return "";
  return `/media/${rel.split(sep).map(encodeURIComponent).join("/")}`;
}

// ── the post caption ────────────────────────────────────────────────────────
// Shopee's caption box on the phone cuts Thai text at 150 characters — measured
// on the real posting form, where a 146-character Thai caption showed "146/150",
// so a Thai vowel/tone mark costs one character exactly like a consonant and
// there is no separate byte budget hiding behind it. Past 150 Shopee silently
// drops the tail, which is how a caption gets posted ending mid-word.
//
// Cutting it HERE instead is the whole point: the operator sees the 150 they
// typed, the connect log holds exactly what will be on the post, and the phone
// side never has to guess whether what it is pasting will survive.
export const CAPTION_MAX = 150;

/**
 * An operator-typed caption, trimmed to what Shopee will actually keep.
 *
 * Sliced by CODE POINT, not by `.length`: an emoji is a surrogate pair and
 * cutting a string at 150 code units can land in the middle of one, which posts
 * as a replacement glyph rather than as a shorter caption. Emoji in a Thai
 * selling caption is the norm, not an edge case.
 */
export function cleanCaption(value) {
  const text = String(value ?? "").replace(/\r\n/g, "\n").trim();
  return Array.from(text).slice(0, CAPTION_MAX).join("");
}

/**
 * The per-order "Connect" log — what an order number actually is: product, link,
 * caption, scenes, and which file is the final video. One JSON file per order.
 *
 * This is the file the phone-posting side reads to fill Shopee's post form, so
 * every key here is something that form needs:
 *
 *   orderNumber, productId, productName  — which order/product this is
 *   productUrl   the affiliate link that goes in the post. COPIED ONTO THE JOB
 *                when it is queued (bridge.mjs), never looked up at write time:
 *                the product row can be deleted while the job waits.
 *   caption      what to type in the caption box, already cut to CAPTION_MAX
 *   aiLabel      whether to switch on "ครีเอเตอร์เพิ่มป้ายกำกับ AI ไปยังเนื้อหานี้".
 *                true only for Google Flow output (runner.mjs); a re-cut of real
 *                buyer footage is false (merge-runner.mjs). Getting this wrong is
 *                a false declaration to the platform, not a cosmetic slip.
 *   videoModel, sceneCount, textMode, character, scenes — how it was made
 *   finalVideo   the file to upload
 *   status, createdAt, finishedAt
 *
 * Two writers, one shape: server/runner.mjs (Flow) and server/merge-runner.mjs
 * (ffmpeg re-cut). A reader must not have to know which one wrote the file.
 */
export function writeConnectLog(orderNumber, payload, source = SOURCE.SHOPEE) {
  const { connectDir } = orderPaths(orderNumber, source);
  const dest = join(connectDir, `${orderNumber}.json`);
  writeFileSync(dest, JSON.stringify({ orderNumber, ...payload }, null, 2), "utf8");
  return dest;
}

/** One order's connect log, or null if it has none yet (the job has not finished,
 *  or never ran). Never throws on a half-written file — a log that cannot be
 *  parsed is treated as absent so a reader can go on. */
export function readConnectLog(orderNumber, source = SOURCE.SHOPEE) {
  const dest = join(MEDIA_DIR, `connect-${normaliseSource(source)}`, `${orderNumber}.json`);
  try { return JSON.parse(readFileSync(dest, "utf8")); } catch { return null; }
}

/**
 * Merge a change into an EXISTING connect log. Returns the file path, or "" when
 * there is no log to patch.
 *
 * For editing a caption after the video was already produced. The log is written
 * once, when the job finishes, so a caption typed a minute later would otherwise
 * live only in the app's own db while the file the phone reads still said the old
 * thing — the two disagreeing is worse than either one being wrong.
 *
 * It deliberately REFUSES to create a file: a connect log for an order that never
 * produced a video would put a row with no video in front of the posting side.
 */
export function patchConnectLog(orderNumber, patch, source = SOURCE.SHOPEE) {
  const existing = readConnectLog(orderNumber, source);
  if (!existing) return "";
  return writeConnectLog(orderNumber, { ...existing, ...patch }, source);
}
