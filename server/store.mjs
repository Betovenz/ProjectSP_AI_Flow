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
      // AI providers, for caption + voiceover (ref7's clip pipeline uses both).
      //
      // Keys live here like every other setting, which means PLAIN TEXT in
      // data/genclip.json. That is a deliberate call for a single-operator local
      // app — there is no keychain to lean on and encrypting with a key stored
      // beside the ciphertext protects nobody — but it is stated in the UI so it
      // is a known trade rather than a surprise. They are never sent to the
      // browser: snapshot() replaces each with a has/hasn't boolean.
      ai: {
        provider: "openai",       // which one caption() talks to
        keys: { openai: "", google: "", openrouter: "" },
        captionModel: "",         // blank = the provider's default below
        ttsProvider: "google",    // google | openrouter
        ttsModel: "",
        ttsVoice: "",
      },
      // Merge Clip rules — defaults taken from the handoff design's rail.
      merge: {
        transition: "cut",        // "cut" | "xfade"
        // เพลงประกอบ. "system" draws from the app's own sound/ folder, "folder"
        // from one the operator points at; either way a track is picked per video.
        music: "system",          // "system" | "none" | "folder"
        musicDir: "",             // the operator's folder, for music === "folder"
        export: "1080x1920@30",
        maxSeconds: 145,          // 2:25 — ceiling on the finished video, 0 = ไม่จำกัด
        shuffle: true,            // ref3 shuffles sources so repeat runs differ
        deleteSource: false,
        // ref7's 12 effects (ref/APK01 CLIP_PRODUCTION.md §6), each switchable on
        // its own with `fancyFx` as the master ref7 also has. Defaults are the
        // subset that needs nothing external: no API key, no Chromium, no music
        // library — so a fresh install produces a better cut than a bare concat
        // without the operator configuring anything first.
        fancyFx: true,
        fx: {
          rhythm: true, transition: true, flash: false, motions: false,
          frame: false, progress: true, intro: false, outro: false,
          textfade: false, kinetic: false, templates: true, introSfx: false,
        },
        // AI voiceover on the merged video. Off by default because it spends
        // tokens per video and needs a key.
        voiceover: false,
        // Start merging a product the moment its clips land, instead of waiting
        // for someone to tick it and press the button.
        autoMerge: false,
        // A PNG frame laid over the finished video. The operator supplies the
        // artwork — this is shop branding, not something the app can invent.
        //
        // The three slots are INDEPENDENT, not an exclusive choice: a video can
        // carry a header banner, a footer banner and a full-screen frame at once.
        // `mode` only decides where the artwork comes from.
        //   none    off
        //   manual  one uploaded file per slot (paths into MEDIA_DIR/overlays)
        //   auto    one folder per slot, a frame drawn at random per render
        overlay: {
          mode: "none",
          top: "", bottom: "", full: "",            // manual: uploaded files
          topDir: "", bottomDir: "", fullDir: "",   // auto: folders to draw from
        },
      },
      // The ดึงคลิปรีวิว page: one keyword list + one filter set drives an
      // autosearch that fills a queue, which then pulls buyer review clips off
      // each product's comment list (ref4's get_ratings) one product at a time.
      remix: {
        keywords: "",             // one keyword per LINE — the page's main input
        videoCount: 6,            // clips per product, 1-20 (each is a download + an ffmpeg segment)
        // Hard cut-offs, same set ref4 filters on. 0/"" means "don't filter on this".
        minCommission: 0,         // %   — needs the affiliate offer list, see autosearch()
        minMonthlySold: 0,        // ชิ้น/เดือน
        minPrice: 0,              // บาท
        maxPrice: 0,              // บาท
        minRating: 0,             // ดาว
        onlyExtraComm: false,
        onlyMall: false,
        onlyFreeSample: false,
        // Paging fast and at a FIXED interval is what trips Shopee's verify page,
        // so the gap between products is a random range, not a constant — ref4
        // does the same (vcDelayMin/vcDelayMax).
        delayMin: 1.2,            // seconds
        delayMax: 2.5,
        skipSeen: true,           // never re-pull an itemid already pulled
        dropNoClip: true,         // a product with 0 review clips can't make a video
        autoStart: true,          // start draining as soon as autosearch queues something
        // AI keyword mode. Off, the textarea IS the keyword list. On, the textarea
        // is a theme and the AI writes the keywords — 20 at a time, another 20 when
        // those are spent, for as long as the operator lets it run.
        aiKeywords: false,
        aiBatchSize: 20,          // keywords per AI call
        aiMaxIdleRounds: 2,       // consecutive batches that queue nothing before stopping
      },
    },
    // Named prompt presets — the "ชุด Prompt" list on the Setting Prompt page.
    // One is seeded on first load (see load()); everything the generate pipeline
    // needs lives on the preset, not in settings.
    presets: [],
    mergeJobs: [],  // Merge Clip queue — separate lifecycle from `jobs`
    clipJobs: [],   // ดึงคลิปรีวิว queue — one card per product, drained one at a time
    // itemids that have already been through the clip queue. Kept so re-running
    // the same keyword list tomorrow returns new products instead of the same
    // ones (ref4 keeps the equivalent `searched` set for exactly this reason).
    seenItems: [],
    // Every keyword the AI has already produced. Sent back to it as a "don't
    // repeat these" list, because a model asked twice for "keywords for Thai
    // Shopee" returns very nearly the same twenty both times.
    aiKeywords: [],
    clipPresets: [],// saved keyword + filter sets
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
  // Every nested object here arrives as a PARTIAL (one slider, one checkbox), so
  // each has to merge rather than replace — and each previous value must be read
  // BEFORE the spread below, which has already overwritten it by the time a
  // `{...s.settings.x, ...patch.x}` would run (that merges the partial with
  // itself and silently drops every field the operator didn't just touch).
  const prev = {
    rank: s.settings.rank, filters: s.settings.filters,
    merge: s.settings.merge, ai: s.settings.ai, remix: s.settings.remix,
  };
  s.settings = { ...s.settings, ...patch };
  for (const key of ["rank", "filters", "merge", "ai", "remix"]) {
    if (patch[key]) s.settings[key] = { ...prev[key], ...patch[key] };
  }
  // `ai.keys` is a partial one level deeper — saving one provider's key must not
  // wipe the other three. An empty string is a real value here (clearing a key),
  // so only keys absent from the patch are carried over.
  if (patch.ai?.keys) s.settings.ai.keys = { ...prev.ai?.keys, ...patch.ai.keys };
  // Same one-level-deeper rule for the fx switches: the UI sends ONE flag per
  // click, and replacing the object would turn on one effect by turning off the
  // other eleven.
  if (patch.merge?.fx) s.settings.merge.fx = { ...prev.merge?.fx, ...patch.merge.fx };
  if (patch.merge?.overlay) s.settings.merge.overlay = { ...prev.merge?.overlay, ...patch.merge.overlay };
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
    // Image-then-video (I2V) — matches ref6's own primary "Clip 8s" flow; see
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

