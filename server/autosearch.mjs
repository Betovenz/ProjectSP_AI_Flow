// Autosearch — turn a list of keywords plus one filter set into a clip queue.
//
// The page's main input is a textarea, one keyword per LINE. Each keyword is
// searched, scored against the filters, capped, and whatever survives becomes a
// card in the ดึงคลิปรีวิว queue. Nothing is pulled here; this only decides WHICH
// products are worth pulling.
//
// Two facts shape the whole flow, and both cost time to learn the hard way:
//
//   1. Commission and monthly sales come from DIFFERENT endpoints. Sales ride
//      along on the search card; commission only exists on the affiliate offer
//      list, which must be fetched from a tab on affiliate.shopee.co.th (see
//      extension/src/content/shopee.js offer()). So a run with a commission
//      filter is always two round trips per keyword, and the offer list is its
//      own partial catalogue — plenty of real products simply are not in it.
//   2. Because of that, filtering on commission DROPS every product the offer
//      list did not carry. That is a real cost, so it is reported per keyword
//      rather than left to look like "the keyword had no results".

import { ACTION } from "../shared/protocol.mjs";
import * as store from "./store.mjs";
import * as ext from "./ext-link.mjs";
import * as shopee from "./shopee.mjs";
import * as ai from "./ai.mjs";
import { raiseHalt, isHalted, isVerify } from "./shopee-halt.mjs";

const SEARCH_LIMIT = 60;          // one Shopee search page
const KEYWORD_GAP_MS = 900;       // between keywords; per-product spacing is the runner's job

/** One keyword per line, blanks and duplicates removed, order kept. */
export function parseKeywords(text) {
  const seen = new Set();
  const out = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const kw = raw.trim();
    if (!kw || seen.has(kw)) continue;
    seen.add(kw);
    out.push(kw);
  }
  return out;
}

/**
 * Apply the hard cut-offs to one normalised search item.
 * Returns the reason it was rejected, or "" if it passes — a reason rather than a
 * boolean so the caller can say WHY a keyword produced nothing.
 */
export function rejectReason(item, f) {
  if (f.minCommission > 0 && (item.commissionRate || 0) < f.minCommission) return "ค่าคอมต่ำ";
  if (f.minMonthlySold > 0 && (item.monthlySold || 0) < f.minMonthlySold) return "ยอดขายน้อย";
  if (f.minPrice > 0 && (item.price || 0) < f.minPrice) return "ราคาต่ำกว่าเกณฑ์";
  if (f.maxPrice > 0 && (item.price || 0) > f.maxPrice) return "ราคาสูงกว่าเกณฑ์";
  if (f.minRating > 0 && (item.rating || 0) < f.minRating) return "เรตติ้งต่ำ";
  if (f.onlyExtraComm && !item.hasExtraComm) return "ไม่มีค่าคอมพิเศษ";
  // "Mall" on a search card is the official-shop flag — normaliseItem's own name
  // for it, and the same field the ค้นหาสินค้า page's filter reads.
  if (f.onlyMall && !item.isOfficialShop) return "ไม่ใช่ Mall";
  if (f.onlyFreeSample && !item.isFreeSample) return "ไม่มีของฟรี";
  return "";
}

