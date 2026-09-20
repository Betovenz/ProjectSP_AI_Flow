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

import { ACTION, CHANNEL, DEFAULT_PORT, PORT_SCAN_SPAN, JOB, SERVICE } from "../shared/protocol.mjs";
import {
  FLOW_IMAGE_MODELS, videoModelsForTier, videoModel, DEFAULT_VIDEO_MODEL,
  DEFAULT_IMAGE_MODEL, STYLE_OPTIONS, DIRECTION_FIELDS, ASPECTS_VIDEO,
  TEXT_MODES, DEFAULT_TEXT_MODE, MAX_CONCURRENCY, DEFAULT_CONCURRENCY,
  CHARACTER_MODES, DEFAULT_CHARACTER_MODE, characterMode,
  SCENE_MODES, DEFAULT_SCENE_MODE, MAX_EXTENDED_SCENES, sceneMode,
} from "../shared/catalog.mjs";
import { buildPrompt, buildCharacterPrompt, resolveSceneVideoPrompt, promptSetsFrom } from "../shared/prompt.mjs";
import * as store from "./store.mjs";
import * as ext from "./ext-link.mjs";
import * as tiktok from "./tiktok.mjs";
import * as adb from "./adb.mjs";
import * as library from "./library.mjs";
import * as postRunner from "./post-runner.mjs";
import * as shopee from "./shopee.mjs";
import { startQueue, requestStop, runnerState, testGenerateImage, checkFlowConnection, cancelJob } from "./runner.mjs";
import { genOrderNumber, MEDIA_DIR, downloadToFile, mediaUrlFor, sourceOf, migrateLegacyMediaFolders } from "./media-store.mjs";
import * as mediaStore from "./media-store.mjs";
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
    // Channels and the current channel's showcase. `publicTiktokAccounts()` and
    // not the raw rows: these go out over SSE on every state push, and the raw
    // rows carry live TikTok session cookies.
    tiktok: {
      online: tiktok.online(),
      accounts: tiktok.accounts(),
      // One row per Chrome profile that has connected this run. The account table
      // shows which browser each account came from, so the operator knows which
      // window to go and fix when a session dies.
      profiles: tiktok.profiles(),
      activeAccountId: tiktok.activeAccountId(),
      // What the scan is doing right now, for the progress line on the account page.
      scan: store.tiktokScan(),
      showcase: (() => {
        const pull = tiktok.lastShowcase();
        if (!pull) return null;
        // Counts and flags only. The product array can be thousands of rows and
        // would ride every state push; the page fetches it on demand instead.
        const { products, ...rest } = pull;
        return rest;
      })(),
    },
    // Registered phones joined with whatever `adb devices` said on the last scan.
    // The live half is deliberately not persisted — see store.devices().
    adb: adbSnapshot(),
    // Counts only. The row list is read from disk and can be hundreds of entries,
    // and this snapshot goes out over SSE on every state change.
    library: library.summary(),
    post: {
      jobs: store.postJobs().slice(0, 500),
      runner: postRunner.postRunnerState(),
    },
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
      characterModes: CHARACTER_MODES,
      sceneModes: SCENE_MODES,
      maxExtendedScenes: MAX_EXTENDED_SCENES,
      sceneRoles: store.SCENE_ROLES,
      maxConcurrency: MAX_CONCURRENCY,
      defaults: {
        videoModel: DEFAULT_VIDEO_MODEL, imageModel: DEFAULT_IMAGE_MODEL,
        textMode: DEFAULT_TEXT_MODE, concurrency: DEFAULT_CONCURRENCY,
        characterMode: DEFAULT_CHARACTER_MODE,
        sceneMode: DEFAULT_SCENE_MODE,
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
  const fetchCount = hasConds ? Math.min(want * 6, 120) : want;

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
  if (isHalted()) throw new Error("Shopee ขอให้ยืนยันตัวตน — ยืนยันในแท็บ Shopee ก่อนสแกนต่อ");

  const saved = [];
  const failed = [];
  let halted = false;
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
      if (isVerify(err.message)) {
        raiseHalt(err.message, "สแกนสินค้า");
        halted = true;
        break;
      }
    }
  }
  return { saved, failed, halted };
}

/**
 * Queue one job per product, all reading the ACTIVE prompt preset. ref1 read the
 * same values off a single global settings blob; the only behavioural change is
 * where they come from — every guard below is ported unchanged.
 */
