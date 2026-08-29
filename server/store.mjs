// Flat-file store for GenClip. One JSON document, debounced atomic writes.
//
// Deliberately not a database: the whole working set is a few hundred products and
// jobs on a single operator's machine, and a plain file keeps the app dependency-free
// and trivially inspectable/backup-able. If this ever needs concurrency, swap this
// module — nothing outside it touches the file.

import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
// Overridable so a throwaway test bridge can point at its own file instead of
// silently sharing (and racing writes to) data/genclip.json with a real one.
export const DATA_DIR = process.env.GENCLIP_DATA_DIR || join(HERE, "..", "data");
const DB_PATH = join(DATA_DIR, "genclip.json");
const TMP_PATH = `${DB_PATH}.tmp`;

const MAX_LOG = 1500;
const MAX_HISTORY = 2000;

function emptyDb() {
  return {
    version: 1,
    settings: {
      // Which Flow account tier the model dropdown should reflect. The extension
      // reports this when it can read it; "x20" is the optimistic default.
      flowTier: "x20",
      // Which prompt preset the Setting Prompt page is editing, and the one every
      // job queued from anywhere else inherits. ref1 kept exactly one global
      // generate config in `settings`; the handoff design has a named-preset list
      // instead, so the config moved into `presets` (below) and settings only
      // remembers which one is live.
      activePresetId: "",
      autoRun: false,   // start the queue automatically when a job is submitted
      // How many of a product's photos are sent to Flow as reference images
      // (1-3, see handleJobSubmit). Not how many are scraped — the scraper keeps
      // whatever Shopee returns.
      refImages: 3,
      // Ranking weights still drive the relative score shown beside each hit, but
      // they no longer have a UI: tuning four abstract multipliers turned out to be
      // a question nobody can answer ("commission 2.3, price 1.7"?). They stay at
      // parity here and the operator narrows results with the hard filters below
      // instead — a question that does have an answer ("commission at least 5%").
      rank: { sales: 1, rating: 1, price: 1, commission: 1 },
      // Hard cut-offs applied to a search result set. 0 / "" means "don't filter on
      // this", so an untouched panel changes nothing.
      filters: {
        minCommission: 0,    // %  — needs "ดึงค่าคอมฯ", otherwise every item reads 0
        minMonthlySold: 0,   // ชิ้น/เดือน
        maxPrice: 0,         // บาท
        minRating: 0,        // ดาว
        onlyExtraComm: false,
        onlyMall: false,
      },
    },
    // Named prompt presets — the "ชุด Prompt" list on the Setting Prompt page.
    // One is seeded on first load (see load()); everything the generate pipeline
    // needs lives on the preset, not in settings.
    presets: [],
    products: [],   // scanned product records
    searches: [],   // recent keyword searches (most recent first, capped)
    jobs: [],       // generate queue — working list, prunable via clearJobs()
    // Durable record of finished jobs, independent of `jobs` — clearJobs() (the
    // Queue page's "ล้างงานที่จบแล้ว" button) deletes rows from `jobs`, which used
    // to silently wipe the History page too since it rendered straight off that
    // same array. History reads from here instead, so clearing the Queue view
    // never loses it. See recordHistory()/history() below and runner.mjs's
    // recordJobHistory().
    history: [],
    log: [],        // ring buffer of {ts, level, msg}
    orderSeq: 0,    // persisted counter behind media-store.mjs's genOrderNumber()
  };
}

let db = null;
let writeTimer = null;

function load() {
  if (db) return db;
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  if (existsSync(DB_PATH)) {
    try {
      const parsed = JSON.parse(readFileSync(DB_PATH, "utf8"));
      db = { ...emptyDb(), ...parsed };
      db.settings = { ...emptyDb().settings, ...(parsed.settings || {}) };
    } catch (err) {
      // A corrupt file must not brick the app — keep it aside and start clean.
      const backup = `${DB_PATH}.corrupt-${Date.now()}`;
      try { renameSync(DB_PATH, backup); } catch { /* best effort */ }
      console.error(`[store] ${DB_PATH} was unreadable (${err.message}); moved to ${backup}`);
      db = emptyDb();
    }
  } else {
    db = emptyDb();
  }
  // A db with no presets at all leaves the Setting Prompt page with nothing to
  // edit and job submit with nothing to read, so seed one. Runs for a brand-new
  // file and for one whose only preset got deleted — always exactly one default,
  // never a duplicate alongside the operator's own.
  if (!Array.isArray(db.presets) || !db.presets.length) db.presets = [defaultPreset()];
  if (!db.presets.some((p) => p.id === db.settings.activePresetId)) {
    db.settings.activePresetId = db.presets[0].id;
  }
  return db;
}

