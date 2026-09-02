// GenClip bridge — serves the web UI, brokers commands to the extension, and runs
// the generate queue. Loopback only: nothing here should be reachable off the machine.
//
// Ported from ref1 (ProjectSP_AI_Flow/server/server.mjs) with two structural
// changes for this app:
//   1. `start()` is exported instead of the module listening on import, so the
//      Electron main process can host the bridge in-process (electron/main.js)
//      while `npm run bridge` still runs it standalone against a real browser.
//   2. The generate config moved from one global settings blob to named prompt
//      presets (server/store.mjs) — job submit reads the ACTIVE preset.

import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { createReadStream, writeFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { basename, extname, join, normalize, dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

import { ACTION, DEFAULT_PORT, PORT_SCAN_SPAN, JOB, SERVICE } from "../shared/protocol.mjs";
import {
  FLOW_IMAGE_MODELS, videoModelsForTier, videoModel, DEFAULT_VIDEO_MODEL,
  DEFAULT_IMAGE_MODEL, STYLE_OPTIONS, DIRECTION_FIELDS, ASPECTS_VIDEO,
  TEXT_MODES, DEFAULT_TEXT_MODE, MAX_CONCURRENCY, DEFAULT_CONCURRENCY, CONCURRENT_SAFE_MODELS,
} from "../shared/catalog.mjs";
import { buildPrompt } from "../shared/prompt.mjs";
import * as store from "./store.mjs";
import * as ext from "./ext-link.mjs";
import * as shopee from "./shopee.mjs";
import { startQueue, requestStop, runnerState, testGenerateImage, checkFlowConnection, cancelJob } from "./runner.mjs";
import { genOrderNumber, MEDIA_DIR, downloadToFile, mediaUrlFor } from "./media-store.mjs";
import { probe as probeFfmpeg, inspect } from "./ffmpeg.mjs";
import { startMerge, stopMerge, cancelMergeJob, mergeState } from "./merge-runner.mjs";
import * as aiKeys from "./ai.mjs";
import { startClips, stopClips, cancelClipJob, resumeClips, recaptionClipJob, clipState } from "./clip-runner.mjs";
import {
  parseKeywords, startAiSearch, stopAiSearch, aiSearchState,
  runManualSearch, stopManualSearch, manualSearchState,
} from "./autosearch.mjs";
import * as tts from "./tts.mjs";
import * as fxLib from "./fx.mjs";
import { canRenderText, NO_RENDERER_REASON, TEMPLATES } from "./text-render.mjs";
import {
  canPickFolder, inspectFolder, pickFolder, SOUND_DIR, NO_PICKER_REASON,
  canOpenFolder, openFolder,
} from "./frames.mjs";
import { haltState, raiseHalt, clearHalt, isHalted, isVerify, onHaltChange } from "./shopee-halt.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolvePath(HERE, "..");
const HOST = "127.0.0.1";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

// ------------------------------------------------------------ SSE fan-out to the UI
const uiClients = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of uiClients) {
    try { res.write(payload); } catch { uiClients.delete(res); }
  }
}

onHaltChange(() => pushState());

function pushState() {
  broadcast("state", snapshot());
}

/**
 * Cap a queue for the snapshot without ever hiding work that has not run.
 *
 * The store holds these newest-first while the runners claim the oldest first, so
 * a plain slice keeps the wrong end: with 600 jobs the page would show the 500
 * that run LAST. This returns run order (oldest first) with every unfinished job
 * kept, and the remaining budget spent on the most recently finished ones — a
 * cap on history, never on the queue itself.
 */
function queueSlice(list, cap, isDone = (j) => j.status === "done" || j.status === "cancelled") {
  const runOrder = list.slice().reverse();
  const pending = runOrder.filter((j) => !isDone(j));
  if (pending.length >= cap) return pending;
  const finished = runOrder.filter(isDone);
  return [...finished.slice(-(cap - pending.length)), ...pending]
    .sort((x, y) => (x.createdAt || 0) - (y.createdAt || 0));
}

function snapshot() {
  const s = store.settings();
  return {
    service: SERVICE,
    version: APP_VERSION,
    mediaDir: MEDIA_DIR,
    // Shown on the ตั้งค่า page so the operator can find (and back up) the file
    // their API keys and queue live in.
    dataDir: store.DATA_DIR,
    ext: ext.extStatus(),
    runner: runnerState(),
    // API keys NEVER leave the bridge. This snapshot goes out over SSE on every
    // state change — to every connected renderer, into the log panel's memory,
    // into anything watching the stream — so the keys are replaced by a
    // has/hasn't boolean per provider. The UI only ever needs to know whether a
    // field is filled, and it can write a new value without reading the old one.
    settings: { ...s, ai: { ...s.ai, keys: aiKeys.keyPresence() } },
    presets: store.presets(),
    activePresetId: store.activePreset().id,
    products: store.products(),
    // Most recent keyword search only — enough for the ค้นหาสินค้า page to still
    // show its results after a reload, without shipping the whole history on
    // every state push (it goes out on EVERY event, so size matters here).
    lastSearch: store.searches()[0] || null,
    // Every capped list below is sliced in RUN ORDER — oldest first, because that
    // is the end the runners work from. Sliced the other way (newest first, which
    // is how the store holds them) a long queue hides exactly the jobs that are
    // about to start, and the page shows the ones that will run last.
    //
    // The caps are still real: this snapshot goes out on EVERY state change, and a
    // job is ~190 bytes, so 500 of them is ~95KB per push. `*Total` carries the
    // true count so the page can say when it is not showing everything.
    jobs: queueSlice(store.jobs(), 500),
    jobsTotal: store.jobs().length,
    mergeJobs: store.mergeJobs().slice(-120).reverse(),
    // Downloaded buyer review clips — everything the Merge page can merge.
    reviewClips: store.reviewClips().slice(-500).reverse(),
    reviewClipsTotal: store.reviewClips().length,
    // The ดึงคลิปรีวิว queue. Capped like the others because this snapshot goes
    // out on EVERY state change, and a finished job carries its whole video list.
    // Already oldest-first in the store, so run order needs no reversing — but
    // the same rule applies: pending first, history only with what is left over.
    clipJobs: queueSlice(store.clipJobs().slice().reverse(), 500,
      (j) => ["done", "noclip", "failed"].includes(j.status)),
    clipJobsTotal: store.clipJobs().length,
    // The queue is a fixed number of slots, so the page can say how full it is —
    // and the AI loop pauses rather than stops when they run out.
    clipSlots: { used: store.clipJobs().length, total: store.CLIP_SLOTS, free: store.clipSlotsFree() },
    clips: clipState(),
    // The captcha wall, shared by every Shopee caller — the page shows one dialog
    // and one resume button for all of them, wherever it was hit.
    shopeeHalt: haltState(),
    aiSearch: aiSearchState(),
    manualSearch: manualSearchState(),
    aiKeywordCount: store.aiKeywords().length,
    clipPresets: store.clipPresets(),
    // What the fx panel needs to describe itself: the effect list, and whether
    // the ones that draw text can run at all in this mode (they need Chromium,
    // which only exists when the app is launched as Electron rather than as a
    // bare bridge).
    fx: {
      keys: fxLib.FX_KEYS,
      labels: fxLib.FX_LABEL,
      needsText: [...fxLib.FX_NEEDS_TEXT],
      canRenderText: canRenderText(),
      noTextReason: canRenderText() ? "" : NO_RENDERER_REASON,
      canPickFolder: canPickFolder(),
      canOpenFolder: canOpenFolder(),
      noPickerReason: canPickFolder() ? "" : NO_PICKER_REASON,
      // Counted on every snapshot rather than cached: the operator drops files
      // into these folders from outside the app, and a stale count is worse than
      // no count — it says the run will work when it will not.
      frameFolders: Object.fromEntries(["top", "bottom", "full"].map((slot) =>
        [slot, inspectFolder(store.settings().merge?.overlay?.[`${slot}Dir`])])),
      // Same reasoning as the frame folders: counted fresh, because the operator
      // fills these from outside the app.
      musicFolders: {
        system: { ...inspectFolder(SOUND_DIR, "audio"), path: SOUND_DIR },
        folder: inspectFolder(store.settings().merge?.musicDir, "audio"),
      },
      templates: TEMPLATES,
    },
    // What each provider falls back to when the model box is left blank. Shipped
    // so the placeholder can name the real default instead of one vendor's model
    // sitting under every vendor's select.
    aiModels: aiKeys.DEFAULT_MODEL,
    tts: {
      providers: tts.TTS_PROVIDERS,
      voices: Object.fromEntries(tts.TTS_PROVIDERS.map((x) => [x, tts.voicesFor(x)])),
      defaultModels: Object.fromEntries(tts.TTS_PROVIDERS.map((x) => [x, tts.defaultModelFor(x)])),
    },
    merge: mergeState(),
    history: store.history().slice(0, 500),
    log: store.logTail(300),
    catalog: {
      imageModels: FLOW_IMAGE_MODELS,
      videoModels: videoModelsForTier(s.flowTier),
      aspects: ASPECTS_VIDEO,
      directionFields: DIRECTION_FIELDS,
      styleOptions: STYLE_OPTIONS,
      textModes: TEXT_MODES,
      sceneRoles: store.SCENE_ROLES,
      maxConcurrency: MAX_CONCURRENCY,
      concurrentSafeModels: CONCURRENT_SAFE_MODELS,
      defaults: {
        videoModel: DEFAULT_VIDEO_MODEL, imageModel: DEFAULT_IMAGE_MODEL,
        textMode: DEFAULT_TEXT_MODE, concurrency: DEFAULT_CONCURRENCY,
      },
    },
  };
}

// Read once at startup so the status bar and the extension handshake report the
// same number the package actually shipped as.
let APP_VERSION = "0.0.0";
try {
  APP_VERSION = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")).version || APP_VERSION;
} catch { /* running from a tree without package.json — version stays 0.0.0 */ }

