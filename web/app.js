// GenClip Studio web UI.
//
// One SSE stream carries the whole bridge state; every render below is a pure
// function of that snapshot, so there is no client-side state to drift. The only
// local state is view state — which page is open, which preset is being edited,
// filter text, log mode — none of which the bridge cares about.
//
// `shared/` is served by the bridge, so this file imports the SAME catalog and
// prompt modules the runner uses. Do not fork a browser copy of either.

import {
  DIRECTION_FIELDS, isCustomValue, customValueText, CUSTOM_PREFIX,
  MAX_CUSTOM_DIRECTION_LEN, modelSeconds, videoModel,
} from "../shared/catalog.mjs";
import { directionOptions } from "../shared/prompt.mjs";

const $ = (id) => document.getElementById(id);

// ───────────────────────────────────────────────────────── page definitions
const ICONS = {
  dash: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3.5" y="3.5" width="7" height="7" rx="1.6"></rect><rect x="13.5" y="3.5" width="7" height="7" rx="1.6"></rect><rect x="3.5" y="13.5" width="7" height="7" rx="1.6"></rect><rect x="13.5" y="13.5" width="7" height="7" rx="1.6"></rect></svg>',
  search: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="11" cy="11" r="6.6"></circle><path d="M16 16l4.5 4.5"></path></svg>',
  prompt: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3.5" y="4.5" width="17" height="15" rx="2.2"></rect><path d="M7.5 9.5h9M7.5 13.5h5.5"></path></svg>',
  merge: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4.5" width="6.5" height="5.5" rx="1.5"></rect><rect x="3" y="14" width="6.5" height="5.5" rx="1.5"></rect><path d="M9.5 7.2h4.3v9.6H9.5M13.8 12h7.2"></path></svg>',
  post: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="6.5" y="2.8" width="11" height="18.4" rx="2.6"></rect><path d="M10.5 9.6l4.6 2.4-4.6 2.4z"></path></svg>',
  manage: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3.5" y="4.5" width="17" height="4" rx="1.4"></rect><rect x="3.5" y="10" width="17" height="4" rx="1.4"></rect><rect x="3.5" y="15.5" width="17" height="4" rx="1.4"></rect></svg>',
  adb: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3.5" y="7" width="17" height="10" rx="2.6"></rect><circle cx="8.5" cy="12" r="1.5"></circle><path d="M12.5 12h5"></path></svg>',
  gear: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3.2"></circle><path d="M12 3.5v3M12 17.5v3M3.5 12h3M17.5 12h3M6 6l2.1 2.1M15.9 15.9L18 18M18 6l-2.1 2.1M8.1 15.9L6 18"></path></svg>',
  clips: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M20.5 8.5v9.4a2.1 2.1 0 0 1-2.1 2.1H5.6a2.1 2.1 0 0 1-2.1-2.1V8.5z"></path><path d="M3.5 8.5l2.2-4.4 13.1 1.5-1.3 2.9M8.6 8.2L7 4.6M13.4 8.7l-1.6-3.6"></path><path d="M12 11.4v5.4M9.3 14.1h5.4"></path></svg>',
};

const PAGES = [
  // Order here is the order they appear inside their group.
  { key: "product", label: "หาสินค้า", icon: "search", title: "หาสินค้า", sub: "ค้นหาหรือวางลิงค์สินค้า แล้วส่งเข้าคิวเจนได้เลย" },
  { key: "dashboard", label: "Jobs Queue", icon: "manage", title: "Jobs Queue", sub: "ภาพรวมสถานะการเจนภาพและวิดีโอทั้งระบบ" },
  { key: "prompt", label: "Setting Prompt", icon: "prompt", title: "Setting Prompt", sub: "ตั้งค่าชุด prompt สำหรับสร้างบทและภาพต่อฉาก" },

  { key: "clips", label: "ดึงคลิปรีวิว", icon: "clips", title: "ดึงคลิปรีวิวจาก Shopee", sub: "ดึงวิดีโอรีวิวของผู้ซื้อจากคอมเมนต์สินค้า เก็บไว้เป็นคลังคลิป" },
  { key: "merge", label: "Merge Clip", icon: "merge", title: "Merge Clip อัตโนมัติ", sub: "รวมคลิปที่เจนเสร็จเป็นวิดีโอพร้อมโพสต์" },

  { key: "manage", label: "Manage Video", icon: "dash", title: "Manage Video", sub: "ดูผลลัพธ์วิดีโอจากทั้ง VDO AI และ VDO Mix-Review" },

  { key: "post", label: "Post Video", icon: "post", title: "Post Video", sub: "จัดการงานโพสต์อัตโนมัติไปยังเครื่อง ADB ที่เชื่อมต่อ" },
  { key: "adb", label: "Manage Device", icon: "adb", title: "Manage Device", sub: "ตั้งชื่อเครื่อง จัดอันดับ และตรวจสอบสถานะการเชื่อมต่อ" },

  { key: "settings", label: "ตั้งค่า", icon: "gear", title: "ตั้งค่า", sub: "API key, สถานะระบบ และที่เก็บไฟล์" },
];

const STATUS_META = {
  queued: { label: "รอคิว", cls: "wait", color: "var(--purple)" },
  running: { label: "กำลังทำ", cls: "busy", color: "var(--accent)" },
  done: { label: "เสร็จ", cls: "ok", color: "var(--success)" },
  failed: { label: "ล้มเหลว", cls: "bad", color: "var(--danger)" },
  cancelled: { label: "ยกเลิก", cls: "", color: "var(--text-faint)" },
};

// Scenes per job. ref1 deliberately shipped no ceiling here, but it also had no
// numeric box — you added scenes one button press at a time, so a typo could not
// cost anything. A free-text number can: every scene is a full image+video
// generation, so "50" instead of "5" is ten times the credits and the wait. 50 is
// far past any real use and still bounds the damage.
const MAX_SCENES = 50;

const QUEUE_FILTERS = [
  ["all", "ทั้งหมด"], ["running", "กำลังทำ"], ["queued", "รอคิว"], ["failed", "ล้มเหลว"], ["done", "เสร็จ"],
];

/**
 * The sidebar's shape. Four groups plus two loose items, because the work really
 * does split four ways and a flat list of nine gave no hint which page follows
 * which. `items` are PAGES keys; a group with no label is a loose run that gets
 * no header.
 */
const NAV_GROUPS = [
  // Loose and first: หาสินค้า is where both VDO AI and VDO Mix-Review get their
  // products, so it sits above the pair rather than inside either one.
  { id: "find", label: "", items: ["product"] },
  { id: "ai", label: "VDO AI", items: ["dashboard", "prompt"] },
  { id: "mix", label: "VDO Mix-Review", items: ["clips", "merge"] },
  { id: "post", label: "Post Shopee", items: ["post", "adb"] },
  // Manage Video spans both production paths, so it sits outside them; ตั้งค่า
  // belongs to none of them at all.
  { id: "loose", label: "", items: ["manage", "settings"] },
];

// Which groups the operator has folded away. Kept in localStorage rather than the
// store: it is this window's chrome, not app data, and a POST per fold would put
// a round trip in the way of a UI toggle. Defaults to ALL OPEN — a first-run
// sidebar that hides half its pages teaches the wrong shape.
const NAV_FOLD_KEY = "genclip.navFolded";

function foldedGroups() {
  try {
    const raw = localStorage.getItem(NAV_FOLD_KEY);
    return new Set(raw ? JSON.parse(raw) : []);
  } catch {
    return new Set();   // private window, cleared storage, or storage blocked
  }
}

function saveFolded(set) {
  try { localStorage.setItem(NAV_FOLD_KEY, JSON.stringify([...set])); } catch { /* not worth failing over */ }
}

// ───────────────────────────────────────────────────────── local view state
const view = {
  page: "dashboard",
  haltShown: false,      // the captcha dialog is open right now
  haltDismissed: 0,      // `at` of the wall whose dialog was closed by hand
  queueFilter: "all",
  queueSearch: "",
  logDev: false,
  logFilter: "",
  previewProductId: "",
  previewScene: 0,
  filters: null,         // local filter values while a write is in flight; null = use the server's
  merge: null,           // same idea for the Merge Clip rules
  mergePicked: new Set(),// clip ids ticked on the Merge Clip page
  fxCollapsed: false,    // fx chip strip folded down to its header
  clipSelected: "",      // which queue card the log js panel is showing
  clipDeckCollapsed: false,
  clipDraft: null,       // local remix settings while a debounced write is in flight
  intake: "link",        // ค้นหาสินค้า page: "link" (paste) | "search" (keyword)
  pages: {},             // per-list page number, keyed by pager id (view.page is the NAV page)
  pagerTotals: {},       // what the SERVER holds, when it sent less than that
  picked: new Set(),     // ids ticked in whichever list is showing
};

/** The whole bridge snapshot. Replaced wholesale on every SSE `state` event. */
let state = null;
/** The preset currently open in the editor — a LOCAL draft, so typing is never
 *  clobbered by an incoming SSE state push mid-edit. Committed with บันทึก. */
let draft = null;
let draftDirty = false;

// ───────────────────────────────────────────────────────── helpers
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

function clock(ts) {
  const d = new Date(ts || Date.now());
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

function mmss(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const total = Math.round(ms / 1000);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

let toastTimer = null;
function toast(msg, bad = false) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.toggle("bad", bad);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, bad ? 7000 : 3200);
}

async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/**
 * Ask for one line of text. Resolves to the string, or null if cancelled — the
 * same contract window.prompt() has, so call sites read the same way.
 *
 * It exists because Electron does not implement prompt(): it is the one dialog
 * Chromium delegates to the embedder, and Electron declines, so every call in the
 * app window died with "prompt() is not supported" and the button simply did
 * nothing. alert() and confirm() are implemented, so only this one needed
 * replacing.
 */
function askText(title, value = "", { hint = "", ok = "ตกลง", placeholder = "" } = {}) {
  return new Promise((resolve) => {
    const box = $("askBackdrop");
    const input = $("askInput");
    $("askTitle").textContent = title;
    $("askHint").textContent = hint;
    $("askHint").classList.toggle("hidden", !hint);
    $("askOk").textContent = ok;
    input.value = value;
    input.placeholder = placeholder;
    box.hidden = false;
    input.focus();
    input.select();

    const done = (result) => {
      box.hidden = true;
      $("askForm").removeEventListener("submit", onSubmit);
      for (const el of [$("askCancel"), $("askCancel2")]) el.removeEventListener("click", onCancel);
      document.removeEventListener("keydown", onKey);
      box.removeEventListener("mousedown", onBackdrop);
      resolve(result);
    };
    const onSubmit = (e) => { e.preventDefault(); done(input.value); };
    const onCancel = () => done(null);
    const onKey = (e) => { if (e.key === "Escape") done(null); };
    const onBackdrop = (e) => { if (e.target === box) done(null); };

    $("askForm").addEventListener("submit", onSubmit);
    for (const el of [$("askCancel"), $("askCancel2")]) el.addEventListener("click", onCancel);
    document.addEventListener("keydown", onKey);
    box.addEventListener("mousedown", onBackdrop);
  });
}

/**
 * Ask a yes/no question. Resolves true only if the operator confirms.
 *
 * Replaces window.confirm(), which cannot say what its buttons do — every one of
 * them reads "OK / Cancel" under a title bar saying "genclip" — and gives no way
 * to distinguish "this deletes 62 things forever" from "this starts a job". Here
 * the icon says which before the sentence is read, and the confirm button is
 * labelled with the action rather than with agreement.
 *
 *   title  the question, short
 *   say    one line on what actually happens
 *   note   the caveat worth reading — what survives, what it costs
 *   tone   "danger" (default) or "info"
 *   ok     the confirm button's label
 */
function askConfirm(title, { say = "", note = "", tone = "danger", ok = "ยืนยัน" } = {}) {
  return new Promise((resolve) => {
    const box = $("confirmBackdrop");
    const danger = tone !== "info";
    $("confirmTitle").textContent = title;
    $("confirmSay").textContent = say;
    $("confirmSay").classList.toggle("hidden", !say);
    $("confirmNote").textContent = note;
    $("confirmNote").classList.toggle("hidden", !note);
    $("confirmNote").classList.toggle("info", !danger);
    $("confirmIcon").textContent = danger ? "⚠" : "⏱";
    $("confirmIcon").className = `disc ${danger ? "d" : "i"}`;
    $("confirmOk").textContent = ok;
    $("confirmOk").className = `btn ${danger ? "btn-danger" : "btn-primary"}`;
    box.hidden = false;
    // Destructive questions focus CANCEL: the reflex answer to a dialog is Enter,
    // and that reflex should not be what empties the queue.
    (danger ? $("confirmCancel") : $("confirmOk")).focus();

    const done = (yes) => {
      box.hidden = true;
      $("confirmOk").removeEventListener("click", onYes);
      $("confirmCancel").removeEventListener("click", onNo);
      document.removeEventListener("keydown", onKey);
      box.removeEventListener("mousedown", onBackdrop);
      resolve(yes);
    };
    const onYes = () => done(true);
    const onNo = () => done(false);
    const onKey = (e) => { if (e.key === "Escape") done(false); };
    const onBackdrop = (e) => { if (e.target === box) done(false); };

    $("confirmOk").addEventListener("click", onYes);
    $("confirmCancel").addEventListener("click", onNo);
    document.addEventListener("keydown", onKey);
    box.addEventListener("mousedown", onBackdrop);
  });
}

/**
 * Wrap a toggle so it cannot be clicked again until its own request has landed.
 *
 * These buttons read their next value out of the last pushed state ("on" means
 * "turn off"), so a second click inside one round trip reads the same stale value
 * and reverses the first — the setting ends up opposite to the label. Blocking the
 * button for the duration is enough, and it also stops a double-press from firing
 * two sweeps of the queue.
 */
function once(id, fn) {
  let inFlight = false;
  return guard(async (...args) => {
    if (inFlight) return;
    inFlight = true;
    $(id).disabled = true;
    try { await fn(...args); } finally { inFlight = false; $(id).disabled = false; }
  });
}

/** Wrap a click handler so a rejected request surfaces as a toast instead of an
 *  unhandled rejection in the console the operator never sees. */
function guard(fn) {
  return async (...args) => {
    try { await fn(...args); }
    catch (err) { toast(err.message, true); }
  };
}

// ───────────────────────────────────────────────────────── nav + shell
function renderNav() {
  const counts = jobCounts();
  const badges = {
    dashboard: counts.queued + counts.running ? String(counts.queued + counts.running) : "",
    clips: (state?.clips?.queued || 0) ? String(state.clips.queued) : "",
  };
  const folded = foldedGroups();
  const byKey = new Map(PAGES.map((p) => [p.key, p]));

  const itemHtml = (key) => {
    const page = byKey.get(key);
    if (!page) return "";
    return `<button type="button" class="nav-item ${key === view.page ? "on" : ""}" data-page="${key}">
      <b>${ICONS[page.icon]}</b>
      <span>${esc(page.label)}</span>
      <i>${esc(badges[key] || "")}</i>
    </button>`;
  };

  $("nav").innerHTML = NAV_GROUPS.map((g) => {
    const items = g.items.map(itemHtml).join("");
    if (!g.label) return `<div class="nav-loose">${items}</div>`;
    // A folded group that contains the CURRENT page is drawn open anyway —
    // otherwise nothing on screen says which page you are on.
    const shut = folded.has(g.id) && !g.items.includes(view.page);
    return `<button type="button" class="nav-group${shut ? " shut" : ""}" data-group="${g.id}">
        <b>${esc(g.label)}</b><span class="ln"></span>
        <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.6"><path d="M6 9l6 6 6-6"></path></svg>
      </button>
      <div class="nav-kids${shut ? " shut" : ""}">${items}</div>`;
  }).join("");

  for (const btn of $("nav").querySelectorAll("[data-page]")) {
    btn.addEventListener("click", () => goto(btn.dataset.page));
  }
  for (const btn of $("nav").querySelectorAll("[data-group]")) {
    btn.addEventListener("click", () => {
      const set = foldedGroups();
      if (set.has(btn.dataset.group)) set.delete(btn.dataset.group); else set.add(btn.dataset.group);
      saveFolded(set);
      renderNav();
    });
  }
}

function goto(key) {
  if (!PAGES.some((p) => p.key === key)) return;
  view.page = key;
  for (const section of document.querySelectorAll(".page")) {
    section.classList.toggle("on", section.dataset.page === key);
  }
  renderNav();
  renderHead();
  if (key === "prompt") refreshPreview();
  // These two draw from `view` (which pool, which intake mode), and a caller that
  // changes those before navigating — the hand-off buttons do exactly that —
  // would otherwise land on a page still showing the previous ones until the
  // next state push happened to repaint it.
  if (key === "merge") renderMerge();
  if (key === "clips") renderClips();
}

function renderHead() {
  const page = PAGES.find((p) => p.key === view.page) || PAGES[0];
  $("pageTitle").textContent = page.title;
  $("pageSub").textContent = page.sub;

  const c = jobCounts();
  const metrics = {
    dashboard: [
      { label: "กำลังเจน", value: c.running, color: "var(--accent)" },
      { label: "เจนเสร็จวันนี้", value: c.doneToday, color: "var(--success)" },
      { label: "ล้มเหลว", value: c.failed, color: "var(--danger)" },
    ],
    prompt: [
      { label: "ชุด prompt", value: (state?.presets || []).length, color: "var(--text)" },
      { label: "ฉากในชุดนี้", value: draft?.scenes?.length || 0, color: "var(--accent)" },
      { label: "สินค้าในระบบ", value: (state?.products || []).length, color: "var(--text)" },
    ],
    // "เลือกไว้" is on both modes and always reads `x / y` — a bare count answers
    // "how many did I tick" but not the question that actually follows it, "…out
    // of how many am I looking at". The denominator is what's ON SCREEN, so in
    // search mode it is the filtered count, not the raw result count.
    product: view.intake === "search"
      ? [
        { label: "ผลค้นหา", value: (state?.lastSearch?.items || []).length, color: "var(--accent)" },
        { label: "เลือกไว้", value: `${view.picked.size} / ${(state?.lastSearch?.items || []).length}`, color: view.picked.size ? "var(--accent)" : "var(--text-faint)" },
      ]
      : [
        { label: "สินค้าในระบบ", value: (state?.products || []).length, color: "var(--text)" },
        { label: "เลือกไว้", value: `${view.picked.size} / ${(state?.products || []).length}`, color: view.picked.size ? "var(--accent)" : "var(--text-faint)" },
      ],
  }[page.key] || [];

  $("metrics").innerHTML = metrics.map((m) => `
    <div><small>${esc(m.label)}</small><strong style="color:${m.color}">${esc(m.value)}</strong></div>`).join("");
}

function jobCounts() {
  const jobs = state?.jobs || [];
  const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
  const out = { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0, doneToday: 0, total: jobs.length };
  for (const j of jobs) {
    if (out[j.status] !== undefined) out[j.status] += 1;
    if (j.status === "done" && (j.finishedAt || 0) >= startOfDay.getTime()) out.doneToday += 1;
  }
  return out;
}

/**
 * The Shopee captcha wall.
 *
 * One state, three places it shows: the dialog (raised once, when the wall goes
 * up), and a ดึงข้อมูลต่อ button on the toolbar of every page that fetches from
 * Shopee. Closing the dialog is not resuming — that is the whole reason the
 * button exists, because a dialog dismissed is a dialog you cannot get back.
 *
 * While the dialog is open it polls: there is no way to ask Shopee "would you
 * refuse me" other than asking it something, so it sends the smallest request
 * available and reports what came back. Nobody should have to guess whether their
 * captcha took.
 */
let haltProbeTimer = null;
let haltProbeTries = 0;

function renderHalt() {
  const h = state?.shopeeHalt || {};
  // Every page's resume button, wherever it sits in that page's toolbar.
  for (const id of ["clipHaltResume2", "deckHaltResume", "productHaltResume"]) {
    $(id).classList.toggle("hidden", !h.halted);
  }

  if (!h.halted) {
    if (view.haltShown) { closeHalt(); view.haltShown = false; }
    return;
  }

  // Raised once per wall. Re-opening a dialog the operator deliberately closed,
  // on every state push, would make the app unusable while they went to fix it.
  if (view.haltDismissed === h.at) return;
  if (view.haltShown) return;
  view.haltShown = true;
  $("haltWhere").textContent = h.where
    ? `หยุดตอน${h.where} — ยืนยันตัวตนในแท็บ Shopee แล้วรอสักครู่`
    : "หยุดการดึงข้อมูลไว้แล้ว — ยืนยันตัวตนในแท็บ Shopee แล้วรอสักครู่";
  $("haltBackdrop").hidden = false;
  haltProbeTries = 0;
  probeShopee();
}

function closeHalt() {
  $("haltBackdrop").hidden = true;
  clearTimeout(haltProbeTimer);
  haltProbeTimer = null;
}

async function probeShopee() {
  if ($("haltBackdrop").hidden) return;
  haltProbeTries += 1;
  $("haltProbeTries").textContent = `ลองครั้งที่ ${haltProbeTries}`;
  try {
    const out = await api("/api/shopee/probe", { method: "POST" });
    if (!out.halted || out.clear) {
      $("haltSpin").classList.add("done");
      $("haltProbeText").textContent = out.hint || "Shopee ตอบปกติแล้ว — กดดึงข้อมูลต่อได้";
      $("haltProbe").classList.add("ok");
      return;                       // stop polling; the operator presses the button
    }
    // Still walled, or something else is broken — say which, because "extension
    // not connected" needs a different fix from "do the captcha".
    $("haltProbeText").textContent = out.stillWalled
      ? "ยังติดอยู่ — ทำ captcha ในแท็บ Shopee ให้ผ่านก่อน"
      : `เช็คไม่ได้: ${out.error || "ไม่ทราบสาเหตุ"}`;
  } catch (err) {
    $("haltProbeText").textContent = err.message;
  }
  haltProbeTimer = setTimeout(probeShopee, 10_000);
}

