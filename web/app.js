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
};

const PAGES = [
  { key: "dashboard", label: "Dashboard", icon: "dash", title: "Dashboard", sub: "ภาพรวมสถานะการเจนภาพและวิดีโอทั้งระบบ" },
  { key: "product", label: "ค้นหาสินค้า", icon: "search", title: "ค้นหาสินค้า", sub: "ค้นหาหรือวางลิงค์สินค้า แล้วส่งเข้าคิวเจนได้เลย" },
  { key: "prompt", label: "Setting Prompt", icon: "prompt", title: "Setting Prompt", sub: "ตั้งค่าชุด prompt สำหรับสร้างบทและภาพต่อฉาก" },
  { key: "merge", label: "Merge Clip", icon: "merge", title: "Merge Clip อัตโนมัติ", sub: "รวมคลิปที่เจนเสร็จเป็นวิดีโอพร้อมโพสต์" },
  { key: "post", label: "Post Video", icon: "post", title: "Post Video", sub: "จัดการงานโพสต์อัตโนมัติไปยังเครื่อง ADB ที่เชื่อมต่อ" },
  { key: "manage", label: "Manage VDO", icon: "manage", title: "Manage VDO", sub: "กำหนดจำนวนวิดีโอที่จะโยนเข้าแต่ละเครื่อง" },
  { key: "adb", label: "จัดการ ADB", icon: "adb", title: "จัดการ ADB", sub: "ตั้งชื่อเครื่อง จัดอันดับ และตรวจสอบสถานะการเชื่อมต่อ" },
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

// ───────────────────────────────────────────────────────── local view state
const view = {
  page: "dashboard",
  queueFilter: "all",
  queueSearch: "",
  logDev: false,
  logFilter: "",
  previewProductId: "",
  previewScene: 0,
  intake: "link",        // ค้นหาสินค้า page: "link" (paste) | "search" (keyword)
  multiLink: false,      // link mode: single input vs. multi-line textarea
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
  const badges = { dashboard: counts.queued + counts.running ? String(counts.queued + counts.running) : "" };
  $("nav").innerHTML = PAGES.map((p) => `
    <button type="button" data-page="${p.key}" class="${p.key === view.page ? "on" : ""}">
      <b>${ICONS[p.icon]}</b>
      <span>${esc(p.label)}</span>
      <i>${esc(badges[p.key] || "")}</i>
    </button>`).join("");
  for (const btn of $("nav").querySelectorAll("button")) {
    btn.addEventListener("click", () => goto(btn.dataset.page));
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
    product: view.intake === "search"
      ? [
        { label: "ผลค้นหา", value: (state?.lastSearch?.items || []).length, color: "var(--accent)" },
        { label: "สินค้าในระบบ", value: (state?.products || []).length, color: "var(--text)" },
      ]
      : [
        { label: "สินค้าในระบบ", value: (state?.products || []).length, color: "var(--text)" },
        { label: "เลือกไว้", value: view.picked.size, color: view.picked.size ? "var(--accent)" : "var(--text-faint)" },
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

function renderShell() {
  const c = jobCounts();
  const running = Boolean(state?.runner?.draining);

  $("queueChip").textContent = `queue ${c.running}/${c.queued + c.running}`;
  $("queueDot").className = `dot ${running ? "busy" : c.queued ? "wait" : "ok"}`;
  $("runToggle").textContent = running ? "หยุดคิว" : "เริ่มรันคิว";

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
  });

  const body = $("queueBody");
  if (!rows.length) {
    body.innerHTML = `<div class="empty">${
      (state?.jobs || []).length
        ? "ไม่มีงานที่ตรงกับตัวกรองนี้"
        : "ยังไม่มีงานในคิว — ไปหน้า “ค้นหาสินค้า” แล้วส่งสินค้าเข้าคิวก่อน"
    }</div>`;
    return;
  }

  body.innerHTML = rows.map((j, i) => {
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
// Hard cut-offs on a result set. Each entry is [settings key, input id, predicate].
// 0 means "off" for every numeric one, so an untouched panel filters nothing.
const THRESHOLDS = [
  ["minCommission", "fCommission", (h, v) => h.commissionRate >= v],
  ["minMonthlySold", "fMonthlySold", (h, v) => (h.monthlySold || 0) >= v],
  ["maxPrice", "fMaxPrice", (h, v) => h.price > 0 && h.price <= v],
  ["minRating", "fMinRating", (h, v) => h.rating >= v],
];
const FLAGS = [
  ["onlyExtraComm", "fOnlyExtraComm", (h) => h.hasExtraComm],
  ["onlyMall", "fOnlyMall", (h) => h.isOfficialShop],
];

function currentFilters() {
  return state?.settings?.filters || {};
}

/** Apply the panel to one result set. Filtering happens here, not on the bridge:
 *  the search already fetched everything, so re-querying to narrow it would be a
 *  round trip (and another hit on Shopee) for something that is pure arithmetic. */
function applyFilters(hits) {
  const f = currentFilters();
  return hits.filter((h) => {
    for (const [key, , test] of THRESHOLDS) {
      const v = Number(f[key]) || 0;
      if (v > 0 && !test(h, v)) return false;
    }
    for (const [key, , test] of FLAGS) if (f[key] && !test(h)) return false;
    return true;
  });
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

  const hits = state?.lastSearch?.items || [];
  const kept = applyFilters(hits).length;
  $("matchHit").textContent = kept;
  $("matchTotal").textContent = ` / ${hits.length}`;
  // Zero matches with a non-empty result set is the failure mode of this whole
  // design — say so loudly rather than showing an empty list and no reason.
  $("matchHit").parentElement.parentElement.classList.toggle("none", hits.length > 0 && kept === 0);

  // Two filters depend on data the search may not have fetched. Saying that here
  // beats letting the operator wonder why "ค่าคอม ≥ 5" wiped out every result.
  const notes = [];
  if (Number(f.minCommission) > 0 && !$("withCommission").checked) {
    notes.push("⚠ ตั้ง \"ค่าคอม ≥\" ไว้ แต่ไม่ได้ติ๊ก \"ดึงค่าคอมฯ\" — ทุกรายการจะอ่านค่าคอมเป็น 0 และถูกกรองทิ้งหมด");
  }
  if (f.onlyExtraComm) {
    notes.push("\"ค่าคอมพิเศษ\" อ่านจาก label ที่ติดมากับผลค้นหา ไม่ต้องล็อกอิน Affiliate");
  }
  notes.push("คะแนนข้างรายการเป็นการเทียบกันเองในผลชุดนี้ ตัวกรองด้านบนเป็นการตัดขาด คนละเรื่องกัน");
  $("railNote").textContent = notes.join(" · ");
}

function setIntakeMode(mode) {
  view.intake = mode;
  const link = mode === "link";
  for (const b of $("intakeMode").querySelectorAll("button")) b.classList.toggle("on", b.dataset.mode === mode);
  $("linkBox").classList.toggle("hidden", !link || view.multiLink);
  $("productUrls").classList.toggle("hidden", !link || !view.multiLink);
  $("searchBox").classList.toggle("hidden", link);
  $("intakeAlt").classList.toggle("hidden", !link);
  // A search hit isn't a stored product, so there is nothing for delete to act on.
  $("productDelete").classList.toggle("hidden", !link);
  $("productClear").classList.toggle("hidden", !link);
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
    $("productList").innerHTML = `<div class="empty">ยังไม่มีสินค้า — วางลิงค์สินค้า Shopee ด้านบนแล้วกด "ดึงข้อมูลสินค้า"<br />หรือสลับไปโหมด "ค้นหาคำ" เพื่อหาสินค้าก่อน</div>`;
    return;
  }

  // Order numbers already issued for this product, so the operator can see it has
  // been sent to the queue before (and how many times) instead of re-queueing blind.
  const orders = new Map();
  for (const j of state?.jobs || []) {
    if (!j.productId) continue;
    if (!orders.has(j.productId)) orders.set(j.productId, []);
    orders.get(j.productId).push(j.orderNumber);
  }

  $("productList").innerHTML = products.map((p) => {
    const imgs = p.images || [];
    const sent = orders.get(p.id) || [];
    return `
      <article class="prod" data-product="${esc(p.id)}">
        <label class="pick"><input type="checkbox" ${view.picked.has(p.id) ? "checked" : ""} /></label>
        <div class="prod-shots">
          <div class="main">${imgs[0]
            ? `<img src="${esc(imgs[0])}" alt="" loading="lazy" />`
            : '<small class="mono" style="font-size:9px;color:var(--text-faint-2)">no image</small>'}</div>
        </div>
        <div class="prod-main">
          <div class="prod-title">
            <strong>${esc(p.name)}</strong>
            <span>${p.price ? `฿${Number(p.price).toLocaleString()}` : "—"}</span>
          </div>
          <div class="prod-url" title="${esc(p.url)}">${esc(p.url)}</div>
          <div class="prod-tags">
            ${p.brand ? `<span>${esc(p.brand)}</span>` : ""}
            ${p.category ? `<span>${esc(p.category)}</span>` : ""}
            ${p.sold ? `<span>ขายแล้ว ${Number(p.sold).toLocaleString()}</span>` : ""}
            ${p.rating ? `<span>★ ${p.rating.toFixed(1)} (${p.ratingCount || 0})</span>` : ""}
            <span>${imgs.length} รูป</span>
          </div>
          ${sent.length ? `<div class="prod-order">เคยส่งเข้าคิว: ${sent.slice(0, 4).map(esc).join(" · ")}${sent.length > 4 ? ` +${sent.length - 4}` : ""}</div>` : ""}
        </div>
      </article>`;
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

/** Keep the header buttons' counts in step with the tickboxes without re-rendering
 *  the whole list (which would drop the checkbox the operator just clicked). */
function renderPickCounts() {
  const n = view.picked.size;
  const search = view.intake === "search";
  $("productToQueue").textContent = search
    ? (n ? `ส่งที่เลือกไปหน้าคิว (${n})` : "ส่งที่เลือกไปหน้าคิว")
    : (n ? `ส่งเข้าคิวเจน (${n})` : "ส่งเข้าคิวเจน");
  $("productDelete").textContent = n ? `ลบที่เลือก (${n})` : "ลบที่เลือก";
  $("productDelete").disabled = !n;
}

function renderSearchHits() {
  const search = state?.lastSearch;
  const all = search?.items || [];
  const hits = applyFilters(all);
  const cut = all.length - hits.length;
  $("productListHead").textContent = search
    ? `ผลค้นหา "${search.keyword}" · ${hits.length} รายการ${cut ? ` (กรองออก ${cut})` : ""}`
    : "ผลค้นหา";
  renderPickCounts();

  if (!all.length) {
    $("productList").innerHTML = `<div class="empty">ยังไม่มีผลค้นหา — พิมพ์คำค้นด้านบนแล้วกด "ค้นหา"<br />ต้องเปิดแท็บ shopee.co.th (www) ที่ล็อกอินไว้ และโหลด GenClip Extension แล้ว</div>`;
    return;
  }
  if (!hits.length) {
    // Distinct from "no results": the search DID find things, the panel cut them
    // all. Saying which is the difference between adjusting a filter and retyping
    // the whole search.
    $("productList").innerHTML = `<div class="empty">เจอ ${all.length} รายการ แต่ไม่มีรายการไหนผ่านเงื่อนไขเลย<br />ผ่อนตัวกรองด้านขวา หรือกด "ล้างเงื่อนไขทั้งหมด"</div>`;
    return;
  }

  const known = new Set((state?.products || []).map((p) => p.id));
  $("productList").innerHTML = hits.map((h) => `
    <div class="hit" data-hit="${esc(h.id)}" data-url="${esc(h.url)}">
      <label class="pick"><input type="checkbox" ${view.picked.has(h.id) ? "checked" : ""} /></label>
      <div class="shot">${h.image ? `<img src="${esc(h.image)}" alt="" loading="lazy" />` : ""}</div>
      <div class="hit-main">
        <strong>${esc(h.name)}${known.has(h.id) ? " ✓" : ""}</strong>
        <span class="hit-meta">฿${Number(h.price).toLocaleString()}${h.discount ? ` · -${h.discount}%` : ""} · ขาย/ด. ${Number(h.monthlySold || 0).toLocaleString()} · ★ ${h.rating.toFixed(1)}${h.commissionRate ? ` · คอม ${h.commissionRate}%` : ""}${h.hasExtraComm ? " · คอมพิเศษ" : ""}${h.isOfficialShop ? " · Mall" : ""}</span>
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
    btn.addEventListener("click", () => {
      if (draftDirty && !confirm("ชุดนี้ยังไม่ได้บันทึก — เปลี่ยนชุดแล้วการแก้ไขจะหาย ไปต่อไหม?")) return;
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
function setSceneCount(next) {
  const want = Math.max(1, Math.min(MAX_SCENES, Math.round(Number(next) || 1)));
  const have = draft.scenes.length;
  if (want === have) return false;

  if (want < have) {
    const dropped = draft.scenes.slice(want);
    const withText = dropped.filter((s) => (s.text || "").trim()).length;
    if (withText && !confirm(`ลดเหลือ ${want} ฉาก จะตัด ${dropped.length} ฉากท้ายทิ้ง (มีข้อความอยู่ ${withText} ฉาก) ทำต่อไหม?`)) {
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
  $("settingsBtn").addEventListener("click", () => goto("prompt"));

  $("globalSearch").addEventListener("input", (e) => {
    view.queueSearch = e.target.value;
    $("queueSearch").value = e.target.value;
    if (view.page !== "dashboard") goto("dashboard");
    renderQueue();
  });
  $("queueSearch").addEventListener("input", (e) => { view.queueSearch = e.target.value; renderQueue(); });

  $("retryFailed").addEventListener("click", guard(() => api("/api/jobs/retry", { method: "POST", body: {} })));
  $("stopAll").addEventListener("click", guard(() => api("/api/queue/stop", { method: "POST" })));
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
    if (!confirm(`ล้างงานที่รอคิว ${ids.length} งานทิ้ง?${running ? `\n(งานที่กำลังทำอยู่ ${running} งานจะไม่ถูกแตะ)` : ""}`)) return;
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
  $("intakeAlt").addEventListener("click", () => {
    view.multiLink = !view.multiLink;
    $("intakeAlt").textContent = view.multiLink ? "ลิงค์เดียว" : "วางหลายลิงค์";
    setIntakeMode("link");
  });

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
          body: { keyword, limit: Number($("searchLimit").value), withCommission: $("withCommission").checked },
        });
        view.picked.clear();
        toast(`พบ ${out.items.length} รายการ`);
      } else {
        const text = view.multiLink ? $("productUrls").value : $("productUrl").value;
        if (!text.trim()) return toast("วางลิงค์สินค้าก่อน", true);
        const out = await api("/api/scan", { method: "POST", body: { text } });
        if (out.saved.length) { $("productUrl").value = ""; $("productUrls").value = ""; }
        // Report both halves — a partial success where 3 of 5 links failed must not
        // read as a clean "done".
        toast(out.failed.length
          ? `ดึงได้ ${out.saved.length} · ไม่สำเร็จ ${out.failed.length}: ${out.failed[0].reason}`
          : `ดึงข้อมูลสำเร็จ ${out.saved.length} รายการ`, out.failed.length > 0);
      }
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  }));

  for (const id of ["productUrl", "searchKeyword"]) {
    $(id).addEventListener("keydown", (e) => { if (e.key === "Enter") $("intakeGo").click(); });
  }

  $("productSelectAll").addEventListener("click", () => {
    // Only what's actually on screen — ticking rows the filters hid would queue
    // scrapes the operator can't see and didn't ask for.
    const list = view.intake === "search"
      ? applyFilters(state?.lastSearch?.items || [])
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

  // Deletes only what is ticked. Search hits are not stored anywhere, so this is
  // hidden in search mode (setIntakeMode) rather than pretending to act on them.
  $("productDelete").addEventListener("click", guard(async () => {
    if (!view.picked.size) return;
    const names = (state?.products || []).filter((p) => view.picked.has(p.id));
    const preview = names.slice(0, 3).map((p) => `• ${p.name.slice(0, 44)}`).join("\n");
    if (!confirm(`ลบสินค้าที่เลือก ${view.picked.size} รายการ?\n\n${preview}${names.length > 3 ? `\n• …อีก ${names.length - 3} รายการ` : ""}`)) return;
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

  $("productClear").addEventListener("click", guard(async () => {
    // Hidden in search mode, but guard anyway — nothing there is deletable.
    if (view.intake === "search") { view.picked.clear(); renderProductList(); return; }
    if (!(state?.products || []).length) return toast("ไม่มีสินค้าให้ล้าง");
    if (!confirm(`ล้างสินค้าทั้งหมด ${state.products.length} รายการ?`)) return;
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
  const pushFilters = (patch) => {
    Object.assign(state.settings.filters, patch);   // optimistic: render off it immediately
    Object.assign(pendingFilters, patch);
    renderFilterPanel();
    renderProductList();
    clearTimeout(filterWrite);
    filterWrite = setTimeout(() => {
      const body = pendingFilters;
      pendingFilters = {};
      api("/api/settings", { method: "POST", body: { filters: body } }).catch((e) => toast(e.message, true));
    }, 400);
  };
  for (const [key, id] of THRESHOLDS) {
    $(id).addEventListener("input", () => pushFilters({ [key]: Math.max(0, Number($(id).value) || 0) }));
  }
  for (const [key, id] of FLAGS) {
    $(id).addEventListener("change", () => pushFilters({ [key]: $(id).checked }));
  }
  $("withCommission").addEventListener("change", renderFilterPanel);
  $("filtersReset").addEventListener("click", () => pushFilters({
    minCommission: 0, minMonthlySold: 0, maxPrice: 0, minRating: 0,
    onlyExtraComm: false, onlyMall: false,
  }));

  // ---- log ----
  const clearLog = guard(async () => {
    if (!(state?.log || []).length) return toast("ยังไม่มี log ให้ล้าง");
    if (!confirm(`ล้าง log ทั้งหมด ${state.log.length} บรรทัด?`)) return;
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
    const name = prompt("ชื่อชุด prompt ใหม่", "ชุดใหม่");
    if (name === null) return;
    const created = await api("/api/presets", { method: "POST", body: { name } });
    loadDraft(created);
  }));
  $("presetRename").addEventListener("click", () => {
    const name = prompt("เปลี่ยนชื่อชุดนี้เป็น", draft?.name || "");
    if (name === null || !name.trim()) return;
    draft.name = name.trim().slice(0, 60);
    markDirty();
    renderPresetEditor();
  });
  $("presetDelete").addEventListener("click", guard(async () => {
    if (!confirm(`ลบชุด "${draft.name}" ?`)) return;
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
  $("sceneCount").addEventListener("change", (e) => setSceneCount(e.target.value));
  $("extraPrompt").addEventListener("input", (e) => {
    draft.extraPrompt = e.target.value;
    markDirty();
    schedulePreview();
  });
  $("addScene").addEventListener("click", () => {
    if (!setSceneCount(draft.scenes.length + 1)) toast(`เพิ่มได้สูงสุด ${MAX_SCENES} ฉาก`);
  });
  $("previewScene").addEventListener("change", (e) => { view.previewScene = Number(e.target.value); refreshPreview(); });
  $("previewReroll").addEventListener("click", () => { view.previewProductId = ""; refreshPreview(); });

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

  $("flowCheck").addEventListener("click", guard(async () => {
    const btn = $("flowCheck");
    btn.disabled = true;
    btn.textContent = "กำลังตรวจ…";
    $("flowCheckResult").classList.remove("hidden");
    $("flowCheckSteps").innerHTML = `<div class="hint">กำลังตรวจ…</div>`;
    try {
      const out = await api("/api/flow-check", { method: "POST" });
      const byName = new Map(out.steps.map((s) => [s.name, s]));
      $("flowCheckSteps").innerHTML = FLOW_STEPS.map(([name, label]) => {
        const s = byName.get(name);
        if (!s) return `<div class="fstep skip"><span class="mark">·</span><span class="what">${esc(label)}<em>ยังไม่ได้ตรวจ</em></span><span class="ms"></span></div>`;
        return `<div class="fstep ${s.ok ? "ok" : "bad"}">
          <span class="mark">${s.ok ? "✓" : "✕"}</span>
          <span class="what">${esc(label)}${s.ok
            ? (s.info ? `<em>${esc(s.info)}</em>` : "")
            : `<em>${esc(s.error)}</em>`}</span>
          <span class="ms">${s.ms}ms</span>
        </div>`;
      }).join("");
      toast(out.ok ? "Flow พร้อมใช้งาน — ผ่านทุกขั้น" : `ตกที่ขั้น "${out.steps.find((s) => !s.ok)?.detail || "?"}"`, !out.ok);
    } finally {
      btn.disabled = false;
      btn.textContent = "ตรวจ Flow";
    }
  }));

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
