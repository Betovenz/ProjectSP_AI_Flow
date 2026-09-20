// Flat-file store for GenClip. One JSON document, debounced atomic writes.
//
// Deliberately not a database: the whole working set is a few hundred products and
// jobs on a single operator's machine, and a plain file keeps the app dependency-free
// and trivially inspectable/backup-able. If this ever needs concurrency, swap this
// module — nothing outside it touches the file.

import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROMPT_SET_KEYS, promptSetsFrom } from "../shared/prompt.mjs";
import {
  DEFAULT_VIDEO_MODEL, DEFAULT_IMAGE_MODEL, DEFAULT_TEXT_MODE, DEFAULT_CHARACTER_MODE,
  DEFAULT_SCENE_MODE, DEFAULT_CONCURRENCY,
} from "../shared/catalog.mjs";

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
      // Posting defaults, shared by every Post Video page.
      post: {
        // How long a phone rests between two posts. "none" is the default and
        // keeps the queue behaving as it always has; the two spaced options exist
        // because posting a dozen clips back to back from one account in five
        // minutes is the pattern that gets it limited.
        spacing: "none",              // none | random8_20 | fixed15
        caption: "",                  // prefilled into the caption box
      },
      // Set VDO Device: the rule that page applies when it spreads finished clips
      // over the phones. Kept apart from `post` because it is not a property of a
      // post job — it is what the spread button reads while BUILDING them, and the
      // operator sets it once and leaves it.
      spread: {
        dest: "tiktok",     // shopee | tiktok — one spread targets one app
        perDevice: 6,       // clips a phone may hold in the queue at once
        mode: "even",       // even | rank | space — see spreadPlan() in bridge.mjs
        unique: true,       // a clip goes to at most ONE phone
      },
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
      tiktok: {
        // Which channel the Showcase page is showing. Blank means "the first one
        // with a live session" — resolved at read time rather than written on
        // bind, so deleting the active channel cannot leave a dangling id.
        activeAccountId: "",
        hideOutOfStock: true,     // ปักตะกร้าของที่หมดไม่ได้ อยู่ในลิสต์ก็ไม่มีประโยชน์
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
        // How many products ONE keyword may queue, counted AFTER the filters.
        // 0 = ไม่จำกัด, and that is the default: a cap silently throwing away
        // products that already passed every condition is a surprise, so the
        // operator has to ask for it. SEARCH_LIMIT (one search page) is still the
        // hard ceiling above this. See server/autosearch.mjs.
        maxPerKeyword: 0,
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
    // The posting queue, shared by all three Post Video pages. One array, not
    // three: a phone can only do one thing at a time, so Shopee and TikTok jobs
    // aimed at the same device must queue against each other. `dest` says which
    // page created the row and which runner picks it up.
    postJobs: [],
    // Where each finished video has been posted: { [filename]: { shopee: {...},
    // tiktok: {...}, tiktokWeb: {...} } }. Keyed on the FILENAME because that is
    // the library's identity — the file is the thing, and a job row may not exist.
    videoPosts: {},
    // Android phones the operator has registered, in the order they should be
    // used. ADB only knows serials; everything human about a device — its name,
    // which shop it posts for, whether it is paused — lives here.
    devices: [],
    // TikTok channels the operator has bound, newest first. Each row carries the
    // account's SESSION COOKIES — see tiktokAccounts() below for why they live
    // here and what that means.
    tiktokAccounts: [],
    // Showcase products, per channel: { [accountId]: {items, total, available,
    // outOfStock, pages, partial, pulledAt} }. Kept out of `products` because
    // these are TikTok product ids, not Shopee shopid/itemid pairs — putting them
    // in the same array would give every consumer of products() rows whose
    // shopid/itemid are empty strings.
    tiktokShowcase: {},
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
    post: s.settings.post, spread: s.settings.spread,
  };
  s.settings = { ...s.settings, ...patch };
  for (const key of ["rank", "filters", "merge", "ai", "remix", "post", "spread"]) {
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
// Scene roles label each clip; the editable prompt for that scene lives in sceneVideoPrompts.
export const SCENE_ROLES = ["HOOK", "DEMO", "PROOF", "CTA"];

export function defaultScene(index = 0) {
  return { role: SCENE_ROLES[index] || "EXTRA" };
}

export function defaultPreset(name = "ชุดเริ่มต้น") {
  return {
    id: `p${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`,
    name,
    // Mirrors shared/catalog.mjs DEFAULT_* — the operator's chosen starting
    // point (free Veo Lite, 2 separate scenes, one shared character, 10 at once).
    videoModel: DEFAULT_VIDEO_MODEL,
    imageModel: DEFAULT_IMAGE_MODEL,
    aspect: "portrait",
    textMode: DEFAULT_TEXT_MODE,   // "withText" | "noText", see shared/catalog.mjs TEXT_MODES
    // "random" (no character image) | "same" (generate one portrait first and
    // reference it from every scene) — shared/catalog.mjs CHARACTER_MODES
    characterMode: DEFAULT_CHARACTER_MODE,
    // "separate" (เจนแยกแล้วต่อไฟล์) | "extended" (ต่อจากคลิปก่อนหน้า, สูงสุด 3 ฉาก)
    // — shared/catalog.mjs SCENE_MODES. The scene COUNT and the running time mean
    // the same thing in both; only how the clips are produced changes.
    sceneMode: DEFAULT_SCENE_MODE,
    concurrency: DEFAULT_CONCURRENCY,   // 1-150 jobs at once, any model — shared/catalog.mjs
    // field -> value ("" | id | "custom:text"), see shared/catalog.mjs STYLE_OPTIONS
    direction: { videoStyle: "department-store", character: "young-woman" },
    textRulesPrompt: "",
    speechRulesPrompt: "",
    extraPrompt: "",
    imageContentPrompt: "",
    imageTextPrompt: "",
    imageMandatoryPrompt: "",
    sceneVideoPrompts: [],
    scenes: [defaultScene(0), defaultScene(1)],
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
  Object.assign(next, promptSetsFrom(next));
  for (const key of PROMPT_SET_KEYS) next[key] = next[key].slice(0, 5000);
  next.sceneVideoPrompts = (Array.isArray(next.sceneVideoPrompts) ? next.sceneVideoPrompts : [])
    .slice(0, 10).map((value) => String(value || "").slice(0, 5000));
  for (const key of ["autotikPromptOverrides", "imagePromptTemplate", "videoPromptTemplate",
    "extendedVideoPromptTemplate", "characterPromptTemplate"]) delete next[key];
  if (patch.scenes) next.scenes = patch.scenes.map((sc, i) => ({
    role: String(sc?.role || defaultScene(i).role).slice(0, 20),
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

// ── adb log ────────────────────────────────────────────────────────────────
// A SEPARATE ring buffer, not a filter over the main log. Two reasons, and the
// handoff asks for the same split (`ring buffer แยกช่อง (system / adb)`):
//
//   Volume. One posting run issues dozens of adb commands. Interleaved into the
//   main log they bury everything the operator queued the job to see.
//
//   Lifetime. This is a live tail of a tool, not a record of what the app did, so
//   it is deliberately NOT persisted — it starts empty every run and never grows
//   `data/genclip.json`, which the main log does.
const ADB_LOG_MAX = 300;
const adbRing = [];

export function logAdb(msg, level = "info") {
  const entry = { ts: Date.now(), level, msg: String(msg) };
  adbRing.push(entry);
  if (adbRing.length > ADB_LOG_MAX) adbRing.splice(0, adbRing.length - ADB_LOG_MAX);
  return entry;
}

export function adbLogTail(n = 60) {
  return adbRing.slice(-n);
}

// ── TikTok scan progress ────────────────────────────────────────────────────
// A scan opens a browser tab, may wait on a person, then calls TikTok's APIs — it
// can legitimately take a minute, and the button that starts it used to give no
// sign of life until it was over. This is what the page reads to say which of
// those it is doing.
//
// In memory, never persisted: a phase that outlived a restart would describe work
// that is not happening. It starts empty every run, which is the truth.
let scanState = { running: false, phase: "", detail: "", at: 0, done: 0, total: 0, found: 0, error: "" };

export function tiktokScan() {
  return { ...scanState };
}

export function setTiktokScan(patch = {}) {
  scanState = { ...scanState, ...patch, at: Date.now() };
  return { ...scanState };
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

// -------------------------------------------------------------- post queue
/** Where a post job is headed. Mirrors the three Post Video pages. */
export const POST_DEST = {
  SHOPEE: "shopee",         // Shopee app on an ADB device
  TIKTOK: "tiktok",         // TikTok app on an ADB device
  TIKTOK_WEB: "tiktokWeb",  // tiktok.com in the operator's Chrome
};

export const POST_STATUS = {
  QUEUED: "queued",
  RUNNING: "running",
  DONE: "done",
  FAILED: "failed",
  CANCELLED: "cancelled",
  /** Reached the device/browser but stopped for a human: a captcha, a login, a
   *  Post button that never enabled. Deliberately NOT `failed` — retrying it
   *  changes nothing until a person does something, and burying it in the failed
   *  pile is how an operator ends up retrying the same wall fifty times. */
  NEEDS_ATTENTION: "attention",
};

const MAX_POST_JOBS = 2000;

export function postJobs() {
  const s = load();
  if (!Array.isArray(s.postJobs)) s.postJobs = [];
  return s.postJobs;
}

export function postJob(id) {
  return postJobs().find((j) => j.id === String(id)) || null;
}

export function addPostJobs(list = []) {
  const s = load();
  postJobs();
  const added = [];
  for (const item of list) {
    if (!item.videoId || !item.dest) continue;
    const job = {
      id: `pj_${Date.now().toString(36)}_${added.length}_${Math.floor(Math.random() * 1e4).toString(36)}`,
      dest: item.dest,
      videoId: item.videoId,        // library filename
      videoPath: item.videoPath || "",   // absolute path — the ADB destinations push this
      videoUrl: item.videoUrl || "",     // /media/... — for the app's own preview
      // Absolute http URL. The TikTok WEB destination fetches the clip from inside
      // a tiktok.com page, where a bare /media/... resolves against tiktok.com and
      // 404s, so that one needs the full origin.
      mediaUrl: item.mediaUrl || "",
      title: item.title || item.videoId,
      caption: item.caption || "",
      hashtags: item.hashtags || [],
      productId: item.productId || "",
      productCta: item.productCta || "",
      serial: item.serial || "",     // ADB destinations only
      finalize: item.finalize || "",
      status: POST_STATUS.QUEUED,
      note: "",
      createdAt: Date.now(),
      startedAt: 0,
      endedAt: 0,
      attempts: 0,
    };
    s.postJobs.unshift(job);
    added.push(job);
  }
  // Trim only FINISHED rows — a queue that drops pending work to stay under a cap
  // silently loses jobs the operator is waiting on.
  while (s.postJobs.length > MAX_POST_JOBS) {
    const i = s.postJobs.findLastIndex((j) => [POST_STATUS.DONE, POST_STATUS.FAILED, POST_STATUS.CANCELLED].includes(j.status));
    if (i < 0) break;
    s.postJobs.splice(i, 1);
  }
  persist();
  return added;
}

export function updatePostJob(id, patch) {
  const s = load();
  postJobs();
  const job = s.postJobs.find((j) => j.id === String(id));
  if (!job) return null;
  Object.assign(job, patch);
  persist();
  return job;
}

export function removePostJobs(ids = []) {
  const s = load();
  postJobs();
  const drop = new Set(ids.map(String));
  const before = s.postJobs.length;
  s.postJobs = s.postJobs.filter((j) => !drop.has(j.id));
  persist();
  return before - s.postJobs.length;
}

export function clearPostJobs(statuses = []) {
  const s = load();
  postJobs();
  const drop = new Set(statuses);
  const before = s.postJobs.length;
  s.postJobs = s.postJobs.filter((j) => !drop.has(j.status));
  persist();
  return before - s.postJobs.length;
}

/**
 * Jobs left running by a bridge that no longer exists.
 *
 * Back to QUEUED rather than failed: nothing was lost — the phone or the browser
 * simply never got its answer — and the whole point of a persisted queue is that
 * closing the app mid-run is not a decision to abandon the run. Same rule the
 * clip queue already uses.
 */
export function reconcileOrphanedPostJobs() {
  const s = load();
  postJobs();
  let n = 0;
  for (const job of s.postJobs) {
    if (job.status !== POST_STATUS.RUNNING) continue;
    job.status = POST_STATUS.QUEUED;
    job.note = "ค้างจากรอบก่อน — กลับเข้าคิวแล้ว";
    job.startedAt = 0;
    n += 1;
  }
  if (n) persist();
  return n;
}

// ------------------------------------------------------------- video posting
export function videoPosts() {
  const s = load();
  if (!s.videoPosts || typeof s.videoPosts !== "object") s.videoPosts = {};
  return s.videoPosts;
}

/**
 * Record one clip going out to one destination.
 *
 * Per-destination, not a single boolean: the same video legitimately goes to
 * Shopee and to TikTok, and posting it to the second is not a re-post of the
 * first. Collapsing them would make the page say "posted" and give the operator
 * no way to tell which half is done.
 */
export function recordVideoPost(fileName, where, extra = {}) {
  const s = load();
  videoPosts();
  const row = s.videoPosts[fileName] || (s.videoPosts[fileName] = {});
  row[where] = { at: Date.now(), ...extra };
  persist();
  return row;
}

export function clearVideoPost(fileName) {
  const s = load();
  videoPosts();
  delete s.videoPosts[fileName];
  persist();
}

// ------------------------------------------------------------------- devices
/**
 * Registered Android devices.
 *
 * Keyed on the ADB serial, which is the only identifier that survives a reboot,
 * a rename and a cable swap. Everything else on the row is the operator's:
 * `name` (ADB gives you a serial and, if you are lucky, a model), `sort` (the
 * order jobs are handed out in) and `paused`.
 *
 * `state` is NOT stored — it is whatever `adb devices` says right now. Persisting
 * it would mean the page can show "online" for a phone that was unplugged while
 * the app was closed, which is the one thing this page exists to tell the truth
 * about. ref9 keeps the same split (`refresh_statuses` writes status from a live
 * scan, never from the record).
 */
export function devices() {
  const s = load();
  if (!Array.isArray(s.devices)) s.devices = [];
  return s.devices;
}

export function device(serial) {
  return devices().find((d) => d.serial === String(serial)) || null;
}

export function upsertDevice(record) {
  const s = load();
  devices();
  const serial = String(record.serial || "").trim();
  if (!serial) throw new Error("device ต้องมี serial");
  const idx = s.devices.findIndex((d) => d.serial === serial);
  const now = Date.now();
  const merged = {
    name: "",
    note: "",
    // Which app account is signed in ON THE PHONE. Typed by the operator, because
    // nothing in adb can read it: the Shopee and TikTok apps do not expose the
    // signed-in user to any shell command that does not need root. It is stored
    // rather than guessed so the posting queue can at least SHOW which account a
    // clip is about to go out as.
    account: "",
    paused: false,
    // Set VDO Device. `spreadOff` takes a phone out of the spread without pausing
    // it — a paused phone refuses work it already has, this one just stops being
    // handed more. `limit` of 0 means "use the page's per-device number".
    spreadOff: false,
    limit: 0,
    sort: idx >= 0 ? s.devices[idx].sort : s.devices.length,
    ...(idx >= 0 ? s.devices[idx] : {}),
    ...record,
    serial,
    seenAt: now,
    addedAt: idx >= 0 ? s.devices[idx].addedAt : now,
  };
  if (idx >= 0) s.devices[idx] = merged;
  else s.devices.push(merged);
  persist();
  return merged;
}

export function deleteDevice(serial) {
  const s = load();
  devices();
  const before = s.devices.length;
  s.devices = s.devices.filter((d) => d.serial !== String(serial));
  persist();
  return before !== s.devices.length;
}

/** Reorder by an explicit list of serials. Anything not named keeps its place at
 *  the end, so a stale drag from another window cannot drop a device. */
export function reorderDevices(serials = []) {
  const s = load();
  devices();
  const rank = new Map(serials.map((x, i) => [String(x), i]));
  s.devices.sort((a, b) => (rank.get(a.serial) ?? 1e9) - (rank.get(b.serial) ?? 1e9));
  s.devices.forEach((d, i) => { d.sort = i; });
  persist();
  return s.devices;
}

// ---------------------------------------------------------- tiktok channels
/**
 * TikTok channels ("ช่อง") the operator has bound, and their showcase pulls.
 *
 * Each row carries the account's SESSION COOKIES. That is what makes a channel
 * picker possible at all: one Chrome profile can only be signed into one TikTok
 * account at a time, so pulling channel B's showcase while Chrome is on channel A
 * means replaying B's cookies from somewhere. ref8 solves it the same way — its
 * extension harvests the cookies and hands them to the server, which then calls
 * TikTok itself (`needsServerAccountFetch: true` in runGetTikTokProfiles).
 *
 * The cost is real and must not be hidden: `data/genclip.json` is plaintext, so
 * anyone who can read that file can sign in as these accounts. Same exposure the
 * AI keys already have, but a stolen API key costs money while a stolen TikTok
 * session is the operator's storefront. Two consequences enforced elsewhere:
 * `publicAccounts()` below is what the UI gets (never `cookies`), and the
 * snapshot must use it.
 */
export function tiktokAccounts() {
  const s = load();
  if (!Array.isArray(s.tiktokAccounts)) s.tiktokAccounts = [];
  return s.tiktokAccounts;
}

/** Everything about the channels EXCEPT the cookies. This is the shape the UI
 *  and the SSE snapshot are allowed to see.
 *
 *  `tokens` is stripped for the same reason `cookies` is, and it is easy to miss
 *  because it looks like metadata: it holds msToken AND a copy of sessionid, so a
 *  row that dropped only `cookies` would still put the session on the wire. */
export function publicTiktokAccounts() {
  return tiktokAccounts().map(({ cookies, tokens, ...rest }) => ({
    ...rest,
    // Presence, not content — enough to draw the status dot and to say "log in
    // again", without ever putting a session token on the wire.
    hasSession: Array.isArray(cookies) && cookies.length > 0,
  }));
}

export function tiktokAccount(id) {
  return tiktokAccounts().find((a) => a.id === String(id)) || null;
}

/**
 * Add or refresh one channel. Keyed on the TikTok account id, so re-binding an
 * account the operator already has REPLACES its session rather than adding a
 * second row that will drift out of date.
 */
export function upsertTiktokAccount(record) {
  const s = load();
  tiktokAccounts();
  const id = String(record.id || "").trim();
  if (!id) throw new Error("tiktok account ต้องมี id");
  const now = Date.now();
  const idx = s.tiktokAccounts.findIndex((a) => a.id === id);
  const merged = {
    ...(idx >= 0 ? s.tiktokAccounts[idx] : {}),
    ...record,
    id,
    capturedAt: now,
    boundAt: idx >= 0 ? s.tiktokAccounts[idx].boundAt : now,
  };
  if (idx >= 0) s.tiktokAccounts[idx] = merged;
  else s.tiktokAccounts.unshift(merged);
  persist();
  return merged;
}

/** Drop a channel and everything pulled with it — a showcase with no session
 *  behind it can never be refreshed, so keeping it would just age silently. */
export function deleteTiktokAccount(id) {
  const s = load();
  tiktokAccounts();
  const before = s.tiktokAccounts.length;
  s.tiktokAccounts = s.tiktokAccounts.filter((a) => a.id !== String(id));
  if (s.tiktokShowcase) delete s.tiktokShowcase[String(id)];
  if (s.settings.tiktok?.activeAccountId === String(id)) s.settings.tiktok.activeAccountId = "";
  persist();
  return before !== s.tiktokAccounts.length;
}

/** Mark a session dead without throwing the channel away — the operator still
 *  wants to see the row, with a red dot and a "log in again" button. */
export function markTiktokSessionExpired(id, reason = "") {
  const s = load();
  const row = s.tiktokAccounts?.find((a) => a.id === String(id));
  if (!row) return null;
  row.cookies = [];
  row.sessionError = String(reason || "session หมดอายุ");
  persist();
  return row;
}

// ------------------------------------------------------------- tiktok showcase
export function tiktokShowcase(accountId) {
  const s = load();
  if (!s.tiktokShowcase || typeof s.tiktokShowcase !== "object") s.tiktokShowcase = {};
  return s.tiktokShowcase[String(accountId)] || null;
}

export function setTiktokShowcase(accountId, pull) {
  const s = load();
  if (!s.tiktokShowcase || typeof s.tiktokShowcase !== "object") s.tiktokShowcase = {};
  s.tiktokShowcase[String(accountId)] = { ...pull, pulledAt: Date.now() };
  persist();
  return s.tiktokShowcase[String(accountId)];
}

export function clearTiktokShowcase(accountId) {
  const s = load();
  if (s.tiktokShowcase) delete s.tiktokShowcase[String(accountId)];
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