function renderShell() {
  const c = jobCounts();
  const running = Boolean(state?.runner?.draining);

  const autoRun = Boolean(state?.settings?.autoRun);
  $("autoRun").textContent = autoRun ? "หยุดเริ่มงานอัตโนมัติ" : "เริ่มอัตโนมัติ";
  $("autoRun").classList.toggle("btn-danger", autoRun);
  $("autoRun").classList.toggle("btn-primary", !autoRun);
  $("autoRun").title = autoRun
    ? "กำลังรันงานใหม่เองทุกครั้งที่มีงานเข้าคิว — กดเพื่อหยุด"
    : "เปิดแล้วงานที่เข้าคิวจะเริ่มรันเอง ไม่ต้องมากดเริ่มทุกครั้ง";
  $("queueChip").textContent = `queue ${c.running}/${c.queued + c.running}`;
  $("queueDot").className = `dot ${running ? "busy" : c.queued ? "wait" : "ok"}`;
  $("runToggle").textContent = running ? "หยุดคิว" : "เริ่ม";
  $("runToggle").classList.toggle("btn-danger", running);
  $("runToggle").classList.toggle("btn-primary", !running);
  $("runToggle").disabled = !running && !c.queued;
  $("runToggle").title = running ? "หยุดหลังงานที่กำลังทำอยู่จบ"
    : c.queued ? `เริ่มรัน ${c.queued} งานที่รออยู่`
      : "ยังไม่มีงานในคิว";

  renderHalt();
  const ext = state?.ext || {};
  $("extDot").className = `dot ${ext.online ? "ok" : "bad"}`;
  $("extInfo").textContent = ext.online ? `v${ext.version || "?"}` : "ยังไม่เชื่อมต่อ";
  for (const [site, dotId, infoId] of [["flow", "flowDot", "flowInfo"], ["shopee", "shopeeDot", "shopeeInfo"]]) {
    const s = ext.sites?.[site] || {};
    $(dotId).className = `dot ${s.ok ? "ok" : "bad"}`;
    $(infoId).textContent = s.detail || "—";
  }

  $("engineDot").className = `dot ${running ? "busy" : "ok"}`;
  $("engineLabel").textContent = running ? "engine running" : "engine idle";
  $("statQueue").textContent = `queue ${c.queued}`;
  $("statDone").textContent = `done ${c.done}`;
  $("statFailed").textContent = `failed ${c.failed}`;
  $("statMediaText").textContent = state?.mediaDir || "";
  $("statMedia").title = state?.mediaDir || "";
  $("statVersion").textContent = `v${state?.version || "0.0.0"}`;
}

// ───────────────────────────────────────────────────────── dashboard
/** Where a running job is in the pipeline, and roughly how far. There is no
 *  progress number from Flow — a generation is opaque until it finishes — so this
 *  reports the last step the runner actually reached (scenes written back as they
 *  complete) rather than inventing a percentage. */
function pipelineOf(job) {
  const total = Math.max(1, Number(job.sceneCount) || 1);
  const doneScenes = (job.scenes || []).length;
  if (job.status === "done") return { text: `เสร็จ · ${total} ฉาก`, pct: 100, color: "var(--success)" };
  if (job.status === "failed") return { text: job.error ? job.error.slice(0, 90) : "ล้มเหลว", pct: 100, color: "var(--danger)" };
  if (job.status === "cancelled") return { text: "ยกเลิกแล้ว", pct: 100, color: "var(--text-faint)" };
  if (job.status === "queued") return { text: `รอคิว · ${total} ฉาก`, pct: 0, color: "var(--purple)" };
  const step = job.startImageMediaId || job.imageUrl ? "สร้างวิดีโอ" : "สร้างภาพเฟรมแรก";
  return {
    text: `${step} · ฉาก ${Math.min(doneScenes + 1, total)}/${total}`,
    pct: Math.round((doneScenes / total) * 100) || 6,
    color: "var(--accent)",
  };
}

function etaOf(job) {
  if (job.status !== "running") return "—";
  if (!job.startedAt) return "—";
  return mmss(Date.now() - job.startedAt);
}

function renderQueueFilters() {
  const c = jobCounts();
  const n = { all: c.total, running: c.running, queued: c.queued, failed: c.failed, done: c.done };
  $("queueFilters").innerHTML = QUEUE_FILTERS.map(([key, label]) => `
    <button type="button" class="filter-pill ${key === view.queueFilter ? "on" : ""}" data-filter="${key}">
      ${esc(label)}${n[key] ? ` ${n[key]}` : ""}
    </button>`).join("");
  for (const btn of $("queueFilters").querySelectorAll("button")) {
    btn.addEventListener("click", () => { view.queueFilter = btn.dataset.filter; renderQueue(); });
  }
}

function renderQueue() {
  renderQueueFilters();
  const needle = view.queueSearch.trim().toLowerCase();
  const rows = (state?.jobs || []).filter((j) => {
    if (view.queueFilter !== "all" && j.status !== view.queueFilter) return false;
    if (!needle) return true;
    return `${j.title} ${j.orderNumber} ${j.videoModel} ${j.presetName || ""}`.toLowerCase().includes(needle);
  // Oldest first = RUN ORDER. The store holds these newest-first and the runner
  // claims from the far end, so the unsorted list ran bottom-to-top: row 01 was
  // the last job to start. Whatever is at the top here is what goes next.
  }).sort((x, y) => (x.createdAt || 0) - (y.createdAt || 0));

  const body = $("queueBody");
  if (!rows.length) {
    $("queuePager").classList.add("hidden");
    body.innerHTML = `<div class="empty">${
      (state?.jobs || []).length
        ? "ไม่มีงานที่ตรงกับตัวกรองนี้"
        : "ยังไม่มีงานในคิว — ไปหน้า “ค้นหาสินค้า” แล้วส่งสินค้าเข้าคิวก่อน"
    }</div>`;
    return;
  }

  view.pagerTotals.queuePager = state?.jobsTotal || rows.length;
  const shown = renderPager("queuePager", rows.length, renderQueue, "queueBody");
  body.innerHTML = rows.slice(shown.from, shown.to).map((j, i0) => {
    const i = shown.from + i0;
    const meta = STATUS_META[j.status] || STATUS_META.queued;
    const pipe = pipelineOf(j);
    const model = videoModel(j.videoModel);
    return `
      <div class="qrow" data-job="${esc(j.id)}">
        <span class="no">${String(i + 1).padStart(2, "0")}</span>
        <span class="project">
          <strong>${esc(j.orderNumber || j.id)}</strong>
          <small>${esc(j.title)} · ${j.sceneCount || 1} ฉาก</small>
        </span>
        <span class="model" title="${esc(j.videoModel)}">${esc(model?.label || j.videoModel)}</span>
        <span class="pipeline">
          <small title="${esc(pipe.text)}">${esc(pipe.text)}</small>
          <i class="bar"><b style="width:${pipe.pct}%;background:${pipe.color}"></b></i>
        </span>
        <span class="status-cell" style="color:${meta.color}">
          <i class="dot" style="background:${meta.color}"></i>${esc(meta.label)}
        </span>
        <span class="eta">${esc(etaOf(j))}</span>
        <button type="button" class="menu" data-act="${j.status === "running" || j.status === "queued" ? "cancel" : "retry"}" title="${j.status === "running" || j.status === "queued" ? "ยกเลิกงานนี้" : "ลองใหม่"}">
          ${j.status === "running" || j.status === "queued"
            ? '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="6" width="12" height="12" rx="2"></rect></svg>'
            : '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 12a8 8 0 1 1-2.6-5.9"></path><path d="M20 4v5h-5"></path></svg>'}
        </button>
      </div>`;
  }).join("");

  for (const btn of body.querySelectorAll(".menu")) {
    btn.addEventListener("click", guard(async (e) => {
      const id = e.currentTarget.closest("[data-job]").dataset.job;
      const act = e.currentTarget.dataset.act;
      await api(act === "cancel" ? "/api/jobs/cancel" : "/api/jobs/retry", { method: "POST", body: { id } });
    }));
  }
}

function renderRecent() {
  // Finished jobs, newest first — history survives the queue being cleared, so it
  // is the honest source for "คลิปที่เจนเสร็จล่าสุด".
  const done = (state?.history || []).filter((h) => h.status === "done").slice(0, 12);
  const box = $("recentClips");
  if (!done.length) {
    box.innerHTML = `<div class="empty" style="grid-column:1/-1">ยังไม่มีคลิปที่เจนเสร็จ</div>`;
    return;
  }
  box.innerHTML = done.map((h) => {
    const secs = modelSeconds(h.videoModel);
    const took = h.finishedAt && h.startedAt ? mmss(h.finishedAt - h.startedAt) : "—";
    return `
      <article class="clip-card" data-src="${esc(h.finalVideoUrl || h.videoUrl || "")}" data-title="${esc(h.orderNumber || "")}">
        <div class="thumb">
          ${h.thumb ? `<img src="${esc(h.thumb)}" alt="" loading="lazy" />` : '<small class="mono" style="font-size:9px;color:var(--text-faint-2)">clip preview</small>'}
          <small class="tag">${(h.sceneCount || 1) * secs}s</small>
        </div>
        <div class="meta">
          <strong>${esc(h.orderNumber || h.jobId)}</strong>
          <small>${esc(h.title || "").slice(0, 24)} · ${took}</small>
        </div>
      </article>`;
  }).join("");

  for (const card of box.querySelectorAll(".clip-card")) {
    card.querySelector(".thumb").addEventListener("click", () => openVideo(card.dataset.src, card.dataset.title));
  }
}

/** Map a log level to the design's 3-letter tag column. `debug` lines are the
 *  per-fetch trace and only show in Dev mode (same split as ref1's log dock). */
function logTag(entry) {
  if (entry.level === "error") return "ERR";
  if (entry.level === "warn") return "WRN";
  if (entry.level === "debug") return "DEV";
  if (/เสร็จ|สำเร็จ/.test(entry.msg)) return "OK";
  return "GEN";
}

/** Lines currently in view: `debug` only in Dev mode, and — in the popup, which
 *  is the only place with room for a filter box — matching the filter text. */
function visibleLogLines() {
  const needle = view.logFilter.trim().toLowerCase();
  return (state?.log || [])
    .filter((l) => view.logDev || l.level !== "debug")
    .filter((l) => !needle || l.msg.toLowerCase().includes(needle));
}

function logRowsHtml(lines) {
  return lines.map((l) => {
    const tag = logTag(l);
    return `<div>
      <span class="t">${clock(l.ts)}</span>
      <span class="tag-${tag}">${tag}</span>
      <span class="msg" title="${esc(l.msg)}">${esc(l.msg)}</span>
    </div>`;
  }).join("") || `<div><span class="msg">${view.logFilter.trim() ? "ไม่มีบรรทัดที่ตรงกับตัวกรอง" : "ยังไม่มี log"}</span></div>`;
}

/** Paint one log container, preserving the operator's scroll position.
 *  Auto-scroll only while they are ALREADY at the tail — reading back history
 *  must not get yanked forward by the next line. Never scrollIntoView. */
function paintLog(box, lines, follow = true) {
  if (!box || box.offsetParent === null) return;   // hidden: nothing to lay out
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
  box.innerHTML = logRowsHtml(lines);
  if (follow && atBottom) box.scrollTop = box.scrollHeight;
}

function renderLog() {
  const lines = visibleLogLines();
  // The rail always shows the tail; the popup shows everything the store kept, so
  // the filter has the full buffer to search rather than the last screenful.
  paintLog($("logBox"), lines.slice(-300));
  if (!$("logBackdrop").hidden) {
    paintLog($("logBoxBig"), lines, $("logFollow").checked);
    const total = (state?.log || []).length;
    $("logCount").textContent = lines.length === total
      ? `${total} บรรทัด`
      : `${lines.length} / ${total} บรรทัด`;
  }
}

function setLogMode(dev) {
  view.logDev = dev;
  const label = dev ? "Dev" : "ทั่วไป";
  $("logModeBtn").textContent = label;
  $("logModeBtnBig").textContent = label;
  renderLog();
}

function openLogPopup() {
  $("logBackdrop").hidden = false;
  $("logFilter").value = view.logFilter;
  renderLog();
  $("logBoxBig").scrollTop = $("logBoxBig").scrollHeight;
  $("logFilter").focus();
}

function closeLogPopup() {
  $("logBackdrop").hidden = true;
}

// ───────────────────────────────────────────────────────── ค้นหาสินค้า
// The conditions panel: [settings key, input id]. Just the wiring — the rule that
// decides whether a product qualifies lives on the bridge (passesConditions), where
// it runs WHILE fetching so the search can keep reading until it has as many cards
// as were asked for. Keeping a second copy of the predicates here would be two
// versions of one rule waiting to disagree.
const THRESHOLDS = [
  ["minCommission", "fCommission"],
  ["minMonthlySold", "fMonthlySold"],
  ["maxPrice", "fMaxPrice"],
  ["minRating", "fMinRating"],
];
const FLAGS = [
  ["onlyExtraComm", "fOnlyExtraComm"],
  ["onlyMall", "fOnlyMall"],
];

/**
 * The filter values to render from. Normally the server's, but while a change is
 * still in flight the LOCAL copy wins.
 *
 * Without that, every change flickers back: the write is debounced, so the state
 * push answering the PREVIOUS change lands after the next one has already been
 * applied locally, and `state` is replaced wholesale — reverting the panel to the
 * older server value until the newer write finally lands. Same reason the Setting
 * Prompt page edits a draft instead of the pushed state.
 */
function currentFilters() {
  return view.filters || state?.settings?.filters || {};
}

function renderFilterPanel() {
  const f = currentFilters();
  for (const [key, id] of [...THRESHOLDS, ...FLAGS]) {
    const el = $(id);
    if (!el || document.activeElement === el) continue;   // never fight a box being typed in
    if (el.type === "checkbox") el.checked = Boolean(f[key]);
    else {
      const v = Number(f[key]) || 0;
      el.value = v || "";
      el.classList.toggle("on", v > 0);
    }
  }

  // Where the search will read from is decided by the conditions alone now, so
  // the panel says which one it picked rather than asking the operator to.
  const notes = [];
  if (Number(f.minCommission) > 0 || f.onlyExtraComm) {
    notes.push("มีเงื่อนไขค่าคอม — จะค้นจากแคตตาล็อก affiliate (ได้ค่าคอมติดมาทุกใบ แต่เฉพาะสินค้าที่อยู่ในโปรแกรม)");
  } else {
    notes.push("ไม่มีเงื่อนไขค่าคอม — ค้นจากผลค้นหาปกติ ครอบคลุมสินค้าทุกตัว แต่ไม่มีค่าคอมติดมา");
  }
  notes.push("คะแนนข้างรายการเป็นการเทียบกันเองในผลชุดนี้ ตัวกรองด้านบนเป็นการตัดขาด คนละเรื่องกัน");
  $("railNote").textContent = notes.join(" · ");
}

function setIntakeMode(mode) {
  view.intake = mode;
  view.pages.productPager = 0;
  const link = mode === "link";
  for (const b of $("intakeMode").querySelectorAll("button")) b.classList.toggle("on", b.dataset.mode === mode);
  $("productUrls").classList.toggle("hidden", !link);
  $("searchBox").classList.toggle("hidden", link);
  // Both modes carry the SAME row of buttons now. They act on different things —
  // link mode edits the stored product list, search mode edits the result list —
  // but "which buttons exist" should not change when you flip a segmented control
  // above them, and a list you cannot prune is a list you have to re-search.
  $("intakeGo").textContent = link ? "ดึงข้อมูลสินค้า" : "ค้นหา";
  $("railHead").textContent = link ? "ตั้งค่าการดึงข้อมูล" : "เงื่อนไขขั้นต่ำ";
  $("scrapeRail").classList.toggle("hidden", !link);
  $("rankRail").classList.toggle("hidden", link);
  renderProductList();
  renderHead();
}


/** The left column shows scraped products in link mode, and search hits in search
 *  mode — one list at a time, because they answer different questions and the
 *  actions on them differ (queue a job vs. scrape it first). */
function renderProductList() {
  if (view.intake === "search") return renderSearchHits();

  const products = state?.products || [];
  $("productListHead").textContent = `สินค้าที่ดึงมา · ${products.length} รายการ`;
  renderPickCounts();

  if (!products.length) {
    $("productPager").classList.add("hidden");
    $("productList").innerHTML = `<div class="empty">ยังไม่มีสินค้า — วางลิงค์สินค้า Shopee ด้านบนแล้วกด "ดึงข้อมูลสินค้า"<br />หรือสลับไปโหมด "ค้นหาคำ" เพื่อหาสินค้าก่อน</div>`;
    return;
  }

  const shown = renderPager("productPager", products.length, renderProductList, "productList");

  // Order numbers already issued for this product, so the operator can see it has
  // been sent to the queue before (and how many times) instead of re-queueing blind.
  const orders = new Map();
  for (const j of state?.jobs || []) {
    if (!j.productId) continue;
    if (!orders.has(j.productId)) orders.set(j.productId, []);
    orders.get(j.productId).push(j.orderNumber);
  }

  // Same row as a search hit, deliberately. These two lists sit behind one segmented
  // control and are read the same way — "which of these do I want" — so a scraped
  // product that looked like a different KIND of thing made the page feel like two
  // pages. The right-hand column carries the order numbers this product already
  // has instead of a relevance score, which is the one thing a search hit cannot
  // have and a scraped product can.
  $("productList").innerHTML = products.slice(shown.from, shown.to).map((p) => {
    const sent = orders.get(p.id) || [];
    const imgs = p.images || [];
    return `
    <div class="hit" data-product="${esc(p.id)}">
      <label class="pick"><input type="checkbox" ${view.picked.has(p.id) ? "checked" : ""} /></label>
      <div class="shot">${imgs[0] ? `<img src="${esc(imgs[0])}" alt="" loading="lazy" />` : ""}</div>
      <div class="hit-main">
        <strong>${esc(p.name)}</strong>
        <span class="hit-meta">${productMeta(p)}</span>
      </div>
      <div class="hit-score">
        ${sent.length
          ? `<span class="sent-n">ส่งแล้ว ${sent.length}</span><span class="sent-ids" title="${esc(sent.join(" · "))}">${esc(sent[sent.length - 1])}</span>`
          : `<span class="sent-none">ยังไม่ได้ส่ง</span>`}
      </div>
    </div>`;
  }).join("");

  // No per-card buttons any more — queueing and deleting are both bulk actions
  // driven by the tickbox, up in the column header. One row of controls that acts
  // on a selection beats the same three buttons repeated on every card.
  for (const card of $("productList").querySelectorAll("[data-product]")) {
    const id = card.dataset.product;
    card.querySelector('input[type="checkbox"]').addEventListener("change", (e) => {
      if (e.target.checked) view.picked.add(id); else view.picked.delete(id);
      renderPickCounts();
    });
  }
}

/** The meta line under a scraped product — the same shape hitMeta() gives a search hit. */
function productMeta(p) {
  const bits = [`฿${Number(p.price || 0).toLocaleString()}`];
  // Commission shows as the rate AND what it is worth on this item, the same way
  // a search hit reports it — 8% of ฿96 and 3% of ฿1,500 are not comparable
  // numbers, and the baht figure is the one that decides whether it is worth a
  // video.
  if (p.commissionRate > 0) {
    bits.push(`คอม ${p.commissionRate}% ≈ ฿${Math.round(p.price * p.commissionRate / 100).toLocaleString()}`);
  } else if (p.commissionMissing) {
    bits.push("ไม่มีในแคตตาล็อก affiliate");
  }
  if (p.sold) bits.push(`ขายแล้ว ${Number(p.sold).toLocaleString()}`);
  if (p.rating) bits.push(`★ ${p.rating.toFixed(1)} (${p.ratingCount || 0})`);
  bits.push(`${(p.images || []).length} รูป`);
  if (p.brand) bits.push(esc(p.brand));
  return bits.join(" · ");
}

/**
 * Draw one list's pager and return the slice to show.
 *
 * A thousand cards in one scroll is a thousand <img> the browser keeps alive; the
 * page went from "long" to "unusable" somewhere past a few hundred. 100 is small
 * enough to stay responsive and big enough that most runs never see page 2.
 *
 * `boxId` is both the element and the key its page number is stored under, so the
 * four lists page independently — and `redraw` is that list's own renderer, since
 * a pager cannot know which one it belongs to.
 */