// ------------------------------------------------------------------- helpers
function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  res.end(text);
}

async function readJsonBody(req, limit = 4 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("payload too large");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("invalid JSON");
  }
}

async function serveStatic(req, res, pathname) {
  // web/ is the site root; shared/ is exposed so the browser imports the SAME
  // catalog/prompt modules the bridge uses.
  const rel = pathname === "/" ? "/index.html" : pathname;
  const base = rel.startsWith("/shared/") ? ROOT : join(ROOT, "web");
  const target = normalize(join(base, rel));
  // Path-traversal guard: the resolved file must stay inside the two allowed roots.
  const allowed = [join(ROOT, "web"), join(ROOT, "shared")];
  if (!allowed.some((dir) => target.startsWith(dir))) {
    return json(res, 403, { error: "forbidden" });
  }
  try {
    const info = await stat(target);
    if (!info.isFile()) throw new Error("not a file");
    const body = await readFile(target);
    res.writeHead(200, {
      "content-type": MIME[extname(target).toLowerCase()] || "application/octet-stream",
      "content-length": body.length,
      "cache-control": "no-store",
    });
    res.end(body);
  } catch {
    json(res, 404, { error: `not found: ${rel}` });
  }
}

// Serves generated images/videos straight from MEDIA_DIR — the video-preview popup
// plays the LOCAL downloaded file through this route rather than the remote Flow
// URL. Range support (HTTP 206) is what lets <video> seek instead of only playing
// start-to-end.
const MEDIA_DIR_NORMALIZED = normalize(MEDIA_DIR);

async function serveMedia(req, res, pathname) {
  const rel = decodeURIComponent(pathname.slice("/media/".length));
  const target = normalize(join(MEDIA_DIR_NORMALIZED, rel));
  if (!target.startsWith(MEDIA_DIR_NORMALIZED)) return json(res, 403, { error: "forbidden" });

  let info;
  try {
    info = await stat(target);
    if (!info.isFile()) throw new Error("not a file");
  } catch {
    return json(res, 404, { error: `not found: ${rel}` });
  }

  const type = MIME[extname(target).toLowerCase()] || "application/octet-stream";
  const range = req.headers.range;
  const match = range && /^bytes=(\d*)-(\d*)$/.exec(range);
  if (match) {
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Number(match[2]) : info.size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || end >= info.size) {
      res.writeHead(416, { "content-range": `bytes */${info.size}` });
      return res.end();
    }
    res.writeHead(206, {
      "content-type": type,
      "content-length": end - start + 1,
      "content-range": `bytes ${start}-${end}/${info.size}`,
      "accept-ranges": "bytes",
      "cache-control": "no-store",
    });
    createReadStream(target, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, {
    "content-type": type,
    "content-length": info.size,
    "accept-ranges": "bytes",
    "cache-control": "no-store",
  });
  createReadStream(target).pipe(res);
}

// --------------------------------------------------------------- route handlers
// Every Shopee call below is an ext.command — the bridge never scrapes a provider
// itself. Flow is different by design: the extension harvests the cookie and the
// reCAPTCHA token, and server/flow-client.mjs makes the HTTP calls (see the
// ACTION comment in shared/protocol.mjs for why).

/**
 * Keyword search — the extension runs Shopee's own search endpoint inside the
 * operator's logged-in tab and hands back raw cards; scoring happens here.
 *
 * The score is RELATIVE to this result set, not an absolute quality claim, which
 * is why the UI always shows the four component bars beside the total.
 */
async function handleSearch(body) {
  const keyword = String(body.keyword || "").trim();
  if (!keyword) throw new Error("enter a keyword first");
  // How many CARDS the operator asked for — not how many rows to fetch. The panel
  // beside it is a set of CONDITIONS on the request, not a filter applied to the
  // answer: asking for 30 products with commission >= 5% has to come back with 30
  // of them, not with "we looked at 30 and 4 qualified". So this keeps reading
  // until it has that many or the source runs out.
  const want = Math.min(Math.max(Number(body.limit) || 60, 10), 120);
  const conds = searchConditions();
  const hasConds = Object.keys(conds).length > 0;
  // Each qualifying product costs some number of rows to find. Reading a fixed
  // multiple is enough in practice and bounds the request: an unfiltered search
  // reads exactly what was asked for, a heavily filtered one reads up to the
  // endpoint's own ceiling.
  const fetchCount = hasConds ? Math.min(want * 6, 200) : want;

  // WHERE to search is decided by the conditions, and by nothing else.
  //
  // Commission exists only on the affiliate offer list — both ref4/shopee-finder
  // and ref5/Shop Tool read it from there and nowhere else, because the www search
  // does not carry it at all. So asking for a commission condition IS asking to
  // search the affiliate catalogue; there is no second question to answer.
  //
  // There used to be a "ดึงค่าคอมฯ" checkbox beside these conditions, which meant
  // the two could disagree: a 5% condition with the box unticked searched www,
  // read every rate as 0, and rejected the entire result set with no explanation.
  const needAffiliate = conds.minCommission > 0 || conds.onlyExtraComm;
  if (needAffiliate) {
    store.log("มีเงื่อนไขค่าคอม — ค้นจากแคตตาล็อก affiliate", "info", { stage: "search.affiliate" });
  }

  store.log(`Shopee search: "${keyword}"${hasConds ? ` (มีเงื่อนไข: ${describeConditions(conds)})` : ""}`);
  let items;
  let looked = 0;

  if (needAffiliate) {
    // SEARCH THE AFFILIATE OFFER LIST DIRECTLY.
    //
    // The old path searched www and then browsed the offer list separately,
    // matching the two by itemid. The two endpoints rank and page differently, so
    // the first N of one barely intersects the first N of the other: almost
    // nothing matched, every rate came back 0, and a "ค่าคอม >= 5%" condition then
    // emptied the whole result set — 29 products in, 0 out.
    //
    // ref4/shopee-finder never had that problem because the offer list is the
    // only place it searches: one call returns name, image, price, monthly sales,
    // rating AND commission on the same row (src/content.js mapItem). Sorted by
    // commission, since that is what the operator ticked the box for.
    const offers = await ext.command(ACTION.SHOPEE_OFFER,
      { keyword, limit: fetchCount, sort: "5" }, 120_000);
    const all = (offers?.items || []).map(shopee.normaliseOfferItem).filter((i) => i.itemid && i.shopid);
    looked = all.length;
    items = all.filter((i) => passesConditions(i, conds));
    if (offers?.verified) {
      store.log("Shopee ขอให้ยืนยันตัวตน (verify/captcha) — ผลได้ไม่ครบ เปิด shopee.co.th ยืนยันก่อนแล้วค้นใหม่", "warn");
      raiseHalt("Shopee ขอยืนยันตัวตนตอนค้นหาจาก affiliate", "หาสินค้า");
    } else if (!looked) {
      // Worth separating from "the conditions were too tight": this keyword is not
      // in the affiliate catalogue at all, and loosening will not help.
      store.log(`ไม่มีสินค้าคำว่า "${keyword}" ในแคตตาล็อก affiliate — ปิด "ดึงค่าคอมฯ ตอนค้นหา" เพื่อค้นทั้งหมด`, "warn");
    }
  } else {
    const raw = await ext.command(ACTION.SHOPEE_SEARCH, {
      keyword, limit: fetchCount,
      newest: Number(body.page || 0) * fetchCount,
      minPrice: Number(body.minPrice) || 0,
      maxPrice: Number(conds.maxPrice) || Number(body.maxPrice) || 0,
    }, 90_000);

    const rawItems = raw?.items || [];
    // One shape diagnostic per search: if normaliseItem could not find an image or
    // a rating, the real key names are then one Log-dock look away instead of a guess.
    if (rawItems.length) store.log(`[debug] ${shopee.describeRawItem(rawItems[0])}`, "debug");
    const all = rawItems.map(shopee.normaliseItem).filter((i) => i.itemid && i.shopid);
    looked = all.length;
    items = all.filter((i) => passesConditions(i, conds));
    const missingImage = items.filter((i) => !i.image).length;
    if (missingImage) {
      store.log(`[debug] ${missingImage}/${items.length} item(s) have no image - see the shape= line above to find the right image field`, "debug");
    }
  }

  // Trim to what was asked for, and say when the source could not supply it —
  // "30 asked, 12 found" is a fact about the catalogue, not a silent short answer.
  const short = hasConds && items.length < want && looked > 0;
  items = items.slice(0, want);
  if (short) {
    store.log(`"${keyword}": อ่าน ${looked} รายการ ตรงเงื่อนไข ${items.length} จากที่ขอ ${want} — คำค้นนี้มีไม่พอ`, "warn");
  }

  const ranked = shopee.rankProducts(items, store.settings().rank);
  store.recordSearch(keyword, ranked);
  store.log(`found ${ranked.length} item(s) for "${keyword}"`, "info", {
    stage: "search.done", keyword, count: ranked.length, source: needAffiliate ? "affiliate" : "search",
  });
  return { keyword, items: ranked };
}

/**
 * Pull buyer review VIDEOS off a product's Shopee comment list and download them,
 * so the Merge Clip page can treat them exactly like clips GenClip generated.
 *
 * Accepts whichever handle the caller has: a scanned product id, a raw
 * shopid/itemid pair, or a pasted product link — the ค้นหาสินค้า page, the Merge
 * page's keyword mode and its paste-a-link mode all end up here.
 *
 * Downloads happen HERE rather than at merge time on purpose: a review clip URL is
 * a signed, short-lived Shopee CDN link, and a merge job queued now may not run for
 * minutes. Fetching once, up front, also means "20 requested, 3 found" is answered
 * before anything is queued instead of halfway through an encode.
 */