async function handleJobSubmit(body) {
  const ids = Array.isArray(body.productIds) ? body.productIds : [body.productId].filter(Boolean);
  if (!ids.length) throw new Error("pick a product first");

  const preset = body.presetId ? store.preset(body.presetId) : store.activePreset();
  if (!preset) throw new Error("prompt preset not found");

  const model = videoModel(preset.videoModel || DEFAULT_VIDEO_MODEL);
  if (!model) throw new Error(`unknown model ${preset.videoModel}`);

  // Concurrency is deliberately NOT read here. It is a runner setting, not a job
  // field — server/runner.mjs takes it from the active preset when it opens lanes
  // (and clamps the range there). Submitting used to read it only to refuse
  // certain models above 1 slot; with that gone, the read was dead weight.
  const textMode = preset.textMode === "noText" ? "noText" : DEFAULT_TEXT_MODE;

  // The preset's scene rows ARE the scene count — one image+video per row, merged
  // at the end (server/runner.mjs). Copied onto the job so editing the preset
  // later never rewrites what an already-queued job is going to generate.
  // Extended chains are capped by Flow, not by us: one clip can be extended twice.
  // Clamped HERE rather than trusted from the editor, because a preset saved while
  // the mode was "separate" can carry more scenes than the mode it is submitted
  // under allows, and a job that quietly generates only some of its scenes is worse
  // than one that says why.
  const mode = sceneMode(preset.sceneMode);
  const sceneCap = mode === "extended" ? MAX_EXTENDED_SCENES : 10;
  const planned = (preset.scenes?.length ? preset.scenes : [store.defaultScene(0)]);
  if (mode === "extended" && planned.length > sceneCap) {
    store.log(`โหมดต่อเนื่องรองรับสูงสุด ${sceneCap} ฉาก — ตัดจาก ${planned.length} เหลือ ${sceneCap}`, "warn",
      { stage: "queue.sceneCap" });
  }
  const scenePlan = planned.slice(0, sceneCap)
    .map((sc, i) => ({ role: sc.role || store.defaultScene(i).role }));

  // ── copy every reference photo to disk BEFORE anything is queued ──
  //
  // Generating used to read the Shopee CDN URL at run time, which made a job
  // depend on Shopee still serving that exact file hours later — and re-fetch it
  // on every Flow room switch. The photos are copied once, here, and the job
  // carries paths. They are keyed by ORDER NUMBER so they belong to the job:
  // deleting the product on the ค้นหาสินค้า page cannot take them away.
  //
  // This runs BEFORE the create loop on purpose: a batch that cannot fetch its
  // photos should add NO jobs, rather than half a queue plus an error. And the
  // failure lands at the moment the operator presses the button.
  const refCount = Math.max(1, Math.min(3, Number(store.settings().refImages) || 3));
  const plan = new Map();              // productId -> { orderNumber, files, urls }
  try {
    for (const productId of ids) {
      let p = store.product(productId);
      if (!p) {
        const hit = (store.searches()[0]?.items || []).find((h) => h.id === productId);
        if (hit) p = store.upsertProduct(shopee.productFromSearchHit(hit));
      }
      if (!p) continue;                // the create loop raises the real error
      const urls = (body.referenceImages || p.images || []).slice(0, refCount);
      const orderNumber = genOrderNumber();
      if (!urls.length) { plan.set(productId, { orderNumber, files: [], urls: [] }); continue; }
      try {
        plan.set(productId, { orderNumber, files: await mediaStore.ensureJobImages(orderNumber, urls), urls });
      } catch (err) {
        throw new Error(`${p.name || productId}: ${err.message || err}`);
      }
    }
  } catch (err) {
    // Nothing was queued, so nothing will ever read these — clean up rather than
    // leave a failed batch's files behind on every retry.
    for (const { orderNumber } of plan.values()) mediaStore.removeJobImages(orderNumber);
    throw err;
  }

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
      orderNumber: plan.get(productId)?.orderNumber || genOrderNumber(),
      title: String(p.name || "").slice(0, 70) || productId,
      thumb: p.images?.[0] || p.image || "",
      presetId: preset.id,
      presetName: preset.name,
      // "SP" or "TTK". Copied onto the job rather than looked up later: the
      // product row can be deleted while the job is still queued, and the folder
      // the job writes into must not change under it when that happens.
      source: sourceOf(p),
      // THE PRODUCT LINK, copied for exactly the same reason as `source` above.
      // It is what goes in the Shopee post, and the connect log is where the
      // phone-posting side reads it from — but the row it is being read off here
      // can be gone by the time this job runs. The ordinary way of working is
      // search, send to the queue, clear the search list, and that last step used
      // to take the link away from every job still waiting: the log then carried
      // "" and the post had no link at all. Copy it now, while it exists.
      productUrl: p.url || "",
      // The full name too. `title` is sliced to 70 characters for the queue row,
      // which is a display decision — the connect log needs the real one.
      productName: String(p.name || ""),
      // The post caption. Normally filled in later from the Jobs Queue page
      // (/api/jobs/caption); accepted here so a page that already knows it can
      // queue and caption in one call rather than two.
      postCaption: mediaStore.cleanCaption(body.caption),
      videoModel: model.id,
      imageModel: preset.imageModel || DEFAULT_IMAGE_MODEL,
      aspect: preset.aspect || "portrait",
      sceneCount: scenePlan.length,
      scenePlan,
      textMode,
      // Copied onto the job like textMode: editing the preset while this job
      // waits in the queue must not change what it is going to generate.
      characterMode: characterMode(preset.characterMode),
      // Copied onto the job for the same reason as textMode: editing the preset
      // while this job waits must not change what it is going to generate.
      sceneMode: sceneMode(preset.sceneMode),
      direction: preset.direction || {},
      ...promptSetsFrom(preset),
      sceneVideoPrompts: (Array.isArray(preset.sceneVideoPrompts) ? preset.sceneVideoPrompts : [])
        .slice(0, scenePlan.length),
      // How many of the product's photos go to Flow as reference images. Capped
      // at 3 regardless of the setting: each one is a separate upload per job (and
      // per room switch), so the cost of a 4th is real while the gain is not.
      // `p.images` is whatever the scan/search record happened to carry. A record
      // saved before that field existed — or one that scanned a listing with no
      // gallery — used to take the WHOLE submit down with "cannot read properties
      // of undefined", naming neither the product nor the field.
      // LOCAL FILE PATHS, not Shopee URLs. The copy is made just above; the
      // originals ride along in `referenceUrls` only so the runner has something
      // to fall back on if a file is deleted from disk before the job runs.
      referenceImages: plan.get(productId)?.files || [],
      referenceUrls: plan.get(productId)?.urls || [],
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
  merged.scenes = merged.scenes.map((scene, i) => ({ role: scene?.role || store.defaultScene(i).role }));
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
  // The caption typed on the Merge Clip page rides along with the batch — it is
  // written onto the jobs here, at queue time, and reaches the connect log when
  // the encode finishes (merge-runner.mjs).
  return queueMerge(ids, { caption: body.caption });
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
function queueMerge(ids, opts = {}) {
  // Cut to what Shopee will keep, once, here — so the job, the connect log and
  // what the operator was shown are all the same string.
  const caption = mediaStore.cleanCaption(opts.caption);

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
      // Carried per clip so the job below can describe the product it is FOR
      // without going back to the pool — which "ลบคลิปต้นทางหลัง merge" empties
      // as soon as the encode is done.
      shopid: review.shopid || "",
      itemid: review.itemid || "",
      productId: review.productId || "",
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
    const first = group[0];
    // The product this video is OF, resolved once and copied onto the job. Same
    // rule as the generate queue: a link looked up when the encode finishes is a
    // link that can already be gone, because deleting a product on the ค้นหาสินค้า
    // page (or clearing the clip pool) does not ask what is queued.
    const product = first.productId ? store.product(first.productId) : null;
    created.push(store.addMergeJob({
      orderNumber,
      title: first.title,
      clips: group,
      clipCount: group.length,
      meta: `${group.length} คลิป`,
      // Review clips are pulled from Shopee PDPs, so the fallback link is that
      // product's own page — built from the ids the clip carries rather than
      // left empty when the product row is missing. A post with no link is the
      // one failure the operator cannot fix from the phone.
      productId: first.productId || `${first.shopid}_${first.itemid}`,
      productName: product?.name || first.title || "",
      productUrl: product?.url || shopee.pdpUrl(first.shopid, first.itemid),
      // Which folder set this order writes into. sourceOf() defaults to SP, which
      // is right for review clips — they only come from Shopee.
      source: sourceOf(product),
      // Named `postCaption`, NOT `caption`: merge-runner.mjs already reads
      // `job.caption` as the words to burn ON SCREEN (the kinetic/textfade
      // cards). Reusing that key would silently print the post caption over the
      // video, which is a different thing said in a different place.
      postCaption: caption,
    }));
  }
  store.log(`merge: queued ${created.length} job(s) from ${clips.length} clip(s)`, "info", {
    stage: "merge.queued", jobs: created.length, clips: clips.length,
  });
  return { jobs: created };
}