function renderPager(boxId, total, redraw, scrollId) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  let at = Number(view.pages[boxId]) || 0;
  if (at >= pages) at = pages - 1;          // the list shrank under us
  if (at < 0) at = 0;
  view.pages[boxId] = at;

  const box = $(boxId);
  box.classList.toggle("hidden", pages < 2);
  if (pages > 1) {
    const from = at * PAGE_SIZE;
    // First, last, and a window around the current page — a run of 40 page
    // buttons is its own scrolling problem.
    const nums = new Set([0, pages - 1]);
    for (let i = at - 2; i <= at + 2; i += 1) if (i >= 0 && i < pages) nums.add(i);
    const sorted = [...nums].sort((x, y) => x - y);

    const hidden = Math.max(0, (Number(view.pagerTotals[boxId]) || total) - total);
    let html = `<span class="pager-info">${from + 1}–${Math.min(total, from + PAGE_SIZE)} จาก ${total}`
      + (hidden ? ` <b>(เก่ากว่านี้อีก ${hidden} ไม่ได้แสดง)</b>` : "") + `</span>`;
    html += `<button type="button" class="pgbtn" data-pg="${at - 1}" ${at === 0 ? "disabled" : ""}>‹</button>`;
    sorted.forEach((n, i) => {
      if (i && n - sorted[i - 1] > 1) html += `<span class="pager-gap">…</span>`;
      html += `<button type="button" class="pgbtn${n === at ? " on" : ""}" data-pg="${n}">${n + 1}</button>`;
    });
    html += `<button type="button" class="pgbtn" data-pg="${at + 1}" ${at === pages - 1 ? "disabled" : ""}>›</button>`;
    box.innerHTML = html;
    for (const b of box.querySelectorAll("[data-pg]")) {
      b.addEventListener("click", () => {
        view.pages[boxId] = Number(b.dataset.pg);
        redraw();
        if (scrollId) $(scrollId).scrollTop = 0;
      });
    }
  }
  return { from: at * PAGE_SIZE, to: at * PAGE_SIZE + PAGE_SIZE };
}

/** Keep everything that counts the selection in step with the tickboxes, without
 *  re-rendering the list (which would drop the checkbox just clicked). That means
 *  the buttons AND the page-header metric — the metric used to refresh only on a
 *  state push, so "เลือกไว้" sat at 0 the whole time you were ticking. */
function renderPickCounts() {
  const n = view.picked.size;
  const search = view.intake === "search";
  $("productToQueue").textContent = search
    ? (n ? `ส่งเข้าเจนคลิป (${n})` : "ส่งเข้าเจนคลิป")
    : (n ? `ส่งเข้าเจนคลิป (${n})` : "ส่งเข้าเจนคลิป");
  $("productToClips").textContent = n ? `ส่งไปดึงคลิปรีวิว (${n})` : "ส่งไปดึงคลิปรีวิว";
  $("productToClips").disabled = !n;
  // Only offered in link mode: a search hit already carries its commission when
  // "ดึงค่าคอมฯ ตอนค้นหา" was ticked, and there is nothing stored to write onto if
  // it was not.
  $("productCommission").disabled = !n || search;
  $("productCommission").textContent = n && !search ? `ดึงค่าคอม (${n})` : "ดึงค่าคอม";
  $("productCommission").title = search
    ? 'ในโหมดค้นหาคำ ให้ติ๊ก "ดึงค่าคอมฯ ตอนค้นหา" ทางขวาก่อนกดค้นหา'
    : "ยิง affiliate หาค่าคอมของสินค้าที่เลือก — 1 คำขอต่อ 1 สินค้า ใช้เวลาพอสมควร";
  $("productDelete").textContent = n ? `ลบที่เลือก (${n})` : "ลบที่เลือก";
  $("productDelete").disabled = !n;
  renderHead();
}

/**
 * The one-line summary under a search hit's title. Commission shows as BOTH the
 * rate and what it's actually worth on this item — a percentage alone doesn't
 * answer "is this worth making a video about" when prices span ฿96 to ฿1,500
 * (8% of ฿96 is ฿8, 3% of ฿1,500 is ฿45).
 *
 * Each piece is dropped when it has no value rather than rendered as 0, so a row
 * never claims a rate the affiliate list didn't actually return.
 */
function hitMeta(h) {
  const bits = [`฿${Number(h.price).toLocaleString()}`];
  if (h.discount) bits.push(`-${h.discount}%`);
  bits.push(`ขาย/ด. ${Number(h.monthlySold || 0).toLocaleString()}`);
  if (h.rating) bits.push(`★ ${h.rating.toFixed(1)}`);
  if (h.commissionRate > 0) {
    const baht = Math.round(h.price * h.commissionRate / 100);
    bits.push(`คอม ${h.commissionRate}% ≈ ฿${baht.toLocaleString()}`);
  }
  if (h.isFreeSample) bits.push("รีวิวฟรี");
  if (h.hasExtraComm) bits.push("คอมพิเศษ");
  if (h.isOfficialShop) bits.push("Mall");
  return esc(bits.join(" · "));
}

function renderSearchHits() {
  const search = state?.lastSearch;
  const all = search?.items || [];
  // What came back IS what matched: the conditions were part of the request.
  const hits = all;
  $("productListHead").textContent = search
    ? `ผลค้นหา "${search.keyword}" · ${hits.length} รายการ`
    : "ผลค้นหา";
  renderPickCounts();

  if (!all.length) {
    $("productPager").classList.add("hidden");
    $("productList").innerHTML = `<div class="empty">ยังไม่มีผลค้นหา — พิมพ์คำค้นด้านบนแล้วกด "ค้นหา"<br />ต้องเปิดแท็บ shopee.co.th (www) ที่ล็อกอินไว้ และโหลด GenClip Extension แล้ว</div>`;
    return;
  }
  const shown = renderPager("productPager", hits.length, renderProductList, "productList");
  const known = new Set((state?.products || []).map((p) => p.id));
  $("productList").innerHTML = hits.slice(shown.from, shown.to).map((h) => `
    <div class="hit" data-hit="${esc(h.id)}" data-url="${esc(h.url)}">
      <label class="pick"><input type="checkbox" ${view.picked.has(h.id) ? "checked" : ""} /></label>
      <div class="shot">${h.image ? `<img src="${esc(h.image)}" alt="" loading="lazy" />` : ""}</div>
      <div class="hit-main">
        <strong>${esc(h.name)}${known.has(h.id) ? " ✓" : ""}</strong>
        <span class="hit-meta">${hitMeta(h)}</span>
      </div>
      <div class="hit-score">
        <span class="total">${h.score.toFixed(3)}</span>
        <span class="hit-bars" title="ยอดขาย / เรตติ้ง / ราคา / ค่าคอมฯ">
          ${["sales", "rating", "price", "commission"]
            .map((k) => `<i><b style="width:${Math.round((h.signals?.[k] || 0) * 100)}%"></b></i>`).join("")}
        </span>
      </div>
    </div>`).join("");

  for (const row of $("productList").querySelectorAll("[data-hit]")) {
    row.querySelector('input[type="checkbox"]').addEventListener("change", (e) => {
      if (e.target.checked) view.picked.add(row.dataset.hit); else view.picked.delete(row.dataset.hit);
      renderPickCounts();
    });
  }
}

// ───────────────────────────────────────────────────────── merge clip
/**
 * "1:30" -> 90, "45" -> 45, "" -> 0 (ไม่จำกัด). Returns null for anything that is
 * not one of those, so a typo is rejected instead of silently becoming a cap the
 * operator did not ask for.
 */
function parseDuration(text) {
  const t = String(text || "").trim();
  if (!t) return 0;
  const mmss = t.match(/^(\d{1,3}):([0-5]?\d)$/);
  if (mmss) return Number(mmss[1]) * 60 + Number(mmss[2]);
  if (/^\d{1,5}$/.test(t)) return Number(t);
  return null;
}

/** 90 -> "1:30", 45 -> "45", 0 -> "". The inverse of parseDuration for the box. */
function formatDuration(seconds) {
  const s = Math.round(Number(seconds) || 0);
  if (s <= 0) return "";
  return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : String(s);
}

const EXPORT_PRESETS = {
  "1080x1920@30": { w: 1080, h: 1920, fps: 30 },
  "1080x1920@60": { w: 1080, h: 1920, fps: 60 },
  "720x1280@30": { w: 720, h: 1280, fps: 30 },
};

/**
 * What the length cap will actually do to the current selection.
 *
 * A cap is easy to set and easy to forget, and its effect is invisible until a
 * video comes out three clips short. This says which products it bites on BEFORE
 * the merge runs.
 */
function renderMaxLenHint(cfg, chosen) {
  const el = $("mMaxLenHint");
  const typed = parseDuration($("mMaxLen").value);
  if (typed === null) {
    el.textContent = 'อ่านไม่ออก — ใส่เป็นวินาที (45) หรือ นาที:วินาที (1:30)';
    el.style.color = "var(--danger-text)";
    return;
  }
  el.style.color = "";
  const cap = typed || Number(cfg.maxSeconds) || 0;
  if (!cap) {
    el.textContent = "ไม่จำกัด — วิดีโอยาวเท่าคลิปที่ดึงมารวมกัน";
    return;
  }
  const cards = (cfg.fx?.intro ? 2 : 0) + (cfg.fx?.outro ? 2 : 0);
  const over = (chosen || []).filter((c) => c.seconds > cap).length;
  el.textContent = [
    `ตัดไม่ให้เกิน ${mmss(cap * 1000)}`,
    cards ? `หักการ์ดเปิด/ปิด ${cards} วิ` : "",
    over ? `${over} สินค้าที่เลือกไว้จะโดนตัด` : "สินค้าที่เลือกไว้ยังไม่เกิน",
  ].filter(Boolean).join(" · ");
}

/**
 * เพลงประกอบ. Two sources, and the panel has to answer the same question for both
 * before a run rather than after it: is there actually anything in there.
 *
 *   เสียงจากระบบ  the app's own sound/ folder — nothing to configure, but it ships
 *                 empty, so the path is spelled out and the count is live
 *   เสียงจากคลัง   a folder the operator points at, same picker as the frames
 *
 * A mode selected with an empty folder behind it is the failure worth catching
 * here: the render succeeds, the video just comes out silent, and nobody finds
 * out until they play it.
 */
function renderMusic(cfg) {
  const mode = ["system", "folder"].includes(cfg.music) ? cfg.music : "none";
  const box = $("mMusicSlot");
  box.classList.toggle("hidden", mode === "none");
  if (mode === "none") { box.innerHTML = ""; return; }

  const info = state?.fx?.musicFolders?.[mode] || {};
  const dir = mode === "system" ? (info.path || "sound/") : String(cfg.musicDir || "").trim();

  box.innerHTML = `<div class="ov-slot" data-slot="music">
    <span class="pic ${info.ok ? "dice" : ""}">${info.ok ? "🎵" : ""}</span>
    <span class="who">
      <b>${mode === "system" ? "โฟลเดอร์ของระบบ" : "โฟลเดอร์ของคุณ"}</b>
      ${dir ? `<small title="${esc(dir)}">${esc(dir)}</small>` : `<small class="none">ยังไม่ได้เลือกโฟลเดอร์</small>`}
      ${dir ? `<small class="${info.ok ? "ok" : "none"}">${info.ok
        ? `${info.count} เพลง — สุ่ม 1 เพลงต่อวิดีโอ`
        : esc(info.reason || "ยังไม่มีเพลง")}</small>` : ""}
    </span>
    <span class="ov-acts">
      ${mode === "system" && state?.fx?.canOpenFolder ? `<button type="button" class="btn btn-sm" data-music="open">เปิดโฟลเดอร์</button>` : ""}
      ${mode === "folder" ? `<button type="button" class="btn btn-sm" data-music="browse">${dir ? "เปลี่ยน" : "เลือกโฟลเดอร์"}</button>` : ""}
      ${mode === "folder" && dir ? `<button type="button" class="btn btn-sm btn-danger" data-music="clear">ลบ</button>` : ""}
    </span>
  </div>`;

  for (const btn of box.querySelectorAll("[data-music]")) {
    btn.addEventListener("click", guard(() => musicAction(btn.dataset.music)));
  }
}

async function musicAction(act) {
  if (act === "open") {
    // "Which folder do I put the music in" should be answerable by pressing the
    // thing that says the folder, not by copying a path out of a label.
    await api("/api/open-folder", { method: "POST", body: { what: "sound" } });
    return toast("เปิดโฟลเดอร์แล้ว — วางไฟล์เพลงลงในนั้นได้เลย");
  }
  if (act === "clear") {
    await api("/api/merge/music/folder", { method: "DELETE" });
    return toast("ลบโฟลเดอร์เพลงแล้ว");
  }
  const said = (out) => toast(out.count ? `เจอ ${out.count} เพลง` : (out.reason || "บันทึกแล้ว"), !out.count);
  if (state?.fx?.canPickFolder) {
    const out = await api("/api/merge/music/folder", { method: "POST", body: { browse: true } });
    return out.cancelled ? undefined : said(out);
  }
  const dir = await askText("โฟลเดอร์เพลงประกอบ", mergeCfg().musicDir || "", {
    hint: state?.fx?.noPickerReason || "",
    ok: "ใช้โฟลเดอร์นี้",
    placeholder: "C:\\Users\\...\\music",
  });
  if (dir === null) return undefined;
  return said(await api("/api/merge/music/folder", { method: "POST", body: { dir: dir.trim() } }));
}

function mergeCfg() {
  return view.merge || state?.settings?.merge || {};
}

/**
 * The pool of clips available to merge: every scene of every finished job that
 * actually got a file on disk.
 *
 * Scene clips only exist as separate files when a job had MORE than one scene —
 * a single-scene job's clip IS its final video, so runner.mjs never writes a
 * per-scene copy (see runJob's `if (scenes.length > 1)`). Those jobs contribute
 * their final video instead, which is the same footage under a different name.
 */

// ───────────────────────────────────────────────────────── ตั้งค่า
/** Cards per page on the หาสินค้า list. */
const PAGE_SIZE = 100;
/** Links accepted in one paste. Each is a separate extension round trip. */
const MAX_LINKS = 3000;

const AI_PROVIDERS = [
  ["openai", "OpenAI", "sk-…"],
  ["google", "Google Gemini", "AIza…"],
  ["openrouter", "OpenRouter", "sk-or-…"],
];
const providerLabel = (id) => AI_PROVIDERS.find(([x]) => x === id)?.[1] || id;

/** Keys the operator has typed but not saved yet. The bridge never sends a key
 *  back — only whether one exists — so an untouched field must stay blank rather
 *  than showing a fake value, and only edited fields are sent on save. */
const aiDraft = new Map();

/**
 * A provider's key can appear in up to three places at once: the งานข้อความ card,
 * the งานเสียง card, and the folded "other keys" list. Point both jobs at Gemini
 * and the SAME key is on screen twice — so the boxes are found by provider rather
 * than by element id, and typing in one writes through to the others. Two boxes
 * for one secret that disagree is a support call.
 */
const keyBoxes = (id) => [...document.querySelectorAll(`input[data-key="${id}"]`)];
const keyStatuses = (id) => [...document.querySelectorAll(`[data-status="${id}"]`)];

/** Does this provider have a usable key — saved, or typed and pending? */
function hasKey(id) {
  if (aiDraft.has(id)) return Boolean(aiDraft.get(id).trim());
  return Boolean(state?.settings?.ai?.keys?.[id]);
}

function renderSettings() {
  const ai = state?.settings?.ai || {};
  const textProvider = AI_PROVIDERS.some(([id]) => id === ai.provider) ? ai.provider : "openai";

  if (!$("aiProvider").options.length) {
    $("aiProvider").innerHTML = AI_PROVIDERS.map(([id, label]) => `<option value="${id}">${esc(label)}</option>`).join("");
  }
  if (document.activeElement !== $("aiProvider")) $("aiProvider").value = textProvider;
  if (document.activeElement !== $("aiCaptionModel")) $("aiCaptionModel").value = ai.captionModel || "";
  $("aiCaptionModel").placeholder = state?.aiModels?.[textProvider] || "";

  bindKeyBox("aiTextKey", "aiTextKeyLabel", "aiTextKeyStatus", "aiTextDot", textProvider);

  renderTts();   // stamps the voice card's key box the same way

  // Only what neither card is showing. A key that IS on screen above must not
  // appear again below it.
  const shown = new Set([textProvider, $("aiVoiceKey").dataset.key].filter(Boolean));
  const rest = AI_PROVIDERS.filter(([id]) => !shown.has(id));
  const sig = rest.map(([id]) => id).join(",");
  if ($("aiKeys").dataset.sig !== sig) {
    $("aiKeys").dataset.sig = sig;
    $("aiKeys").innerHTML = rest.map(([id, label, hint]) => `
      <div class="field" data-provider="${id}">
        <small>${esc(label)}</small>
        <span class="keyrow">
          <input type="password" class="mono" data-key="${id}" placeholder="${esc(hint)}" autocomplete="off" />
          <button type="button" class="btn btn-sm" data-act="show" title="แสดง/ซ่อน">👁</button>
          <button type="button" class="btn btn-sm" data-act="test">ทดสอบ</button>
        </span>
        <span class="hint" data-status="${id}"></span>
      </div>`).join("");

    for (const row of $("aiKeys").querySelectorAll("[data-provider]")) {
      const id = row.dataset.provider;
      const input = row.querySelector("input");
      input.addEventListener("input", () => typedKey(id, input));
      row.querySelector('[data-act="show"]').addEventListener("click", () => {
        input.type = input.type === "password" ? "text" : "password";
      });
      row.querySelector('[data-act="test"]').addEventListener("click", guard(() => testAiProvider(id)));
    }
  }
  $("aiMoreSum").textContent = rest.length
    ? `${rest.filter(([id]) => hasKey(id)).length}/${rest.length} ใส่ไว้แล้ว`
    : "ใช้ครบทุกเจ้าแล้ว";
  $("aiMoreBox").classList.toggle("hidden", !rest.length);

  for (const [id] of AI_PROVIDERS) {
    for (const input of keyBoxes(id)) {
      // Never overwrite what is being typed, and never invent a placeholder value
      // for a key we cannot read back.
      if (document.activeElement === input) continue;
      input.value = aiDraft.has(id) ? aiDraft.get(id) : "";
    }
    renderAiStatus(id);
  }

  $("aiNote").textContent =
    "ภาพและวิดีโอของ VDO AI ไม่ใช้ API key — ไปทาง Google Flow ผ่าน extension · "
    + 'ปุ่ม "ทดสอบ" ยิงงานจริงขนาดจิ๋ว (ไม่กี่ token) เพราะ key ที่ list โมเดลได้อาจยังใช้ generate ไม่ได้';

  // Twelve greyed "not checked yet" rows is a wall of nothing. The full step
  // list only earns its space AFTER a run, where the greyed tail shows which
  // step the failure never let it reach.
  const idle = `<div class="hint">ยังไม่ได้ตรวจ — กด "ตรวจใหม่"</div>`;
  if (!$("sysFfmpeg").innerHTML) $("sysFfmpeg").innerHTML = idle;
  if (!$("sysFlow").innerHTML) $("sysFlow").innerHTML = idle;

  renderTts();

  $("sysMediaDir").textContent = state?.mediaDir || "—";
  $("sysDataDir").textContent = state?.dataDir || "(data/genclip.json ในโฟลเดอร์แอป)";
}

// Named steps so a failure says WHICH link in the chain broke. The list is
// fixed and rendered up front, with steps the run never reached shown greyed —
// "it stopped at cookie" is the diagnosis, and that only reads if the steps
// after it are visibly not-attempted rather than simply absent.
const FLOW_STEPS = [
  ["extension", "ต่อกับ GenClip Extension"],
  ["tab", "เปิด/หาแท็บ labs.google"],
  ["cookie", "อ่าน session cookie"],
  ["session", "แลก cookie เป็น access token"],
  ["project", "สร้างโปรเจกต์ Flow"],
  ["captcha", "ขอ reCAPTCHA token"],
];
// Names must match server/ffmpeg.mjs's step() ids exactly — a name that matches
// nothing renders as a permanently greyed "not checked yet" row, which reads as
// a step that never ran rather than as a typo here. Listed in RUN order so a
// mid-run failure leaves the untried steps below it, where they belong.
const FFMPEG_STEPS = [
  ["ffmpeg", "หา ffmpeg เจอ"],
  ["ffprobe", "หา ffprobe เจอ"],
  ["encoders", "อ่านรายการ encoder"],
  ["libx264", "ตัวเข้ารหัสวิดีโอ H.264"],
  ["aac", "ตัวเข้ารหัสเสียง AAC"],
  ["loudnorm", "ฟิลเตอร์ปรับความดังให้เท่ากัน"],
];

/**
 * One renderer for every step-by-step check. The whole value of these panels
 * is naming the step that broke, and that only reads if the steps AFTER it are
 * visibly not-attempted rather than simply absent — so the full list is always
 * drawn and un-run steps are greyed.
 */
/**
 * The ffmpeg result folds away. Six green rows are reassurance you read once and
 * then have to scroll past forever, so a passing check collapses itself and
 * leaves only the one-line verdict; a failing one springs open, because that is
 * the moment the rows matter.
 */
function showFfmpegCheck(out) {
  const steps = out.steps || [];
  const bad = steps.find((s) => !s.ok);
  renderCheck("ffmpegCheckSteps", FFMPEG_STEPS, out);
  $("ffmpegCheckResult").classList.remove("hidden");
  $("ffmpegFoldSum").textContent = out.ok
    ? `ผ่าน ${steps.length}/${steps.length}`
    : `ตกที่ "${bad?.detail || bad?.name || out.error || "?"}"`;
  $("ffmpegFoldSum").style.color = out.ok ? "var(--success)" : "var(--danger-text)";
  setFold("ffmpegCheckResult", !out.ok);
}

/** Open/close a .fold-head block. Kept as one place so the class and the aria stay in step. */
function setFold(boxId, open) {
  $(boxId).classList.toggle("open", Boolean(open));
  $(boxId).querySelector(".fold-head")?.setAttribute("aria-expanded", String(Boolean(open)));
}