async function handleReviews(body = {}) {
  let shopid = String(body.shopid || "");
  let itemid = String(body.itemid || "");
  let product = body.productId ? store.product(body.productId) : null;

  // Same rule as job submit: an id the product store doesn't know is a SEARCH HIT
  // from the ค้นหาสินค้า page, which queues straight off the result list. Adopt it
  // from the last search the bridge already holds rather than trusting a
  // client-supplied product record.
  if (!product && body.productId) {
    const hit = (store.searches()[0]?.items || []).find((h) => h.id === body.productId);
    if (hit) product = store.upsertProduct(shopee.productFromSearchHit(hit));
  }
  if (product) { shopid = product.shopid; itemid = product.itemid; }
  if ((!shopid || !itemid) && body.url) {
    let parsed = shopee.parseProductLink(body.url);
    if (!parsed.ok && parsed.short) {
      const resolved = await ext.command(ACTION.SHOPEE_PRODUCT, { resolveUrl: parsed.url }, 60_000);
      if (resolved?.url) parsed = shopee.parseProductLink(resolved.url);
    }
    if (!parsed.ok) throw new Error(parsed.reason || "อ่านลิงก์สินค้าไม่ออก");
    shopid = parsed.shopid;
    itemid = parsed.itemid;
  }
  if (!shopid || !itemid) throw new Error("ต้องระบุสินค้า (id, ลิงก์ หรือ shopid/itemid)");
  if (!product) product = store.products().find((p) => p.itemid === itemid) || null;

  const limit = Math.max(1, Math.min(20, Number(body.limit) || store.settings().remix?.videoCount || 6));
  const label = product?.name?.slice(0, 40) || `${shopid}/${itemid}`;
  store.log(`reviews: asking Shopee for ${limit} clip(s) - ${label}`, "info", { stage: "reviews.start", shopid, itemid, limit });

  const payload = await ext.command(ACTION.SHOPEE_REVIEWS, { shopid, itemid, limit }, 120_000);
  const found = Array.isArray(payload?.videos) ? payload.videos : [];

  // Never silent about a shortfall: "asked 20, this product has 3" is information
  // the operator needs before they plan a batch, not a quietly smaller result.
  if (found.length < limit) {
    store.log(`reviews: asked for ${limit}, product has ${found.length} (scanned ${payload?.scannedRatings ?? "?"} reviews)`, "warn", {
      stage: "reviews.short", requested: limit, got: found.length,
    });
  }
  if (!found.length) {
    return { clips: [], requested: limit, got: 0, scannedRatings: payload?.scannedRatings || 0, shopid, itemid };
  }

  const dir = join(MEDIA_DIR, "review-clips", `${shopid}_${itemid}`);
  mkdirSync(dir, { recursive: true });

  const clips = [];
  const failed = [];
  for (let i = 0; i < found.length; i += 1) {
    const v = found[i];
    const dest = join(dir, `rv-${String(i + 1).padStart(2, "0")}.mp4`);
    try {
      if (!existsSync(dest)) await downloadToFile(v.url, dest);
      // Probe now so the merge page can show real durations and the runner never
      // asks for a shot longer than its source. A clip ffprobe cannot read is a
      // broken download, and better caught here than inside a filter graph.
      const info = await inspect(dest);
      clips.push({
        productId: product?.id || "",
        productName: product?.name || label,
        shopid, itemid,
        url: v.url,
        path: dest,
        seconds: Math.max(1, Math.round(info.duration || v.duration || 8)),
        hasAudio: Boolean(info.hasAudio),
        stars: Number(v.stars) || 0,
        comment: String(v.comment || ""),
        author: String(v.author || ""),
        cover: shopee.imageUrl(v.cover || ""),
      });
    } catch (err) {
      failed.push({ url: v.url, reason: err.message });
      store.log(`reviews: clip ${i + 1} failed - ${err.message}`, "warn");
    }
  }

  const added = store.addReviewClips(clips);
  store.log(`reviews: ${added.length} new clip(s) ready (${clips.length - added.length} already had, ${failed.length} failed) - ${label}`,
    "info", { stage: "reviews.done", added: added.length, failed: failed.length });

  return {
    clips: added, requested: limit, got: clips.length, failed,
    scannedRatings: payload?.scannedRatings || 0, shopid, itemid,
    productName: product?.name || "",
  };
}

/**
 * Read one product's affiliate numbers out of the payload its offer page fetched.
 *
 * Field names and units are taken from ref5/Shop Tool's own reader
 * (injected-script.min.js, the .btn-check-affiliate handler), which is the only
 * place any of this is written down:
 *
 *   rate    commission_rate_detail.seller_commission_detail
 *             .live_streaming_default_exist_commission_rate  ÷ 1000  -> percent
 *   price   batch_item_for_item_card_full.price              ÷ 1e5   -> baht
 *   sold    batch_item_for_item_card_full.historical_sold / .sold
 *
 * Shop Tool reads only the live-streaming rate. Several sibling fields carry the
 * same shape, so the plain seller rate is preferred when present and the live one
 * is the fallback — a shop that runs no lives should not report 0%.
 */
function readOfferDetail(payload) {
  const d = payload?.data || {};
  const card = d.batch_item_for_item_card_full || {};
  const seller = d.commission_rate_detail?.seller_commission_detail || {};

  const pct = (raw) => {
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? Math.round((n / 1000) * 100) / 100 : 0;
  };
  const rate = pct(seller.default_exist_commission_rate)
    || pct(seller.live_streaming_default_exist_commission_rate)
    || pct(d.commission_rate_detail?.default_commission_rate);

  return {
    rate,
    price: Number(card.price) ? Number(card.price) / 1e5 : 0,
    sold: Number(card.historical_sold) || Number(card.sold) || 0,
    stock: Number(card.stock) || 0,
    hasDetail: Boolean(d.commission_rate_detail || card.itemid),
  };
}

/**
 * Fill in the commission rate on products that were scraped from a link.
 *
 * A scraped product has no commission: the PDP endpoint does not carry one, and
 * the affiliate API has no lookup by item id — its only documented route is a
 * KEYWORD browse. So this does what ref5/Shop Tool does and what was asked for
 * here: for each product, open that product's own affiliate offer page in a
 * background tab and read the detail the page fetches for itself.
 *
 * That is a full page load per product, which is why it is a button with a
 * confirm on it rather than something every scan does quietly.
 */
async function fetchCommission(ids) {
  if (!ids.length) throw new Error("เลือกสินค้าก่อน");

  const cfg = store.settings().remix || {};
  const lo = Math.max(0, Number(cfg.delayMin) || 1.2);
  const hi = Math.max(lo, Number(cfg.delayMax) || 2.5);
  const wait = () => new Promise((r) => setTimeout(r, (lo + Math.random() * (hi - lo)) * 1000));

  const rows = [];
  let found = 0;
  let halted = "";

  for (let i = 0; i < ids.length; i += 1) {
    const product = store.product(ids[i]);
    if (!product) { rows.push({ id: ids[i], error: "ไม่พบสินค้านี้แล้ว" }); continue; }
    if (!product.itemid) { rows.push({ id: product.id, error: "สินค้านี้ไม่มี itemid" }); continue; }

    try {
      const out = await ext.command(ACTION.SHOPEE_OFFER_ITEM, { itemid: product.itemid }, 90_000);

      if (out?.verified) {
        raiseHalt("Shopee ขอยืนยันตัวตนตอนดึงค่าคอม", "ดึงค่าคอม");
        halted = "Shopee ขอยืนยันตัวตน — หยุดไว้ก่อน ค่าที่ได้มาก่อนหน้านี้ยังใช้ได้";
        store.log(`ดึงค่าคอม: ${halted}`, "warn", { stage: "commission.verify" });
        rows.push({ id: product.id, error: "โดนขอยืนยันตัวตน" });
        break;
      }

      const detail = out?.payload ? readOfferDetail(out.payload) : null;
      if (detail?.rate > 0) {
        store.upsertProduct({
          ...product,
          commissionRate: detail.rate,
          commissionMissing: false,
          // The offer page's own numbers are fresher than a PDP scrape from days
          // ago, so they win where it has them.
          ...(detail.sold ? { sold: detail.sold } : {}),
          ...(detail.price ? { price: detail.price } : {}),
        });
        found += 1;
        rows.push({ id: product.id, rate: detail.rate });
      } else {
        // Not an error: plenty of real listings carry no affiliate commission at
        // all. Saying so is the point — a silent 0% reads as "no commission" when
        // it can also mean "the page never told us".
        store.upsertProduct({ ...product, commissionRate: 0, commissionMissing: true });
        rows.push({ id: product.id, rate: 0, missing: true, noDetail: !detail?.hasDetail });
      }
    } catch (err) {
      rows.push({ id: product.id, error: err.message });
      store.log(`ดึงค่าคอม ${product.itemid}: ${err.message}`, "error", { stage: "commission.failed" });
    }

    pushState();                                  // per product, not per batch
    if (i < ids.length - 1) await wait();
  }

  store.log(`ดึงค่าคอม: ได้ค่าคอม ${found}/${rows.length} รายการ`,
    found ? "info" : "warn", { stage: "commission.done", found, asked: rows.length });
  return { rows, found, asked: rows.length, halted };
}

/**
 * The หาสินค้า panel, read as REQUEST CONDITIONS.
 *
 * Same values the page has always stored; what changed is when they apply. They
 * used to trim the answer in the browser, which is why "ค่าคอม >= 5%" could turn
 * 29 results into 0 and leave nothing to look at. Applied here they decide which
 * rows count toward the number of cards asked for instead.
 *
 * Only non-zero entries are returned, so an untouched panel adds no conditions.
 */
function searchConditions() {
  const f = store.settings().filters || {};
  const out = {};
  for (const key of ["minCommission", "minMonthlySold", "maxPrice", "minRating"]) {
    const v = Number(f[key]) || 0;
    if (v > 0) out[key] = v;
  }
  for (const key of ["onlyExtraComm", "onlyMall"]) if (f[key]) out[key] = true;
  return out;
}