// ── adb presence cache ──────────────────────────────────────────────────────
// `snapshot()` is synchronous and runs on every state push; `adb devices` is a
// subprocess that takes ~100ms. Polling it from the snapshot would put a process
// spawn behind every queue tick, so the scan runs on its own timer and the
// snapshot reads the last answer.
// The port we actually bound. The TikTok web path hands a media URL to a content
// script running inside tiktok.com, where a bare `/media/...` would resolve
// against tiktok.com and 404 — so that one destination needs the absolute form.
let boundPort = 0;
function boundOrigin() { return boundPort ? `http://${HOST}:${boundPort}` : ""; }

let adbLast = { at: 0, ok: false, error: "ยังไม่ได้สแกน", devices: [] };
let adbScanning = false;

async function refreshAdb() {
  if (adbScanning) return adbLast;
  adbScanning = true;
  try {
    const got = await adb.devices();
    const before = JSON.stringify(adbLast.devices);
    adbLast = { at: Date.now(), ok: got.ok, error: got.error || "", devices: got.devices };
    // Only push when something actually changed — this runs every few seconds and
    // an unconditional push would repaint the whole UI on a timer.
    if (JSON.stringify(adbLast.devices) !== before) pushState();
  } finally {
    adbScanning = false;
  }
  return adbLast;
}

function adbSnapshot() {
  const live = new Map(adbLast.devices.map((d) => [d.serial, d]));
  return {
    ok: adbLast.ok,
    error: adbLast.error,
    scannedAt: adbLast.at,
    // The live tail the Manage Device page shows. Short on purpose: it goes out on
    // every state push, and the page only ever renders the last screenful.
    log: store.adbLogTail(60),
    // One row per REGISTERED device, plus any live device not yet registered —
    // a phone that is plugged in but unknown is exactly what the scan button is
    // for, and hiding it until then would make the button look broken.
    devices: [
      ...store.devices()
        .slice()
        .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0))
        .map((d) => {
          const now = live.get(d.serial);
          return {
            ...d,
            state: now?.state || "missing",
            online: Boolean(now?.online),
            model: now?.model || d.model || "",
            registered: true,
          };
        }),
      ...adbLast.devices
        .filter((d) => !store.device(d.serial))
        .map((d) => ({
          serial: d.serial, name: d.model || d.serial, model: d.model,
          state: d.state, online: d.online, registered: false, paused: false,
        })),
    ],
  };
}

// ── Set VDO Device: spreading finished clips over the phones ────────────────
// The page sets a rule — "6 per phone, evenly, no repeats" — and this turns it
// into post jobs, one per clip per phone.
//
// It deliberately does NOT push the files here. The clip still travels at post
// time, inside the job (post-shopee.mjs / post-tiktok-app.mjs both push their own
// video), because a file pushed hours early is a file the operator has to go and
// delete off fifty phones by hand the moment they change their mind about the
// spread. What this writes is the PLAN; the queue carries it out.

/** The two destinations a spread can target. TikTok Web is excluded on purpose:
 *  it drives one Chrome, so "spread it over the phones" has no meaning there. */
const SPREAD_DESTS = new Set([store.POST_DEST.SHOPEE, store.POST_DEST.TIKTOK]);

/** Assumed size of one clip when a phone reports free space but the pool is empty
 *  — only used by the `space` mode's disk cap, and only to keep it from dividing
 *  by zero. Real pools always supply their own average. */
const ASSUMED_CLIP_BYTES = 50 * 1024 * 1024;

// `df` over ADB is a round trip per phone, and this page can be looking at fifty
// of them. Cached briefly so opening the page, switching a dropdown and pressing
// the button do not each pay for the whole fleet.
const SPACE_TTL_MS = 60_000;
const spaceCache = new Map();   // serial -> { at, bytes }

async function freeSpaceFor(serials) {
  const now = Date.now();
  const want = serials.filter((x) => (spaceCache.get(x)?.at || 0) < now - SPACE_TTL_MS);
  // Small batches: adb.freeSpace is a shell round trip, and the whole fleet at
  // once is the same thing that takes the adb server down under push load.
  for (let i = 0; i < want.length; i += 6) {
    const batch = want.slice(i, i + 6);
    await Promise.all(batch.map(async (serial) => {
      let bytes = 0;
      try { bytes = await adb.freeSpace(serial); } catch { bytes = 0; }
      spaceCache.set(serial, { at: Date.now(), bytes });
    }));
  }
  return new Map(serials.map((x) => [x, spaceCache.get(x)?.bytes || 0]));
}

/** Is this clip already up on the destination the spread is aiming at?
 *
 *  TikTok counts BOTH ways of getting there. The phone app and tiktok.com are
 *  different machinery to the queue but the same platform to the account, and
 *  answering "not posted" for a clip already live is how it goes up twice. Same
 *  rule the Manage Video page uses. */
function alreadyPosted(video, dest) {
  const p = video.posted || {};
  return dest === store.POST_DEST.TIKTOK ? Boolean(p.tiktok || p.tiktokWeb) : Boolean(p[dest]);
}

/** The settings a spread runs under: what is stored, overridden by whatever the
 *  page just sent. Read through one function so the plan preview and the apply
 *  can never disagree about what they were asked to do. */
function spreadConfig(body = {}) {
  const saved = store.settings().spread || {};
  const dest = SPREAD_DESTS.has(body.dest) ? body.dest
    : SPREAD_DESTS.has(saved.dest) ? saved.dest
    : store.POST_DEST.TIKTOK;
  const perRaw = body.perDevice ?? saved.perDevice ?? 6;
  const perDevice = Math.min(100, Math.max(0, Math.round(Number(perRaw) || 0)));
  const mode = ["even", "rank", "space"].includes(body.mode) ? body.mode
    : ["even", "rank", "space"].includes(saved.mode) ? saved.mode
    : "even";
  const unique = body.unique === undefined ? saved.unique !== false : Boolean(body.unique);
  return { dest, perDevice, mode, unique };
}