/**
 * Drop rows from the most recent search — the ค้นหาคำ list's own "ลบที่เลือก".
 *
 * A search hit is not a stored product, so there is nothing in `products` to
 * delete; the row only exists inside this search record. Editing the record is
 * therefore the only way to make the removal survive the next state push, which
 * would otherwise paint the row straight back.
 */
export function dropSearchItems(ids = null) {
  const s = load();
  const latest = s.searches[0];
  if (!latest) return 0;
  const before = latest.items.length;
  latest.items = ids ? latest.items.filter((it) => !ids.includes(it.id)) : [];
  persist();
  return before - latest.items.length;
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

// ------------------------------------------------------------------ merge jobs
// Kept in their own list rather than mixed into `jobs`: a merge has a different
// lifecycle (no Flow, no scenes, no order-number reuse) and the Dashboard queue
// filters/counts would have to special-case it everywhere.
export function mergeJobs() {
  const s = load();
  if (!Array.isArray(s.mergeJobs)) s.mergeJobs = [];
  return s.mergeJobs;
}

export function addMergeJob(job) {
  const s = load();
  mergeJobs();
  const record = {
    ...job,
    id: job.id || `m${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`,
    status: "queued", progress: 0, stage: "queued",
    createdAt: Date.now(), updatedAt: Date.now(),
  };
  s.mergeJobs.unshift(record);
  if (s.mergeJobs.length > 200) s.mergeJobs.length = 200;
  persist();
  return record;
}

export function updateMergeJob(id, patch) {
  const s = load();
  const list = mergeJobs();
  const idx = list.findIndex((j) => j.id === id);
  if (idx < 0) return null;
  s.mergeJobs[idx] = { ...s.mergeJobs[idx], ...patch, updatedAt: Date.now() };
  // Progress ticks several times a second during an encode; persisting each one
  // would rewrite the whole db file continuously. The debounce in persist()
  // already coalesces those, so this stays a plain call.
  persist();
  return s.mergeJobs[idx];
}

/** Atomically claim the oldest queued merge job — marked running in the same
 *  tick it is picked, so nothing can hand the same job to two encoders. */
export function claimNextMergeJob() {
  const list = mergeJobs();
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i].status === "queued") {
      const job = list[i];
      updateMergeJob(job.id, { status: "running", stage: "starting", startedAt: Date.now(), error: "" });
      return list.find((j) => j.id === job.id);
    }
  }
  return null;
}