// Atomic-ish write: temp file + rename, so a crash mid-write cannot truncate the db.
function flush() {
  writeTimer = null;
  if (!db) return;
  try {
    writeFileSync(TMP_PATH, JSON.stringify(db, null, 2), "utf8");
    renameSync(TMP_PATH, DB_PATH);
  } catch (err) {
    console.error(`[store] write failed: ${err.message}`);
  }
}

function persist() {
  if (writeTimer) return;
  writeTimer = setTimeout(flush, 250);
}

export function state() {
  return load();
}

export function save() {
  persist();
}

export function flushNow() {
  if (writeTimer) clearTimeout(writeTimer);
  flush();
}

// ------------------------------------------------------------------ settings
export function settings() {
  return load().settings;
}

export function updateSettings(patch = {}) {
  const s = load();
  // `rank` arrives as a PARTIAL — one slider at a time — so it has to merge, not
  // replace. Capture the previous value BEFORE the spread below: the spread has
  // already overwritten s.settings.rank with the partial by the time a later
  // `{...s.settings.rank, ...patch.rank}` runs, so merging there merges the
  // partial with itself and every weight the operator didn't just touch is lost.
  // (Moving one slider silently reset the other three to their defaults.)
  const prevRank = s.settings.rank;
  const prevFilters = s.settings.filters;
  s.settings = { ...s.settings, ...patch };
  if (patch.rank) s.settings.rank = { ...prevRank, ...patch.rank };
  if (patch.filters) s.settings.filters = { ...prevFilters, ...patch.filters };
  persist();
  return s.settings;
}

// ------------------------------------------------------------------ presets
// A preset is one complete generate configuration: which models, which of the 6
// creative directions, and the per-scene guidance list. `scenes.length` IS the
// scene count — server/runner.mjs generates one image+video per entry and merges
// them, so adding a scene row here is what "จำนวนฉาก" means.
//
// Scene roles are the handoff design's HOOK/DEMO/PROOF/CTA labels. They are not
// sent to Flow as-is: a scene's `text` is appended to that scene's prompt as
// operator guidance (shared/prompt.mjs's extraPrompt), so an empty text means
// "no extra steer for this scene", not a broken job.
export const SCENE_ROLES = ["HOOK", "DEMO", "PROOF", "CTA"];

export function defaultScene(index = 0) {
  return { role: SCENE_ROLES[index] || "EXTRA", text: "" };
}

export function defaultPreset(name = "ชุดเริ่มต้น") {
  return {
    id: `p${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`,
    name,
    // Image-then-video (I2V) — matches ref2's own primary "Clip 8s" flow; see
    // shared/catalog.mjs's header comment for why this is the default over R2V.
    videoModel: "veo_3_1_i2v_lite",
    imageModel: "NARWHAL",
    aspect: "portrait",
    textMode: "withText",   // "withText" | "noText", see shared/catalog.mjs TEXT_MODES
    concurrency: 1,         // 1-150 jobs at once; see shared/catalog.mjs CONCURRENT_SAFE_MODELS
    direction: {},          // field -> value ("" | id | "custom:text"), see shared/catalog.mjs
    extraPrompt: "",
    scenes: [defaultScene(0)],
    updatedAt: Date.now(),
  };
}

export function presets() {
  return load().presets;
}

export function preset(id) {
  return load().presets.find((p) => p.id === id) || null;
}

/** The preset every job inherits. Never null — load() guarantees at least one. */
export function activePreset() {
  const s = load();
  return preset(s.settings.activePresetId) || s.presets[0];
}

export function addPreset(name) {
  const s = load();
  const record = defaultPreset(String(name || "ชุดใหม่").slice(0, 60));
  s.presets.push(record);
  s.settings.activePresetId = record.id;
  persist();
  return record;
}