function passesConditions(item, c) {
  if (c.minCommission && (item.commissionRate || 0) < c.minCommission) return false;
  if (c.minMonthlySold && (item.monthlySold || 0) < c.minMonthlySold) return false;
  if (c.maxPrice && (item.price || 0) > c.maxPrice) return false;
  if (c.minRating && (item.rating || 0) < c.minRating) return false;
  if (c.onlyExtraComm && !item.hasExtraComm) return false;
  if (c.onlyMall && !item.isOfficialShop) return false;
  return true;
}

const COND_LABEL = {
  minCommission: (v) => `ค่าคอม ≥ ${v}%`,
  minMonthlySold: (v) => `ขาย/เดือน ≥ ${v}`,
  maxPrice: (v) => `ราคา ≤ ฿${v}`,
  minRating: (v) => `เรตติ้ง ≥ ${v}`,
  onlyExtraComm: () => "เฉพาะค่าคอมพิเศษ",
  onlyMall: () => "เฉพาะ Mall",
};

function describeConditions(c) {
  return Object.entries(c).map(([k, v]) => COND_LABEL[k]?.(v) || k).join(" · ");
}

async function handleScan(body) {
  const links = Array.isArray(body.links) ? body.links : shopee.splitLinks(body.text);
  if (!links.length) throw new Error("paste a product link first");

  const saved = [];
  const failed = [];
  for (const link of links) {
    let parsed = shopee.parseProductLink(link);

    // A short link carries no ids — ask the extension to resolve it, then re-parse.
    if (!parsed.ok && parsed.short) {
      try {
        const resolved = await ext.command(ACTION.SHOPEE_PRODUCT, { resolveUrl: parsed.url }, 60_000);
        if (resolved?.url) parsed = shopee.parseProductLink(resolved.url);
      } catch (err) {
        failed.push({ link, reason: `ขยายลิงก์ย่อไม่ได้: ${err.message}` });
        continue;
      }
    }
    if (!parsed.ok) { failed.push({ link, reason: parsed.reason }); continue; }

    try {
      const payload = await ext.command(ACTION.SHOPEE_PRODUCT, {
        shopid: parsed.shopid, itemid: parsed.itemid, url: parsed.url,
      }, 90_000);
      const record = shopee.normaliseProduct({ ...payload, shopid: parsed.shopid, itemid: parsed.itemid });
      if (!record.name) throw new Error("Shopee returned no product detail (session expired?)");
      saved.push(store.upsertProduct(record));
      store.log(`scanned: ${record.name.slice(0, 60)} (${record.images.length} images)`, "info", {
        stage: "scan.saved", productId: record.id, images: record.images.length, price: record.price,
      });
    } catch (err) {
      failed.push({ link, reason: err.message });
      store.log(`scan failed ${link}: ${err.message}`, "error");
    }
  }
  return { saved, failed };
}

/**
 * Queue one job per product, all reading the ACTIVE prompt preset. ref1 read the
 * same values off a single global settings blob; the only behavioural change is
 * where they come from — every guard below is ported unchanged.
 */
function handleJobSubmit(body) {
  const ids = Array.isArray(body.productIds) ? body.productIds : [body.productId].filter(Boolean);
  if (!ids.length) throw new Error("pick a product first");

  const preset = body.presetId ? store.preset(body.presetId) : store.activePreset();
  if (!preset) throw new Error("prompt preset not found");

  const model = videoModel(preset.videoModel || DEFAULT_VIDEO_MODEL);
  if (!model) throw new Error(`unknown model ${preset.videoModel}`);

  // Above 1 concurrent queue, only R2V models are selectable (see runner.mjs's
  // header comment) — I2V's extra generateImage() call roughly doubles Flow traffic
  // per concurrent slot. This is GenClip's own risk-reduction call, inherited from
  // ref1's BlueSPite layer, not from ref1's own upstream. "มีข้อความ" carries that
  // same extra call for every model too, but concurrency is deliberately NOT gated
  // on textMode — it is meant to work as a plain "how many slots at once" setting.
  const concurrency = Math.max(1, Number(preset.concurrency) || 1);
  const textMode = preset.textMode === "noText" ? "noText" : DEFAULT_TEXT_MODE;
  if (concurrency > 1 && !CONCURRENT_SAFE_MODELS.includes(model.id)) {
    throw new Error(`concurrency is set to ${concurrency} - only Omni Flash or Veo 3.1 Lite free are selectable at that setting (drop concurrency to 1 to use any other model)`);
  }

  // The preset's scene rows ARE the scene count — one image+video per row, merged
  // at the end (server/runner.mjs). Copied onto the job so editing the preset
  // later never rewrites what an already-queued job is going to generate.
  const scenePlan = (preset.scenes?.length ? preset.scenes : [store.defaultScene(0)])
    .map((sc, i) => ({ role: sc.role || store.defaultScene(i).role, text: sc.text || "" }));

  const created = [];
  for (const productId of ids) {
    // An id the product store doesn't know yet is a SEARCH HIT: the ค้นหาสินค้า
    // page queues straight off the result list, with no PDP scan in between. Adopt
    // it here from the last search rather than making the UI POST the record back
    // to us — the bridge already holds that list, and trusting a client-supplied
    // product would let anything reach the generator.
    let p = store.product(productId);
    if (!p) {
      const hit = (store.searches()[0]?.items || []).find((h) => h.id === productId);
      if (hit) p = store.upsertProduct(shopee.productFromSearchHit(hit));
    }
    if (!p) throw new Error(`product ${productId} not found`);
    created.push(store.addJob({
      status: JOB.QUEUED,
      productId,
      orderNumber: genOrderNumber(),
      title: String(p.name || "").slice(0, 70) || productId,
      thumb: p.images?.[0] || p.image || "",
      presetId: preset.id,
      presetName: preset.name,
      videoModel: model.id,
      imageModel: preset.imageModel || DEFAULT_IMAGE_MODEL,
      aspect: preset.aspect || "portrait",
      sceneCount: scenePlan.length,
      scenePlan,
      textMode,
      direction: preset.direction || {},
      extraPrompt: String(preset.extraPrompt || "").slice(0, 2000),
      // How many of the product's photos go to Flow as reference images. Capped
      // at 3 regardless of the setting: each one is a separate upload per job (and
      // per room switch), so the cost of a 4th is real while the gain is not.
      // `p.images` is whatever the scan/search record happened to carry. A record
      // saved before that field existed — or one that scanned a listing with no
      // gallery — used to take the WHOLE submit down with "cannot read properties
      // of undefined", naming neither the product nor the field.
      referenceImages: (body.referenceImages || p.images || []).slice(0, Math.max(1, Math.min(3, Number(store.settings().refImages) || 3))),
      error: "",
    }));
  }
  store.log(`queued ${created.length} job(s) - ${model.label}, ${scenePlan.length} scene(s) each, preset "${preset.name}"`, "info", {
    stage: "queue.add", videoModel: model.id, count: created.length, sceneCount: scenePlan.length, presetId: preset.id,
  });
  return { jobs: created };
}

/**
 * The preset a preview/test call should use. The Setting Prompt page keeps an
 * unsaved DRAFT so typing is never clobbered by an incoming state push — and a
 * live preview that ignored the draft would show the last SAVED prompt, which is
 * exactly not what the operator is looking at. So the draft rides along in the
 * body and wins here. Read-only: nothing on this path persists it.
 */
function livePreset(body = {}) {
  const stored = body.presetId ? store.preset(body.presetId) : store.activePreset();
  if (!stored && !body.draft) throw new Error("prompt preset not found");
  const draft = body.draft && typeof body.draft === "object" ? body.draft : {};
  const merged = { ...(stored || {}), ...draft };
  if (!Array.isArray(merged.scenes) || !merged.scenes.length) merged.scenes = [store.defaultScene(0)];
  if (!merged.direction || typeof merged.direction !== "object") merged.direction = {};
  return merged;
}

/**
 * Turn the clip ids the UI ticked into merge jobs.
 *
 * The ids are `<jobId>:<sceneIndex>` (or `<jobId>:final`), and the FILE PATH is
 * resolved here from the job record rather than sent by the client — a
 * client-supplied path would let any file on disk be fed to ffmpeg and copied
 * into the output folder.
 */
function handleMergeStart(body = {}) {
  const ids = Array.isArray(body.clipIds) ? body.clipIds : [];
  if (!ids.length) throw new Error("pick at least one clip");
  return queueMerge(ids);
}

/**
 * Which products have clips but no merge job yet — the set auto-merge acts on.
 *
 * Keyed on `shopid_itemid` because that is what a card IS: one product's clips
 * becoming one video. A product already merged (or merging) is skipped, so
 * calling this repeatedly is safe and it never re-renders the same footage.
 */
function pendingProductGroups() {
  const byGroup = new Map();
  for (const c of store.reviewClips()) {
    const key = `${c.shopid}_${c.itemid}`;
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key).push(c.id);
  }
  const taken = new Set();
  for (const j of store.mergeJobs()) {
    for (const c of j.clips || []) if (c.group) taken.add(c.group);
  }
  for (const key of taken) byGroup.delete(key);
  return byGroup;
}

/** Every product with clips, merged or not — what the fx test can draw from. */
function pendingProductGroupsAll() {
  const byGroup = new Map();
  for (const c of store.reviewClips()) {
    const key = `${c.shopid}_${c.itemid}`;
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key).push(c.id);
  }
  return byGroup;
}

/** Queue every product that has clips and no job yet. Returns how many. */
function autoMergePending() {
  const groups = pendingProductGroups();
  let queued = 0;
  for (const [group, ids] of groups) {
    try {
      const out = queueMerge(ids);
      queued += out.jobs.length;
      store.log(`merge: auto-merge ${group} (${ids.length} คลิป)`, "info", { stage: "merge.auto", group });
    } catch (err) {
      store.log(`merge: auto-merge ${group} ล้มเหลว — ${err.message}`, "warn");
    }
  }
  return queued;
}

/**
 * Called when the clip runner finishes a product. With auto-merge on this is
 * what makes a card start rendering the moment it appears, rather than waiting
 * for someone to come back and press a button.
 */