/** A merge job persisted as "running" belongs to a bridge that no longer exists
 *  — nothing is encoding it and nothing can cancel it. Same reasoning as
 *  reconcileOrphanedJobs() for the generate queue. */
export function reconcileOrphanedMergeJobs() {
  const list = mergeJobs();
  let count = 0;
  for (const j of list) {
    if (j.status === "running") {
      j.status = "failed";
      j.error = "งานค้างจากบริดจ์ที่รีสตาร์ท";
      j.finishedAt = Date.now();
      count += 1;
    }
  }
  if (count) persist();
  return count;
}

export function clearMergeJobs(ids = null) {
  const s = load();
  mergeJobs();
  s.mergeJobs = s.mergeJobs.filter((j) => j.status === "running" || (ids ? !ids.includes(j.id) : false));
  persist();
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

// ------------------------------------------------------------------ review clips
// Buyer review videos pulled off a product's Shopee comments (ACTION.SHOPEE_REVIEWS),
// already downloaded to disk. Kept SEPARATE from `jobs`: these are not something
// GenClip generated, they have no queue lifecycle, and the Merge Clip page has to be
// able to tell the two pools apart — a review clip is somebody else's footage and
// carries a real person's comment text with it.
export function reviewClips() {
  const s = load();
  if (!Array.isArray(s.reviewClips)) s.reviewClips = [];
  return s.reviewClips;
}

/** Add clips, newest first, skipping any source URL already on file. */
export function addReviewClips(list = []) {
  const s = load();
  reviewClips();
  const known = new Set(s.reviewClips.map((c) => c.url));
  const added = [];
  for (const clip of list) {
    if (!clip?.url || known.has(clip.url)) continue;
    known.add(clip.url);
    const record = { id: `rv_${Date.now().toString(36)}_${added.length}`, fetchedAt: Date.now(), ...clip };
    added.push(record);
  }
  s.reviewClips.unshift(...added);
  if (s.reviewClips.length > 400) s.reviewClips.length = 400;
  persist();
  return added;
}

export function clearReviewClips(ids = null) {
  const s = load();
  reviewClips();
  s.reviewClips = ids ? s.reviewClips.filter((c) => !ids.includes(c.id)) : [];
  persist();
}

// ------------------------------------------------------------------ clip queue
// The ดึงคลิปรีวิว page. One job per PRODUCT: find its review videos, download
// them, then write a caption + hashtags for the post step. Separate from both
// `jobs` (Flow generation) and `mergeJobs` (ffmpeg) because it has its own
// lifecycle and its own failure that is not a failure — a product with no review
// clips is a normal outcome, not an error.
//
// Stages, ported from ref4's own vocabulary (src/content.js):
//   queued -> pulling -> captioning -> done
//                     \-> noclip        (scanned everything, product has none)
//                     \-> failed        (a real error)
//                     \-> captcha       (Shopee asked to verify — HALTS the queue)
export const CLIP_STAGE = {
  QUEUED: "queued", PULLING: "pulling", CAPTIONING: "captioning",
  DONE: "done", NOCLIP: "noclip", FAILED: "failed", CAPTCHA: "captcha",
};

export function clipJobs() {
  const s = load();
  if (!Array.isArray(s.clipJobs)) s.clipJobs = [];
  return s.clipJobs;
}

/** Append jobs in the order given — the queue drains oldest first. */
/**
 * The queue holds at most CLIP_SLOTS cards — 15 pages of 100.
 *
 * It is a fixed number of SLOTS, not a rolling buffer: a card is only dropped to
 * make room once it is finished, so a full queue REFUSES new products rather than
 * quietly evicting ones that have not been pulled yet. autosearch tops it back up
 * as slots free, which is what keeps it at 1500 during a continuous run.
 */
export const CLIP_SLOTS = 1500;

/** How many slots are free right now — what autosearch is allowed to add. */
export function clipSlotsFree() {
  return Math.max(0, CLIP_SLOTS - clipJobs().length);
}

export function addClipJobs(list = []) {
  const s = load();
  clipJobs();
  const known = new Set(s.clipJobs.map((j) => j.itemid));
  const added = [];
  // Finished cards are the only ones that may be evicted, and only to make room
  // for something new. Nothing that has not been pulled is ever discarded.
  const room = () => CLIP_SLOTS - (s.clipJobs.length + added.length);
  const evictOne = () => {
    const i = s.clipJobs.findIndex((j) => [CLIP_STAGE.DONE, CLIP_STAGE.NOCLIP, CLIP_STAGE.FAILED].includes(j.status));
    if (i < 0) return false;
    s.clipJobs.splice(i, 1);
    return true;
  };

  for (const job of list) {
    if (!job?.itemid || known.has(String(job.itemid))) continue;
    if (room() <= 0 && !evictOne()) break;      // full of unfinished work — stop
    known.add(String(job.itemid));
    added.push({
      id: `cj_${Date.now().toString(36)}_${added.length}`,
      status: CLIP_STAGE.QUEUED,
      createdAt: Date.now(),
      videos: [], caption: "", hashtags: [], error: "",
      ...job,
      itemid: String(job.itemid),
      shopid: String(job.shopid || ""),
    });
  }
  s.clipJobs.push(...added);
  persist();
  return added;
}

export function updateClipJob(id, patch) {
  const s = load();
  const list = clipJobs();
  const idx = list.findIndex((j) => j.id === id);
  if (idx < 0) return null;
  s.clipJobs[idx] = { ...s.clipJobs[idx], ...patch, updatedAt: Date.now() };
  persist();
  return s.clipJobs[idx];
}

export function clipJob(id) {
  return clipJobs().find((j) => j.id === id) || null;
}

/** Take the next queued job and mark it running, atomically enough for one process. */
export function claimNextClipJob() {
  const list = clipJobs();
  const next = list.find((j) => j.status === CLIP_STAGE.QUEUED);
  if (!next) return null;
  return updateClipJob(next.id, { status: CLIP_STAGE.PULLING, startedAt: Date.now() });
}

/**
 * A job left mid-flight by a crash or a restart. Nothing is draining at boot, so
 * anything still marked running is stale — put it BACK in the queue rather than
 * failing it: no clips were lost, the pull simply never finished.
 */
export function reconcileOrphanedClipJobs() {
  const list = clipJobs();
  let n = 0;
  for (const j of list) {
    if (j.status !== CLIP_STAGE.PULLING && j.status !== CLIP_STAGE.CAPTIONING) continue;
    updateClipJob(j.id, { status: CLIP_STAGE.QUEUED, error: "" });
    n += 1;
  }
  return n;
}

/** Clear finished jobs. A job still running is never removed out from under the runner. */
export function clearClipJobs(ids = null) {
  const s = load();
  clipJobs();
  const running = new Set([CLIP_STAGE.PULLING, CLIP_STAGE.CAPTIONING]);
  s.clipJobs = s.clipJobs.filter((j) => running.has(j.status) || (ids ? !ids.includes(j.id) : false));
  persist();
}

/** Put failed/captcha/noclip jobs back in the queue. */
export function retryClipJobs(ids = null) {
  const list = clipJobs();
  const retryable = new Set([CLIP_STAGE.FAILED, CLIP_STAGE.CAPTCHA, CLIP_STAGE.NOCLIP]);
  let n = 0;
  for (const j of list) {
    if (!retryable.has(j.status)) continue;
    if (ids && !ids.includes(j.id)) continue;
    updateClipJob(j.id, { status: CLIP_STAGE.QUEUED, error: "" });
    n += 1;
  }
  return n;
}

// ------------------------------------------------------------------ seen items
export function isSeenItem(itemid) {
  const s = load();
  if (!Array.isArray(s.seenItems)) s.seenItems = [];
  return s.seenItems.includes(String(itemid));
}

export function markSeenItem(itemid) {
  const s = load();
  if (!Array.isArray(s.seenItems)) s.seenItems = [];
  const id = String(itemid);
  if (s.seenItems.includes(id)) return;
  s.seenItems.push(id);
  if (s.seenItems.length > 5000) s.seenItems.splice(0, s.seenItems.length - 5000);
  persist();
}

// -------------------------------------------------------------- ai keywords
export function aiKeywords() {
  const s = load();
  if (!Array.isArray(s.aiKeywords)) s.aiKeywords = [];
  return s.aiKeywords;
}

/** Record a batch; returns only the ones that were actually new. */
export function addAiKeywords(list = []) {
  const s = load();
  aiKeywords();
  const known = new Set(s.aiKeywords.map((k) => k.toLowerCase()));
  const added = [];
  for (const raw of list) {
    const kw = String(raw || "").trim();
    if (!kw || known.has(kw.toLowerCase())) continue;
    known.add(kw.toLowerCase());
    added.push(kw);
  }
  s.aiKeywords.push(...added);
  // The ledger only exists to stop repeats. Past a few hundred it stops earning
  // its place in every prompt, so the oldest fall off first.
  if (s.aiKeywords.length > 600) s.aiKeywords.splice(0, s.aiKeywords.length - 600);
  persist();
  return added;
}

export function clearAiKeywords() {
  const s = load();
  s.aiKeywords = [];
  persist();
}

export function clearSeenItems() {
  const s = load();
  s.seenItems = [];
  persist();
}

export function seenCount() {
  const s = load();
  return Array.isArray(s.seenItems) ? s.seenItems.length : 0;
}

// ------------------------------------------------------------------ clip presets
export function clipPresets() {
  const s = load();
  if (!Array.isArray(s.clipPresets)) s.clipPresets = [];
  return s.clipPresets;
}

export function saveClipPreset(name, config) {
  const s = load();
  clipPresets();
  const label = String(name || "").trim() || `ชุดที่ ${s.clipPresets.length + 1}`;
  const idx = s.clipPresets.findIndex((p) => p.name === label);
  const record = { id: idx >= 0 ? s.clipPresets[idx].id : `cp_${Date.now().toString(36)}`, name: label, config };
  if (idx >= 0) s.clipPresets[idx] = record; else s.clipPresets.push(record);
  persist();
  return record;
}

export function deleteClipPreset(id) {
  const s = load();
  clipPresets();
  s.clipPresets = s.clipPresets.filter((p) => p.id !== id);
  persist();
}