function readFilters() {
  const r = store.settings().remix || {};
  return {
    maxPerKeyword: Math.max(0, Number(r.maxPerKeyword) || 0),
    minCommission: Number(r.minCommission) || 0,
    minMonthlySold: Number(r.minMonthlySold) || 0,
    minPrice: Number(r.minPrice) || 0,
    maxPrice: Number(r.maxPrice) || 0,
    minRating: Number(r.minRating) || 0,
    onlyExtraComm: Boolean(r.onlyExtraComm),
    onlyMall: Boolean(r.onlyMall),
    onlyFreeSample: Boolean(r.onlyFreeSample),
    skipSeen: Boolean(r.skipSeen),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Run every keyword and queue what passes.
 *
 * `onProgress` is called after each keyword so the UI can show which line is
 * being worked and how many survived — a long keyword list is minutes of work and
 * a silent progress bar is not enough to tell a slow run from a stuck one.
 */
export async function autosearch({ keywords, onProgress = () => {}, shouldStop = () => false } = {}) {
  const words = Array.isArray(keywords) ? keywords : parseKeywords(keywords);
  if (!words.length) throw new Error("ใส่คำค้นอย่างน้อย 1 บรรทัด");

  const f = readFilters();
  // The commission round trip is only worth its cost when something depends on
  // it — a filter on the rate, or on the "extra commission" flag.
  const needCommission = f.minCommission > 0 || f.onlyExtraComm || f.onlyFreeSample;

  const perKeyword = [];
  let queuedTotal = 0;
  let scannedTotal = 0;

  for (let i = 0; i < words.length; i += 1) {
    // Checked per keyword, not per batch: a 20-word list is minutes long, and a
    // stop that only lands at the end of it is not a stop.
    if (shouldStop()) {
      store.log(`autosearch: หยุดกลางคัน — ค้นไปแล้ว ${i}/${words.length} คำ`, "warn", { stage: "autosearch.stopped" });
      break;
    }
    // The wall is shared: one raised anywhere stops every Shopee caller, so this
    // loop must not walk into it keyword after keyword.
    if (isHalted()) {
      store.log(`autosearch: หยุดเพราะ Shopee ขอยืนยันตัวตน — ค้นไปแล้ว ${i}/${words.length} คำ`, "error", { stage: "autosearch.captcha" });
      break;
    }
    const keyword = words[i];
    onProgress({ index: i, total: words.length, keyword, phase: "searching" });

    const row = { keyword, scanned: 0, passed: 0, queued: 0, skippedSeen: 0, rejects: {}, error: "" };
    try {
      let items;

      if (needCommission) {
        // SEARCH THE AFFILIATE OFFER LIST DIRECTLY.
        //
        // This used to search www and then browse the offer list separately,
        // matching the two by itemid. It did not work: the two endpoints rank
        // and page differently, so the first 60 of one barely intersects the
        // first 60 of the other, nearly every rate came back 0, and a "ค่าคอม ≥ 7%"
        // filter then rejected the entire result set. The queue came out empty
        // and the reason looked like "no products matched your filters".
        //
        // ref4/shopee-finder never had this problem because it only ever searches
        // the offer list — one call that returns name, image, price, monthly
        // sales, rating AND commission together (src/content.js mapItem). Sorted
        // by commission when there is a commission floor, since the first pages
        // are then the only ones worth reading.
        onProgress({ index: i, total: words.length, keyword, phase: "commission" });
        const offers = await ext.command(ACTION.SHOPEE_OFFER, {
          keyword,
          limit: SEARCH_LIMIT,
          sort: f.minCommission > 0 ? "5" : "2",     // 5 = คอม % · 2 = ขายดี
        }, 120_000);

        items = (offers?.items || []).map(shopee.normaliseOfferItem).filter((it) => it.itemid && it.shopid);
        row.scanned = items.length;
        row.fromOffer = true;
        scannedTotal += items.length;

        if (offers?.verified) {
          row.error = "ผลไม่ครบ — Shopee ขอยืนยันตัวตนระหว่างค้น";
          store.log(`autosearch "${keyword}": Shopee ขอยืนยันตัวตน — ผลอาจไม่ครบ`, "warn");
          raiseHalt("Shopee ขอยืนยันตัวตนตอนค้นหาจาก affiliate", "autosearch");
        }
        if (!items.length && !row.error) {
          // Distinct from "the filters cut everything": the affiliate catalogue
          // simply does not carry this keyword.
          row.error = "ไม่มีสินค้าคำนี้ในแคตตาล็อก affiliate";
        }
      } else {
        // No commission condition, so the www search is the better source: it
        // covers every listing, not just the ones in the affiliate programme.
        const raw = await ext.command(ACTION.SHOPEE_SEARCH, { keyword, limit: SEARCH_LIMIT }, 90_000);
        items = (raw?.items || []).map(shopee.normaliseItem).filter((it) => it.itemid && it.shopid);
        row.scanned = items.length;
        scannedTotal += items.length;
      }

      const passing = [];
      for (const it of items) {
        const why = rejectReason(it, f);
        if (why) { row.rejects[why] = (row.rejects[why] || 0) + 1; continue; }
        if (f.skipSeen && store.isSeenItem(it.itemid)) { row.skippedSeen += 1; continue; }
        passing.push(it);
      }
      row.passed = passing.length;

      // A per-keyword cap, applied AFTER the filters so it limits what actually
      // gets QUEUED rather than what got scanned. 0 = ไม่จำกัด and is the default:
      // a cap throws away products that already passed every condition, which is
      // only right when the operator asked for it. SEARCH_LIMIT (one search page)
      // is still the ceiling above this.
      //
      // Reported when it bites — "ผ่าน 40 · เข้าคิว 10" with no reason given reads
      // exactly like the filters having cut 30.
      const capped = f.maxPerKeyword > 0 ? passing.slice(0, f.maxPerKeyword) : passing;
      row.cappedOut = passing.length - capped.length;

      const added = store.addClipJobs(capped.map((it) => ({
        keyword,
        shopid: it.shopid,
        itemid: it.itemid,
        name: it.name,
        thumb: it.image || "",
        price: it.price || 0,
        commissionRate: it.commissionRate || 0,
        monthlySold: it.monthlySold || 0,
        rating: it.rating || 0,
        hasExtraComm: Boolean(it.hasExtraComm),
        link: shopee.pdpUrl(it.shopid, it.itemid),
      })));
      row.queued = added.length;
      queuedTotal += added.length;
      store.log(`autosearch "${keyword}": สแกน ${row.scanned} · ผ่าน ${row.passed} · เข้าคิว ${row.queued}${row.skippedSeen ? ` · ข้ามที่เคยดึง ${row.skippedSeen}` : ""}${row.cappedOut ? ` · เกินโควตาคำค้น ตัดออก ${row.cappedOut}` : ""}`,
        row.queued ? "info" : "warn", { stage: "autosearch.keyword", keyword, queued: row.queued });
    } catch (err) {
      row.error = err.message;
      store.log(`autosearch "${keyword}": ${err.message}`, "error", { stage: "autosearch.failed", keyword });
      if (isVerify(err.message)) raiseHalt(err.message, "autosearch");
    }

    perKeyword.push(row);
    onProgress({ index: i + 1, total: words.length, keyword, phase: "done", row });
    if (i < words.length - 1) await sleep(KEYWORD_GAP_MS);
  }

  store.log(`autosearch เสร็จ: ${words.length} คำค้น · สแกน ${scannedTotal} · เข้าคิว ${queuedTotal}`, "info", {
    stage: "autosearch.done", keywords: words.length, queued: queuedTotal,
  });

  return { keywords: perKeyword.length, asked: words.length, scanned: scannedTotal, queued: queuedTotal, perKeyword, needCommission };
}

// ─────────────────────────────────────────────────── AI keyword mode (continuous)
//
// With the switch on, the operator stops supplying keywords: the AI writes 20,
// autosearch runs them, and when they are spent it writes 20 more — for as long
// as the run is allowed to continue. The textarea stops being the keyword list
// and becomes the THEME the AI works from (empty theme = "whatever sells").
//
// A loop that never ends on its own is a loop that quietly spends money, so this
// one has three ways to stop and every one of them says why:
//
//   • the operator presses stop
//   • `aiMaxIdleRounds` batches in a row queue nothing — the filters are too tight
//     or the theme is exhausted, and another twenty words will not change that
//   • anything throws (no API key is the usual one)
//
// It deliberately does NOT stop on a captcha: the clip runner owns that wall, and
// searching is not what tripped it.

let aiRun = null;

// The one-shot run (AI mode off). It lives inside a single HTTP request, so the
// only way to interrupt it is a flag a second request can set — the keyword loop
// already checks shouldStop() between words. A 60-keyword list is minutes of
// work; a start button with no stop is a button you cannot take back.
let manualRun = null;

export function manualSearchState() {
  return manualRun ? { running: true, stopping: manualRun.stopping } : { running: false };
}

export function stopManualSearch() {
  if (!manualRun || manualRun.stopping) return false;
  manualRun.stopping = true;
  store.log("autosearch: กำลังหยุด — จะจบหลังคำค้นที่ค้างอยู่", "warn", { stage: "autosearch.stopping" });
  return true;
}

/** Wrap one manual run so its stop flag exists for exactly as long as it does. */
export async function runManualSearch(keywords, onProgress) {
  manualRun = { stopping: false };
  try {
    return await autosearch({ keywords, onProgress, shouldStop: () => manualRun.stopping });
  } finally {
    manualRun = null;
  }
}

/** What the page shows about the loop. Safe to call at any time. */
export function aiSearchState() {
  if (!aiRun) return { running: false };
  return {
    running: !aiRun.finished && !aiRun.stopping,
    finished: Boolean(aiRun.finished),
    waiting: Boolean(aiRun.waiting),
    stopping: aiRun.stopping,
    round: aiRun.round,
    queued: aiRun.queued,
    scanned: aiRun.scanned,
    idleRounds: aiRun.idleRounds,
    keyword: aiRun.keyword,
    batch: aiRun.batch,
    error: aiRun.error,
    startedAt: aiRun.startedAt,
  };
}

export function stopAiSearch() {
  if (!aiRun || aiRun.stopping || aiRun.finished) return false;
  aiRun.stopping = true;
  store.log("autosearch AI: กำลังหยุด — จะจบหลังคำค้นที่ค้างอยู่", "warn", { stage: "autosearch.ai.stopping" });
  return true;
}

/**
 * Start the loop. Returns immediately; the work continues in the background and
 * reports through `onChange` — a run is minutes long and the HTTP request that
 * started it must not be the thing holding it open.
 */
export function startAiSearch({ theme = "", onChange = () => {}, onQueued = () => {} } = {}) {
  if (aiRun && !aiRun.finished && !aiRun.stopping) return false;

  const cfg = store.settings().remix || {};
  const batchSize = Math.max(1, Math.min(50, Number(cfg.aiBatchSize) || 20));
  const maxIdle = Math.max(1, Math.min(10, Number(cfg.aiMaxIdleRounds) || 2));

  aiRun = {
    stopping: false, round: 0, queued: 0, scanned: 0, idleRounds: 0,
    keyword: "", batch: [], error: "", startedAt: Date.now(),
  };

  (async () => {
    store.log(`autosearch AI: เริ่ม — ครั้งละ ${batchSize} คำ${theme.trim() ? ` แนว "${theme.trim().replace(/\s+/g, " ").slice(0, 60)}"` : ""}`,
      "info", { stage: "autosearch.ai.start", batchSize });

    try {
      while (!aiRun.stopping) {
        // The queue is a fixed 1500 slots. When it is full the loop WAITS rather
        // than stopping: slots free up as products finish, and the point of the
        // continuous mode is that they never sit empty. Spending an AI call on
        // keywords that have nowhere to go is the one thing to avoid here.
        if (!store.clipSlotsFree()) {
          aiRun.waiting = true;
          aiRun.keyword = "";
          onChange();
          await sleep(5000);
          continue;
        }
        aiRun.waiting = false;

        aiRun.round += 1;
        aiRun.batch = [];
        onChange();

        const made = await ai.keywords({ theme, avoid: store.aiKeywords(), count: batchSize });
        // Only the words that are genuinely new are worth searching — the ledger
        // is the same one the prompt was told to avoid, so anything it rejects is
        // a word the model repeated despite being asked not to.
        const fresh = store.addAiKeywords(made.keywords);
        aiRun.batch = fresh;
        store.log(`autosearch AI รอบ ${aiRun.round}: ได้ ${fresh.length} คำใหม่ จาก ${made.keywords.length} คำ (${made.provider}/${made.model})`,
          fresh.length ? "info" : "warn", { stage: "autosearch.ai.batch", round: aiRun.round, count: fresh.length });

        if (!fresh.length) {
          // Every word was a repeat. That is the model saying it has run out of
          // ideas for this theme, not a transient failure worth retrying.
          aiRun.error = "AI คิดคำใหม่ไม่ออกแล้ว — คำที่ได้ซ้ำของเดิมทั้งหมด";
          break;
        }
        if (aiRun.stopping) break;

        const out = await autosearch({
          keywords: fresh,
          onProgress: (p) => { aiRun.keyword = p.keyword || ""; onChange(); },
          shouldStop: () => aiRun.stopping,
        });
        aiRun.queued += out.queued;
        aiRun.scanned += out.scanned;
        if (out.queued) onQueued();

        aiRun.idleRounds = (out.queued || !store.clipSlotsFree()) ? 0 : aiRun.idleRounds + 1;
        onChange();
        if (aiRun.idleRounds >= maxIdle) {
          aiRun.error = `${maxIdle} รอบติดกันไม่ได้สินค้าเลย — หยุดไว้ก่อน (ลองผ่อนเงื่อนไข หรือเปลี่ยนแนวสินค้า)`;
          break;
        }
      }
    } catch (err) {
      aiRun.error = err.message;
      store.log(`autosearch AI: ${err.message}`, "error", { stage: "autosearch.ai.failed" });
    }

    const summary = `autosearch AI จบ: ${aiRun.round} รอบ · เข้าคิว ${aiRun.queued} สินค้า${aiRun.error ? ` · ${aiRun.error}` : ""}`;
    store.log(summary, aiRun.error ? "warn" : "info", {
      stage: "autosearch.ai.done", rounds: aiRun.round, queued: aiRun.queued,
    });
    // The last state is kept — not nulled — so the page can still say why it
    // stopped instead of just showing a switch that is no longer on.
    aiRun = { ...aiRun, stopping: false, finished: true };
    onChange();
  })();

  return true;
}