function onClipsReady() {
  if (!store.settings().merge?.autoMerge) return;
  if (autoMergePending()) startMerge(pushState);
}

/**
 * Turn review-clip ids into merge jobs. Shared by the button and by auto-merge
 * so both produce identical work — an auto path that built jobs its own way
 * would drift from the one anybody actually tests.
 */
function queueMerge(ids) {

  const byReview = new Map(store.reviewClips().map((c) => [c.id, c]));

  // Review clips only. The `jobId:scene` form this used to accept came from the
  // Merge page's generated-clip pool, which is gone — Flow already concatenates
  // its own scenes at the end of a generate run (runner.mjs), so those clips
  // never needed merging here and the branch was unreachable either way.
  const clips = [];
  for (const id of ids) {
    const review = byReview.get(String(id));
    if (!review) continue;
    clips.push({
      id, path: review.path,
      title: review.productName || review.itemid,
      group: `${review.shopid}_${review.itemid}`,
      seconds: Number(review.seconds) || 8,
      comment: review.comment || "",
    });
  }
  if (!clips.length) throw new Error("none of the selected clips resolved to a file");

  // ONE JOB PER PRODUCT — however many clips that product happened to yield.
  //
  // This used to slice the flat list every `perVideo` clips, which had a bug
  // hiding in it: select two products and the slice boundary fell wherever it
  // fell, so one output video could contain footage from two different products.
  // A merge is "this product's review clips become this product's video", and
  // grouping by the clips' own product is the only split that is always right.
  const byProduct = new Map();
  for (const clip of clips) {
    if (!byProduct.has(clip.group)) byProduct.set(clip.group, []);
    byProduct.get(clip.group).push(clip);
  }

  const created = [];
  for (const group of byProduct.values()) {
    const orderNumber = genOrderNumber();
    created.push(store.addMergeJob({
      orderNumber,
      title: group[0].title,
      clips: group,
      clipCount: group.length,
      meta: `${group.length} คลิป`,
    }));
  }
  store.log(`merge: queued ${created.length} job(s) from ${clips.length} clip(s)`, "info", {
    stage: "merge.queued", jobs: created.length, clips: clips.length,
  });
  return { jobs: created };
}