function renderCheck(containerId, stepDefs, out) {
  const byName = new Map((out.steps || []).map((s) => [s.name, s]));
  $(containerId).innerHTML = stepDefs.map(([name, label]) => {
    const s = byName.get(name);
    if (!s) return `<div class="fstep skip"><span class="mark">·</span><span class="what">${esc(label)}<em>ยังไม่ได้ตรวจ</em></span><span class="ms"></span></div>`;
    return `<div class="fstep ${s.ok ? "ok" : "bad"}">
      <span class="mark">${s.ok ? "✓" : "✕"}</span>
      <span class="what">${esc(label)}${s.ok
        ? (s.info ? `<em>${esc(s.info)}</em>` : "")
        : `<em>${esc(s.error || "")}</em>`}</span>
      <span class="ms">${s.ms == null ? "" : `${s.ms}ms`}</span>
    </div>`;
  }).join("");
}

/**
 * Point one of the two job cards' key box at a provider. The box is not tied to a
 * vendor — it shows whichever vendor that JOB is currently assigned to — so the
 * label, the placeholder and the data-key all move with the select above it.
 */
function bindKeyBox(inputId, labelId, statusId, dotId, provider) {
  const input = $(inputId);
  if (input.dataset.key !== provider) {
    input.dataset.key = provider;
    input.type = "password";                       // never leave the old key revealed
    if (document.activeElement !== input) input.value = aiDraft.get(provider) ?? "";
  }
  input.placeholder = AI_PROVIDERS.find(([id]) => id === provider)?.[2] || "";
  $(labelId).textContent = `API key ของ ${providerLabel(provider)}`;
  const status = $(statusId);
  if (status.dataset.status !== provider) {
    status.dataset.status = provider;
    delete status.dataset.sticky;                  // a test result belongs to the OLD provider
  }
  $(dotId).style.background = hasKey(provider) ? "var(--success)" : "var(--track)";
}

/** One provider's key was typed into one of its boxes — mirror it to the others. */
function typedKey(id, from) {
  aiDraft.set(id, from.value);
  for (const other of keyBoxes(id)) if (other !== from) other.value = from.value;
  renderAiStatus(id);
  for (const [dot, box] of [["aiTextDot", "aiTextKey"], ["aiVoiceDot", "aiVoiceKey"]]) {
    if ($(box).dataset.key === id) $(dot).style.background = hasKey(id) ? "var(--success)" : "var(--track)";
  }
}

/** One provider's line: saved / typed-not-saved / empty, or a test result. */
function renderAiStatus(id, saved) {
  const has = saved ?? state?.settings?.ai?.keys?.[id];
  const typed = aiDraft.has(id) && aiDraft.get(id).trim();
  for (const el of keyStatuses(id)) {
    if (el.dataset.sticky === "1") continue;   // holding a test result
    el.style.color = "";
    el.textContent = typed ? "ยังไม่ได้บันทึก — กด บันทึก"
      : has ? "บันทึกไว้แล้ว"
        : "ยังไม่ได้ใส่";
  }
}

async function testAiProvider(id) {
  const els = keyStatuses(id);
  const say = (text, color) => els.forEach((el) => {
    el.dataset.sticky = "1";
    el.style.color = color || "";
    el.textContent = text;
  });
  say("กำลังทดสอบ…");
  try {
    const out = await api("/api/ai/test", { method: "POST", body: { provider: id } });
    say(out.ok ? `ใช้ได้ · ${out.model} · ${out.ms}ms` : out.error, out.ok ? "var(--success)" : "var(--danger-text)");
  } catch (err) {
    say(err.message, "var(--danger-text)");
  }
}

// ───────────────────────────────────────────────────────── ดึงคลิปรีวิว
// Keyword list + conditions -> autosearch -> a queue of product cards -> one
// pull per card, each finishing as a log js entry with a caption ready for the
// post step.

const CLIP_STATUS = {
  queued:     { label: "รอคิว",       cls: "cp-queued" },
  pulling:    { label: "กำลังดึง",     cls: "cp-pulling" },
  captioning: { label: "เขียนแคปชั่น", cls: "cp-captioning" },
  done:       { label: "เสร็จ",        cls: "cp-done" },
  noclip:     { label: "ไม่มีคลิป",    cls: "cp-noclip" },
  failed:     { label: "ล้มเหลว",      cls: "cp-failed" },
  captcha:    { label: "captcha",     cls: "cp-captcha" },
};

// Every deck control, paired with the settings.remix key it writes and how to
// read its value. One table instead of a dozen near-identical listeners, and the
// same table drives the reverse (state -> control) below.
const CLIP_FIELDS = [
  ["fMinComm", "minCommission", "num"], ["fMinSold", "minMonthlySold", "num"],
  ["fMinPrice", "minPrice", "num"], ["cMaxPrice", "maxPrice", "num"],
  ["cMinRating", "minRating", "num"], ["fVideoCount", "videoCount", "num"],
  ["fDelayMin", "delayMin", "num"],
  ["fDelayMax", "delayMax", "num"],
  ["fExtraComm", "onlyExtraComm", "bool"], ["fMall", "onlyMall", "bool"],
  ["fFreeSample", "onlyFreeSample", "bool"], ["fSkipSeen", "skipSeen", "bool"],
  ["fDropNoClip", "dropNoClip", "bool"],
];

/**
 * The AI keyword panel.
 *
 * With the switch on the operator no longer supplies keywords, so the page owes
 * them a different account of what is happening: which words the AI just made,
 * how many it has spent, which round it is on, and — the part that matters when
 * it stops by itself — WHY it stopped. A loop that quietly ends looks identical
 * to one that is still thinking.
 */
function renderAiKeywords(cfg) {
  const on = Boolean(cfg.aiKeywords);
  const run = state?.aiSearch || {};

  $("clipAiSwitch").setAttribute("aria-checked", String(on));
  $("clipKeywordLabel").textContent = on
    ? "แนวสินค้าที่อยากได้ (ปล่อยว่างได้)"
    : "คำค้น — บรรทัดละ 1 คำ";
  $("clipAiPanel").classList.toggle("hidden", !on);

  // One button, one job: start the search, or stop the search that is running.
  // Which of the two is decided by state, never by what the click handler last
  // wrote — a run started from another window has to be stoppable from here too.
  const manual = state?.manualSearch || {};
  const busy = Boolean(run.running || manual.running);
  const stopping = Boolean(run.stopping || manual.stopping);
  const go = $("clipAutosearch");
  go.textContent = stopping ? "กำลังหยุด…"
    : busy ? "เลิกค้นหาอัตโนมัติ"
      : (on ? "ค้นหาอัตโนมัติ (AI ต่อเนื่อง)" : "ค้นหาอัตโนมัติ");
  go.classList.toggle("btn-danger", busy && !stopping);
  go.classList.toggle("btn-primary", !busy);
  go.disabled = stopping;

  if (!on) return;

  const bits = [`คิดไปแล้ว ${state?.aiKeywordCount || 0} คำ`];
  if (run.round) bits.push(`รอบที่ ${run.round}`);
  if (run.queued) bits.push(`เข้าคิว ${run.queued} สินค้า`);
  if (run.running) {
    bits.push(run.stopping ? "กำลังหยุด…"
      : run.waiting ? "คิวเต็ม 1500 — รอช่องว่าง แล้วจะหาต่อเอง"
        : (run.keyword ? `กำลังค้น "${run.keyword}"` : "กำลังคิดคำ…"));
  }
  $("clipAiStat").textContent = bits.join(" · ");

  const batch = Array.isArray(run.batch) ? run.batch : [];
  $("clipAiChips").innerHTML = batch.length
    ? batch.map((kw) => `<span class="aikw-chip${kw === run.keyword ? " on" : ""}">${esc(kw)}</span>`).join("")
    : `<span class="hint">ยังไม่ได้เริ่ม — กด autosearch เพื่อให้ AI คิดคำแล้วค้นต่อเนื่อง</span>`;

  // Only ever set when the loop ended on its own, and it always says which of the
  // three ways it was.
  $("clipAiNote").textContent = run.error || "";
  $("clipAiNote").classList.toggle("hidden", !run.error);

  $("clipAiOnce").disabled = Boolean(run.running);
  $("clipAiClear").disabled = Boolean(run.running) || !(state?.aiKeywordCount);
}

function clipCfg() {
  // Local values win while a write is in flight, same rule as the Merge rules
  // panel — otherwise a state push carrying the pre-edit value reverts the box
  // under the operator's cursor.
  return view.clipDraft || state?.settings?.remix || {};
}

function renderClips() {
  const jobs = state?.clipJobs || [];
  const cs = state?.clips || {};
  const cfg = clipCfg();

  // ---- deck ----
  $("clipDeck").classList.toggle("collapsed", view.clipDeckCollapsed);
  $("clipDeckToggle").textContent = view.clipDeckCollapsed ? "กางแผง ▼" : "ยุบแผง ▲";

  if (document.activeElement !== $("clipKeywords")) $("clipKeywords").value = cfg.keywords ?? "";
  for (const [id, key, kind] of CLIP_FIELDS) {
    const el = $(id);
    if (document.activeElement === el) continue;
    if (kind === "bool") el.checked = Boolean(cfg[key]);
    else el.value = cfg[key] ?? 0;
  }

  renderAiKeywords(cfg);

  const words = String($("clipKeywords").value || "")
    .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const unique = new Set(words).size;
  // Same box, two jobs — so the line under it has to say which job it is doing.
  $("clipKeywordHint").textContent = cfg.aiKeywords
    ? (words.length
      ? `ใช้ ${unique} บรรทัดนี้เป็นแนวให้ AI — คำค้นจริง AI จะคิดเองครั้งละ ${cfg.aiBatchSize || 20} คำ`
      : "ปล่อยว่างได้ — AI จะคละหมวดสินค้าขายดีให้เอง")
    : words.length
      ? `${unique} คำค้น${words.length !== unique ? ` (ซ้ำ ${words.length - unique} ตัด)` : ""} · เข้าคิวทุกตัวที่ผ่านเงื่อนไข`
      : "ยังไม่ได้ใส่คำค้น";
  $("clipSeenCount").textContent = cs.seen ?? 0;

  // Commission lives on a DIFFERENT endpoint from everything else on a search
  // card, and it is only fetchable from a tab on affiliate.shopee.co.th. Filter
  // on it and every product the affiliate catalogue doesn't carry is dropped —
  // that is a real cost and it has to be said before the run, not after.
  const notes = [];
  if (Number(cfg.minCommission) > 0 || cfg.onlyExtraComm || cfg.onlyFreeSample) {
    notes.push("เงื่อนไขค่าคอมต้องยิง affiliate เพิ่มอีกรอบต่อคำค้น — ช้าลง และสินค้าที่ไม่อยู่ในแคตตาล็อก affiliate จะถูกตัดทิ้งทั้งหมด");
  }
  if (Number(cfg.delayMin) < 0.8) notes.push("หน่วงต่ำกว่า 0.8 วิ เสี่ยงโดน verify/captcha");
  $("clipDeckNote").textContent = notes.join(" · ");
  $("clipDeckNote").classList.toggle("hidden", !notes.length);

  renderClipPresets();

  // ---- captcha wall ----
  $("clipHalt").classList.toggle("hidden", !cs.halted);
  if (cs.halted) $("clipHaltWhy").textContent = cs.haltReason || "";

  // ---- queue ----
  const alive = new Set(jobs.map((j) => j.id));
  if (view.clipSelected && !alive.has(view.clipSelected)) view.clipSelected = "";

  const slots = state?.clipSlots || {};
  $("clipQueueHead").textContent = `คิวดึงคลิป · ${state?.clipJobsTotal ?? jobs.length} สินค้า`
    + (slots.total ? ` / ${slots.total} ช่อง` : "");
  $("clipRun").textContent = cs.draining ? "▮▮ หยุด" : "เริ่ม";
  $("clipRun").classList.toggle("btn-danger", Boolean(cs.draining));
  $("clipRun").classList.toggle("btn-primary", !cs.draining);
  $("clipRun").disabled = cs.halted || (!cs.draining && !cs.queued);

  // Auto start. Not "start when autosearch finishes" — a card can arrive from the
  // ค้นหาสินค้า hand-off, from a retry, or from the AI loop mid-run, and the
  // promise is that any of them begins pulling without someone watching for it.
  const auto = Boolean(cfg.autoStart);
  $("clipAutoStart").textContent = auto ? "หยุดอัตโนมัติ" : "เริ่มอัตโนมัติ";
  $("clipAutoStart").classList.toggle("btn-danger", auto);
  $("clipAutoStart").classList.toggle("btn-primary", !auto);
  $("clipAutoStart").disabled = false;
  $("clipAutoStart").title = auto
    ? "การ์ดใหม่เข้าคิวเมื่อไหร่ เริ่มดึงเองทันที — กดเพื่อปิด"
    : "เปิดแล้วการ์ดที่เข้าคิวจะเริ่มดึงเอง ไม่ต้องมากดเริ่ม";
  $("clipRetry").disabled = !cs.failed && !cs.noclip;
  $("clipQueueClear").disabled = !jobs.length;

  // Rate comes from jobs that actually finished this session, so the estimate is
  // this machine's real throughput rather than a guess from the delay setting.
  const finished = jobs.filter((j) => j.startedAt && j.finishedAt);
  const perMin = finished.length >= 2
    ? finished.length / Math.max(1 / 60, (Math.max(...finished.map((j) => j.finishedAt)) - Math.min(...finished.map((j) => j.startedAt))) / 60000)
    : 0;
  $("clipEta").textContent = cs.draining && perMin > 0 && cs.queued
    ? `เหลือ ~${Math.max(1, Math.round(cs.queued / perMin))} นาที · ${perMin.toFixed(1)} สินค้า/นาที`
    : (cs.draining ? "กำลังทำงาน…" : "");

  view.pagerTotals.clipPager = state?.clipJobsTotal || jobs.length;
  const clipShown = renderPager("clipPager", jobs.length, renderClips, "clipQueueBody");
  $("clipQueueBody").innerHTML = jobs.length
    ? jobs.slice(clipShown.from, clipShown.to).map((j) => clipRowHtml(j)).join("")
    : `<div class="empty">คิวว่าง — ใส่คำค้นด้านบนแล้วกด autosearch<br />หรือส่งสินค้ามาจากหน้า "ค้นหาสินค้า"</div>`;

  for (const row of $("clipQueueBody").querySelectorAll("[data-job]")) {
    row.addEventListener("click", () => {
      view.clipSelected = row.dataset.job === view.clipSelected ? "" : row.dataset.job;
      renderClips();
    });
  }

  const done = jobs.filter((j) => j.status === "done");
  const clipCount = done.reduce((n, j) => n + (j.videos?.length || 0), 0);
  // No hand-off button any more: a finished pull already puts its clips in the
  // shared review pool, so the product card is on the Merge page the moment it is
  // done. A button that only navigated there was describing something that had
  // already happened.
  $("clipFoot").textContent = clipCount ? `เสร็จ ${done.length} · ${clipCount} คลิปพร้อม merge` : "";

  renderClipLog(jobs.find((j) => j.id === view.clipSelected) || done[done.length - 1] || jobs[0] || null);
}

function clipRowHtml(j) {
  const meta = CLIP_STATUS[j.status] || CLIP_STATUS.queued;
  const want = Number(state?.settings?.remix?.videoCount) || 6;
  const got = j.videos?.length || 0;
  const running = j.status === "pulling" || j.status === "captioning";
  const pct = j.status === "done" ? 100 : Math.min(100, Math.round((got / want) * 100));

  // "3/6" while running, "2/6" when finished with fewer than asked — the second
  // is not a failure but it is information, so the bar stays visible either way.
  const clips = got || running
    ? `<span class="mono">${got}/${want}</span>
       <i class="bar" style="margin-top:4px;display:block"><b style="width:${pct}%;background:${j.status === "done" ? "var(--success)" : "var(--accent)"}"></b></i>`
    : `<span class="mono dim">—/${want}</span>`;

  // Three outcomes, not two. Without an API key there is no caption but there ARE
  // hashtags, built from the product title — that is a usable post, so it must not
  // read as the failure it used to.
  const captionCell = j.caption
    ? `<span class="cpill cp-done">พร้อม</span>`
    : j.hashtags?.length
      ? `<span class="cpill cp-tags" title="ไม่ได้ใส่ API key — แฮชแท็กสร้างจากชื่อสินค้า">${j.hashtags.length} แฮชแท็ก</span>`
      : j.captionError
        ? `<span class="cpill cp-failed">เขียนไม่ได้</span>`
        : `<span class="mono dim">—</span>`;

  return `<div class="qrow crow pick-row${j.id === view.clipSelected ? " on" : ""}" data-job="${esc(j.id)}">
    <span class="shot">${j.thumb ? `<img src="${esc(j.thumb)}" alt="" loading="lazy" />` : ""}</span>
    <span class="who">
      <strong>${esc(j.name || j.itemid)}</strong>
      <small>${esc(j.keyword ? `“${j.keyword}”` : "ส่งมาเอง")} · ${esc(j.shopid)}/${esc(j.itemid)}${j.error ? ` · ${esc(j.error)}` : ""}</small>
    </span>
    <span class="mono">${j.commissionRate ? `${j.commissionRate}%` : "—"} · ${fmtCount(j.monthlySold)}</span>
    <span>${clips}</span>
    <span class="cpill ${meta.cls}">${meta.label}</span>
    <span>${captionCell}</span>
  </div>`;
}