export function updatePreset(id, patch = {}) {
  const s = load();
  const idx = s.presets.findIndex((p) => p.id === id);
  if (idx < 0) return null;
  const next = { ...s.presets[idx], ...patch, id, updatedAt: Date.now() };
  // `direction` arrives as a partial (one dropdown changed) — merge rather than
  // replace, same convention updateSettings() uses for its own nested objects.
  if (patch.direction) next.direction = { ...s.presets[idx].direction, ...patch.direction };
  if (patch.scenes) next.scenes = patch.scenes.map((sc, i) => ({
    role: String(sc?.role || defaultScene(i).role).slice(0, 20),
    text: String(sc?.text || "").slice(0, 2000),
  }));
  if (!next.scenes.length) next.scenes = [defaultScene(0)];
  s.presets[idx] = next;
  persist();
  return next;
}

/** Deleting the last preset is allowed — load() reseeds a default one, so the
 *  page is never left with an empty list to render. */
export function deletePreset(id) {
  const s = load();
  const before = s.presets.length;
  s.presets = s.presets.filter((p) => p.id !== id);
  if (!s.presets.length) s.presets = [defaultPreset()];
  if (!s.presets.some((p) => p.id === s.settings.activePresetId)) {
    s.settings.activePresetId = s.presets[0].id;
  }
  persist();
  return before !== s.presets.length;
}

// ------------------------------------------------------------------ logging
// `meta` is optional structured detail (e.g. {videoModel, direction}) shown only in
// the web UI's Dev log mode — mirrors ref1's per-entry {stage, metadata}, kept out
// of ทั่วไป mode so the everyday narrative stays readable.
// ---- console mirror ----
// The durable log is the ring buffer above (and the UI's log panel reads it over
// SSE). This mirrors each line to stdout as well, so a terminal — watchdog.bat —
// shows the same activity live without the UI open at all. Purely for watching;
// nothing reads it back.
//
//   GENCLIP_CONSOLE_LOG=0        silent
//   GENCLIP_CONSOLE_LOG=debug    include the per-fetch trace (= the UI's Dev mode)
//   anything else / unset        everything except `debug` (= the UI's ทั่วไป mode)
const CONSOLE_MODE = process.env.GENCLIP_CONSOLE_LOG ?? "";
const CONSOLE_ON = CONSOLE_MODE !== "0";
const CONSOLE_DEBUG = CONSOLE_MODE === "debug";
// Node turns on VT processing for a Windows TTY, so ANSI is safe when piped to a
// real console — but not when redirected to a file, where the codes would be
// literal garbage. NO_COLOR is the cross-tool opt-out convention.
const COLOR = Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined;

// Same 3-letter tags the UI's log panel uses, so the terminal and the app read
// the same way (web/app.js's logTag).
const LEVEL_TAG = {
  info: ["GEN", "\x1b[36m"],
  warn: ["WRN", "\x1b[33m"],
  error: ["ERR", "\x1b[31m"],
  debug: ["DEV", "\x1b[90m"],
};

function paint(text, code) {
  return COLOR && code ? `${code}${text}\x1b[0m` : text;
}

function mirrorToConsole(entry) {
  if (!CONSOLE_ON) return;
  if (entry.level === "debug" && !CONSOLE_DEBUG) return;
  const [tag, code] = LEVEL_TAG[entry.level] || LEVEL_TAG.info;
  const d = new Date(entry.ts);
  const clock = [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, "0")).join(":");
  const line = `${paint(clock, "\x1b[90m")} ${paint(tag, code)} ${entry.msg}`;
  // Errors go to stderr so `2>` can split them out; everything else to stdout.
  if (entry.level === "error") console.error(line);
  else console.log(line);
}

export function log(msg, level = "info", meta = null) {
  const s = load();
  const entry = { ts: Date.now(), level, msg: String(msg) };
  if (meta && typeof meta === "object" && Object.keys(meta).length) entry.meta = meta;
  s.log.push(entry);
  if (s.log.length > MAX_LOG) s.log.splice(0, s.log.length - MAX_LOG);
  persist();
  mirrorToConsole(entry);
  return entry;
}

export function logTail(n = 120) {
  return load().log.slice(-n);
}

export function clearLog() {
  const s = load();
  s.log = [];
  persist();
}

// ------------------------------------------------------------------ products
// A product is keyed by `${shopid}_${itemid}` so re-scanning the same link updates
// the record in place instead of piling up duplicates.
export function productKey(shopid, itemid) {
  return `${shopid}_${itemid}`;
}