async function route(req, res, url) {
  const p = url.pathname;

  // ---------------- extension channel ----------------
  if (p === "/ext/hello" && req.method === "POST") {
    const body = await readJsonBody(req);
    const status = ext.noteHello(body);
    if (body.flowTier) store.updateSettings({ flowTier: body.flowTier });
    pushState();
    return json(res, 200, { ok: true, status, service: SERVICE });
  }
  if (p === "/ext/poll" && req.method === "GET") {
    const cmd = await ext.poll();
    pushState();
    if (!cmd) return json(res, 200, { command: null });
    return json(res, 200, { command: cmd });
  }
  if (p === "/ext/result" && req.method === "POST") {
    const body = await readJsonBody(req);
    ext.settle(body);
    pushState();
    return json(res, 200, { ok: true });
  }
  if (p === "/ext/status" && req.method === "POST") {
    const body = await readJsonBody(req);
    ext.noteSites(body.sites || {});
    if (body.flowTier) store.updateSettings({ flowTier: body.flowTier });
    pushState();
    return json(res, 200, { ok: true });
  }
  if (p === "/ext/log" && req.method === "POST") {
    const body = await readJsonBody(req);
    store.log(`[ext] ${body.msg}`, body.level || "info");
    pushState();
    return json(res, 200, { ok: true });
  }

  // ---------------- web UI channel ----------------
  if (p === "/api/state" && req.method === "GET") return json(res, 200, snapshot());

  if (p === "/api/events" && req.method === "GET") {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    res.write(`event: state\ndata: ${JSON.stringify(snapshot())}\n\n`);
    uiClients.add(res);
    const beat = setInterval(() => { try { res.write(": ping\n\n"); } catch { /* closed */ } }, 20_000);
    req.on("close", () => { clearInterval(beat); uiClients.delete(res); });
    return undefined;
  }

  if (p === "/api/search" && req.method === "POST") {
    const out = await handleSearch(await readJsonBody(req));
    pushState();
    return json(res, 200, out);
  }
  if (p === "/api/reviews" && req.method === "POST") {
    const out = await handleReviews(await readJsonBody(req));
    pushState();
    return json(res, 200, out);
  }
  if (p === "/api/scan" && req.method === "POST") {
    const out = await handleScan(await readJsonBody(req));
    pushState();
    return json(res, 200, out);
  }
  if (p === "/api/preview" && req.method === "POST") {
    // Live prompt preview for the Setting Prompt page — the SAME builder the
    // runner uses, so what the operator reads is what gets submitted.
    const body = await readJsonBody(req);
    const product = store.product(body.productId) || store.products()[0];
    if (!product) throw new Error("no products yet - scan a product before previewing the prompt");
    const preset = livePreset(body);
    const sceneIndex = Math.max(0, Math.min(Number(body.sceneIndex) || 0, (preset.scenes?.length || 1) - 1));
    const scene = (preset.scenes || [])[sceneIndex] || { role: "", text: "" };
    const own = String(scene.text || "").trim();
    const extraPrompt = [String(preset.extraPrompt || "").trim(), own && (scene.role ? `ฉากนี้ (${scene.role}): ${own}` : own)]
      .filter(Boolean).join(" · ");   // matches runner.mjs's sceneExtraPrompt exactly
    return json(res, 200, {
      product: { id: product.id, name: product.name, price: product.price, image: product.images?.[0] || "" },
      sceneIndex,
      ...buildPrompt({
        product,
        direction: preset.direction || {},
        videoModel: preset.videoModel || DEFAULT_VIDEO_MODEL,
        extraPrompt,
        textMode: preset.textMode === "noText" ? "noText" : DEFAULT_TEXT_MODE,
      }),
    });
  }
  // ---------------- ดึงคลิปรีวิว ----------------
  if (p === "/api/clips/autosearch" && req.method === "POST") {
    const body = await readJsonBody(req);
    const keywords = parseKeywords(body.keywords ?? store.settings().remix?.keywords);
    if (!keywords.length) throw new Error("ใส่คำค้นอย่างน้อย 1 บรรทัด");
    // Each keyword's result is pushed as it lands rather than held to the end —
    // a long list is minutes of work, and a UI that only updates at the finish
    // cannot be told apart from one that is stuck.
    const out = await runManualSearch(keywords, () => pushState());
    if (out.queued && store.settings().remix?.autoStart) startClips(pushState, onClipsReady);
    pushState();
    return json(res, 200, out);
  }
  // Continuous AI keyword mode. Returns as soon as the loop is RUNNING, not when
  // it finishes — it is designed to run for as long as the operator lets it, so
  // holding the request open would just time out.
  if (p === "/api/clips/ai-search" && req.method === "POST") {
    const body = await readJsonBody(req);
    const theme = String(body.theme ?? store.settings().remix?.keywords ?? "");
    const started = startAiSearch({
      theme,
      onChange: () => pushState(),
      onQueued: () => {
        if (store.settings().remix?.autoStart) startClips(pushState, onClipsReady);
      },
    });
    if (!started) throw new Error("โหมด AI คิดคำค้นทำงานอยู่แล้ว");
    pushState();
    return json(res, 200, { ok: true, state: aiSearchState() });
  }
  if (p === "/api/clips/autosearch/stop" && req.method === "POST") {
    const stopping = stopManualSearch();
    pushState();
    return json(res, 200, { ok: true, stopping });
  }
  if (p === "/api/clips/ai-search/stop" && req.method === "POST") {
    const stopping = stopAiSearch();
    pushState();
    return json(res, 200, { ok: true, stopping });
  }
  // One batch, no loop — for trying the provider out and for topping the list up
  // by hand without committing to a continuous run.
  if (p === "/api/clips/ai-keywords" && req.method === "POST") {
    const body = await readJsonBody(req);
    const cfg = store.settings().remix || {};
    const out = await aiKeys.keywords({
      theme: String(body.theme ?? cfg.keywords ?? ""),
      avoid: store.aiKeywords(),
      count: Number(body.count) || cfg.aiBatchSize || 20,
    });
    const fresh = store.addAiKeywords(out.keywords);
    store.log(`AI คิดคำค้น: ${fresh.length} คำใหม่ (${out.provider}/${out.model})`, "info", { stage: "autosearch.ai.manual" });
    pushState();
    return json(res, 200, { keywords: fresh, provider: out.provider, model: out.model });
  }
  if (p === "/api/clips/ai-keywords" && req.method === "DELETE") {
    store.clearAiKeywords();
    pushState();
    return json(res, 200, { ok: true });
  }
  if (p === "/api/clips/queue" && req.method === "POST") {
    // The ค้นหาสินค้า hand-off. Same destination as autosearch, so the products
    // land as ordinary queue cards and the runner treats them identically — the
    // only difference is that a human picked them instead of a filter.
    const body = await readJsonBody(req);
    const ids = Array.isArray(body.productIds) ? body.productIds : [];
    if (!ids.length) throw new Error("เลือกสินค้าก่อน");

    const jobs = [];
    for (const id of ids) {
      // Same search-hit adoption as job submit: an id the product store does not
      // know is a row from the last search, which the bridge already holds.
      let prod = store.product(id);
      if (!prod) {
        const hit = (store.searches()[0]?.items || []).find((h) => h.id === id);
        if (hit) prod = store.upsertProduct(shopee.productFromSearchHit(hit));
      }
      if (!prod) continue;
      jobs.push({
        keyword: "", productId: prod.id,
        shopid: prod.shopid, itemid: prod.itemid, name: prod.name,
        thumb: prod.images?.[0] || prod.image || "",
        price: prod.price || 0,
        commissionRate: prod.commissionRate || 0,
        monthlySold: prod.monthlySold || 0,
        rating: prod.rating || 0,
        link: shopee.pdpUrl(prod.shopid, prod.itemid),
      });
    }
    const added = store.addClipJobs(jobs);
    store.log(`clips: ส่งเข้าคิว ${added.length} สินค้าจากหน้าค้นหาสินค้า`, "info",
      { stage: "clips.queued", count: added.length });
    if (added.length && store.settings().remix?.autoStart) startClips(pushState, onClipsReady);
    pushState();
    return json(res, 200, { ok: true, queued: added.length, skipped: jobs.length - added.length });
  }
  if (p === "/api/clips/start" && req.method === "POST") {
    const started = startClips(pushState, onClipsReady);
    pushState();
    return json(res, 200, { ok: true, started, state: clipState() });
  }
  if (p === "/api/clips/stop" && req.method === "POST") {
    const stopping = stopClips();
    pushState();
    return json(res, 200, { ok: true, stopping });
  }
  if (p === "/api/clips/resume" && req.method === "POST") {
    // Only ever called after the operator says they cleared Shopee's verify page.
    const resumed = resumeClips(pushState, onClipsReady);
    pushState();
    return json(res, 200, { ok: true, resumed });
  }

  /**
   * Is the wall still up?
   *
   * A real request, because there is no way to ask Shopee "would you refuse me"
   * without asking it something — but the smallest one available: a one-item
   * search. It is not a pull, nothing is queued from it, and it runs only when
   * the operator (or the open dialog) asks.
   */
  if (p === "/api/shopee/probe" && req.method === "POST") {
    if (!isHalted()) return json(res, 200, { halted: false, clear: true });
    try {
      await ext.command(ACTION.SHOPEE_SEARCH, { keyword: "ของใช้", limit: 1 }, 30_000);
      return json(res, 200, { halted: true, clear: true, hint: "Shopee ตอบปกติแล้ว — กดดึงข้อมูลต่อได้" });
    } catch (err) {
      // THREE outcomes, not two. A request that failed because the extension is
      // not connected says nothing about the captcha — reporting that as "clear"
      // would send the operator to press resume straight back into the wall.
      return json(res, 200, {
        halted: true,
        clear: false,
        stillWalled: isVerify(err.message),
        error: err.message,
      });
    }
  }

  /**
   * One resume for every Shopee caller. The wall is shared, so taking it down has
   * to be too — resuming only the clip queue would leave autosearch still refusing
   * to walk, with nothing on screen explaining why.
   */
  if (p === "/api/shopee/resume" && req.method === "POST") {
    const was = haltState();
    // resumeClips() clears the halt itself and re-queues the job that hit it; if
    // the halt came from somewhere else there is nothing to re-queue, so clear it
    // directly.
    const resumed = resumeClips(pushState, onClipsReady) || clearHalt();
    store.log(`Shopee: ทำต่อหลังยืนยันตัวตน${was.where ? ` (ติดตอน${was.where})` : ""}`, "info", { stage: "shopee.resume" });
    pushState();
    return json(res, 200, { ok: true, resumed });
  }
  if (p === "/api/clips/retry" && req.method === "POST") {
    const body = await readJsonBody(req);
    const n = store.retryClipJobs(body.ids || null);
    if (n && store.settings().remix?.autoStart) startClips(pushState, onClipsReady);
    pushState();
    return json(res, 200, { ok: true, retried: n });
  }
  if (p === "/api/clips/cancel" && req.method === "POST") {
    const body = await readJsonBody(req);
    cancelClipJob(String(body.id || ""));
    pushState();
    return json(res, 200, { ok: true });
  }
  if (p === "/api/clips/recaption" && req.method === "POST") {
    const body = await readJsonBody(req);
    const job = await recaptionClipJob(String(body.id || ""));
    pushState();
    return json(res, 200, { ok: true, job });
  }
  if (p === "/api/clips/jobs" && req.method === "DELETE") {
    const body = await readJsonBody(req);
    store.clearClipJobs(body.ids || null);
    pushState();
    return json(res, 200, { ok: true });
  }
  if (p === "/api/clips/seen" && req.method === "DELETE") {
    // Forget which products have already been pulled, so the same keyword list
    // returns them again.
    store.clearSeenItems();
    store.log("clips: ล้างรายการสินค้าที่เคยดึงแล้ว", "warn", { stage: "clips.seen.cleared" });
    pushState();
    return json(res, 200, { ok: true });
  }
  if (p === "/api/clips/export" && req.method === "GET") {
    // One JSON object per line — the post step reads one file, and .jsonl opens
    // anywhere without a parser that has to hold the whole set in memory.
    const lines = store.clipJobs()
      .filter((j) => j.status === store.CLIP_STAGE.DONE)
      .map((j) => JSON.stringify({
        orderNumber: j.id, shopid: j.shopid, itemid: j.itemid, name: j.name,
        link: j.link, price: j.price, commission: j.commissionRate,
        monthlySold: j.monthlySold, rating: j.rating, keyword: j.keyword,
        videos: (j.videos || []).map((v) => ({
          file: v.file, sec: v.seconds, stars: v.stars, audio: v.hasAudio, comment: v.comment,
        })),
        caption: j.caption, hashtags: j.hashtags, captionBy: j.captionBy,
        scannedRatings: j.scannedRatings, stage: "created",
      }))
      .join("\n");
    const buf = Buffer.from(lines + (lines ? "\n" : ""), "utf8");
    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "content-length": buf.length,
      "content-disposition": 'attachment; filename="genclip-clips.jsonl"',
    });
    return res.end(buf);
  }
  if (p === "/api/clips/presets" && req.method === "POST") {
    const body = await readJsonBody(req);
    const saved = store.saveClipPreset(body.name, body.config || {});
    pushState();
    return json(res, 200, saved);
  }
  if (p === "/api/clips/presets" && req.method === "DELETE") {
    const body = await readJsonBody(req);
    store.deleteClipPreset(String(body.id || ""));
    pushState();
    return json(res, 200, { ok: true });
  }

  // ---------------- merge clip ----------------
  if (p === "/api/merge/start" && req.method === "POST") {
    const out = handleMergeStart(await readJsonBody(req));
    startMerge(pushState);
    pushState();
    return json(res, 200, out);
  }
  if (p === "/api/merge/overlay" && req.method === "POST") {
    // The operator uploads their own artwork — shop branding is theirs, not
    // something the app can supply. Stored under MEDIA_DIR so it sits with
    // everything else the app writes and survives a reinstall of the code.
    const body = await readJsonBody(req, 16 * 1024 * 1024);
    const slot = String(body.slot || "");
    if (!["top", "bottom", "full"].includes(slot)) throw new Error("slot ต้องเป็น top, bottom หรือ full");
    const data = String(body.dataUrl || "");
    // PNG is what a top/bottom banner needs (it has to have a transparent
    // middle); webp/jpeg are allowed because a full-frame background legitimately
    // has none.
    const m = /^data:image\/(png|webp|jpeg);base64,(.+)$/.exec(data);
    if (!m) throw new Error("รองรับเฉพาะไฟล์ PNG, WEBP หรือ JPEG");
    const dir = join(MEDIA_DIR, "overlays");
    mkdirSync(dir, { recursive: true });
    const ext = m[1] === "jpeg" ? "jpg" : m[1];
    const file = join(dir, `${slot}.${ext}`);
    writeFileSync(file, Buffer.from(m[2], "base64"));
    store.updateSettings({ merge: { overlay: { [slot]: file } } });
    store.log(`overlay: ตั้งกรอบ ${slot} = ${basename(file)}`, "info", { stage: "merge.overlay.set" });
    pushState();
    return json(res, 200, { ok: true, slot, path: file, url: mediaUrlFor(file) });
  }
  if (p === "/api/merge/overlay" && req.method === "DELETE") {
    const body = await readJsonBody(req);
    const slot = String(body.slot || "");
    if (!["top", "bottom", "full"].includes(slot)) throw new Error("slot ไม่ถูกต้อง");
    // The file stays on disk; only the setting is cleared. Deleting artwork the
    // operator supplied because they changed a dropdown would be overreach.
    store.updateSettings({ merge: { overlay: { [slot]: "" } } });
    pushState();
    return json(res, 200, { ok: true });
  }
  // Folder-per-slot for โหมดอัตโนมัติ. `browse` opens the native chooser when the
  // bridge is hosted by Electron; otherwise the path arrives typed.
  if (p === "/api/merge/overlay/folder" && req.method === "POST") {
    const body = await readJsonBody(req);
    const slot = String(body.slot || "");
    if (!["top", "bottom", "full"].includes(slot)) throw new Error("slot ต้องเป็น top, bottom หรือ full");

    let dir = String(body.dir || "").trim();
    if (body.browse) {
      dir = await pickFolder(store.settings().merge?.overlay?.[`${slot}Dir`] || "");
      if (!dir) return json(res, 200, { ok: true, cancelled: true });
    }

    const info = inspectFolder(dir);
    // An empty or missing folder is still SAVED — the operator may be pointing at
    // a folder they are about to fill, and silently refusing it looks like the
    // button is broken. The reason rides back so the panel can say so in red.
    store.updateSettings({ merge: { overlay: { [`${slot}Dir`]: dir } } });
    store.log(`overlay: โฟลเดอร์ ${slot} = ${dir} (${info.count} รูป)`,
      info.ok ? "info" : "warn", { stage: "merge.overlay.folder", slot });
    pushState();
    return json(res, 200, { ok: true, slot, ...info });
  }
  // The music folder, same shape as the overlay ones — including the native
  // chooser when Electron is hosting.
  // Open one of the app's OWN folders in the file manager. A whitelist, not a
  // path parameter: a route that opens whatever path the renderer names is a
  // route that opens anything a page bug names.
  if (p === "/api/open-folder" && req.method === "POST") {
    const body = await readJsonBody(req);
    const dirs = { sound: SOUND_DIR, media: MEDIA_DIR, data: store.DATA_DIR };
    const dir = dirs[String(body.what || "")];
    if (!dir) throw new Error("ไม่รู้จักโฟลเดอร์นี้");
    await openFolder(dir);
    return json(res, 200, { ok: true, path: dir });
  }
  if (p === "/api/merge/music/folder" && req.method === "POST") {
    const body = await readJsonBody(req);
    let dir = String(body.dir || "").trim();
    if (body.browse) {
      dir = await pickFolder(store.settings().merge?.musicDir || "");
      if (!dir) return json(res, 200, { ok: true, cancelled: true });
    }
    const info = inspectFolder(dir, "audio");
    store.updateSettings({ merge: { musicDir: dir } });
    store.log(`เพลงประกอบ: โฟลเดอร์ ${dir} (${info.count} ไฟล์)`,
      info.ok ? "info" : "warn", { stage: "merge.music.folder" });
    pushState();
    return json(res, 200, { ok: true, ...info });
  }
  if (p === "/api/merge/music/folder" && req.method === "DELETE") {
    store.updateSettings({ merge: { musicDir: "" } });
    pushState();
    return json(res, 200, { ok: true });
  }
  if (p === "/api/merge/overlay/folder" && req.method === "DELETE") {
    const body = await readJsonBody(req);
    const slot = String(body.slot || "");
    if (!["top", "bottom", "full"].includes(slot)) throw new Error("slot ไม่ถูกต้อง");
    store.updateSettings({ merge: { overlay: { [`${slot}Dir`]: "" } } });
    pushState();
    return json(res, 200, { ok: true });
  }
  if (p === "/api/merge/test" && req.method === "POST") {
    // A dry run of the CURRENT fx settings on one product's real clips, so the
    // operator can see what an effect does before committing a batch to it.
    //
    // Same runner, same filter graph — a preview built any other way would be
    // testing something other than what ships. It differs only in being marked
    // `test`, which keeps it off the product cards (a test is not a product's
    // result) and stops deleteSource from eating the clips it just previewed.
    const body = await readJsonBody(req);
    const groups = pendingProductGroupsAll();
    const group = String(body.group || "") || [...groups.keys()][0];
    const ids = groups.get(group);
    if (!ids?.length) throw new Error("ยังไม่มีสินค้าให้ทดสอบ — ไปดึงคลิปรีวิวก่อน");

    // Only ever one test job on file: keeping a history of throwaway renders
    // would fill the queue with results nobody asked to keep.
    store.clearMergeJobs(store.mergeJobs().filter((j) => j.test).map((j) => j.id));

    const clips = ids.map((id) => store.reviewClips().find((c) => c.id === id)).filter(Boolean);
    const orderNumber = genOrderNumber();
    const job = store.addMergeJob({
      orderNumber,
      test: true,
      title: `ทดสอบ fx — ${clips[0]?.productName || group}`,
      clips: clips.map((c) => ({
        id: c.id, path: c.path, title: c.productName || c.itemid,
        group: `${c.shopid}_${c.itemid}`, seconds: Number(c.seconds) || 8,
        comment: c.comment || "",
      })),
      clipCount: clips.length,
      meta: `ทดสอบ · ${clips.length} คลิป`,
    });
    store.log(`merge: ทดสอบสร้างคลิปจาก ${group} (${clips.length} คลิป)`, "info", { stage: "merge.test" });
    startMerge(pushState);
    pushState();
    return json(res, 200, { ok: true, job });
  }
  if (p === "/api/merge/auto" && req.method === "POST") {
    // Turning the switch ON also sweeps whatever is already sitting there —
    // "auto" that only applies to future arrivals would leave the operator
    // pressing the button once more for no stated reason.
    const swept = autoMergePending();
    if (swept) startMerge(pushState);
    pushState();
    return json(res, 200, { ok: true, queued: swept });
  }
  if (p === "/api/merge/stop" && req.method === "POST") {
    const stopping = stopMerge();
    pushState();
    return json(res, 200, { ok: true, stopping });
  }
  if (p === "/api/merge/cancel" && req.method === "POST") {
    const body = await readJsonBody(req);
    const j = store.mergeJobs().find((x) => x.id === body.id);
    if (!j) throw new Error("merge job not found");
    if (j.status === "running") {
      // No live encoder for it means it is orphaned, so cancel it outright
      // rather than setting a flag nothing will ever read.
      if (!cancelMergeJob(j.id)) {
        store.updateMergeJob(j.id, { status: "cancelled", finishedAt: Date.now() });
      }
    } else {
      store.updateMergeJob(j.id, { status: "cancelled", finishedAt: Date.now() });
    }
    pushState();
    return json(res, 200, { ok: true });
  }
  if (p === "/api/reviews" && req.method === "DELETE") {
    const body = await readJsonBody(req);
    // Only the store entry goes; the downloaded file stays on disk so re-pulling
    // the same product is instant and a merge job still holding that path keeps
    // working. review-clips/ is under MEDIA_DIR like everything else.
    store.clearReviewClips(body.ids || null);
    pushState();
    return json(res, 200, { ok: true });
  }
  if (p === "/api/merge/jobs" && req.method === "DELETE") {
    const body = await readJsonBody(req);
    store.clearMergeJobs(body.ids || null);
    pushState();
    return json(res, 200, { ok: true });
  }

  if (p === "/api/tts/preview" && req.method === "POST") {
    // Speaks one short line with the CURRENT settings and hands the audio back
    // inline. A preview that only reported "ok" would not answer the question
    // the operator is actually asking, which is what the voice sounds like.
    const dir = join(MEDIA_DIR, "tts-preview");
    mkdirSync(dir, { recursive: true });
    const out = await tts.speak({ text: tts.PREVIEW_LINE, destPath: join(dir, "preview") });
    store.log(`tts: preview ${out.provider}/${out.model} voice=${out.voice}`, "info", { stage: "tts.preview" });
    pushState();
    return json(res, 200, { ok: true, ...out, url: mediaUrlFor(out.path) });
  }
  if (p === "/api/ai/test" && req.method === "POST") {
    // A real (tiny) generation, not a models-list call — see testProvider().
    const body = await readJsonBody(req);
    const out = await aiKeys.testProvider(String(body.provider || ""));
    store.log(out.ok
      ? `ai: ${out.provider} ok (${out.model}, ${out.ms}ms)`
      : `ai: ${out.provider} failed - ${out.error}`,
    out.ok ? "info" : "warn", { stage: out.ok ? "ai.ok" : "ai.failed", provider: out.provider });
    pushState();
    return json(res, 200, out);
  }
  if (p === "/api/ffmpeg-check" && req.method === "POST") {
    // Diagnostic only, same idea as /api/flow-check: report which capability is
    // missing BEFORE a merge job spends minutes downloading and normalising
    // clips only to die on a codec ffmpeg never had.
    const out = await probeFfmpeg();
    store.log(out.ok
      ? `ffmpeg ready: ${out.version || "?"} (${out.bin})`
      : `ffmpeg not usable: ${out.error || out.steps.find((x) => !x.ok)?.error || "unknown"}`,
    out.ok ? "info" : "warn", { stage: out.ok ? "ffmpeg.ok" : "ffmpeg.failed" });
    pushState();
    return json(res, 200, out);
  }
  if (p === "/api/flow-check" && req.method === "POST") {
    // Diagnostic only — walks the Flow handshake and reports which step breaks.
    // Generates nothing, so it costs no credits.
    const out = await checkFlowConnection();
    pushState();
    return json(res, 200, out);
  }
  if (p === "/api/test-image" && req.method === "POST") {
    // Runs the REAL image-generation step (goes to Flow, costs whatever the model
    // costs) but nothing after it — no video, no queue entry. Purely so the
    // operator can see what the I2V start frame actually looks like before
    // committing a whole job to it.
    const body = await readJsonBody(req);
    const product = store.product(body.productId) || store.products()[0];
    if (!product) throw new Error("no products yet");
    const preset = livePreset(body);
    const out = await testGenerateImage({
      product, direction: preset.direction || {},
      imageModel: preset.imageModel, aspect: preset.aspect || "portrait",
      extraPrompt: preset.extraPrompt || "",
    });
    pushState();
    return json(res, 200, out);
  }
  if (p === "/api/products" && req.method === "DELETE") {
    const body = await readJsonBody(req);
    if (body.all) store.clearProducts();
    else store.deleteProduct(body.id);
    pushState();
    return json(res, 200, { ok: true });
  }
  // The ค้นหาคำ list's delete. Its rows are not products, so they are removed from
  // the search record itself — see store.dropSearchItems().
  if (p === "/api/search/items" && req.method === "DELETE") {
    const body = await readJsonBody(req);
    const removed = store.dropSearchItems(body.all ? null : (body.ids || []));
    pushState();
    return json(res, 200, { ok: true, removed });
  }
  if (p === "/api/products/commission" && req.method === "POST") {
    const body = await readJsonBody(req);
    const out = await fetchCommission(Array.isArray(body.productIds) ? body.productIds : []);
    pushState();
    return json(res, 200, out);
  }

  // ---------------- prompt presets ----------------
  if (p === "/api/presets" && req.method === "POST") {
    const body = await readJsonBody(req);
    const record = store.addPreset(body.name);
    pushState();
    return json(res, 200, record);
  }
  if (p === "/api/presets" && req.method === "PATCH") {
    const body = await readJsonBody(req);
    const { id, ...patch } = body;
    const record = store.updatePreset(id || store.activePreset().id, patch);
    if (!record) throw new Error("prompt preset not found");
    pushState();
    return json(res, 200, record);
  }
  if (p === "/api/presets" && req.method === "DELETE") {
    const body = await readJsonBody(req);
    store.deletePreset(body.id);
    pushState();
    return json(res, 200, { ok: true });
  }
  if (p === "/api/presets/active" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (!store.preset(body.id)) throw new Error("prompt preset not found");
    store.updateSettings({ activePresetId: body.id });
    pushState();
    return json(res, 200, { ok: true });
  }

  // ---------------- queue ----------------
  if (p === "/api/jobs" && req.method === "POST") {
    const out = handleJobSubmit(await readJsonBody(req));
    if (store.settings().autoRun) startQueue(pushState);
    pushState();
    return json(res, 200, out);
  }
  if (p === "/api/jobs" && req.method === "DELETE") {
    const body = await readJsonBody(req);
    store.clearJobs(body.ids || null);
    pushState();
    return json(res, 200, { ok: true });
  }
  if (p === "/api/history" && req.method === "DELETE") {
    const body = await readJsonBody(req);
    const status = String(body.status || "");
    if (!["done", "failed", "cancelled"].includes(status)) {
      throw new Error(`history can only be cleared per status: done/failed/cancelled (got "${status}")`);
    }
    const removed = store.clearHistoryByStatus(status);
    pushState();
    return json(res, 200, { ok: true, removed });
  }
  if (p === "/api/jobs/cancel" && req.method === "POST") {
    const body = await readJsonBody(req);
    const j = store.job(body.id);
    if (!j) throw new Error("job not found");
    if (j.status === JOB.RUNNING) {
      const aborted = cancelJob(j.id);   // abort whatever Flow call is in flight right now
      if (aborted) {
        store.updateJob(j.id, { cancelRequested: true });
      } else {
        // No live AbortController for this job — it's orphaned (normally caught by
        // reconcileOrphanedJobs() at startup, but cover the case defensively too).
        // Nothing is actually running it, so cancel it directly instead of setting
        // a flag that will never be checked.
        store.updateJob(j.id, { status: JOB.CANCELLED, cancelRequested: false, finishedAt: Date.now() });
      }
    } else {
      store.updateJob(j.id, { status: JOB.CANCELLED });
    }
    pushState();
    return json(res, 200, { ok: true });
  }
  if (p === "/api/jobs/retry" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (body.id) {
      const j = store.job(body.id);
      if (!j) throw new Error("job not found");
      store.updateJob(j.id, { status: JOB.QUEUED, error: "", cancelRequested: false });
    } else {
      // No id = "Retry ที่ล้มเหลว" — every currently-FAILED job, back to queued.
      for (const j of store.jobs()) {
        if (j.status === JOB.FAILED) store.updateJob(j.id, { status: JOB.QUEUED, error: "", cancelRequested: false });
      }
    }
    pushState();
    return json(res, 200, { ok: true });
  }
  if (p === "/api/queue/run" && req.method === "POST") {
    const started = startQueue(pushState);
    pushState();
    return json(res, 200, { ok: true, started });
  }
  if (p === "/api/queue/stop" && req.method === "POST") {
    const stopping = requestStop();
    pushState();
    return json(res, 200, { ok: true, stopping });
  }
  if (p === "/api/settings" && req.method === "POST") {
    const out = store.updateSettings(await readJsonBody(req));
    pushState();
    // Same rule as snapshot(): the reply echoes the saved settings, so the API
    // keys have to be masked here too or every save hands them straight back.
    return json(res, 200, { ...out, ai: { ...out.ai, keys: aiKeys.keyPresence() } });
  }
  if (p === "/api/log" && req.method === "DELETE") {
    store.clearLog();
    pushState();
    return json(res, 200, { ok: true });
  }
  if (p.startsWith("/media/") && req.method === "GET") {
    return serveMedia(req, res, p);
  }

  return serveStatic(req, res, p);
}