function fmtCount(n) {
  const v = Number(n) || 0;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}พัน`;
  return String(v);
}

/** Colourised JSON of the selected card — this object IS what the post step reads. */
function renderClipLog(job) {
  $("clipRecaption").disabled = !job || !job.videos?.length;
  $("clipCopy").disabled = !job;
  $("clipLogHead").textContent = job ? `log js · ${(job.name || job.itemid).slice(0, 22)}` : "log js";

  if (!job) {
    $("clipLogJs").innerHTML = `<span class="dim">เลือกสินค้าจากคิวเพื่อดูรายละเอียด</span>`;
    return;
  }
  $("clipLogJs").innerHTML = jsonHtml(clipLogEntry(job));
}

/** The exact shape /api/clips/export writes, so what's on screen is what ships. */
function clipLogEntry(j) {
  return {
    orderNumber: j.id,
    shopid: j.shopid, itemid: j.itemid,
    name: j.name,
    price: j.price || 0,
    commission: j.commissionRate || 0,
    monthlySold: j.monthlySold || 0,
    rating: j.rating || 0,
    keyword: j.keyword || "",
    link: j.link || "",
    videos: (j.videos || []).map((v) => ({
      file: v.file, sec: v.seconds, stars: v.stars, audio: v.hasAudio, comment: v.comment,
    })),
    caption: j.caption || "",
    hashtags: j.hashtags || [],
    captionBy: j.captionBy || "",
    scannedRatings: j.scannedRatings || 0,
    stage: j.status,
  };
}

/** Small JSON pretty-printer with types coloured. Not a library — this is the
 *  only place that needs it, and the whole point is reading it at a glance. */
function jsonHtml(value, indent = 0) {
  const pad = "  ".repeat(indent);
  const pad2 = "  ".repeat(indent + 1);
  if (value === null) return `<span class="jb">null</span>`;
  if (typeof value === "number") return `<span class="jn">${value}</span>`;
  if (typeof value === "boolean") return `<span class="jb">${value}</span>`;
  if (typeof value === "string") return `<span class="js">${esc(JSON.stringify(value))}</span>`;
  if (Array.isArray(value)) {
    if (!value.length) return "[]";
    return `[\n${value.map((v) => `${pad2}${jsonHtml(v, indent + 1)}`).join(",\n")}\n${pad}]`;
  }
  const keys = Object.keys(value);
  if (!keys.length) return "{}";
  return `{\n${keys.map((k) => `${pad2}<span class="jk">${esc(JSON.stringify(k))}</span>: ${jsonHtml(value[k], indent + 1)}`).join(",\n")}\n${pad}}`;
}

function renderTts() {
  const meta = state?.tts;
  const ai = state?.settings?.ai || {};
  if (!meta?.providers?.length) return;
  const provider = meta.providers.includes(ai.ttsProvider) ? ai.ttsProvider : meta.providers[0];

  if (!$("ttsProvider").options.length) {
    $("ttsProvider").innerHTML = meta.providers
      .map((x) => `<option value="${esc(x)}">${esc(providerLabel(x))}</option>`).join("");
  }
  if (document.activeElement !== $("ttsProvider")) $("ttsProvider").value = provider;

  // The voice job's key box follows this select, exactly as the text job's
  // follows its own — the whole point of laying the page out by job.
  bindKeyBox("aiVoiceKey", "aiVoiceKeyLabel", "aiVoiceKeyStatus", "aiVoiceDot", provider);

  // Voices are per-provider, so the list is rebuilt when the provider changes —
  // an OpenRouter voice name means nothing to Gemini.
  const voices = meta.voices[provider] || [];
  const want = ai.ttsVoice || voices[0]?.[0] || "";
  if ($("ttsVoice").dataset.provider !== provider) {
    $("ttsVoice").dataset.provider = provider;
    $("ttsVoice").innerHTML = voices.map(([id, label]) => `<option value="${esc(id)}">${esc(id)} — ${esc(label)}</option>`).join("");
  }
  if (document.activeElement !== $("ttsVoice") && voices.some(([id]) => id === want)) $("ttsVoice").value = want;
  if (document.activeElement !== $("ttsModel")) $("ttsModel").value = ai.ttsModel || "";

  $("ttsModel").placeholder = meta.defaultModels[provider] || "";
  $("ttsNote").textContent = hasKey(provider)
    ? `${meta.voices[provider]?.length || 0} เสียงให้เลือก · กด "ฟังตัวอย่าง" ก่อนใช้จริงได้`
    : `⚠ ยังไม่ได้ใส่ API key ของ ${providerLabel(provider)} — ฟังตัวอย่างและเสียงพากย์จะใช้ไม่ได้`;
}

function renderClipPresets() {
  const list = state?.clipPresets || [];
  const sel = $("clipPreset");
  if (document.activeElement !== sel) {
    const keep = sel.value;
    sel.innerHTML = `<option value="">— ชุดเงื่อนไข —</option>`
      + list.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("");
    if (list.some((p) => p.id === keep)) sel.value = keep;
  }
  $("clipPresetDelete").disabled = !sel.value;
}

// ───────────────────────────────────────────────────────── Merge Clip
/**
 * One card per PRODUCT — the unit a merge is actually decided in ("these six
 * review clips become one video"). A per-clip list made the operator do that
 * grouping in their head and hid how many products were waiting.
 *
 * Status comes from the newest merge job whose clips carry this product's group,
 * so a card reports what really happened to it rather than a guess.
 */
function productCards() {
  const byGroup = new Map();
  for (const c of state?.reviewClips || []) {
    const group = `${c.shopid}_${c.itemid}`;
    let card = byGroup.get(group);
    if (!card) {
      card = {
        group, shopid: c.shopid, itemid: c.itemid,
        title: c.productName || `${c.shopid}/${c.itemid}`,
        thumb: c.cover || "", clipIds: [], clips: 0, seconds: 0,
        since: Number(c.fetchedAt) || 0,   // when this product's first clip landed
      };
      byGroup.set(group, card);
    }
    card.clipIds.push(c.id);
    card.clips += 1;
    if (Number(c.fetchedAt) && Number(c.fetchedAt) < card.since) card.since = Number(c.fetchedAt);
    card.seconds += Number(c.seconds) || 0;
    if (!card.thumb && c.cover) card.thumb = c.cover;
  }

  // Newest job wins: a retried product should read as its latest attempt.
  const jobByGroup = new Map();
  for (const j of state?.mergeJobs || []) {
    // A test render carries a product group too, but it is a preview of the fx
    // settings — not that product being produced — so it stays off the cards.
    if (j.test) continue;
    const group = (j.clips || [])[0]?.group;
    if (!group) continue;
    const prev = jobByGroup.get(group);
    if (!prev || (j.createdAt || 0) >= (prev.createdAt || 0)) jobByGroup.set(group, j);
  }

  // Oldest first, because that is the order they will be merged in: queueMerge()
  // creates one job per group by walking this list, and the merge runner claims
  // the oldest job first. Left in the store's own order the list is newest-first,
  // so a product finishing mid-run jumps to the top and pushes the rest down
  // while the runner is working its way up from the bottom.
  return [...byGroup.values()]
    .sort((x, y) => x.since - y.since)
    .map((card) => ({ ...card, job: jobByGroup.get(card.group) || null }));
}

const MERGE_STATUS = {
  queued: { label: "รอ merge", cls: "p-wait" },
  running: { label: "กำลัง merge", cls: "p-run" },
  done: { label: "เสร็จ", cls: "p-ok" },
  failed: { label: "ล้มเหลว", cls: "p-err" },
  cancelled: { label: "ยกเลิก", cls: "p-wait" },
};

// ── merge settings writer ──────────────────────────────────────────────────
// Debounced so a run of chip clicks is one request, and MODULE scope because
// both callers need it: the fx chips are wired inside renderFxPanel (module
// scope) while the rules controls are wired inside wire(). A writer visible to
// only one of them leaves the other throwing ReferenceError on every click —
// which looks exactly like "the buttons do nothing".
let mergeWrite = null;
let mergePending = {};
let mergeInFlight = 0;

function pushMerge(patch) {
  // `fx` is one level deeper than every other merge setting, and a chip click
  // sends ONE flag. A flat spread would replace the whole fx object with that
  // single flag — turning one effect on by turning the other eleven off, both in
  // the local draft and in the body that eventually gets POSTed. Same rule the
  // store applies on its side (updateSettings).
  const prev = mergeCfg();
  view.merge = { ...prev, ...patch };
  if (patch.fx) view.merge.fx = { ...prev.fx, ...patch.fx };
  // Overlay is nested the same way, and the mode select sends only the mode — a
  // flat spread there wipes every slot's file and folder out of the draft, so the
  // panel goes blank while the server still holds them.
  if (patch.overlay) view.merge.overlay = { ...prev.overlay, ...patch.overlay };

  // Accumulate rather than assign, for the same reason: two chips clicked inside
  // the debounce window must both survive into the one write.
  const pendingFx = patch.fx ? { ...mergePending.fx, ...patch.fx } : mergePending.fx;
  const pendingOv = patch.overlay ? { ...mergePending.overlay, ...patch.overlay } : mergePending.overlay;
  Object.assign(mergePending, patch);
  if (pendingFx) mergePending.fx = pendingFx;
  if (pendingOv) mergePending.overlay = pendingOv;

  renderMerge();
  clearTimeout(mergeWrite);
  mergeWrite = setTimeout(() => {
    const body = mergePending;
    mergePending = {};
    mergeInFlight += 1;
    api("/api/settings", { method: "POST", body: { merge: body } })
      .catch((e) => toast(e.message, true))
      .finally(() => {
        mergeInFlight -= 1;
        // Local values stay authoritative until every write has settled, or a
        // state push carrying the pre-edit value reverts the control.
        if (mergeInFlight === 0 && !Object.keys(mergePending).length) view.merge = null;
      });
  }, 400);
}

/**
 * The twelve fx as toggle chips above the clip table.
 *
 * Built once, then only classes are updated — rebuilding the strip on every
 * state push would replace the chip under a click mid-press, and each click is
 * a debounced write that pushes state straight back.
 */
function renderFxPanel(cfg) {
  const meta = state?.fx;
  if (!meta?.keys?.length) return;
  const on = cfg.fx || {};
  const master = cfg.fancyFx !== false;
  // The four text effects need Chromium to shape Thai; ffmpeg's drawtext puts
  // vowels and tone marks beside their consonant instead of above and below.
  const blocked = new Set(meta.canRenderText ? [] : meta.needsText);

  if (!$("fxList").children.length) {
    $("fxList").innerHTML = meta.keys.map((k) => `
      <button type="button" class="fxchip" data-fx="${esc(k)}">${esc(meta.labels[k] || k)}</button>`).join("");
    for (const chip of $("fxList").querySelectorAll("[data-fx]")) {
      chip.addEventListener("click", () => {
        // Paint immediately: a chip that waits for the round trip feels broken,
        // and the debounced write reconciles it a moment later either way.
        const next = !chip.classList.contains("on");
        chip.classList.toggle("on", next);
        pushMerge({ fx: { [chip.dataset.fx]: next } });
      });
    }
  }

  $("fxDeck").classList.toggle("off", !master);
  $("fxDeck").classList.toggle("collapsed", Boolean(view.fxCollapsed));
  $("fxDeckToggle").textContent = view.fxCollapsed ? "กาง ▼" : "ยุบ ▲";
  if (document.activeElement !== $("mFancyFx")) $("mFancyFx").checked = master;
  if (document.activeElement !== $("mVoiceover")) $("mVoiceover").checked = Boolean(cfg.voiceover);

  let live = 0;
  for (const chip of $("fxList").querySelectorAll("[data-fx]")) {
    const k = chip.dataset.fx;
    const isOn = Boolean(on[k]);
    chip.classList.toggle("on", isOn);
    chip.disabled = blocked.has(k);
    chip.title = blocked.has(k) ? meta.noTextReason : (meta.labels[k] || k);
    if (isOn && !blocked.has(k)) live += 1;
  }

  // The count is what the collapsed header has to carry on its own, so it says
  // how many will ACTUALLY run — not how many chips are lit.
  $("fxCount").textContent = master
    ? `เปิด ${live} / ${meta.keys.length} · สุ่มด้วย seed ของงาน`
    : "ปิดทั้งชุด";

  const warn = [];
  if (blocked.size) warn.push(meta.noTextReason);
  // Ken Burns is a move across a STILL. Review clips are video, so it has
  // nothing to move over and is skipped per shot — said before the run, not after.
  if (master && on.motions) warn.push("กล้องเคลื่อนใช้ได้กับภาพนิ่งเท่านั้น — คลิปรีวิวเป็นวิดีโอ จะถูกข้ามให้เอง");
  $("fxNote").textContent = warn.join(" · ");
  $("fxNote").classList.toggle("hidden", !warn.length);

  const ai = state?.settings?.ai || {};
  const hasVoiceKey = Boolean(ai.keys?.[ai.ttsProvider || "google"]);
  const voiceNote = cfg.voiceover
    ? (hasVoiceKey
      ? `เสียงพากย์: เขียนบทจากคอมเมนต์รีวิวแล้วพากย์ด้วย ${ai.ttsProvider || "google"} · ดังกว่าเสียงต้นฉบับ`
      : "⚠ เสียงพากย์: ยังไม่ได้ใส่ API key ของผู้ให้บริการเสียง — งานจะเสร็จแต่ไม่มีเสียง (ตั้งที่หน้าตั้งค่า)")
    : "";
  $("mVoiceNote").textContent = voiceNote;
  $("mVoiceNote").classList.toggle("hidden", !voiceNote);

  renderFxTest();
  renderOverlay(cfg);
}

/**
 * The three overlay slots, in Z-ORDER — index 0 is drawn first and therefore sits
 * furthest back. The full-screen frame is the backdrop the two banners land on
 * top of, so it leads; `เต็มหน้า` last in the LIST would be `เต็มหน้า` first in
 * front of everything, hiding the banners it exists to frame.
 *
 * Displayed bottom-to-top (banners first) because that is the order people
 * describe a layout in, with the layer number spelled out on each row so the two
 * orders never have to be reconciled in anyone's head.
 */
const OV_SLOTS = [
  { key: "top", label: "กรอบบน", layer: 3, note: "ชั้นบนสุด" },
  { key: "bottom", label: "กรอบล่าง", layer: 2, note: "" },
  { key: "full", label: "กรอบเต็มหน้า", layer: 1, note: "ล่างสุด" },
];

/** A slot key -> its Thai label. */
const ovLabel = (key) => OV_SLOTS.find((s) => s.key === key)?.label || key;

function renderOverlay(cfg) {
  const ov = cfg.overlay || {};
  const mode = ["manual", "auto"].includes(ov.mode) ? ov.mode : "none";
  const auto = mode === "auto";
  if (document.activeElement !== $("ovMode")) $("ovMode").value = mode;

  $("ovSlots").classList.toggle("hidden", mode === "none");
  if (mode === "none") {
    $("ovSlots").innerHTML = "";
    $("ovNote").textContent = "";
    $("ovNote").classList.add("hidden");
    return;
  }

  const folders = state?.fx?.frameFolders || {};
  $("ovSlots").innerHTML = OV_SLOTS.map(({ key, label, layer, note }) => {
    const badge = `<span class="ov-z${layer === 1 ? "" : " up"}">ชั้น ${layer}${note ? ` · ${note}` : ""}</span>`;

    if (auto) {
      const dir = String(ov[`${key}Dir`] || "").trim();
      const info = folders[key] || {};
      return `<div class="ov-slot" data-slot="${key}">
        <span class="pic ${dir ? "dice" : ""}">${dir ? "🎲" : ""}</span>
        <span class="who">
          <b>${esc(label)}${badge}</b>
          ${dir
            ? `<small title="${esc(dir)}">${esc(dir)}</small>
               <small class="${info.ok ? "ok" : "none"}">${info.ok ? `${info.count} รูป — สุ่ม 1 รูปต่อวิดีโอ` : esc(info.reason || "ยังอ่านโฟลเดอร์ไม่ได้")}</small>`
            : `<small class="none">ยังไม่ได้เลือกโฟลเดอร์</small>`}
        </span>
        <span class="ov-acts">
          <button type="button" class="btn btn-sm" data-ov="browse">${dir ? "เปลี่ยน" : "เลือกโฟลเดอร์"}</button>
          ${dir ? `<button type="button" class="btn btn-sm btn-danger" data-ov="clearDir">ลบ</button>` : ""}
        </span>
      </div>`;
    }

    const path = String(ov[key] || "").trim();
    const file = path.split(/[\\/]/).pop();
    return `<div class="ov-slot" data-slot="${key}">
      <span class="pic">${path ? `<img src="/media/overlays/${esc(file)}?v=${encodeURIComponent(file)}" alt="" />` : ""}</span>
      <span class="who">
        <b>${esc(label)}${badge}</b>
        ${path ? `<small>${esc(file)}</small>` : `<small class="none">ยังไม่ได้เลือกไฟล์</small>`}
      </span>
      <span class="ov-acts">
        <button type="button" class="btn btn-sm" data-ov="pick">${path ? "เปลี่ยน" : "เลือกไฟล์"}</button>
        ${path ? `<button type="button" class="btn btn-sm btn-danger" data-ov="clear">ลบ</button>` : ""}
      </span>
    </div>`;
  }).join("");

  for (const row of $("ovSlots").querySelectorAll("[data-slot]")) {
    for (const btn of row.querySelectorAll("[data-ov]")) {
      btn.addEventListener("click", guard(() => overlayAction(btn.dataset.ov, row.dataset.slot)));
    }
  }

  // What will actually happen on the next render, said before it happens.
  const ready = OV_SLOTS.filter(({ key }) => (auto
    ? (folders[key]?.ok)
    : String(ov[key] || "").trim()));
  const notes = [];
  if (!ready.length) {
    notes.push(auto
      ? "ยังไม่ได้เลือกโฟลเดอร์สักช่อง — จะไม่มีกรอบขึ้นเลย"
      : "ยังไม่ได้เลือกไฟล์สักช่อง — จะไม่มีกรอบขึ้นเลย");
  } else {
    notes.push(`จะใส่ ${ready.map((s) => s.label).join(" + ")}`);
    if (ready.length === 3) notes.push("เต็มหน้าอยู่หลังสุด บน/ล่างทับขึ้นมา");
  }
  if (auto) {
    notes.push("สุ่มด้วย seed ของออเดอร์ — เรนเดอร์งานเดิมซ้ำได้รูปเดิม");
    if (!state?.fx?.canPickFolder) notes.push(state?.fx?.noPickerReason || "");
  } else {
    notes.push("ใช้ PNG พื้นหลังโปร่งใส");
  }
  $("ovNote").textContent = notes.filter(Boolean).join(" · ");
  $("ovNote").classList.remove("hidden");
}

async function overlayAction(act, slot) {
  if (act === "clear") {
    await api("/api/merge/overlay", { method: "DELETE", body: { slot } });
    return toast(`ลบกรอบ ${ovLabel(slot)} แล้ว`);
  }
  if (act === "clearDir") {
    await api("/api/merge/overlay/folder", { method: "DELETE", body: { slot } });
    return toast(`ลบโฟลเดอร์ ${ovLabel(slot)} แล้ว`);
  }
  if (act === "browse") {
    // The native folder chooser lives on the SERVER: this window is sandboxed
    // with no Node and no IPC on purpose, so Electron registers the dialog behind
    // an ordinary route. Outside Electron there is no dialog at all, and the path
    // is typed instead.
    const said = (out) => toast(out.count ? `${ovLabel(slot)}: เจอ ${out.count} รูป`
      : (out.reason || "บันทึกแล้ว"), !out.count);

    if (state?.fx?.canPickFolder) {
      const out = await api("/api/merge/overlay/folder", { method: "POST", body: { slot, browse: true } });
      return out.cancelled ? undefined : said(out);
    }
    const dir = await askText(`โฟลเดอร์รูป${ovLabel(slot)}`, mergeCfg().overlay?.[`${slot}Dir`] || "", {
      hint: state?.fx?.noPickerReason || "",
      ok: "ใช้โฟลเดอร์นี้",
      placeholder: "C:\\Users\\...\\frames\\top",
    });
    if (dir === null) return undefined;
    return said(await api("/api/merge/overlay/folder", { method: "POST", body: { slot, dir: dir.trim() } }));
  }
  // One hidden <input type=file> reused for every slot: the click that opens the
  // picker has to come from a real user gesture, so the input is triggered here
  // rather than recreated per render.
  const input = $("ovFile");
  input.value = "";
  input.dataset.slot = slot;
  input.click();
}

/** The fx dry-run: its status line and the button that plays the result. */
function renderFxTest() {
  const job = (state?.mergeJobs || []).find((j) => j.test);
  const cards = productCards();
  const running = job && (job.status === "queued" || job.status === "running");

  $("fxTest").disabled = Boolean(running) || !cards.length;
  $("fxTest").textContent = running ? "กำลังทดสอบ…" : "🧪 ทดสอบสร้างคลิป";

  const stat = $("fxTestStat");
  stat.classList.remove("bad");
  if (!cards.length) {
    stat.textContent = "ยังไม่มีสินค้าให้ทดสอบ — ไปดึงคลิปรีวิวก่อน";
  } else if (running) {
    stat.textContent = `${job.title || ""} · ${Math.round(job.progress || 0)}%`;
  } else if (job?.status === "done") {
    stat.textContent = job.meta || "เสร็จ";
  } else if (job?.status === "failed") {
    stat.textContent = job.error || "ล้มเหลว";
    stat.classList.add("bad");
  } else {
    // Say WHICH product it will use, so the result is never a surprise.
    stat.textContent = `จะใช้: ${cards[0].title.slice(0, 34)} (${cards[0].clips} คลิป)`;
  }

  $("fxTestOpen").classList.toggle("hidden", !(job?.status === "done" && job.url));
}

function renderMerge() {
  const cards = productCards();
  const picked = view.mergePicked;
  for (const id of [...picked]) if (!cards.some((c) => c.group === id)) picked.delete(id);

  $("mergeListHead").textContent = `สินค้าที่พร้อม merge · ${cards.length} รายการ`
    + (picked.size ? ` · เลือก ${picked.size}` : "");

  if (!cards.length) {
    $("mergePager").classList.add("hidden");
    $("mergeBody").innerHTML = `<div class="empty">ยังไม่มีสินค้าให้ merge<br />ไปหน้า "ดึงคลิปรีวิว" เพื่อส่งสินค้าเข้าคิว</div>`;
  } else {
    const mShown = renderPager("mergePager", cards.length, renderMerge, "mergeBody");
    $("mergeBody").innerHTML = cards.slice(mShown.from, mShown.to).map((c) => productRowHtml(c, picked)).join("");
    for (const row of $("mergeBody").querySelectorAll("[data-group]")) {
      row.querySelector('input[type="checkbox"]').addEventListener("change", (e) => {
        if (e.target.checked) picked.add(row.dataset.group); else picked.delete(row.dataset.group);
        renderMerge();
      });
      const act = row.querySelector("[data-act]");
      if (act) act.addEventListener("click", guard(() => productAction(act.dataset.act, row.dataset.group)));
    }
  }

  const cfg = mergeCfg();
  const chosen = cards.filter((c) => picked.has(c.group));
  const totalClips = chosen.reduce((n, c) => n + c.clips, 0);
  const totalSec = chosen.reduce((n, c) => n + c.seconds, 0);
  // One product = one video, built from whatever clips that product yielded.
  $("mergeSummary").textContent = chosen.length
    ? `เลือก ${chosen.length} สินค้า · ${totalClips} คลิป · ${mmss(totalSec * 1000)} · ได้ ${chosen.length} วิดีโอ`
    : "ยังไม่ได้เลือกสินค้า";
  $("mergeStart").disabled = !cards.length;
  $("mergeStart").textContent = chosen.length ? `เริ่ม${chosen.length})` : `เริ่ม(${cards.length})`;
  $("mergeStart").title = chosen.length
    ? `merge ${chosen.length} สินค้าที่เลือกไว้`
    : "ไม่ได้เลือกอะไร = merge ทุกใบ เรียงจากบนลงล่าง";

  // Same button shape as รันงานอัตโนมัติ and เริ่มอัตโนมัติ elsewhere: one control,
  // named for the state it moves to.
  const autoMerge = Boolean(cfg.autoMerge);
  $("mergeAutoStart").textContent = autoMerge ? "หยุดอัตโนมัติ" : "เริ่มอัตโนมัติ";
  $("mergeAutoStart").classList.toggle("btn-danger", autoMerge);
  $("mergeAutoStart").classList.toggle("btn-primary", !autoMerge);
  $("mergeAutoStart").title = autoMerge
    ? "การ์ดใหม่มาถึงแล้ว merge ทันที — กดเพื่อหยุด"
    : "เปิดแล้วการ์ดที่เข้ามาจะ merge เอง ไม่ต้องมากดเริ่ม";

  // Reflect the saved rules, but never fight a control being used right now.
  const set = (id, value) => { if (document.activeElement !== $(id)) $(id).value = value; };
  if (document.activeElement !== $("mMaxLen")) $("mMaxLen").value = formatDuration(cfg.maxSeconds);
  renderMaxLenHint(cfg, chosen);
  renderMusic(cfg);
  set("mMusic", cfg.music ?? "none");
  set("mExport", cfg.export ?? "1080x1920@30");
  for (const [id, key] of [["mShuffle", "shuffle"], ["mDeleteSource", "deleteSource"]]) {
    if (document.activeElement !== $(id)) $(id).checked = Boolean(cfg[key]);
  }

  renderFxPanel(cfg);

  const preset = EXPORT_PRESETS[cfg.export] || EXPORT_PRESETS["1080x1920@30"];
  const notes = [`ออก ${preset.w}×${preset.h} ${preset.fps}fps · x264 crf 23 · aac 128k`];
  $("mergeNote").textContent = notes.join(" · ");

  renderMergeJobs();
}

function productRowHtml(c, picked) {
  const job = c.job;
  const meta = MERGE_STATUS[job?.status] || null;
  const pct = Math.max(0, Math.min(100, Math.round(job?.progress || 0)));
  const running = job?.status === "running";

  // A finished product still shows how long the OUTPUT is; an unstarted one
  // shows the raw material it would be made from.
  const size = job?.status === "done" && job.seconds
    ? `${c.clips} คลิป → ${mmss(job.seconds * 1000)}`
    : `${c.clips} คลิป · ${mmss(c.seconds * 1000)}`;

  const status = meta
    ? `<span class="cpill ${meta.cls}">${meta.label}${running ? ` ${pct}%` : ""}</span>`
      + (running ? `<i class="bar"><b style="width:${pct}%"></b></i>` : "")
      + (job.status === "done" ? `<i class="bar ok"><b style="width:100%"></b></i>` : "")
    : `<span class="cpill p-wait">ยังไม่ merge</span>`;

  let act = "";
  if (job?.status === "done" && job.url) act = `<button type="button" class="btn btn-sm act" data-act="open">เปิดไฟล์</button>`;
  else if (job?.status === "failed") act = `<button type="button" class="btn btn-sm act" data-act="retry">ลองใหม่</button>`;
  else if (running) act = `<button type="button" class="btn btn-sm act" data-act="cancel">ยกเลิก</button>`;

  const note = job?.error
    ? `<small class="bad">${esc(job.error)}</small>`
    : `<small>${esc(c.shopid)} / ${esc(c.itemid)}</small>`;

  return `<div class="qrow pcrow" data-group="${esc(c.group)}">
    <label class="pick"><input type="checkbox" ${picked.has(c.group) ? "checked" : ""} /></label>
    <span class="shot">${c.thumb ? `<img src="${esc(c.thumb)}" alt="" loading="lazy" />` : ""}</span>
    <span class="who"><strong>${esc(c.title)}</strong>${note}</span>
    <span class="mono">${size}</span>
    <span class="stat">${status}</span>
    <span>${act}</span>
  </div>`;
}

async function productAction(act, group) {
  const card = productCards().find((c) => c.group === group);
  if (!card) return;
  if (act === "open" && card.job?.url) return openVideo(card.job.url, card.title);
  if (act === "cancel" && card.job) {
    await api("/api/merge/cancel", { method: "POST", body: { id: card.job.id } });
    return toast("ยกเลิกแล้ว");
  }
  if (act === "retry") {
    // Clear the failed job first, or the card would keep reporting the old
    // failure beside a job that is now running.
    if (card.job) await api("/api/merge/jobs", { method: "DELETE", body: { ids: [card.job.id] } });
    await api("/api/merge/start", { method: "POST", body: { clipIds: card.clipIds } });
    toast(`เริ่ม merge ใหม่: ${card.title.slice(0, 30)}`);
  }
}

/** This page's log: the merge lines only, in the rail where the job list was. */
function renderMergeJobs() {
  const lines = (state?.log || [])
    .filter((l) => view.logDev || l.level !== "debug")
    .filter((l) => /merge|ffmpeg|เสียงพากย์|แคปชั่น/i.test(l.msg));
  paintLog($("mergeLogBox"), lines.slice(-200));
}

// ───────────────────────────────────────────────────────── setting prompt
function loadDraft(preset) {
  draft = JSON.parse(JSON.stringify(preset));
  draftDirty = false;
  renderPresetEditor();
  refreshPreview();
}

function markDirty() {
  draftDirty = true;
  $("presetSave").textContent = "บันทึก *";
}

function renderPresetList() {
  const list = state?.presets || [];
  $("presetList").innerHTML = list.map((p) => {
    const model = videoModel(p.videoModel);
    return `
      <button type="button" data-preset="${esc(p.id)}" class="${p.id === draft?.id ? "on" : ""}">
        <strong>${esc(p.name)}</strong>
        <small>${p.scenes?.length || 1} ฉาก · ${esc(model?.label || p.videoModel)}</small>
      </button>`;
  }).join("");
  for (const btn of $("presetList").querySelectorAll("button")) {
    btn.addEventListener("click", async () => {
      if (draftDirty && !await askConfirm("ชุดนี้ยังไม่ได้บันทึก", {
        say: "เปลี่ยนไปชุดอื่นแล้วสิ่งที่แก้ไว้จะหาย",
        note: 'กด "ยกเลิก" แล้วกดบันทึกก่อนถ้ายังไม่อยากทิ้ง',
        ok: "ทิ้งแล้วเปลี่ยนชุด",
      })) return;
      const p = (state?.presets || []).find((x) => x.id === btn.dataset.preset);
      if (p) { loadDraft(p); renderPresetList(); api("/api/presets/active", { method: "POST", body: { id: p.id } }).catch(() => {}); }
    });
  }
}

/**
 * Fill a <select> and select `value`. Returns the value actually selected, which
 * differs from `value` when the saved id is no longer on offer — the Flow tier
 * the extension reports decides which video models exist, so a preset saved on
 * an Ultra x20 account can name a model a lesser account doesn't get. Falling
 * back silently would leave the select showing option 0 while the draft still
 * held the unavailable id, and the job would then be submitted with it.
 */
function fillSelect(el, options, value) {
  el.innerHTML = options.map(([id, label]) => `<option value="${esc(id)}">${esc(label)}</option>`).join("");
  el.value = value;
  if (el.value !== String(value) && el.options.length) el.value = el.options[0].value;
  return el.value;
}

function renderPresetEditor() {
  if (!draft || !state) return;
  const cat = state.catalog;

  $("presetTitle").textContent = draft.name;
  $("presetSave").textContent = draftDirty ? "บันทึก *" : "บันทึก";

  // Assign the result back: if a saved id is no longer offered (see fillSelect),
  // the draft has to follow the select, not the other way round.
  draft.videoModel = fillSelect($("videoModel"), cat.videoModels.map((m) => [m.id, `${m.label}${m.credits ? ` · ${m.credits} เครดิต` : " · ฟรี"}`]), draft.videoModel);
  draft.imageModel = fillSelect($("imageModel"), cat.imageModels.map((m) => [m.id, m.label]), draft.imageModel);
  draft.aspect = fillSelect($("aspect"), cat.aspects.map((a) => [a.id, a.label]), draft.aspect);
  draft.textMode = fillSelect($("textMode"), cat.textModes.map((t) => [t.id, t.label]), draft.textMode);
  $("concurrency").value = draft.concurrency;
  $("concurrency").max = cat.maxConcurrency;
  $("sceneCount").value = draft.scenes.length;
  $("sceneCount").max = MAX_SCENES;

  const model = videoModel(draft.videoModel);
  const secs = modelSeconds(draft.videoModel);
  // Clip length is decided by the model, never set by hand — it used to have its
  // own read-only box, which cost a column and told the operator nothing they
  // could act on. It reads better folded into the two fields it actually
  // qualifies: the model that determines it, and the scene count it multiplies.
  const family = model?.family === "i2v"
    ? "I2V — สร้างภาพเฟรมแรกก่อน แล้วต่อเป็นวิดีโอ"
    : "R2V — ส่งรูปอ้างอิงเข้าวิดีโอตรงๆ";
  $("videoModelNote").textContent = `${secs} วินาที/ฉาก · ${model?.note || family}`;
  $("textModeNote").textContent = draft.textMode === "noText"
    ? "ข้ามขั้นสร้างภาพ — ใช้รูปสินค้าต้นฉบับเป็นเฟรมแรก และห้ามข้อความบนจอ"
    : "AI คิดหัวข้อโฆษณาลงบนภาพเฟรมแรก แล้วให้ข้อความคงอยู่ตลอดคลิป";
  const safe = cat.concurrentSafeModels.includes(draft.videoModel);
  $("concurrencyNote").textContent = Number(draft.concurrency) > 1 && !safe
    ? `⚠ โมเดลนี้ใช้พร้อมกันหลายคิวไม่ได้ — เลือกได้เฉพาะ Omni Flash หรือ Veo 3.1 Lite ฟรี`
    : `สูงสุด ${cat.maxConcurrency} งานพร้อมกัน`;
  $("concurrencyNote").style.color = Number(draft.concurrency) > 1 && !safe ? "var(--danger-text)" : "";

  renderDirections();
  $("extraPrompt").value = draft.extraPrompt || "";
  renderScenes();
  renderHead();
}

function renderDirections() {
  const grid = $("directionGrid");
  grid.innerHTML = DIRECTION_FIELDS.map(([field, label]) => {
    const value = draft.direction?.[field] ?? "";
    const custom = isCustomValue(value);
    const options = directionOptions(field);
    return `
      <label class="field" data-field="${field}">
        <small>${esc(label)}</small>
        <select data-role="pick">
          ${options.map(([id, text]) => `<option value="${esc(id)}"${(custom ? "__custom__" : value) === id ? " selected" : ""}>${esc(text)}</option>`).join("")}
        </select>
        <input class="custom ${custom ? "" : "hidden"}" data-role="custom" maxlength="${MAX_CUSTOM_DIRECTION_LEN}"
               placeholder="พิมพ์เอง…" value="${esc(custom ? customValueText(value) : "")}" />
      </label>`;
  }).join("");

  for (const label of grid.querySelectorAll("[data-field]")) {
    const field = label.dataset.field;
    const pick = label.querySelector('[data-role="pick"]');
    const custom = label.querySelector('[data-role="custom"]');
    pick.addEventListener("change", () => {
      if (pick.value === "__custom__") {
        custom.classList.remove("hidden");
        draft.direction[field] = CUSTOM_PREFIX + custom.value.trim();
        custom.focus();
      } else {
        custom.classList.add("hidden");
        draft.direction[field] = pick.value;
      }
      markDirty();
      schedulePreview();
    });
    custom.addEventListener("input", () => {
      draft.direction[field] = CUSTOM_PREFIX + custom.value.trim();
      markDirty();
      schedulePreview();
    });
  }
}

/** Next role for an appended scene: the first canonical one not already in use,
 *  else EXTRA (the design's rule for scenes beyond HOOK/DEMO/PROOF/CTA).
 *  Indexing the role list by position would hand out a duplicate the moment one
 *  of the four had been removed. */
function nextSceneRole() {
  const roles = state?.catalog?.sceneRoles || ["HOOK", "DEMO", "PROOF", "CTA"];
  const used = new Set(draft.scenes.map((s) => s.role));
  return roles.find((r) => !used.has(r)) || "EXTRA";
}

/**
 * Set the scene count from the number box. `draft.scenes.length` IS the count —
 * the server generates one image+video per entry — so this grows or trims the
 * list rather than storing a separate number that could disagree with it.
 *
 * Trimming drops scenes off the END, and confirms first if any of them has text
 * in it: typing guidance into four scenes and then losing three of them to a
 * mistyped digit is not something to do silently.
 */
async function setSceneCount(next) {
  const want = Math.max(1, Math.min(MAX_SCENES, Math.round(Number(next) || 1)));
  const have = draft.scenes.length;
  if (want === have) return false;

  if (want < have) {
    const dropped = draft.scenes.slice(want);
    const withText = dropped.filter((s) => (s.text || "").trim()).length;
    if (withText && !await askConfirm(`ลดเหลือ ${want} ฉาก?`, {
      say: `ฉากท้าย ${dropped.length} ฉากจะถูกตัดทิ้ง`,
      note: `ในนั้นมีข้อความที่พิมพ์ไว้แล้ว ${withText} ฉาก`,
      ok: `ตัด ${dropped.length} ฉาก`,
    })) {
      $("sceneCount").value = have;   // put the box back to what the draft still holds
      return false;
    }
    draft.scenes.length = want;
  } else {
    while (draft.scenes.length < want) draft.scenes.push({ role: nextSceneRole(), text: "" });
  }
  markDirty();
  renderScenes();
  renderHead();
  refreshPreview();
  return true;
}

function renderScenes() {
  const roles = state?.catalog?.sceneRoles || ["HOOK", "DEMO", "PROOF", "CTA"];
  $("sceneCountLabel").textContent = draft.scenes.length;
  $("sceneCount").value = draft.scenes.length;
  // What the count actually costs, which is the number worth showing next to it:
  // every scene is its own clip, and they are concatenated at the end.
  const secs = modelSeconds(draft.videoModel);
  const credits = (videoModel(draft.videoModel)?.credits ?? 0) * draft.scenes.length;
  $("sceneCountNote").textContent = draft.scenes.length === 1
    ? `คลิปเดียว ${secs} วินาที · ข้ามขั้นต่อวิดีโอ${credits ? ` · ${credits} เครดิต` : " · ฟรี"}`
    : `${draft.scenes.length} × ${secs} = ${draft.scenes.length * secs} วินาที${credits ? ` · ${credits} เครดิต` : " · ฟรี"}`;
  $("sceneList").innerHTML = draft.scenes.map((sc, i) => `
    <div class="scene-row" data-scene="${i}">
      <strong>${String(i + 1).padStart(2, "0")} ${esc(sc.role || roles[i] || "EXTRA")}</strong>
      <textarea placeholder="แนวทางเฉพาะฉากนี้ (ไม่บังคับ)">${esc(sc.text || "")}</textarea>
      <button type="button" class="del" title="ลบฉากนี้"${draft.scenes.length === 1 ? " disabled" : ""}>×</button>
    </div>`).join("");

  for (const row of $("sceneList").querySelectorAll(".scene-row")) {
    const i = Number(row.dataset.scene);
    row.querySelector("textarea").addEventListener("input", (e) => {
      draft.scenes[i].text = e.target.value;
      markDirty();
      schedulePreview();
    });
    row.querySelector(".del").addEventListener("click", () => {
      if (draft.scenes.length === 1) return;
      draft.scenes.splice(i, 1);
      markDirty();
      renderScenes();
      renderHead();
      refreshPreview();
    });
  }
  renderPreviewSceneSelect();
}

function renderPreviewSceneSelect() {
  const sel = $("previewScene");
  view.previewScene = Math.min(view.previewScene, draft.scenes.length - 1);
  sel.innerHTML = draft.scenes.map((sc, i) => `<option value="${i}">${String(i + 1).padStart(2, "0")} ${esc(sc.role || "EXTRA")}</option>`).join("");
  sel.value = String(view.previewScene);
}

// The preview is a bridge round trip (it needs a real scanned product), so typing
// must not fire one per keystroke.
let previewTimer = null;
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(refreshPreview, 450);
}

async function refreshPreview() {
  if (view.page !== "prompt" || !draft) return;
  const products = state?.products || [];
  if (!products.length) {
    $("previewImagePrompt").textContent = "ยังไม่มีสินค้าในระบบ — สแกนสินค้าก่อนถึงจะพรีวิว prompt จริงได้";
    $("previewVideoPrompt").textContent = "—";
    $("previewVars").innerHTML = "";
    return;
  }
  if (!products.some((p) => p.id === view.previewProductId)) {
    view.previewProductId = products[Math.floor(Math.random() * products.length)].id;
  }

  // Push the draft first so the preview reflects unsaved edits — that is the whole
  // point of a live preview. The bridge builds it from the stored preset, so an
  // unsaved draft has to reach it somehow; sending it as a transient patch would
  // save it, so instead the preview endpoint gets everything it needs inline.
  try {
    const out = await api("/api/preview", {
      method: "POST",
      body: {
        productId: view.previewProductId,
        presetId: draft.id,
        sceneIndex: view.previewScene,
        draft,
      },
    });
    $("previewImagePrompt").textContent = out.imagePrompt || "โหมด \"ไม่มีข้อความ\" ข้ามขั้นสร้างภาพ — ไม่มี prompt ภาพ";
    $("previewVideoPrompt").textContent = out.videoPrompt || "—";
    const p = out.product || {};
    $("previewVars").innerHTML = [
      ["ชื่อสินค้า", p.name], ["ราคา", p.price], ["ความยาว", `${out.seconds}s`],
      ["บทพูด", out.silent ? "ไม่มี" : "มี"], ["ข้อความบนจอ", out.textMode === "noText" ? "ไม่มี" : "มี"],
    ].filter(([, v]) => v !== undefined && v !== "" && v !== null)
      .map(([k, v]) => `<span class="pill" title="${esc(v)}">${esc(k)}: ${esc(String(v).slice(0, 22))}</span>`).join("");
  } catch (err) {
    $("previewImagePrompt").textContent = err.message;
    $("previewVideoPrompt").textContent = "—";
  }
}

// ───────────────────────────────────────────────────────── video preview
function openVideo(src, title) {
  if (!src) return toast("งานนี้ไม่มีไฟล์วิดีโอให้เล่น", true);
  $("videoTitle").textContent = title || "วิดีโอ";
  $("videoPlayer").src = src;
  $("videoBackdrop").hidden = false;
  $("videoPlayer").play().catch(() => {});
}

function closeVideo() {
  $("videoPlayer").pause();
  $("videoPlayer").removeAttribute("src");
  $("videoPlayer").load();
  $("videoBackdrop").hidden = true;
}

// ───────────────────────────────────────────────────────── wiring
function wire() {
  $("runToggle").addEventListener("click", guard(async () => {
    const running = Boolean(state?.runner?.draining);
    await api(running ? "/api/queue/stop" : "/api/queue/run", { method: "POST" });
  }));
  // Auto play — the queue starts itself whenever a job is submitted, so a batch
  // sent from ค้นหาสินค้า runs without anyone coming back to this page to press
  // start. Server-side (settings.autoRun), not a localStorage flag: jobs arrive by
  // several paths and the rule has to hold for all of them, including after a
  // restart. ref/ProjectSP_AI_Flow keeps the same idea in the browser.
  $("autoRun").addEventListener("click", once("autoRun", async () => {
    const on = !state?.settings?.autoRun;
    await api("/api/settings", { method: "POST", body: { autoRun: on } });
    if (!on) return toast("ปิด Auto play แล้ว");
    // Turning it on sweeps what is already waiting, so the switch means the same
    // thing whether the jobs arrived before or after it — same rule as auto merge.
    const queued = jobCounts().queued;
    if (queued) await api("/api/queue/run", { method: "POST" });
    toast(queued ? `Auto play: เริ่มรัน ${queued} งานที่รออยู่` : "Auto play เปิดแล้ว — งานใหม่จะเริ่มเอง");
  }));

  // Closing marks THIS wall as dismissed, not the feature — a new wall later
  // raises the dialog again, and until then the toolbar button is the way back.
  $("haltClose").addEventListener("click", () => {
    view.haltDismissed = state?.shopeeHalt?.at || 0;
    view.haltShown = false;
    closeHalt();
    toast('ปิดกล่องแล้ว — กด "ดึงข้อมูลต่อ" บนแถบเครื่องมือเมื่อแก้ captcha เสร็จ');
  });
  $("haltOpenTab").addEventListener("click", () => {
    window.open("https://shopee.co.th/", "_blank", "noopener");
  });
  for (const id of ["haltResume", "clipHaltResume2", "deckHaltResume", "productHaltResume"]) {
    $(id).addEventListener("click", guard(async () => {
      const out = await api("/api/shopee/resume", { method: "POST" });
      view.haltShown = false;
      view.haltDismissed = 0;
      closeHalt();
      toast(out.resumed ? "ทำต่อแล้ว" : "ยกเลิกสถานะติด captcha แล้ว");
    }));
  }

  $("settingsBtn").addEventListener("click", () => goto("settings"));

  // ---- ตั้งค่า ----
  $("aiSave").addEventListener("click", guard(async () => {
    // Only fields that were actually edited go up. Sending every field would
    // blank the three keys the operator did not touch, because the UI never had
    // their values to send back.
    const keys = {};
    for (const [id, value] of aiDraft) keys[id] = String(value).trim();
    await api("/api/settings", {
      method: "POST",
      body: {
        ai: {
          provider: $("aiProvider").value,
          captionModel: $("aiCaptionModel").value.trim(),
          ...(Object.keys(keys).length ? { keys } : {}),
        },
      },
    });
    aiDraft.clear();
    for (const el of document.querySelectorAll("[data-status]")) delete el.dataset.sticky;
    // The bridge pushes state BEFORE it answers the POST, so the SSE re-render
    // already ran — while aiDraft still held the value and the fields still read
    // as unsaved. Draw once more now that the draft is actually empty.
    renderSettings();
    toast(`บันทึกแล้ว${Object.keys(keys).length ? ` · อัปเดต key ${Object.keys(keys).length} ตัว` : ""}`);
  }));

  // The two job cards' key boxes. They are not bound to a provider at wire time —
  // the provider is whatever that job is pointed at right now — so everything here
  // reads the box's current data-key instead of a captured constant.
  for (const boxId of ["aiTextKey", "aiVoiceKey"]) {
    $(boxId).addEventListener("input", () => typedKey($(boxId).dataset.key, $(boxId)));
  }
  for (const btn of document.querySelectorAll("[data-eye]")) {
    btn.addEventListener("click", () => {
      const input = $(btn.dataset.eye);
      input.type = input.type === "password" ? "text" : "password";
    });
  }
  $("aiTextTest").addEventListener("click", guard(() => testAiProvider($("aiTextKey").dataset.key)));
  $("aiVoiceTest").addEventListener("click", guard(() => testAiProvider($("aiVoiceKey").dataset.key)));
  $("aiMoreFold").addEventListener("click", () => {
    setFold("aiMoreBox", !$("aiMoreBox").classList.contains("open"));
  });

  $("aiTestAll").addEventListener("click", guard(async () => {
    const present = state?.settings?.ai?.keys || {};
    const todo = AI_PROVIDERS.map(([id]) => id).filter((id) => present[id] || aiDraft.get(id)?.trim());
    if (!todo.length) return toast("ยังไม่ได้ใส่ key เลยสักตัว", true);
    for (const id of todo) await testAiProvider(id);
  }));

  // These two save on the spot rather than waiting for บันทึก, the same as the
  // voice card's selects. They have to: the key box beneath the provider select
  // shows THAT provider's key, and a select whose value only takes effect on save
  // would leave the box below it asking for the wrong vendor's key until then.
  // บันทึก is left meaning one thing — commit the secrets you typed.
  for (const [id, key] of [["aiProvider", "provider"], ["aiCaptionModel", "captionModel"]]) {
    $(id).addEventListener("change", guard(async () => {
      await api("/api/settings", { method: "POST", body: { ai: { [key]: $(id).value.trim() } } });
    }));
  }

  $("sysRecheck").addEventListener("click", guard(async () => {
    const btn = $("sysRecheck");
    btn.disabled = true;
    btn.textContent = "กำลังตรวจ…";
    $("sysFfmpeg").innerHTML = `<div class="hint">กำลังตรวจ…</div>`;
    $("sysFlow").innerHTML = `<div class="hint">กำลังตรวจ…</div>`;
    try {
      // Both checks are read-only and cost nothing, so run them together rather
      // than making the operator click twice to answer "is anything broken?".
      const [ff, flow] = await Promise.all([
        api("/api/ffmpeg-check", { method: "POST" }).catch((e) => ({ ok: false, error: e.message, steps: [] })),
        api("/api/flow-check", { method: "POST" }).catch((e) => ({ ok: false, error: e.message, steps: [] })),
      ]);
      renderCheck("sysFfmpeg", FFMPEG_STEPS, ff);
      renderCheck("sysFlow", FLOW_STEPS, flow);
      const broken = [!ff.ok && "ffmpeg", !flow.ok && "Flow"].filter(Boolean);
      toast(broken.length ? `ยังไม่พร้อม: ${broken.join(" และ ")}` : "พร้อมทั้งสองอย่าง", broken.length > 0);
    } finally {
      btn.disabled = false;
      btn.textContent = "ตรวจใหม่";
    }
  }));

  $("globalSearch").addEventListener("input", (e) => {
    view.queueSearch = e.target.value;
    $("queueSearch").value = e.target.value;
    if (view.page !== "dashboard") goto("dashboard");
    renderQueue();
  });
  $("queueSearch").addEventListener("input", (e) => { view.queueSearch = e.target.value; renderQueue(); });

  $("retryFailed").addEventListener("click", guard(() => api("/api/jobs/retry", { method: "POST", body: {} })));
  $("clearFinished").addEventListener("click", guard(async () => {
    const ids = (state?.jobs || []).filter((j) => j.status !== "running" && j.status !== "queued").map((j) => j.id);
    if (!ids.length) return toast("ไม่มีงานที่จบแล้วให้ล้าง");
    await api("/api/jobs", { method: "DELETE", body: { ids } });
  }));

  // Drops jobs that are still WAITING. A running job is deliberately not included
  // — the runner holds a reference to it and the store refuses to delete it, so
  // offering it here would be a button that silently does nothing for that row.
  // Use หยุดทั้งหมด to stop what is already in flight.
  $("clearQueued").addEventListener("click", guard(async () => {
    const ids = (state?.jobs || []).filter((j) => j.status === "queued").map((j) => j.id);
    if (!ids.length) return toast("ไม่มีงานที่รอคิวอยู่");
    const running = (state?.jobs || []).filter((j) => j.status === "running").length;
    // Confirm on count, not on a generic "are you sure" — 58 queued jobs is a lot
    // of setup to lose to a misclick, and the number is the thing worth reading.
    if (!await askConfirm(`ล้างคิว ${ids.length} งาน?`, {
      say: "งานที่รออยู่จะถูกลบทั้งหมด กู้คืนไม่ได้",
      note: running ? `งานที่กำลังทำอยู่ ${running} งานจะไม่ถูกแตะ` : "",
      ok: "ล้างคิว",
    })) return;
    await api("/api/jobs", { method: "DELETE", body: { ids } });
    toast(`ล้างคิวแล้ว ${ids.length} งาน`);
  }));

  // ---- ค้นหาสินค้า ----
  for (const b of $("intakeMode").querySelectorAll("button")) {
    b.addEventListener("click", () => {
      // The two lists hold different id spaces (search hits vs. scraped products),
      // so a tick carried across modes would act on the wrong thing.
      view.picked.clear();
      setIntakeMode(b.dataset.mode);
    });
  }

  $("intakeGo").addEventListener("click", guard(async () => {
    const btn = $("intakeGo");
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = "กำลังทำงาน…";
    try {
      if (view.intake === "search") {
        const keyword = $("searchKeyword").value.trim();
        if (!keyword) return toast("พิมพ์คำค้นก่อน", true);
        const out = await api("/api/search", {
          method: "POST",
          body: { keyword, limit: Number($("searchLimit").value) },
        });
        view.picked.clear();
        toast(`พบ ${out.items.length} รายการ`);
      } else {
        const text = $("productUrls").value;
        if (!text.trim()) return toast("วางลิงค์สินค้าก่อน", true);
        // Each link is its own round trip to the extension, so a paste of ten
        // thousand is not a big job, it is an afternoon. Say what was dropped
        // rather than silently taking the first slice.
        const lines = text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
        const use = lines.slice(0, MAX_LINKS);
        const dropped = lines.length - use.length;
        if (dropped) toast(`${lines.length} ลิงก์ — เกิน ${MAX_LINKS} ที่รับได้ต่อรอบ จะดึงแค่ ${MAX_LINKS} แรก`, true);
        const out = await api("/api/scan", { method: "POST", body: { text: use.join("\n") } });
        if (out.saved.length) $("productUrls").value = "";
        // Report both halves — a partial success where 3 of 5 links failed must not
        // read as a clean "done".
        const over = dropped ? ` · ตัดทิ้ง ${dropped} ลิงก์ที่เกิน ${MAX_LINKS}` : "";
        toast(out.failed.length
          ? `ดึงได้ ${out.saved.length} · ไม่สำเร็จ ${out.failed.length}: ${out.failed[0].reason}${over}`
          : `ดึงข้อมูลสำเร็จ ${out.saved.length} รายการ${over}`, out.failed.length > 0 || dropped > 0);
      }
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  }));

  // Enter submits the keyword box. The link textarea does NOT — Enter is how you
  // get to the next link.
  $("searchKeyword").addEventListener("keydown", (e) => { if (e.key === "Enter") $("intakeGo").click(); });

  $("productSelectAll").addEventListener("click", () => {
    // Only what's actually on screen — ticking rows the filters hid would queue
    // scrapes the operator can't see and didn't ask for.
    const list = view.intake === "search"
      ? (state?.lastSearch?.items || [])
      : (state?.products || []);
    if (view.picked.size === list.length) view.picked.clear();
    else for (const x of list) view.picked.add(x.id);
    renderProductList();
  });

  // Both modes queue the same way now. A search hit carries everything a job
  // actually needs — the product name for the prompt and the card image as the
  // reference photo — so it goes straight to the queue with no PDP scan in
  // between (the bridge adopts it from the last search; see handleJobSubmit).
  $("productToQueue").addEventListener("click", guard(async () => {
    if (!view.picked.size) return toast("เลือกรายการก่อน", true);
    const out = await api("/api/jobs", { method: "POST", body: { productIds: [...view.picked] } });
    view.picked.clear();
    toast(`ส่งเข้าคิวแล้ว ${out.jobs.length} งาน`);
    goto("dashboard");
  }));

  // Hand-off to the ดึงคลิปรีวิว page: the ticked products go STRAIGHT into the
  // queue, same as autosearch would have put them there. Nothing is pulled here —
  // the queue decides when, at the pace the deck is set to.
  $("productToClips").addEventListener("click", guard(async () => {
    if (!view.picked.size) return toast("เลือกสินค้าก่อน", true);
    const out = await api("/api/clips/queue", { method: "POST", body: { productIds: [...view.picked] } });
    view.picked.clear();
    renderProductList();
    goto("clips");
    toast(out.queued
      ? `เข้าคิวดึงคลิป ${out.queued} สินค้า${out.skipped ? ` (ข้ามที่มีอยู่แล้ว ${out.skipped})` : ""}`
      : "สินค้าที่เลือกอยู่ในคิวอยู่แล้ว", !out.queued);
  }));

  // Deletes only what is ticked. Search hits are not stored anywhere, so this is
  // hidden in search mode (setIntakeMode) rather than pretending to act on them.
  $("productDelete").addEventListener("click", guard(async () => {
    if (!view.picked.size) return;

    // In search mode the rows are not products — they live only inside the search
    // record, so they are removed from THAT rather than from the product store.
    if (view.intake === "search") {
      const ids = [...view.picked];
      const out = await api("/api/search/items", { method: "DELETE", body: { ids } });
      view.picked.clear();
      renderProductList();
      return toast(`เอาออกจากผลค้นหาแล้ว ${out.removed} รายการ`);
    }

    const names = (state?.products || []).filter((p) => view.picked.has(p.id));
    const preview = names.slice(0, 3).map((p) => `• ${p.name.slice(0, 44)}`).join("\n");
    if (!await askConfirm(`ลบสินค้าที่เลือก ${view.picked.size} รายการ?`, {
      say: preview.replace(/^• /gm, "").split("\n")[0].slice(0, 46) + (names.length > 1 ? ` และอีก ${names.length - 1} รายการ` : ""),
      note: "ลบออกจากรายการสินค้าในแอปเท่านั้น ไม่แตะอะไรบน Shopee",
      ok: `ลบ ${view.picked.size} รายการ`,
    })) return;
    // No bulk delete endpoint — one call per id, and the ids are dropped from the
    // selection as they go so a mid-way failure leaves the survivors still ticked.
    const ids = [...view.picked];
    for (const id of ids) {
      await api("/api/products", { method: "DELETE", body: { id } });
      view.picked.delete(id);
    }
    // Repaint after the loop: each delete triggers a state push that re-renders
    // from `view.picked` as it was BEFORE that iteration's delete landed, so the
    // last push leaves the button reading "(1)" with nothing actually selected.
    renderProductList();
    toast(`ลบแล้ว ${ids.length} รายการ`);
  }));

  $("productCommission").addEventListener("click", guard(async () => {
    const ids = [...view.picked];
    if (!ids.length) return toast("เลือกสินค้าก่อน", true);
    // No dialog: this starts work, it does not destroy anything, and a question
    // in front of a button whose only answer is "yes, that is why I pressed it" is
    // just a click to dismiss. What the dialog used to say is said as it starts —
    // the run is minutes long and reports per product, so it can be watched or
    // stopped by closing the tab it opens.
    toast(`ดึงค่าคอม ${ids.length} รายการ · ราว ${Math.ceil(ids.length * 3 / 60)} นาที — ต้องล็อกอิน affiliate.shopee.co.th ไว้`);

    const btn = $("productCommission");
    btn.disabled = true;
    btn.textContent = "กำลังดึง…";
    try {
      const out = await api("/api/products/commission", { method: "POST", body: { productIds: ids } });
      const failed = out.rows.filter((r) => r.error).length;
      // Three different outcomes, none of which should read as the others: found,
      // not carried by the affiliate catalogue, and outright failed.
      toast([
        `ได้ค่าคอม ${out.found}/${out.asked}`,
        out.asked - out.found - failed ? `ไม่มีในแคตตาล็อก affiliate ${out.asked - out.found - failed}` : "",
        failed ? `ล้มเหลว ${failed}` : "",
        out.halted || "",
      ].filter(Boolean).join(" · "), !out.found);
    } finally {
      btn.disabled = false;
      renderPickCounts();
    }
  }));

  $("productClear").addEventListener("click", guard(async () => {
    if (view.intake === "search") {
      const n = (state?.lastSearch?.items || []).length;
      if (!n) return toast("ไม่มีผลค้นหาให้ล้าง");
      if (!await askConfirm(`ล้างผลค้นหา ${n} รายการ?`, {
        say: "ผลค้นหาชุดนี้จะหายไปทั้งหมด",
        note: "ค้นคำเดิมใหม่ได้ตลอด — สินค้าที่ดึงข้อมูลไว้แล้วไม่ถูกแตะ",
        ok: "ล้างผลค้นหา",
      })) return;
      view.picked.clear();
      await api("/api/search/items", { method: "DELETE", body: { all: true } });
      return toast("ล้างผลค้นหาแล้ว");
    }
    if (!(state?.products || []).length) return toast("ไม่มีสินค้าให้ล้าง");
    if (!await askConfirm(`ล้างสินค้าทั้งหมด ${state.products.length} รายการ?`, {
      say: "สินค้าที่ดึงข้อมูลไว้ทั้งหมดจะถูกลบ",
      note: "งานที่ส่งเข้าคิวไปแล้วไม่ถูกแตะ",
      ok: "ล้างทั้งหมด",
    })) return;
    view.picked.clear();
    await api("/api/products", { method: "DELETE", body: { all: true } });
  }));

  $("refImages").addEventListener("change", guard(() => api("/api/settings", {
    method: "POST", body: { refImages: Number($("refImages").value) },
  })));

  // ---- threshold filters ----
  // "input" (not "change") so the count updates as you type — seeing 600 drop to 3
  // while typing is the whole point of the live counter. The write is debounced so
  // typing "200" is one settings POST, not three.
  let filterWrite = null;
  // Patches ACCUMULATE while the debounce is open. Sending only the newest one —
  // which is what `clearTimeout` plus a captured `patch` does — silently drops
  // every earlier field: type a commission, then a sold count, then tick a box,
  // and only the box survives the round trip, while the next state push wipes the
  // optimistic values back out of the inputs.
  let pendingFilters = {};
  let inFlight = 0;
  const pushFilters = (patch) => {
    // `view.filters` is the local source of truth until the last write settles —
    // see currentFilters(). Rendering straight off `state` here would be undone
    // by the next state push carrying the previous server value.
    view.filters = { ...currentFilters(), ...patch };
    Object.assign(pendingFilters, patch);
    renderFilterPanel();
    renderProductList();
    clearTimeout(filterWrite);
    filterWrite = setTimeout(() => {
      const body = pendingFilters;
      pendingFilters = {};
      inFlight += 1;
      api("/api/settings", { method: "POST", body: { filters: body } })
        .catch((e) => toast(e.message, true))
        .finally(() => {
          inFlight -= 1;
          // Hand control back to the server only once nothing is outstanding,
          // so a rapid sequence never reverts halfway through.
          if (inFlight === 0 && !Object.keys(pendingFilters).length) view.filters = null;
        });
    }, 400);
  };
  for (const [key, id] of THRESHOLDS) {
    $(id).addEventListener("input", () => pushFilters({ [key]: Math.max(0, Number($(id).value) || 0) }));
  }
  for (const [key, id] of FLAGS) {
    $(id).addEventListener("change", () => pushFilters({ [key]: $(id).checked }));
  }
  $("filtersReset").addEventListener("click", () => pushFilters({
    minCommission: 0, minMonthlySold: 0, maxPrice: 0, minRating: 0,
    onlyExtraComm: false, onlyMall: false,
  }));

  // ---- merge clip ----
  // Same local-first pattern as the search filters: a debounced write would
  // otherwise be undone by the state push answering the PREVIOUS change.
  for (const [id, key, cast] of [
    ["mMusic", "music", String], ["mExport", "export", String],
  ]) {
    $(id).addEventListener("change", () => pushMerge({ [key]: cast($(id).value) }));
  }

  // Typing redraws the hint live; only a committed value is written, so a
  // half-typed "1:" never becomes a one-minute cap.
  $("mMaxLen").addEventListener("input", () => renderMaxLenHint(mergeCfg(), productCards().filter((c) => view.mergePicked.has(c.group))));
  $("mMaxLen").addEventListener("change", () => {
    const secs = parseDuration($("mMaxLen").value);
    if (secs === null) return toast("ความยาวสูงสุดต้องเป็น 45 หรือ 1:30", true);
    $("mMaxLen").value = formatDuration(secs);
    pushMerge({ maxSeconds: secs });
  });
  for (const [id, key] of [
    ["mShuffle", "shuffle"], ["mDeleteSource", "deleteSource"],
    ["mFancyFx", "fancyFx"], ["mVoiceover", "voiceover"],
  ]) {
    $(id).addEventListener("change", () => pushMerge({ [key]: $(id).checked }));
  }

  // Bulk fx toggles. "เปิดหมด" skips the ones that cannot run here rather than
  // switching on an effect that will be silently dropped at render time.
  const setAllFx = (value) => {
    const meta = state?.fx;
    if (!meta?.keys) return;
    const blocked = new Set(meta.canRenderText ? [] : meta.needsText);
    const fx = {};
    for (const k of meta.keys) fx[k] = value && !blocked.has(k);
    pushMerge({ fx });
  };
  $("fxAll").addEventListener("click", () => setAllFx(true));
  $("fxNone").addEventListener("click", () => setAllFx(false));
  // The fx dry run. Uses the SELECTED product if there is one, otherwise the
  // first card — so "test this one" works without adding another control.
  $("fxTest").addEventListener("click", guard(async () => {
    const cards = productCards();
    if (!cards.length) return toast("ยังไม่มีสินค้าให้ทดสอบ", true);
    const chosen = cards.find((c) => view.mergePicked.has(c.group)) || cards[0];
    await api("/api/merge/test", { method: "POST", body: { group: chosen.group } });
    toast(`ทดสอบ fx กับ "${chosen.title.slice(0, 26)}" — รอสักครู่`);
  }));

  $("ovMode").addEventListener("change", () => pushMerge({ overlay: { mode: $("ovMode").value } }));

  $("ovFile").addEventListener("change", guard(async () => {
    const input = $("ovFile");
    const file = input.files?.[0];
    const slot = input.dataset.slot;
    if (!file || !slot) return;
    // 16MB is the route's cap; a banner PNG is normally well under 2MB, so
    // anything near it is a full-resolution export that was never meant for this.
    if (file.size > 12 * 1024 * 1024) return toast("ไฟล์ใหญ่เกิน 12MB — ย่อก่อน", true);
    const dataUrl = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result));
      fr.onerror = () => reject(new Error("อ่านไฟล์ไม่ได้"));
      fr.readAsDataURL(file);
    });
    await api("/api/merge/overlay", { method: "POST", body: { slot, dataUrl } });
    toast(`ตั้งกรอบ ${ovLabel(slot)} = ${file.name}`);
  }));

  $("fxTestOpen").addEventListener("click", () => {
    const job = (state?.mergeJobs || []).find((j) => j.test);
    if (!job?.url) return toast("ยังไม่มีไฟล์ทดสอบ", true);
    openVideo(job.url, job.title || "คลิปทดสอบ");
  });

  $("fxDeckToggle").addEventListener("click", () => {
    view.fxCollapsed = !view.fxCollapsed;
    renderMerge();
  });

  // ---- TTS ----
  for (const [id, key] of [["ttsProvider", "ttsProvider"], ["ttsVoice", "ttsVoice"], ["ttsModel", "ttsModel"]]) {
    $(id).addEventListener("change", guard(async () => {
      // Switching provider invalidates the voice, so it is cleared and the
      // renderer picks that provider's first one instead of sending a name the
      // new provider has never heard of.
      const patch = { [key]: $(id).value.trim() };
      if (key === "ttsProvider") patch.ttsVoice = "";
      await api("/api/settings", { method: "POST", body: { ai: patch } });
    }));
  }

  $("ttsPreview").addEventListener("click", guard(async () => {
    const btn = $("ttsPreview");
    btn.disabled = true;
    btn.textContent = "กำลังสร้าง…";
    try {
      const out = await api("/api/tts/preview", { method: "POST" });
      $("ttsAudio").src = out.url;
      $("ttsAudio").classList.remove("hidden");
      $("ttsAudio").play().catch(() => { /* autoplay blocked — the controls still work */ });
      toast(`${out.provider} · ${out.voice} · ${Math.round(out.bytes / 1024)} KB`);
    } finally {
      btn.disabled = false;
      btn.textContent = "ฟังตัวอย่าง";
    }
  }));

  $("mergeSelectAll").addEventListener("click", () => {
    const cards = productCards();
    if (view.mergePicked.size === cards.length) view.mergePicked.clear();
    else for (const c of cards) view.mergePicked.add(c.group);
    renderMerge();
  });

  $("mergeAutoStart").addEventListener("click", once("mergeAutoStart", async () => {
    const on = !mergeCfg().autoMerge;
    await api("/api/settings", { method: "POST", body: { merge: { autoMerge: on } } });
    if (!on) return toast("ปิด merge อัตโนมัติแล้ว");
    // Turning it on sweeps what is already sitting there, so the switch means the
    // same thing whether the cards arrived before or after it.
    const out = await api("/api/merge/auto", { method: "POST" });
    toast(out.queued ? `merge อัตโนมัติ: เริ่มแล้ว ${out.queued} งาน` : "merge อัตโนมัติเปิดแล้ว — การ์ดใหม่จะเริ่มเอง");
  }));

  $("mergeLogClear").addEventListener("click", guard(async () => {
    await api("/api/log", { method: "DELETE" });
    toast("ล้าง log แล้ว");
  }));
  $("mergeLogExpand").addEventListener("click", () => openLogPopup());
  // ---- ดึงคลิปรีวิว ----
  // Deck edits are held locally and written debounced: every keystroke in the
  // keyword box is not a POST, and a state push that lands mid-edit must not
  // overwrite what is being typed (view.clipDraft is the local truth until the
  // write settles).
  let clipWriteTimer = null;
  let clipPending = {};
  const pushClipCfg = (patch) => {
    view.clipDraft = { ...(view.clipDraft || state?.settings?.remix || {}), ...patch };
    // Accumulate: clearTimeout on its own would drop every patch but the last.
    clipPending = { ...clipPending, ...patch };
    clearTimeout(clipWriteTimer);
    clipWriteTimer = setTimeout(async () => {
      const body = clipPending;
      clipPending = {};
      try {
        await api("/api/settings", { method: "POST", body: { remix: body } });
      } catch (err) {
        toast(err.message, true);
      } finally {
        if (!Object.keys(clipPending).length) view.clipDraft = null;
      }
    }, 400);
    renderClips();
  };

  $("clipKeywords").addEventListener("input", () => pushClipCfg({ keywords: $("clipKeywords").value }));
  for (const [id, key, kind] of CLIP_FIELDS) {
    $(id).addEventListener("change", () => {
      const el = $(id);
      if (kind === "bool") return pushClipCfg({ [key]: el.checked });
      let n = Number(el.value) || 0;
      if (key === "videoCount") n = Math.max(1, Math.min(20, n));
      // A max below the min would make the random gap negative; clamp rather
      // than letting the runner silently treat it as zero.
      if (key === "delayMax") n = Math.max(n, Number($("fDelayMin").value) || 0);
      if (key === "delayMin") n = Math.max(0, Math.min(n, Number($("fDelayMax").value) || n));
      el.value = n;
      pushClipCfg({ [key]: n });
    });
  }

  $("clipDeckToggle").addEventListener("click", () => {
    view.clipDeckCollapsed = !view.clipDeckCollapsed;
    renderClips();
  });

  $("clipAiSwitch").addEventListener("click", () => {
    if (state?.aiSearch?.running) return toast("หยุดโหมด AI ก่อนถึงจะปิดได้", true);
    pushClipCfg({ aiKeywords: !clipCfg().aiKeywords });
  });

  $("clipAiOnce").addEventListener("click", guard(async () => {
    const btn = $("clipAiOnce");
    btn.disabled = true;
    btn.textContent = "กำลังคิด…";
    try {
      const out = await api("/api/clips/ai-keywords", { method: "POST", body: { theme: $("clipKeywords").value } });
      toast(`AI คิดให้ ${out.keywords.length} คำ (${out.provider})`);
    } finally {
      btn.disabled = false;
      btn.textContent = "คิดเพิ่ม 20 คำ";
    }
  }));

  $("clipAiClear").addEventListener("click", guard(async () => {
    const n = state?.aiKeywordCount || 0;
    if (!n) return;
    if (!await askConfirm(`ล้างคำค้นที่ AI คิดไว้ ${n} คำ?`, {
      say: "ทะเบียนคำที่เคยใช้จะถูกล้าง",
      note: "รอบต่อไป AI จะคิดคำเดิมซ้ำได้อีก เพราะไม่มีรายการห้ามซ้ำแล้ว",
      ok: "ล้างคำที่คิดไว้",
    })) return;
    await api("/api/clips/ai-keywords", { method: "DELETE" });
    toast("ล้างแล้ว");
  }));

  $("clipAutosearch").addEventListener("click", guard(async () => {
    // AI mode is a long-running loop, not one request: start it and let the state
    // pushes narrate. The same button stops it, because two buttons where only
    // one is ever usable is just a disabled button taking up space.
    if (clipCfg().aiKeywords) {
      if (state?.aiSearch?.running) {
        await api("/api/clips/ai-search/stop", { method: "POST" });
        return toast("กำลังหยุด — จะจบหลังคำค้นที่ค้างอยู่");
      }
      await api("/api/clips/ai-search", { method: "POST", body: { theme: $("clipKeywords").value } });
      view.clipDeckCollapsed = false;   // this is the one time the deck is worth watching
      return toast("เริ่มโหมด AI คิดคำค้นแล้ว");
    }

    // The manual run is one long request, but it is stoppable now — the flag a
    // second request sets is checked between keywords.
    if (state?.manualSearch?.running) {
      await api("/api/clips/autosearch/stop", { method: "POST" });
      return toast("กำลังหยุด — จะจบหลังคำค้นที่ค้างอยู่");
    }

    const keywords = $("clipKeywords").value;
    if (!keywords.trim()) return toast("ใส่คำค้นอย่างน้อย 1 บรรทัด", true);
    $("clipSearchStat").textContent = "กำลังค้นหา…";
    try {
      const out = await api("/api/clips/autosearch", { method: "POST", body: { keywords } });
      // Per-keyword numbers, not just a total: "3 keywords found nothing" and
      // "1 keyword found 30" are the same total and completely different problems.
      const dead = out.perKeyword.filter((r) => !r.queued);
      $("clipSearchStat").textContent =
        `${out.keywords} คำค้น · สแกน ${out.scanned} · เข้าคิว ${out.queued}${dead.length ? ` · ไม่ได้เลย ${dead.length} คำ` : ""}`;
      // Once there's a queue, the deck is just taking up rows.
      if (out.queued) view.clipDeckCollapsed = true;
      toast(out.queued
        ? `เข้าคิว ${out.queued} สินค้า จาก ${out.keywords} คำค้น`
        : "ไม่มีสินค้าผ่านเกณฑ์เลย — ลองผ่อนเงื่อนไขลง", !out.queued);
      renderClips();
    } finally {
      renderClips();   // the label follows state, not this handler
    }
  }));

  $("clipAutoStart").addEventListener("click", once("clipAutoStart", async () => {
    const on = !clipCfg().autoStart;
    await api("/api/settings", { method: "POST", body: { remix: { autoStart: on } } });
    if (!on) {
      // "หยุด" has to stop what is happening, not just stop the NEXT thing from
      // happening — a red stop button that leaves the queue pulling is a lie.
      if (state?.clips?.draining) {
        await api("/api/clips/stop", { method: "POST" });
        return toast("หยุดแล้ว — จะจบหลังสินค้าที่กำลังดึงอยู่");
      }
      return toast("ปิดเริ่มอัตโนมัติแล้ว");
    }
    // Turning it on sweeps what is already waiting, so the switch means the same
    // thing whether the cards arrived before or after it — same rule as auto
    // merge and รันงานอัตโนมัติ.
    const waiting = state?.clips?.queued || 0;
    if (waiting) await api("/api/clips/start", { method: "POST" });
    toast(waiting ? `เริ่มอัตโนมัติ: เริ่มดึง ${waiting} สินค้าที่รออยู่` : "เริ่มอัตโนมัติเปิดแล้ว — การ์ดใหม่จะเริ่มเอง");
  }));

  $("clipRun").addEventListener("click", guard(async () => {
    const running = state?.clips?.draining;
    await api(running ? "/api/clips/stop" : "/api/clips/start", { method: "POST" });
    toast(running ? "กำลังหยุดคิว…" : "เริ่มดึงคลิปแล้ว");
  }));

  $("clipRetry").addEventListener("click", guard(async () => {
    const out = await api("/api/clips/retry", { method: "POST", body: {} });
    toast(out.retried ? `ใส่กลับเข้าคิว ${out.retried} สินค้า` : "ไม่มีงานที่ต้องลองใหม่", !out.retried);
  }));

  $("clipQueueClear").addEventListener("click", guard(async () => {
    const n = (state?.clipJobs || []).length;
    if (!n) return;
    if (!await askConfirm(`ล้างคิวดึงคลิป ${n} สินค้า?`, {
      say: "การ์ดสินค้าที่รออยู่จะถูกลบทั้งหมด",
      note: "สินค้าที่กำลังดึงอยู่จะไม่ถูกลบ · คลิปที่ดึงเสร็จแล้วยังอยู่",
      ok: "ล้างคิว",
    })) return;
    await api("/api/clips/jobs", { method: "DELETE", body: {} });
    view.clipSelected = "";
    toast("ล้างคิวแล้ว");
  }));

  $("clipSeenClear").addEventListener("click", guard(async () => {
    const n = state?.clips?.seen || 0;
    if (!n) return toast("ยังไม่มีสินค้าที่เคยดึง");
    if (!await askConfirm(`ล้างรายการที่เคยดึง ${n} รายการ?`, {
      say: 'ทะเบียนกันดึงซ้ำจะถูกล้าง',
      note: "คำค้นชุดเดิมจะกลับมาได้สินค้าเดิมอีก",
      ok: "ล้างรายการ",
    })) return;
    await api("/api/clips/seen", { method: "DELETE", body: {} });
    toast("ล้างแล้ว");
  }));

  $("clipHaltResume").addEventListener("click", guard(async () => {
    await api("/api/clips/resume", { method: "POST" });
    toast("ทำต่อแล้ว");
  }));
  $("clipHaltOpen").addEventListener("click", () => {
    window.open("https://shopee.co.th/", "_blank", "noopener");
    toast("ยืนยันตัวตนในแท็บที่เปิด แล้วกลับมากด \"ยืนยันแล้ว ทำต่อ\"");
  });

  $("clipRecaption").addEventListener("click", guard(async () => {
    const btn = $("clipRecaption");
    const id = view.clipSelected || (state?.clipJobs || []).filter((j) => j.status === "done").pop()?.id;
    if (!id) return toast("เลือกสินค้าก่อน", true);
    btn.disabled = true;
    btn.textContent = "กำลังเขียน…";
    try {
      const out = await api("/api/clips/recaption", { method: "POST", body: { id } });
      toast(out.job?.caption ? "เขียนแคปชั่นใหม่แล้ว" : "เขียนไม่สำเร็จ", !out.job?.caption);
    } finally {
      btn.disabled = false;
      btn.textContent = "เขียนแคปชั่นใหม่";
    }
  }));

  $("clipCopy").addEventListener("click", guard(async () => {
    const job = (state?.clipJobs || []).find((j) => j.id === view.clipSelected);
    if (!job) return toast("เลือกสินค้าก่อน", true);
    await navigator.clipboard.writeText(JSON.stringify(clipLogEntry(job), null, 2));
    toast("คัดลอก log js แล้ว");
  }));


  $("clipPreset").addEventListener("change", guard(async () => {
    const preset = (state?.clipPresets || []).find((p) => p.id === $("clipPreset").value);
    renderClipPresets();
    if (!preset) return;
    await api("/api/settings", { method: "POST", body: { remix: preset.config } });
    view.clipDraft = null;
    toast(`ใช้ชุด "${preset.name}" แล้ว`);
  }));

  $("clipPresetSave").addEventListener("click", guard(async () => {
    const name = await askText("ตั้งชื่อชุดเงื่อนไขนี้", $("clipPreset").selectedOptions[0]?.textContent || "",
      { hint: "ชื่อเดิมจะถูกทับถ้าตั้งชื่อซ้ำ", ok: "บันทึกชุด", placeholder: "เช่น ตุ๊กตาราคาถูก" });
    if (!name?.trim()) return;
    const cfg = clipCfg();
    const config = { keywords: $("clipKeywords").value };
    for (const [, key] of CLIP_FIELDS) config[key] = cfg[key];
    const saved = await api("/api/clips/presets", { method: "POST", body: { name: name.trim(), config } });
    $("clipPreset").value = saved.id;
    renderClipPresets();
    toast(`บันทึกชุด "${saved.name}" แล้ว`);
  }));

  $("clipPresetDelete").addEventListener("click", guard(async () => {
    const id = $("clipPreset").value;
    const preset = (state?.clipPresets || []).find((p) => p.id === id);
    if (!preset) return;
    if (!await askConfirm(`ลบชุด "${preset.name}"?`, {
      say: "ชุดเงื่อนไขนี้จะถูกลบถาวร",
      note: "ค่าที่ตั้งอยู่ในแผงตอนนี้ไม่ถูกแตะ",
      ok: "ลบชุด",
    })) return;
    await api("/api/clips/presets", { method: "DELETE", body: { id } });
    $("clipPreset").value = "";
    toast("ลบชุดแล้ว");
  }));

  $("mergeStart").addEventListener("click", guard(async () => {
    // Nothing ticked means everything, in the order the list shows — which is
    // already merge order (productCards sorts oldest first).
    const all = productCards();
    const chosen = view.mergePicked.size ? all.filter((c) => view.mergePicked.has(c.group)) : all;
    const clipIds = chosen.flatMap((c) => c.clipIds);
    if (!clipIds.length) return toast("ยังไม่มีสินค้าให้ merge", true);
    // Check ffmpeg BEFORE queueing: a merge that dies on a missing codec has
    // already spent minutes normalising clips, and the error reads like a bug in
    // the filter graph rather than a build without libx264.
    const probe = await api("/api/ffmpeg-check", { method: "POST" });
    if (!probe.ok) {
      showFfmpegCheck(probe);
      return toast(`ffmpeg ยังใช้ไม่ได้ — ${probe.steps.find((s) => !s.ok)?.error || probe.error || "ดูผลตรวจด้านขวา"}`, true);
    }
    const out = await api("/api/merge/start", { method: "POST", body: { clipIds } });
    view.mergePicked.clear();
    toast(`เริ่ม merge แล้ว ${out.jobs?.length || 0} งาน จาก ${chosen.length} สินค้า`);
  }));

  // ---- log ----
  const clearLog = guard(async () => {
    if (!(state?.log || []).length) return toast("ยังไม่มี log ให้ล้าง");
    if (!await askConfirm(`ล้าง log ทั้งหมด ${state.log.length} บรรทัด?`, {
      say: "ประวัติการทำงานที่บันทึกไว้จะหายทั้งหมด",
      note: "งานที่กำลังทำอยู่ไม่ถูกแตะ — log ใหม่จะเริ่มนับต่อจากนี้",
      ok: "ล้าง log",
    })) return;
    await api("/api/log", { method: "DELETE" });
    toast("ล้าง log แล้ว");
  });
  for (const id of ["logModeBtn", "logModeBtnBig"]) {
    $(id).addEventListener("click", () => setLogMode(!view.logDev));
  }
  for (const id of ["logClear", "logClearBig"]) $(id).addEventListener("click", clearLog);

  $("logExpand").addEventListener("click", openLogPopup);
  $("logClose").addEventListener("click", closeLogPopup);
  $("logBackdrop").addEventListener("click", (e) => { if (e.target === $("logBackdrop")) closeLogPopup(); });
  $("logFilter").addEventListener("input", (e) => { view.logFilter = e.target.value; renderLog(); });
  $("logFollow").addEventListener("change", () => {
    if ($("logFollow").checked) $("logBoxBig").scrollTop = $("logBoxBig").scrollHeight;
  });
  $("logCopy").addEventListener("click", guard(async () => {
    const text = visibleLogLines().map((l) => `${clock(l.ts)} ${logTag(l)} ${l.msg}`).join("\n");
    if (!text) return toast("ไม่มีบรรทัดให้คัดลอก");
    await navigator.clipboard.writeText(text);
    toast(`คัดลอกแล้ว ${visibleLogLines().length} บรรทัด`);
  }));

  // ---- preset editor ----
  $("presetNew").addEventListener("click", guard(async () => {
    const name = await askText("ชื่อชุด prompt ใหม่", "ชุดใหม่", { ok: "สร้าง" });
    if (name === null) return;
    const created = await api("/api/presets", { method: "POST", body: { name } });
    loadDraft(created);
  }));
  $("presetRename").addEventListener("click", guard(async () => {
    const name = await askText("เปลี่ยนชื่อชุดนี้เป็น", draft?.name || "", { ok: "เปลี่ยนชื่อ" });
    if (name === null || !name.trim()) return;
    draft.name = name.trim().slice(0, 60);
    markDirty();
    renderPresetEditor();
  }));
  $("presetDelete").addEventListener("click", guard(async () => {
    if (!await askConfirm(`ลบชุด "${draft.name}"?`, {
      say: "ชุด prompt นี้และทุกฉากในนั้นจะถูกลบถาวร",
      note: "งานที่เคยส่งเข้าคิวด้วยชุดนี้ไม่ถูกแตะ — มันคัดลอกค่าไปตอนส่งแล้ว",
      ok: "ลบชุด",
    })) return;
    await api("/api/presets", { method: "DELETE", body: { id: draft.id } });
  }));
  $("presetSave").addEventListener("click", guard(async () => {
    const saved = await api("/api/presets", { method: "PATCH", body: draft });
    draftDirty = false;
    loadDraft(saved);
    toast("บันทึกชุด prompt แล้ว");
  }));

  for (const [id, key, cast] of [
    ["videoModel", "videoModel", String], ["imageModel", "imageModel", String],
    ["aspect", "aspect", String], ["textMode", "textMode", String],
    ["concurrency", "concurrency", Number],
  ]) {
    $(id).addEventListener("change", () => {
      draft[key] = cast($(id).value);
      markDirty();
      renderPresetEditor();
      schedulePreview();
    });
  }
  // The number box and the "+ เพิ่มฉาก" button drive the SAME list — the count is
  // `draft.scenes.length`, not a separate field, so the two can never disagree.
  // "change" rather than "input": on "input" a two-digit entry would fire once at
  // the first digit ("1" of "12") and trim the list before the second arrives.
  $("sceneCount").addEventListener("change", guard((e) => setSceneCount(e.target.value)));
  $("extraPrompt").addEventListener("input", (e) => {
    draft.extraPrompt = e.target.value;
    markDirty();
    schedulePreview();
  });
  $("addScene").addEventListener("click", guard(async () => {
    if (!await setSceneCount(draft.scenes.length + 1)) toast(`เพิ่มได้สูงสุด ${MAX_SCENES} ฉาก`);
  }));
  $("previewScene").addEventListener("change", (e) => { view.previewScene = Number(e.target.value); refreshPreview(); });
  $("previewReroll").addEventListener("click", () => { view.previewProductId = ""; refreshPreview(); });

  /** Shared driver for a check button: disable, run, render, report. */
  function wireCheck({ button, label, endpoint, resultBox, stepsBox, steps, okMsg, onResult }) {
    $(button).addEventListener("click", guard(async () => {
      const btn = $(button);
      btn.disabled = true;
      btn.textContent = "กำลังตรวจ…";
      $(resultBox).classList.remove("hidden");
      setFold(resultBox, true);   // no point folding away a check you just asked for
      $(stepsBox).innerHTML = `<div class="hint">กำลังตรวจ…</div>`;
      try {
        const out = await api(endpoint, { method: "POST" });
        if (onResult) onResult(out); else renderCheck(stepsBox, steps, out);
        const failed = (out.steps || []).find((s) => !s.ok);
        toast(out.ok ? okMsg : `ตกที่ขั้น "${failed?.detail || out.error || "?"}"`, !out.ok);
      } finally {
        btn.disabled = false;
        btn.textContent = label;
      }
    }));
  }

  wireCheck({
    button: "flowCheck", label: "ตรวจ Flow", endpoint: "/api/flow-check",
    resultBox: "flowCheckResult", stepsBox: "flowCheckSteps",
    steps: FLOW_STEPS, okMsg: "Flow พร้อมใช้งาน — ผ่านทุกขั้น",
  });
  wireCheck({
    button: "ffmpegCheck", label: "ตรวจ ffmpeg", endpoint: "/api/ffmpeg-check",
    resultBox: "ffmpegCheckResult", stepsBox: "ffmpegCheckSteps",
    steps: FFMPEG_STEPS, okMsg: "ffmpeg พร้อมใช้งาน — ผ่านทุกขั้น",
    onResult: showFfmpegCheck,
  });

  $("ffmpegFold").addEventListener("click", () => {
    setFold("ffmpegCheckResult", !$("ffmpegCheckResult").classList.contains("open"));
  });

  $("testImage").addEventListener("click", guard(async () => {
    const btn = $("testImage");
    btn.disabled = true;
    btn.textContent = "กำลังสร้าง…";
    try {
      const out = await api("/api/test-image", {
        method: "POST",
        body: { productId: view.previewProductId, presetId: draft.id },
      });
      $("testImageShot").src = out.url;
      $("testImageResult").classList.remove("hidden");
      toast("สร้างรูปทดสอบสำเร็จ");
    } finally {
      btn.disabled = false;
      btn.textContent = "🧪 ทดสอบสร้างรูป";
    }
  }));

  $("videoClose").addEventListener("click", closeVideo);
  $("videoBackdrop").addEventListener("click", (e) => { if (e.target === $("videoBackdrop")) closeVideo(); });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    closeVideo();
    closeLogPopup();
  });

  window.addEventListener("beforeunload", (e) => {
    if (!draftDirty) return;
    e.preventDefault();
    e.returnValue = "";
  });
}

// ───────────────────────────────────────────────────────── state stream
function applyState(next) {
  state = next;
  // Only (re)load the editor draft when there is none, or when the preset the
  // draft points at is gone — never while the operator has unsaved edits open.
  const presets = state.presets || [];
  if (!draft || (!presets.some((p) => p.id === draft.id) && !draftDirty)) {
    const active = presets.find((p) => p.id === state.activePresetId) || presets[0];
    if (active) loadDraft(active);
  }
  renderShell();
  renderNav();
  renderHead();
  renderQueue();
  renderRecent();
  renderLog();
  renderProductList();
  renderFilterPanel();
  renderClips();
  renderMerge();
  renderSettings();
  // Same rule as the sliders: a state push must not overwrite a box being typed in.
  if (document.activeElement !== $("refImages")) $("refImages").value = state.settings?.refImages ?? 3;
  renderPresetList();
  if (!draftDirty && draft) {
    // Keep the model dropdowns honest when the extension reports a new Flow tier.
    renderPresetEditor();
  }
}

function connect() {
  const es = new EventSource("/api/events");
  es.addEventListener("state", (e) => {
    try { applyState(JSON.parse(e.data)); }
    catch (err) { console.error("bad state payload", err); }
  });
  es.addEventListener("error", () => {
    // EventSource reconnects on its own; surface it so a dead bridge is visible.
    $("engineDot").className = "dot bad";
    $("engineLabel").textContent = "bridge ไม่ตอบ";
  });
}

// Running ETAs tick between state pushes — the bridge only pushes on real events,
// so without this a running job's timer would look frozen.
setInterval(() => { if (view.page === "dashboard" && state?.runner?.draining) renderQueue(); }, 1000);

wire();
goto("dashboard");
connect();