/**
 * Hand `pool` out to `usable`, honouring each phone's `room`.
 *
 * Pure on purpose: everything that had to ask adb, the store or the disk is done
 * by the time this runs, so the one thing worth being sure about — who ends up
 * with what — can be checked on a fleet of fifty without owning fifty phones.
 */
export function spreadAssign(usable, pool, cfg) {
  // One entry per clip-sized hole, in the order the holes should be filled.
  const slots = [];
  if (cfg.mode === "rank") {
    // ตามอันดับเครื่อง: fill #01 to its limit, then #02. The top-ranked phones are
    // the ones the operator trusts, and this hands them the whole day's work
    // before the spares see any.
    for (const d of usable) for (let k = 0; k < d.room; k += 1) slots.push(d.serial);
  } else {
    // เท่ากันทุกเครื่อง (and ตามพื้นที่ว่าง, whose weighting is already in `room`):
    // one clip each, round and round, so a short pool spreads instead of piling
    // onto the first phone.
    const deepest = Math.max(0, ...usable.map((d) => d.room));
    for (let round = 0; round < deepest; round += 1) {
      for (const d of usable) if (d.room > round) slots.push(d.serial);
    }
  }

  const assign = [];
  for (let i = 0; i < slots.length; i += 1) {
    const clip = cfg.unique ? pool[i] : pool[i % (pool.length || 1)];
    if (!clip) break;               // pool ran out — the rest of the holes stay empty
    assign.push({ serial: slots[i], clip });
  }
  return assign;
}

/**
 * Work out who gets what, without writing anything.
 *
 * Returns the same shape the page draws, so "คำนวณ" and "กระจายงานทั้งหมด" are the
 * same computation run twice rather than two functions that drift apart.
 */