// ------------------------------------------------------------------ bootstrap
const server = createServer((req, res) => {
  const url = new URL(req.url, `http://${HOST}`);
  // The extension origin is chrome-extension://…, so it needs CORS to reach us.
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "content-type");
  res.setHeader("access-control-allow-methods", "GET,POST,PATCH,DELETE,OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

  route(req, res, url).catch((err) => {
    if (res.headersSent) return;
    store.log(`${req.method} ${url.pathname} - ${err.message}`, "error");
    pushState();
    json(res, 400, { error: err.message });
  });
});

/**
 * Bind the bridge, walking the port range on EADDRINUSE the same way the
 * extension scans it. Resolves with the port actually bound.
 *
 * Exported rather than run on import so electron/main.js can await it and point
 * the window at the right port — `npm run bridge` calls it at the bottom of this
 * file when the module is the process entry point.
 */
// Which port we ended up on, published for anything outside this process that
// needs to reach us — watchdog.bat opens the browser at it. The bridge walks the
// port range on a collision, so the bound port is not knowable in advance and
// guessing it is how you end up pointing a browser at a different app's server.
const PORT_FILE = join(store.DATA_DIR, "bridge-port");

function publishPort(port) {
  try { writeFileSync(PORT_FILE, String(port), "utf8"); }
  catch { /* watchdog falls back to scanning the range; not worth failing boot over */ }
}

