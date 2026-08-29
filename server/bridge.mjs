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
import { createReadStream, writeFileSync, rmSync } from "node:fs";
import { extname, join, normalize, dirname, resolve as resolvePath } from "node:path";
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
import { genOrderNumber, MEDIA_DIR } from "./media-store.mjs";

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

function pushState() {
  broadcast("state", snapshot());
}

function snapshot() {
  const s = store.settings();
  return {
    service: SERVICE,
    version: APP_VERSION,
    mediaDir: MEDIA_DIR,
    ext: ext.extStatus(),
    runner: runnerState(),
    settings: s,
    presets: store.presets(),
    activePresetId: store.activePreset().id,
    products: store.products(),
    // Most recent keyword search only — enough for the ค้นหาสินค้า page to still
    // show its results after a reload, without shipping the whole history on
    // every state push (it goes out on EVERY event, so size matters here).
    lastSearch: store.searches()[0] || null,
    jobs: store.jobs().slice(0, 200),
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
  const limit = Math.min(Math.max(Number(body.limit) || 60, 10), 120);

  store.log(`Shopee search: "${keyword}"`);
  const raw = await ext.command(ACTION.SHOPEE_SEARCH, {
    keyword, limit,
    newest: Number(body.page || 0) * limit,
    minPrice: Number(body.minPrice) || 0,
    maxPrice: Number(body.maxPrice) || 0,
  }, 90_000);

  const rawItems = raw?.items || [];
  // One shape diagnostic per search: if normaliseItem could not find an image or a
  // rating, the real key names are then one Log-dock look away instead of a guess.
  if (rawItems.length) store.log(`[debug] ${shopee.describeRawItem(rawItems[0])}`, "debug");
  let items = rawItems.map(shopee.normaliseItem).filter((i) => i.itemid && i.shopid);
  const missingImage = items.filter((i) => !i.image).length;
  if (missingImage) {
    store.log(`[debug] ${missingImage}/${items.length} item(s) have no image - see the shape= line above to find the right image field`, "debug");
  }

  // Commission is a separate affiliate-only endpoint, so a failure here must not
  // fail the whole search — it just drops that one signal from the ranking.
  if (body.withCommission && items.length) {
    try {
      const offers = await ext.command(ACTION.SHOPEE_OFFER, {
        items: items.map((i) => ({ shopid: i.shopid, itemid: i.itemid })),
      }, 90_000);
      const rates = new Map((offers?.rates || []).map((r) => [`${r.shopid}_${r.itemid}`, Number(r.rate) || 0]));
      items = items.map((i) => ({ ...i, commissionRate: rates.get(i.id) || 0 }));
      store.log(`commission rates for ${rates.size}/${items.length} item(s)`);
    } catch (err) {
      store.log(`could not fetch commission rates (${err.message}) - ranking without that signal`, "warn");
    }
  }

  const ranked = shopee.rankProducts(items, store.settings().rank);
  store.recordSearch(keyword, ranked);
  store.log(`found ${ranked.length} item(s) for "${keyword}"`, "info", {
    stage: "search.done", keyword, count: ranked.length, withCommission: Boolean(body.withCommission),
  });
  return { keyword, items: ranked };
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
      title: p.name.slice(0, 70) || productId,
      thumb: p.images[0] || p.image || "",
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
      referenceImages: (body.referenceImages || p.images).slice(0, Math.max(1, Math.min(3, Number(store.settings().refImages) || 3))),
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
    return json(res, 200, out);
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
  const reconciled = store.reconcileOrphanedJobs();
  if (reconciled) store.log(`${reconciled} job(s) left running by a previous bridge - marked failed (press retry to run again)`, "warn");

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