async function spreadPlan(body = {}) {
  const cfg = spreadConfig(body);
  const online = new Set(adbLast.devices.filter((d) => d.online).map((d) => d.serial));

  // What each phone is already holding, and which clips are already spoken for.
  // A job still queued counts as spoken for: it has not gone out yet, but handing
  // the same clip to a second phone because of that is a double post waiting to
  // happen.
  const have = new Map();
  const pending = new Set();
  for (const j of store.postJobs()) {
    if (j.dest !== cfg.dest) continue;
    if (![store.POST_STATUS.QUEUED, store.POST_STATUS.RUNNING].includes(j.status)) continue;
    have.set(j.serial, (have.get(j.serial) || 0) + 1);
    pending.add(j.videoId);
  }

  // An explicit list wins; with none, every phone that has not been switched off
  // on the page takes part.
  const picked = Array.isArray(body.serials) && body.serials.length
    ? new Set(body.serials.map(String))
    : null;

  const rows = store.devices().slice().sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0))
    .map((d, i) => {
      const chosen = picked ? picked.has(d.serial) : !d.spreadOff;
      // Every reason a phone sits this one out, in the order that matters to the
      // operator: unplugged first, because that is the one they can fix.
      const skip = !online.has(d.serial) ? "offline"
        : d.paused ? "paused"
        : !chosen ? "off"
        : "";
      const limit = Number(d.limit) > 0 ? Math.round(Number(d.limit)) : cfg.perDevice;
      const held = have.get(d.serial) || 0;
      return {
        serial: d.serial, name: d.name || d.serial, rank: i + 1,
        online: online.has(d.serial), paused: Boolean(d.paused), off: !chosen,
        // `limit` is what this phone actually runs on; `own` is the override that
        // produced it, 0 when the phone is simply following the page's number. The
        // box on the page needs both or it cannot tell them apart.
        skip, limit, own: Number(d.limit) > 0 ? Math.round(Number(d.limit)) : 0, have: held,
        room: skip ? 0 : Math.max(0, limit - held),
        free: 0, add: 0,
      };
    });

  // Clips that could go out: on disk, not up on this platform, not already queued
  // for it. Oldest first — the post queue drains in the order jobs were made, and
  // spreading the newest clips first would leave the oldest permanently last.
  const pool = library.list()
    .filter((v) => !alreadyPosted(v, cfg.dest) && !pending.has(v.id))
    .sort((a, b) => a.madeAt - b.madeAt);

  const usable = rows.filter((d) => !d.skip);

  if (cfg.mode === "space" || body.space) {
    const space = await freeSpaceFor(usable.map((d) => d.serial));
    for (const d of rows) d.free = space.get(d.serial) || 0;
  }
  if (cfg.mode === "space") {
    // "ตามพื้นที่ว่าง" means the disk gets a vote, not just the limit: a phone with
    // room for two more clips is given two, whatever its quota says. A phone that
    // did not answer `df` reports 0 and is left on its quota rather than cut to
    // nothing — refusing to use a working phone because one shell command timed
    // out is the worse failure.
    const avg = pool.length
      ? Math.max(1, Math.round(pool.reduce((n, v) => n + v.bytes, 0) / pool.length))
      : ASSUMED_CLIP_BYTES;
    for (const d of usable) {
      if (!d.free) continue;
      d.room = Math.min(d.room, Math.floor(d.free / avg));
    }
  }

  const assign = spreadAssign(usable, pool, cfg);

  const byDevice = new Map();
  for (const a of assign) byDevice.set(a.serial, (byDevice.get(a.serial) || 0) + 1);
  for (const d of rows) d.add = byDevice.get(d.serial) || 0;

  return {
    ...cfg,
    devices: rows,
    usable: usable.length,
    poolTotal: pool.length,
    total: assign.length,
    poolLeft: cfg.unique ? Math.max(0, pool.length - assign.length) : pool.length,
    assign,
  };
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
    // An extension that sends no channel is an older build of the main one — the
    // TikTok extension has never existed without sending it.
    const cmd = await ext.poll(
      url.searchParams.get("channel") || CHANNEL.MAIN,
      url.searchParams.get("install") || "",
    );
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
    ext.noteSites(body.sites || {}, body.channel || CHANNEL.MAIN, body.installId || "");
    if (body.flowTier) store.updateSettings({ flowTier: body.flowTier });
    pushState();
    return json(res, 200, { ok: true });
  }
  if (p === "/ext/log" && req.method === "POST") {
    const body = await readJsonBody(req);
    const tag = body.channel === CHANNEL.TIKTOK ? "ext:tiktok" : "ext";
    store.log(`[${tag}] ${body.msg}`, body.level || "info");
    pushState();
    return json(res, 200, { ok: true });
  }

  // ---------------- TikTok ----------------
  // Thin pass-throughs: every one of these is one command to the TikTok extension.
  // They live behind POST even when they only read, because they all cost a real
  // round trip through the browser and none should be retried by a link prefetch.
  if (p === "/api/tiktok/status" && req.method === "POST") {
    try {
      return json(res, 200, { ok: true, online: tiktok.online(), ...(await tiktok.tabs()) });
    } catch (err) {
      return json(res, 200, { ok: false, online: tiktok.online(), error: String(err.message || err) });
    }
  }
  // Which account this Chrome is signed into right now — what "เพิ่มช่อง" is
  // about to bind. Not the same thing as the bound channel list below.
  if (p === "/api/tiktok/account" && req.method === "POST") {
    try {
      return json(res, 200, { ok: true, ...(await tiktok.currentAccount()) });
    } catch (err) {
      return json(res, 200, { ok: false, error: String(err.message || err) });
    }
  }
  // ---- channels ----
  if (p === "/api/tiktok/channels" && req.method === "POST") {
    const body = await readJsonBody(req);
    try {
      if (body.act === "scan") {
        // Each phase is written to the store and pushed immediately. Without this
        // the page sits on "สแกน…" for a minute with nothing to show, which reads
        // as a hang rather than as work.
        store.setTiktokScan({ running: true, phase: "start", detail: "", done: 0, total: 0, found: 0, error: "" });
        pushState();
        try {
          const out = await tiktok.scanProfiles({
            installId: body.installId,
            onProgress: (p) => { store.setTiktokScan(p); pushState(); },
          });
          store.setTiktokScan({ running: false, phase: "done", found: out.found || 0 });
          pushState();
          return json(res, 200, { ok: true, ...out });
        } catch (err) {
          store.setTiktokScan({ running: false, phase: "error", error: String(err.message || err) });
          pushState();
          throw err;
        }
      }
      if (body.act === "verify") {
        const out = body.id ? await tiktok.verifyAccount(body.id) : await tiktok.verifyAll();
        pushState();
        return json(res, 200, { ok: true, ...out });
      }
      if (body.act === "rename") {
        pushState();
        return json(res, 200, { ok: true, ...tiktok.renameAccount(body.id, body.name) });
      }
      if (body.act === "renameProfile") {
        const out = await tiktok.renameProfile(body.installId, body.label);
        pushState();
        return json(res, 200, { ok: true, ...out });
      }
      if (body.act === "delete") {
        tiktok.deleteAccount(body.id);
        pushState();
        return json(res, 200, { ok: true });
      }
      if (body.act === "select") {
        const id = tiktok.setActiveAccount(body.id);
        pushState();
        return json(res, 200, { ok: true, activeAccountId: id });
      }
      return json(res, 400, { ok: false, error: `act ไม่ถูกต้อง: ${body.act}` });
    } catch (err) {
      return json(res, 200, { ok: false, error: String(err.message || err) });
    }
  }
  if (p === "/api/tiktok/showcase" && req.method === "POST") {
    const body = await readJsonBody(req);
    try {
      const out = await tiktok.showcase({
        accountId: body.accountId,
        onProgress: (msg) => store.log(msg),
      });
      if (out.partial) {
        store.log(`ดึง showcase ได้ไม่ครบ — ได้ ${out.total} สินค้า (${out.pages} หน้า)`, "warn");
      } else {
        store.log(`ดึง showcase ครบ ${out.total} สินค้า (พร้อมขาย ${out.available})`);
      }
      pushState();
      return json(res, 200, { ok: true, ...out });
    } catch (err) {
      pushState();     // a dead session is marked on the row; the UI needs to see it
      return json(res, 200, { ok: false, error: String(err.message || err) });
    }
  }
  // The product array, on demand. Deliberately NOT in the snapshot: a showcase can
  // be thousands of rows and the snapshot goes out over SSE on every state change,
  // so shipping it there would push megabytes per queue tick.
  if (p === "/api/tiktok/showcase/items" && req.method === "POST") {
    const body = await readJsonBody(req);
    const pull = tiktok.lastShowcase(body.accountId);
    if (!pull) return json(res, 200, { ok: true, products: [], never: true });
    return json(res, 200, { ok: true, ...pull });
  }
  // Showcase products are TikTok product ids, not Shopee shopid/itemid pairs, so
  // they enter the generate queue through their own upsert rather than the scan
  // path — see the comment on store.tiktokShowcase.
  if (p === "/api/tiktok/showcase/send" && req.method === "POST") {
    const body = await readJsonBody(req);
    try {
      const pull = tiktok.lastShowcase(body.accountId);
      if (!pull) throw new Error("ยังไม่ได้ดึง showcase");
      const wanted = new Set((body.ids || []).map(String));
      const matched = pull.products.filter((x) => wanted.has(x.id));
      // The UI locks the tickbox on these, but the UI is not the guard: a stale
      // page or a direct call would otherwise queue a video for a product that
      // cannot be pinned to the post it is being made for.
      const picked = matched.filter((x) => x.available !== false);
      const skipped = matched.length - picked.length;
      if (!picked.length) {
        throw new Error(skipped ? "สินค้าที่เลือกหมดสต๊อกทั้งหมด — ปักตะกร้าไม่ได้" : "ยังไม่ได้เลือกสินค้า");
      }
      const acct = store.tiktokAccount(pull.accountId);
      const ids = [];
      for (const item of picked) {
        const row = store.upsertProduct({
          id: `tiktok_${item.id}`,
          source: "tiktok-showcase",
          tiktokProductId: item.id,
          tiktokAccountId: pull.accountId,
          shopid: "", itemid: "",
          name: item.title,
          price: item.price,
          images: item.image ? [item.image] : [],
          shopName: item.shop || acct?.name || "",
        });
        ids.push(row.id);
      }

      // AND ACTUALLY QUEUE THEM. This used to stop at upsertProduct — the button
      // says "ส่งเข้าคิวเจน", the log said "เข้าคิว", and the Jobs Queue stayed
      // empty because nothing ever created a job. The ค้นหาสินค้า page's button
      // has always gone through handleJobSubmit; this one only looked like it did.
      const submitted = await handleJobSubmit({ productIds: ids });
      const added = submitted.jobs?.length || 0;
      store.log(`ส่งสินค้าจาก showcase เข้าคิวเจน ${added} งาน`
        + (skipped ? ` (ข้ามที่หมดสต๊อก ${skipped})` : ""));
      if (store.settings().autoRun) startQueue(pushState);
      pushState();
      return json(res, 200, { ok: true, added, skipped, jobs: submitted.jobs });
    } catch (err) {
      return json(res, 200, { ok: false, error: String(err.message || err) });
    }
  }
  if ((p === "/api/tiktok/stage" || p === "/api/tiktok/publish") && req.method === "POST") {
    const body = await readJsonBody(req);
    try {
      const out = p.endsWith("/stage") ? await tiktok.stage(body) : await tiktok.publish(body);
      for (const w of out.warnings || []) store.log(`[tiktok] ${w}`, "warn");
      return json(res, 200, { ok: true, ...out });
    } catch (err) {
      return json(res, 200, { ok: false, error: String(err.message || err) });
    }
  }

  // ---------------- post queue ----------------
  if (p === "/api/post" && req.method === "POST") {
    const body = await readJsonBody(req);
    try {
      if (body.act === "queue") {
        // Rows are built HERE, not in the browser: the absolute path and the
        // media URL come off the library, and a page that supplied its own could
        // queue a job pointing at a file that is not there any more.
        const jobs = [];
        for (const id of body.ids || []) {
          const video = library.find(id);
          if (!video) continue;
          jobs.push({
            dest: body.dest,
            videoId: video.id,
            videoPath: video.path,
            videoUrl: video.url,
            mediaUrl: `${boundOrigin()}${video.url}`,
            title: video.title || video.name,
            caption: body.caption || "",
            hashtags: body.hashtags || [],
            productId: body.productId || "",
            productCta: body.productCta || "",
            serial: body.serial || "",
            finalize: body.finalize || "",
          });
        }
        if (!jobs.length) throw new Error("ไม่พบวิดีโอที่เลือก");
        if (body.dest !== store.POST_DEST.TIKTOK_WEB && !body.serial) {
          throw new Error("ปลายทางนี้ต้องเลือกเครื่องก่อน");
        }
        const added = store.addPostJobs(jobs);
        store.log(`เพิ่มงานโพสต์ ${added.length} งาน → ${body.dest}${body.serial ? ` (${body.serial})` : ""}`);
        pushState();
        return json(res, 200, { ok: true, added: added.length });
      }
      if (body.act === "spreadPlan") {
        const { assign, ...plan } = await spreadPlan(body);
        return json(res, 200, { ok: true, ...plan });
      }
      if (body.act === "spread") {
        const plan = await spreadPlan(body);
        // Saved on APPLY, not on every keystroke: the numbers the operator was
        // trying out in the boxes are not a decision until they press the button.
        store.updateSettings({ spread: { dest: plan.dest, perDevice: plan.perDevice, mode: plan.mode, unique: plan.unique } });
        if (!plan.assign.length) {
          const why = !plan.usable ? "ไม่มีเครื่องที่รับงานได้"
            : !plan.poolTotal ? "ไม่มีคลิปที่ยังไม่ได้โพสต์"
            : "ทุกเครื่องเต็มโควตาแล้ว";
          return json(res, 200, { ok: false, error: why });
        }
        const caption = store.settings().post?.caption || "";
        const added = store.addPostJobs(plan.assign.map(({ serial, clip }) => ({
          dest: plan.dest,
          videoId: clip.id,
          videoPath: clip.path,
          videoUrl: clip.url,
          mediaUrl: `${boundOrigin()}${clip.url}`,
          title: clip.title || clip.name,
          caption,
          serial,
        })));
        store.log(`กระจายงาน ${added.length} คลิป → ${plan.dest} · ${plan.devices.filter((d) => d.add).length} เครื่อง (${plan.mode})`);
        pushState();
        return json(res, 200, { ok: true, added: added.length, devices: plan.devices.filter((d) => d.add).length });
      }
      if (body.act === "run") { postRunner.drain(); return json(res, 200, { ok: true }); }
      if (body.act === "stop") { postRunner.stop(); return json(res, 200, { ok: true }); }
      if (body.act === "cancel") return json(res, 200, { ok: postRunner.cancelJob(body.id) });
      if (body.act === "retry") return json(res, 200, { ok: postRunner.retryJob(body.id) });
      if (body.act === "remove") {
        const n = store.removePostJobs(body.ids || []);
        pushState();
        return json(res, 200, { ok: true, removed: n });
      }
      if (body.act === "clear") {
        const n = store.clearPostJobs(body.statuses || []);
        pushState();
        return json(res, 200, { ok: true, removed: n });
      }
      if (body.act === "capacity") return json(res, 200, { ok: true, ...(await postRunner.capacity()) });
      return json(res, 400, { ok: false, error: `act ไม่ถูกต้อง: ${body.act}` });
    } catch (err) {
      return json(res, 200, { ok: false, error: String(err.message || err) });
    }
  }

  // ---------------- video library ----------------
  if (p === "/api/library" && req.method === "POST") {
    const body = await readJsonBody(req);
    try {
      if (body.act === "list") return json(res, 200, { ok: true, videos: library.list(), ...library.summary() });
      if (body.act === "delete") {
        const gone = library.remove(body.id);
        pushState();
        return json(res, 200, { ok: true, deleted: gone });
      }
      if (body.act === "deleteMany") {
        let n = 0;
        for (const id of body.ids || []) { if (library.remove(id)) n += 1; }
        pushState();
        return json(res, 200, { ok: true, deleted: n });
      }
      if (body.act === "reveal") {
        const row = library.find(body.id);
        if (!row) throw new Error("ไม่พบวิดีโอนี้");
        if (!canOpenFolder()) throw new Error(NO_PICKER_REASON);
        await openFolder(row.path);
        return json(res, 200, { ok: true });
      }
      return json(res, 400, { ok: false, error: `act ไม่ถูกต้อง: ${body.act}` });
    } catch (err) {
      return json(res, 200, { ok: false, error: String(err.message || err) });
    }
  }

  // ---------------- devices (ADB) ----------------
  if (p === "/api/devices" && req.method === "POST") {
    const body = await readJsonBody(req);
    try {
      if (body.act === "scan") {
        const got = await adb.devices();
        if (!got.ok) return json(res, 200, { ok: false, error: got.error });
        // Merge the live scan into the registry: a phone the operator has never
        // seen becomes a row (named from its model, because a bare serial tells
        // them nothing), and one they know keeps the name they gave it.
        let added = 0;
        for (const d of got.devices) {
          const known = store.device(d.serial);
          if (!known) added += 1;
          store.upsertDevice({
            serial: d.serial,
            name: known?.name || d.model || d.serial,
            model: d.model,
          });
        }
        store.log(`สแกน ADB เจอ ${got.devices.length} เครื่อง (ใหม่ ${added})`);
        pushState();
        return json(res, 200, { ok: true, found: got.devices.length, added });
      }
      if (body.act === "reconnect") {
        const tried = await adb.reconnect(store.devices().map((d) => d.serial));
        store.log(`ลองต่อเครื่องที่หลุดใหม่: ${tried.join(", ")}`);
        pushState();
        return json(res, 200, { ok: true, tried });
      }
      if (body.act === "rename") {
        const row = store.device(body.serial);
        if (!row) throw new Error("ไม่พบเครื่องนี้");
        const name = String(body.name || "").trim().slice(0, 60);
        if (!name) throw new Error("ชื่อว่างไม่ได้");
        store.upsertDevice({ ...row, name });
        pushState();
        return json(res, 200, { ok: true, name });
      }
      if (body.act === "account") {
        const row = store.device(body.serial);
        if (!row) throw new Error("ไม่พบเครื่องนี้");
        store.upsertDevice({ ...row, account: String(body.account || "").trim().slice(0, 60) });
        pushState();
        return json(res, 200, { ok: true });
      }
      if (body.act === "bulk") {
        // Every one of these runs against EVERY registered device, so one phone
        // being unplugged must not sink the batch — each is reported on its own.
        const rows = store.devices();
        const targets = rows.filter((d) => !body.serials?.length || body.serials.includes(d.serial));

        if (body.cmd === "restartAdb") {
          const out = await adb.restartServer();
          store.log(out.ok ? "รีสตาร์ท adb server แล้ว" : `รีสตาร์ท adb ไม่สำเร็จ: ${out.error}`, out.ok ? "info" : "error");
          pushState();
          return json(res, 200, { ok: out.ok, error: out.error, done: 0, failed: 0 });
        }
        if (body.cmd === "disconnect") {
          const out = await adb.disconnect();
          store.log(`ถอนการเชื่อมต่อ: ${out.message || "ไม่มีเครื่องที่ต่อผ่านเครือข่าย"}`);
          pushState();
          return json(res, 200, { ok: true, message: out.message });
        }

        const failed = [];
        let done = 0;
        for (const d of targets) {
          try {
            if (body.cmd === "wake") await adb.wake(d.serial);
            else if (body.cmd === "openTiktok") await adb.launch(d.serial, "com.ss.android.ugc.trill");
            else if (body.cmd === "openShopee") await adb.launch(d.serial, "com.shopee.th");
            else if (body.cmd === "clearUploads") await adb.clearUploads(d.serial);
            else if (body.cmd === "checkState") {
              // Not "check the account" — nothing in adb can read which user is
              // signed into the Shopee or TikTok app. What CAN be proved is that
              // the phone answers, has a network, and says what is on screen, and
              // that is what this reports rather than a number it cannot know.
              const size = await adb.screenSize(d.serial);
              if (!size) throw new Error("ไม่ตอบ");
              const net = await adb.hasInternet(d.serial);
              if (!net) throw new Error("ไม่ได้ต่อเน็ต");
            } else throw new Error(`คำสั่งไม่รู้จัก: ${body.cmd}`);
            done += 1;
          } catch (err) {
            failed.push({ serial: d.serial, name: d.name, error: String(err.message || err) });
          }
        }
        store.log(`คำสั่งหลายเครื่อง "${body.cmd}": สำเร็จ ${done}` + (failed.length ? ` · ไม่สำเร็จ ${failed.length}` : ""),
          failed.length ? "warn" : "info");
        pushState();
        return json(res, 200, { ok: true, done, failed });
      }
      if (body.act === "spread") {
        const serials = Array.isArray(body.serials) && body.serials.length
          ? body.serials.map(String)
          : [String(body.serial || "")];
        let touched = 0;
        for (const serial of serials) {
          const row = store.device(serial);
          if (!row) continue;
          const patch = { ...row };
          // Each field is applied only when the page actually sent it: the two
          // controls are separate (a checkbox and a number box) and either one
          // arriving alone must not reset the other.
          if (body.off !== undefined) patch.spreadOff = Boolean(body.off);
          if (body.limit !== undefined) {
            patch.limit = Math.min(100, Math.max(0, Math.round(Number(body.limit) || 0)));
          }
          store.upsertDevice(patch);
          touched += 1;
        }
        if (!touched) throw new Error("ไม่พบเครื่องนี้");
        pushState();
        return json(res, 200, { ok: true, touched });
      }
      if (body.act === "pause") {
        const row = store.device(body.serial);
        if (!row) throw new Error("ไม่พบเครื่องนี้");
        store.upsertDevice({ ...row, paused: Boolean(body.paused) });
        pushState();
        return json(res, 200, { ok: true, paused: Boolean(body.paused) });
      }
      if (body.act === "delete") {
        if (!store.deleteDevice(body.serial)) throw new Error("ไม่พบเครื่องนี้");
        store.log(`ลบเครื่อง ${body.serial} ออกจากทะเบียน`);
        pushState();
        return json(res, 200, { ok: true });
      }
      if (body.act === "reorder") {
        store.reorderDevices(body.serials || []);
        pushState();
        return json(res, 200, { ok: true });
      }
      if (body.act === "test") {
        // Prove the phone answers, rather than trusting `adb devices`. A device
        // can be listed and still refuse every shell command.
        const size = await adb.screenSize(body.serial);
        const net = await adb.hasInternet(body.serial);
        const fg = await adb.foregroundPackage(body.serial);
        return json(res, 200, { ok: Boolean(size), size, internet: net, foreground: fg });
      }
      return json(res, 400, { ok: false, error: `act ไม่ถูกต้อง: ${body.act}` });
    } catch (err) {
      return json(res, 200, { ok: false, error: String(err.message || err) });
    }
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
    if (isHalted()) throw new Error("Shopee ขอให้ยืนยันตัวตน — ยืนยันในแท็บ Shopee ก่อนค้นหาต่อ");
    let out;
    try {
      out = await handleSearch(await readJsonBody(req));
    } catch (err) {
      if (isVerify(err.message)) raiseHalt(err.message, "หาสินค้า");
      throw err;
    }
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
    const product = store.product(body.productId) || store.products()[0]
      || { id: "prompt-preview", name: "-", brand: "-", category: "-", price: "-", sellingPoints: ["-"], images: [] };
    const preset = livePreset(body);
    const sceneCount = preset.scenes.length;
    const sceneIndex = Math.max(0, Math.min(Number(body.sceneIndex) || 0, sceneCount - 1));
    const textMode = preset.textMode === "noText" ? "noText" : DEFAULT_TEXT_MODE;
    const continuous = sceneMode(preset.sceneMode) === "extended";
    const baseIndex = continuous ? 0 : sceneIndex;
    const input = {
      product, direction: preset.direction || {},
      videoModel: preset.videoModel || DEFAULT_VIDEO_MODEL,
      textMode, sceneIndex: baseIndex,
      ...promptSetsFrom(preset),
    };
    const built = buildPrompt(input);
    const videoPrompt = resolveSceneVideoPrompt({
      basePrompt: built.videoPrompt,
      baseInstruction: built.videoScenePrompt,
      sceneIndex, sceneCount,
      sceneMode: continuous ? "continuous" : "independent",
      videoModel: input.videoModel, product,
      sceneInstruction: preset.sceneVideoPrompts?.[sceneIndex] || "",
    });
    const prompts = {
      imagePrompt: continuous && sceneIndex > 0 ? null : built.imagePrompt,
      videoPrompt, seconds: built.seconds, silent: built.silent, textMode: built.textMode,
    };
    const characterPrompt = characterMode(preset.characterMode) === "same"
      ? buildCharacterPrompt(input) : null;
    return json(res, 200, {
      product: { id: product.id, name: product.name, price: product.price, image: product.images?.[0] || "" },
      sceneIndex, ...prompts, characterPrompt,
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
    const sceneIndex = Math.max(0, Math.min(Number(body.sceneIndex) || 0, preset.scenes.length - 1));
    const out = await testGenerateImage({
      product, direction: preset.direction || {},
      imageModel: preset.imageModel, aspect: preset.aspect || "portrait",
      videoModel: preset.videoModel || DEFAULT_VIDEO_MODEL,
      sceneIndex, sceneCount: preset.scenes.length,
      sceneIndex, textMode: preset.textMode,
      ...promptSetsFrom(preset),
    });
    pushState();
    return json(res, 200, out);
  }
  if (p === "/api/products" && req.method === "DELETE") {
    const body = await readJsonBody(req);
    // Deliberately does NOT touch reference photos: those belong to the JOBS that
    // were queued from this product, and clearing the search list after queueing a
    // batch is the ordinary way of working.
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
    const out = await handleJobSubmit(await readJsonBody(req));
    if (store.settings().autoRun) startQueue(pushState);
    pushState();
    return json(res, 200, out);
  }
  if (p === "/api/jobs" && req.method === "DELETE") {
    const body = await readJsonBody(req);
    // The copies exist for these jobs and nothing else reads them, so they go
    // when the jobs do. Collected BEFORE the delete — afterwards there is no job
    // left to ask for its order number.
    const going = store.jobs().filter((j) => j.status !== "running" && (!body.ids || body.ids.includes(j.id)));
    store.clearJobs(body.ids || null);
    for (const j of going) mediaStore.removeJobImages(j.orderNumber);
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
  if (p === "/api/jobs/caption" && req.method === "POST") {
    // The caption typed on the Jobs Queue page, written onto the jobs it names.
    //
    // Two timings, both real, and both have to end up in the connect log:
    //   - before the job runs — the runner writes the caption out with the rest
    //     of the log when it finishes;
    //   - after it has already finished — the log file exists, so it is PATCHED
    //     here. Updating only the db would leave the file the phone reads still
    //     carrying the old caption, and the two disagreeing is worse than either.
    const body = await readJsonBody(req);
    const caption = mediaStore.cleanCaption(body.caption);
    const ids = (Array.isArray(body.ids) ? body.ids : [body.id]).filter(Boolean).map(String);
    if (!ids.length) throw new Error("ยังไม่ได้เลือกงานที่จะใส่แคปชั่น");

    let updated = 0;
    let patched = 0;
    for (const id of ids) {
      // Either queue. A merged video is posted through the same form and carries
      // the same caption, and its order is just as re-captionable as a generated
      // one — the two lists are separate only because their lifecycles are.
      const gen = store.job(id);
      const j = gen || store.mergeJobs().find((m) => m.id === id);
      if (!j) continue;
      if (gen) store.updateJob(j.id, { postCaption: caption });
      else store.updateMergeJob(j.id, { postCaption: caption });
      updated += 1;
      if (j.orderNumber && mediaStore.patchConnectLog(j.orderNumber, { caption }, j.source)) patched += 1;
    }
    if (!updated) throw new Error("ไม่พบงานที่จะใส่แคปชั่น");
    // Counted by code point, the same way cleanCaption() cuts it — `.length`
    // would report 2 for one emoji and disagree with the box the operator typed in.
    store.log(`ใส่แคปชั่นให้ ${updated} งาน (${Array.from(caption).length}/${mediaStore.CAPTION_MAX} ตัวอักษร)`
      + (patched ? ` · แก้ connect log ที่เขียนไปแล้ว ${patched} ไฟล์` : ""), "info",
    { stage: "queue.caption", jobs: updated, patched });
    pushState();
    return json(res, 200, { ok: true, updated, patched, caption });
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
  // Everything generated before the folders were split by source was Shopee, so
  // it moves into the SP set once, here. A second boot finds nothing to do.
  try {
    const { moved, failed } = migrateLegacyMediaFolders();
    if (moved.length) store.log(`ย้ายไฟล์เดิม ${moved.length} ไฟล์เข้าโฟลเดอร์ -SP`);
    for (const f of failed) store.log(`ย้ายไฟล์เดิมไม่สำเร็จ: ${f}`, "warn");
  } catch (err) {
    store.log(`ย้ายไฟล์เดิมเข้าโฟลเดอร์ -SP ไม่สำเร็จ: ${err.message || err}`, "warn");
  }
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
  const reconciledPosts = store.reconcileOrphanedPostJobs();
  if (reconciledPosts) store.log(`มีงานโพสต์ค้างอยู่ ${reconciledPosts} งาน — กด "เริ่ม" เพื่อทำต่อ`, "warn");
  const reconciledClips = store.reconcileOrphanedClipJobs();
  if (reconciledClips) store.log(`มีคิวดึงคลิปค้างอยู่ ${reconciledClips} สินค้า — กด "เริ่ม" เพื่อทำต่อ`, "warn");

  // Watch for phones being plugged and unplugged. 6s is slow enough not to matter
  // and fast enough that plugging a cable in shows up before the operator looks
  // back at the screen.
  postRunner.registerChangeHook(pushState);

  refreshAdb();
  setInterval(refreshAdb, 6000).unref?.();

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
        boundPort = bound;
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