function unpublishPort() {
  try { rmSync(PORT_FILE, { force: true }); } catch { /* best effort */ }
}

export function start({ port = Number(process.env.PORT || DEFAULT_PORT), attempts = PORT_SCAN_SPAN } = {}) {
  // Any job still "running" on disk belongs to a bridge process that no longer
  // exists — nothing can ever answer หยุด/ยกเลิก for it, so it's cleared to
  // "failed" before the queue runner or the UI can ever see it as live.
  const reconciledMerge = store.reconcileOrphanedMergeJobs();
  if (reconciledMerge) store.log(`${reconciledMerge} merge job(s) left running by a previous bridge - marked failed`, "warn");
  const reconciled = store.reconcileOrphanedJobs();
  if (reconciled) store.log(`${reconciled} job(s) left running by a previous bridge - marked failed (press retry to run again)`, "warn");
  // Clip jobs go back to QUEUED rather than failed: a half-finished pull lost
  // nothing, and the whole point of a persisted queue is that closing the app
  // mid-batch is not a decision to abandon the batch.
  const reconciledClips = store.reconcileOrphanedClipJobs();
  if (reconciledClips) store.log(`มีคิวดึงคลิปค้างอยู่ ${reconciledClips} สินค้า — กด "เริ่ม" เพื่อทำต่อ`, "warn");

  return new Promise((resolve, reject) => {
    // Both handlers are registered and torn down as a PAIR, per attempt. The
    // obvious shape — `server.listen(p, HOST, cb)` — is subtly wrong here:
    // that callback is registered as a 'listening' listener, and a failed bind
    // does NOT remove it. Retrying then leaves one stale listener per attempt,
    // and they ALL fire when a later port finally succeeds — each closing over
    // the port IT tried. With 24342 busy you got two "Bridge listening" lines
    // (24342 then 24343), the promise resolved with the dead 24342 while the
    // port file ended up with the live 24343, and anything trusting the resolved
    // URL pointed at nothing.
    const attempt = (p, left) => {
      const onError = (err) => {
        server.removeListener("listening", onListening);
        if (err.code === "EADDRINUSE" && left > 0) return attempt(p + 1, left - 1);
        if (err.code === "EADDRINUSE") {
          // The bare error says "address in use :::24362" — the LAST port tried,
          // which is the one port the operator has no reason to care about. Say
          // what was actually attempted, and how to get out of it, because the
          // only fix is outside this process.
          const last = port + attempts;
          const detail = new Error(
            `ไม่มีพอร์ตว่างในช่วง ${port}-${last} (ลองครบทั้ง ${attempts + 1} พอร์ตแล้ว)\n`
            + `  - อาจมี GenClip เปิดค้างอยู่แล้ว ปิดหน้าต่างเดิมก่อน\n`
            + `  - หรือมีโปรแกรมอื่นจองพอร์ตช่วงนี้ไว้ ตรวจด้วย: netstat -ano | findstr :${port}\n`
            + `  - ถ้าต้องใช้ช่วงอื่น ตั้ง PORT=<เลขพอร์ต> ก่อนเปิดโปรแกรม `
            + `(ต้องแก้ DEFAULT_PORT ใน extension/src/lib/protocol.js ให้ตรงกันด้วย)`,
          );
          detail.code = "EADDRINUSE";
          return reject(detail);
        }
        reject(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        // Ask the socket what it bound rather than trusting `p` — the one value
        // that cannot be stale no matter how the retry went.
        const bound = server.address()?.port ?? p;
        publishPort(bound);
        store.log(`Bridge listening on ${HOST}:${bound}`);
        resolve({ port: bound, url: `http://${HOST}:${bound}` });
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(p, HOST);
    };
    attempt(port, attempts);
  });
}

export function stop() {
  store.flushNow();
  unpublishPort();
  return new Promise((resolve) => server.close(resolve));
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => { store.flushNow(); unpublishPort(); process.exit(0); });
}
// Covers the paths the signal handlers don't: a clean return, and crashLog()'s
// own process.exit() below. A stale port file would send the watchdog's browser
// at a port nothing is listening on.
process.on("exit", unpublishPort);

// Without these, ANY unhandled exception/rejection anywhere in the bridge kills
// the process instantly and silently. This can't make a crash survivable (the
// process state may be corrupted — it still exits), but it makes the LAST thing
// that happened durable: printed to the terminal AND written to the store's log,
// which the UI's log panel can show even after the bridge is long dead.
function crashLog(label, err) {
  const message = err instanceof Error ? (err.stack || err.message) : String(err);
  console.error(`\n[bridge] ${label}:\n${message}\n`);
  try { store.log(`bridge crashed (${label}): ${err?.message || err}`, "error"); store.flushNow(); } catch { /* store itself may be what's broken */ }
  process.exitCode = 1;
  process.exit(1);
}
process.on("uncaughtException", (err) => crashLog("uncaughtException", err));
process.on("unhandledRejection", (err) => crashLog("unhandledRejection", err));

// Standalone mode: `node server/bridge.mjs` (npm run bridge) — run against a real
// browser at the printed URL. Under Electron this module is imported, not the
// entry point, so this block stays dormant and electron/main.js calls start().
if (process.argv[1] && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { url } = await start();
  // English, like every other console line — see the note on store.mjs's console
  // mirror: a stock Windows console font has no Thai glyphs.
  console.log(`\n  GenClip bridge  ->  ${url}`);
  console.log("  Load the extension unpacked from the extension/ folder, then open the URL above.\n");
}