export function upsertProduct(record) {
  const s = load();
  const id = record.id || productKey(record.shopid, record.itemid);
  const now = Date.now();
  const idx = s.products.findIndex((p) => p.id === id);
  const merged = {
    ...(idx >= 0 ? s.products[idx] : {}),
    ...record,
    id,
    scannedAt: now,
    createdAt: idx >= 0 ? s.products[idx].createdAt : now,
  };
  if (idx >= 0) s.products[idx] = merged;
  else s.products.unshift(merged);
  persist();
  return merged;
}

export function products() {
  return load().products;
}

export function product(id) {
  return load().products.find((p) => p.id === id) || null;
}

export function deleteProduct(id) {
  const s = load();
  const before = s.products.length;
  s.products = s.products.filter((p) => p.id !== id);
  persist();
  return before !== s.products.length;
}

export function clearProducts() {
  const s = load();
  s.products = [];
  persist();
}

// ------------------------------------------------------------------ searches
export function recordSearch(keyword, items) {
  const s = load();
  s.searches = s.searches.filter((entry) => entry.keyword !== keyword);
  s.searches.unshift({ keyword, ts: Date.now(), items });
  if (s.searches.length > 20) s.searches.length = 20;
  persist();
  return s.searches[0];
}

export function searches() {
  return load().searches;
}

// ------------------------------------------------------------------ jobs
let jobSeq = 0;

export function newJobId() {
  jobSeq += 1;
  return `j${Date.now().toString(36)}${jobSeq.toString(36)}`;
}

export function addJob(job) {
  const s = load();
  const record = { ...job, id: job.id || newJobId(), createdAt: Date.now(), updatedAt: Date.now() };
  s.jobs.unshift(record);
  persist();
  return record;
}

export function jobs() {
  return load().jobs;
}

export function job(id) {
  return load().jobs.find((j) => j.id === id) || null;
}

// A job persisted as "running" only means a lane was mid-way through it when the
// bridge process last wrote to disk — if the process then restarted (crash, manual
// kill, update), that lane and its AbortController are both gone, so nothing is
// actually working on the job anymore and nothing will ever answer "หยุด"/"ยกเลิก"
// for it (there's no live controller left to abort). Called once at bridge startup,
// before the queue runner can possibly be draining anything, so any "running" job
// found here is unambiguously orphaned, never a live one.
export function reconcileOrphanedJobs() {
  const s = load();
  let count = 0;
  for (const j of s.jobs) {
    if (j.status === "running") {
      j.status = "failed";
      j.error = "งานค้างจากบริดจ์ที่รีสตาร์ท — กด \"ลองใหม่\" ถ้าต้องการรันอีกครั้ง";
      j.finishedAt = Date.now();
      j.updatedAt = Date.now();
      count += 1;
    }
  }
  if (count) persist();
  return count;
}

export function updateJob(id, patch) {
  const s = load();
  const idx = s.jobs.findIndex((j) => j.id === id);
  if (idx < 0) return null;
  s.jobs[idx] = { ...s.jobs[idx], ...patch, updatedAt: Date.now() };
  persist();
  return s.jobs[idx];
}

// ------------------------------------------------------------------ order numbers
// Persisted sequence behind media-store.mjs's genOrderNumber() — survives restarts so
// order numbers keep sorting in creation order across sessions.
export function nextOrderSeq() {
  const s = load();
  s.orderSeq = (s.orderSeq || 0) + 1;
  persist();
  return s.orderSeq;
}

export function clearJobs(ids = null) {
  const s = load();
  // Never drop a job that is mid-flight — the runner still holds a reference to it.
  s.jobs = s.jobs.filter((j) => j.status === "running" || (ids ? !ids.includes(j.id) : false));
  persist();
}

// ------------------------------------------------------------------ history
// Append-only, unaffected by clearJobs() above — a finished job's lean summary
// lands here (via runner.mjs's recordJobHistory()) so the History page survives
// the operator clearing their Queue view.
export function recordHistory(entry) {
  const s = load();
  s.history.unshift({ ...entry, recordedAt: Date.now() });
  if (s.history.length > MAX_HISTORY) s.history.length = MAX_HISTORY;
  persist();
}

export function history() {
  return load().history;
}

// No "clear all" on purpose (operator's explicit call — History deletion is
// per-status only: ลบงานที่สำเร็จ/ล้มเหลว/ยกเลิก are three separate buttons, never
// one that wipes everything at once). `status` is required, not optional.
export function clearHistoryByStatus(status) {
  const s = load();
  const before = s.history.length;
  s.history = s.history.filter((h) => h.status !== status);
  persist();
  return before - s.history.length;
}
