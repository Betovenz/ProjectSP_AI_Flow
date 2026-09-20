// TikTok, bridge side: channels ("ช่อง") and their showcases.
//
// Two halves, and which half does what is the thing to know:
//
//   The EXTENSION does anything that needs the browser — reading who this Chrome
//   is signed in as, capturing that account's cookies, and driving TikTok Studio's
//   upload page. Same rule as Shopee: the session lives in the operator's browser.
//
//   THIS FILE pulls the showcase, by replaying a stored channel's cookies from
//   Node. That is not a stylistic choice. One Chrome profile is signed into one
//   TikTok account at a time, so a channel PICKER — pull channel B while Chrome
//   sits on channel A — is only possible if something outside the browser holds
//   B's session. ref8 reached the identical split: its extension captures the
//   cookies and replies `needsServerAccountFetch: true`, and its Python server
//   makes the call.
//
// The paging rules in pullShowcase() are ported from ref8 and every one of them
// is a bug it hit in production; the comments say which.

import { ACTION, CHANNEL, TIKTOK_FINALIZE } from "../shared/protocol.mjs";
import * as ext from "./ext-link.mjs";
import { resolveAccount } from "./tiktok-account.mjs";
import * as store from "./store.mjs";

const PUBLISH_TIMEOUT_MS = 420_000;   // TikTok ingest 120s + Post enable 90s + throttle pauses
const QUICK_TIMEOUT_MS = 20_000;
// The capture OPENS tiktok.com and, when the profile has no session, waits for the
// operator to sign in — ref8 does the same and allows 5 minutes. So this is not a
// network timeout, it is a human one, and it has to be longer than the extension+s
// own LOGIN_WAIT_MS (150s) or the bridge gives up on a login that is still going.
const CAPTURE_TIMEOUT_MS = 170_000;
// A re-scan of a profile that is already signed in never waits, so it does not need
// the long budget. Passed per profile rather than fixed, so one profile sitting at a
// login screen cannot make the others look hung.
const CAPTURE_QUICK_MS = 45_000;

export const FINALIZE_VALUES = new Set(Object.values(TIKTOK_FINALIZE));

/** Is the TikTok extension installed and polling? */
export function online() {
  return Boolean(ext.extStatus().channels?.[CHANNEL.TIKTOK]?.online);
}

/** Reject early with a message that names the fix, rather than after a 90s timeout. */
function requireExtension() {
  if (!online()) {
    throw new Error(
      'ยังไม่ได้ติดตั้ง extension "GenClip TikTok" หรือยังไม่ได้เชื่อมต่อ — '
      + "โหลด extension-tiktok/ ใน chrome://extensions แล้วเปิด Chrome โปรไฟล์นั้นทิ้งไว้",
    );
  }
}

// ── channels ────────────────────────────────────────────────────────────────
/** Every bound channel, WITHOUT its cookies. This is what the UI sees. */
export function accounts() {
  return store.publicTiktokAccounts();
}

/**
 * The channel the Showcase page should be showing.
 *
 * Resolved on read rather than written on bind: a stored id can outlive the row
 * it names (delete the active channel and the setting still points at it), and
 * "the setting is stale" is a much worse thing to debug than "pick the first
 * usable one". A channel with no session still counts — the page needs to show it
 * so the operator can re-bind it.
 */
export function activeAccountId() {
  const rows = store.tiktokAccounts();
  if (!rows.length) return "";
  const want = store.settings().tiktok?.activeAccountId || "";
  if (want && rows.some((a) => a.id === want)) return want;
  return (rows.find((a) => (a.cookies || []).length) || rows[0]).id;
}

export function setActiveAccount(id) {
  const wanted = String(id || "");
  if (wanted && !store.tiktokAccount(wanted)) throw new Error("ไม่พบช่องนี้");
  store.updateSettings({ tiktok: { ...store.settings().tiktok, activeAccountId: wanted } });
  return activeAccountId();
}

/**
 * Scan Chrome profiles for signed-in TikTok accounts and record every one found.
 *
 * There is no "add this account" button anywhere: a profile that is connected and
 * signed in IS an account the app has, so scanning discovers them rather than the
 * operator declaring them one at a time.
 *
 * DUPLICATES ARE RESOLVED AUTOMATICALLY, LAST SCAN WINS. The same TikTok account
 * can be signed into two Chrome profiles, and only one of them can be the profile
 * the app drives. Rather than leaving both rows and a decision, the newer capture
 * overwrites the older one — including which profile owns it. `upsertTiktokAccount`
 * keys on the TikTok account id, so this falls out of the storage rule rather than
 * needing a merge pass, and the count of collapsed rows is reported so a silent
 * takeover is still visible in the log.
 */
export async function scanProfiles({ installId = "", onProgress } = {}) {
  // Never let a progress callback take the scan down with it — it only draws.
  const say = (phase, detail = "", extra = {}) => {
    try { onProgress?.({ phase, detail, ...extra }); } catch { /* drawing is not the work */ }
  };
  requireExtension();
  const profiles = ext.tiktokProfiles().filter((p) => p.online && (!installId || p.installId === installId));
  if (!profiles.length) {
    throw new Error(installId
      ? "โปรไฟล์ Chrome นี้ไม่ได้เปิดอยู่ — เปิด Chrome โปรไฟล์นั้นแล้วลองใหม่"
      : "ไม่มีโปรไฟล์ Chrome ที่ต่ออยู่ — เปิด Chrome ที่ติดตั้ง extension GenClip TikTok ไว้");
  }

  say("start", `${profiles.length} โปรไฟล์`, { total: profiles.length, done: 0 });

  const found = [];
  const failed = [];
  // At most ONE profile per scan is allowed to sit and wait for a login. The wait
  // is the point of the feature — the extension opens tiktok.com in front of the
  // operator and collects the cookies once they sign in — but only one person is
  // sitting at the browser, so granting it to every profile just means three
  // profiles time out one after another and the button spins for eight minutes.
  let loginWaitSpent = false;

  // Sequential, not parallel: each capture reads cookies and hits TikTok, and
  // firing every profile at once is the shape that trips rate limiting. It is also
  // what makes the rule above work — two profiles cannot both open a login tab.
  for (const profile of profiles) {
    const mayWait = !loginWaitSpent;
    const startedAt = Date.now();
    const who = profile.label || profile.installId.slice(-4);
    try {
      say("capture", who, { done: found.length + failed.length });
      const got = await ext.command(
        ACTION.TIKTOK_CAPTURE,
        // `undefined` leaves the extension on its own default; 0 turns the wait off.
        { waitForLoginMs: mayWait ? undefined : 0 },
        mayWait ? CAPTURE_TIMEOUT_MS : CAPTURE_QUICK_MS,
        undefined, CHANNEL.TIKTOK, profile.installId,
      );
      if (!got.ok) { failed.push({ profile: profile.label || profile.installId, error: got.error }); continue; }

      say("resolve", who, { done: found.length + failed.length });

      // The extension resolved nothing from the page — a fresh profile, a feed
      // that rendered logged-out, a redirect. That is NOT a failed capture: the
      // jar is what matters and the bridge can ask TikTok who it belongs to.
      // ref8 draws the line in exactly this place (`needsServerAccountFetch`), and
      // treating a missing name as a dead profile is what made a signed-in Chrome
      // report "ยังไม่เจอบัญชี TikTok".
      let row = got;
      if (!row.id) {
        const resolved = await resolveAccount(
          { cookies: got.cookies, tokens: got.tokens },
          { uniqueId: got.username },
        ).catch(() => null);
        if (!resolved) {
          failed.push({
            profile: profile.label || profile.installId,
            error: got.pageError
              ? `หาบัญชีไม่เจอ (${got.pageError}) — เปิด tiktok.com แล้วล็อกอินในโปรไฟล์นี้`
              : "cookie ใช้ได้แต่ TikTok ไม่บอกว่าเป็นบัญชีไหน — เปิด tiktok.com แล้วลองใหม่",
          });
          continue;
        }
        row = {
          ...got,
          id: resolved.id || resolved.uniqueId,
          name: resolved.nickname || resolved.uniqueId,
          username: resolved.uniqueId,
          avatar: resolved.avatar || "",
          resolvedBy: "bridge",
        };
      }
      found.push({ ...row, installId: profile.installId, label: profile.label });
    } catch (err) {
      failed.push({ profile: profile.label || profile.installId, error: String(err.message || err) });
    } finally {
      // A capture that came back fast cannot have waited for anything, so the
      // budget survives for a profile that genuinely needs it. Measured rather
      // than inferred from the reply, because a timeout throws and never sends one.
      if (mayWait && Date.now() - startedAt > 10_000) loginWaitSpent = true;
    }
  }

  // Owners as they were BEFORE this scan. Comparing against live storage instead
  // counted the same account twice when two profiles both reported it: the first
  // capture moved it, then the second moved it back, and one duplicated account
  // was announced as "ซ้ำ 2 บัญชี".
  const ownerBefore = new Map(store.tiktokAccounts().map((a) => [a.id, a.installId || ""]));
  // One account reported by two profiles is ONE duplicate, not two captures.
  const duplicates = found.length - new Set(found.map((g) => g.id)).size;

  let added = 0;
  let refreshed = 0;
  let moved = 0;               // ended up under a different profile than it started
  for (const got of found) {
    const before = store.tiktokAccount(got.id);
    if (before) refreshed += 1; else added += 1;
    store.upsertTiktokAccount({
      id: got.id,
      name: before?.renamed ? before.name : (got.name || got.username || got.id),
      username: got.username || "",
      avatar: got.avatar || "",
      cookies: got.cookies || [],
      tokens: got.tokens || {},
      installId: got.installId,
      profileLabel: got.label || "",
      sessionError: "",
      scannedAt: Date.now(),
    });
  }

  // Counted after every capture is stored, so the winner is final.
  for (const [id, was] of ownerBefore) {
    const now = store.tiktokAccount(id)?.installId || "";
    if (was && now && was !== now) moved += 1;
  }

  const unique = new Set(found.map((g) => g.id)).size;
  say("done", `เจอ ${unique} บัญชี`, { done: profiles.length, total: profiles.length, found: unique });
  const parts = [`สแกน ${profiles.length} โปรไฟล์`, `เจอ ${unique} บัญชี`];
  if (added) parts.push(`ใหม่ ${added}`);
  if (refreshed) parts.push(`อัปเดต ${refreshed}`);
  if (duplicates) parts.push(`ซ้ำ ${duplicates} — เก็บตัวที่สแกนทีหลัง`);
  if (moved) parts.push(`ย้ายโปรไฟล์ ${moved}`);
  store.log(parts.join(" · "));
  for (const f of failed) store.log(`สแกน ${f.profile} ไม่สำเร็จ: ${f.error}`, "warn");

  if (!found.length && failed.length) throw new Error(failed[0].error);
  return {
    profiles: profiles.length,
    // `found` is distinct accounts, not raw captures — the number the operator
    // means when they ask "how many accounts do I have".
    found: unique,
    captures: found.length,
    added, refreshed, duplicates, moved, failed,
  };
}

/** Rename one Chrome profile. Chrome exposes no profile name to an extension, so
 *  the label lives in the extension's own storage and this pushes it there. */
export async function renameProfile(installId, label) {
  requireExtension();
  const got = await ext.command(
    ACTION.TIKTOK_LABEL, { label }, QUICK_TIMEOUT_MS, undefined, CHANNEL.TIKTOK, installId,
  );
  ext.noteLabel(installId, got.label);
  // Every account bound to this profile carries the label for display, so they
  // all have to follow — otherwise the table shows the old name until the next scan.
  for (const row of store.tiktokAccounts()) {
    if (row.installId === installId) store.upsertTiktokAccount({ ...row, profileLabel: got.label });
  }
  store.log(`เปลี่ยนชื่อโปรไฟล์ Chrome เป็น "${got.label}"`);
  return got;
}

/** Rename one ACCOUNT. Sticky: a later scan must not overwrite a name the operator
 *  chose, which is what `renamed` marks. */
export function renameAccount(id, name) {
  const row = store.tiktokAccount(id);
  if (!row) throw new Error("ไม่พบบัญชีนี้");
  const next = String(name || "").trim().slice(0, 80);
  if (!next) throw new Error("ชื่อว่างไม่ได้");
  store.upsertTiktokAccount({ ...row, name: next, renamed: true });
  return { ok: true, name: next };
}

export function deleteAccount(id) {
  const row = store.tiktokAccount(id);
  if (!row) throw new Error("ไม่พบบัญชีนี้");
  store.deleteTiktokAccount(id);
  store.log(`ลบบัญชี TikTok: ${row.name}`);
  return true;
}

// ── showcase ────────────────────────────────────────────────────────────────
// The client fingerprint TikTok's own page sends. Not optional: the endpoint 400s
// without aid/app_name and answers in another locale without user_language.
const SHOP_QS =
  "user_language=th-TH&locale=th-TH&aid=253642&app_name=i18n_ecom_alliance"
  + "&device_id=0&device_platform=web&cookie_enabled=true"
  + "&screen_width=1366&screen_height=768&browser_language=th-TH&browser_platform=Win32"
  + "&browser_name=Mozilla&browser_online=true&timezone_name=Asia%2FBangkok"
  + "&page_scene=0&carrier_region=th";

// Overridable so the paging rules can be exercised against a stub instead of the
// live shop — same escape hatch GENCLIP_DATA_DIR and GENCLIP_FFMPEG provide, and
// for the same reason: the rules below (429 retry, code!==0, count fallback,
// partial) are the part most likely to break, and they are unreachable in a test
// that needs a real TikTok session to get started.
const SHOP_ORIGIN = process.env.GENCLIP_TIKTOK_SHOP_ORIGIN || "https://shop.tiktok.com";
const SHOWCASE_LIST = `${SHOP_ORIGIN}/api/v1/streamer_desktop/showcase_product/list`;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";

/** One Cookie header from a stored jar. Node has no cookie store of its own, which
 *  is exactly why the pull lives here and not in the extension. */
function cookieHeader(cookies = []) {
  return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
}

function mapProduct(p) {
  const c = p.cover || {};
  return {
    id: String(p.product_id || ""),
    title: p.title || "",
    price: p.format_available_price || "",
    image: (c.url_list && c.url_list[0]) || (c.thumb_url_list && c.thumb_url_list[0]) || "",
    stock: p.stock_num ?? null,
    shop: (p.seller_info && p.seller_info.shop_name) || "",
    canAdd: p.can_added !== false,
  };
}

/** In stock AND taggable. A product failing this can be listed but never pinned
 *  to a post, so it is shown greyed rather than silently dropped. */
const isAvailable = (p) => p.canAdd && (p.stock === null || p.stock > 0);

/**
 * Every product in one channel's showcase.
 *
 * Returns `{ total, available, outOfStock, pages, products, partial? }`.
 * `partial` means the pull stopped before the genuine end — a rate limit, an
 * expired session, or the deadline. Callers MUST surface it: a partial list that
 * looks complete is how an operator concludes half their products vanished.
 */
export async function showcase({ accountId, signal, onProgress } = {}) {
  const id = String(accountId || activeAccountId());
  const row = store.tiktokAccount(id);
  if (!row) throw new Error("ยังไม่ได้เพิ่มช่อง TikTok — กด \"เพิ่มช่อง\" ก่อน");
  const jar = row.cookies || [];
  if (!jar.length) {
    throw new Error(`session ของช่อง "${row.name}" หมดอายุ — ล็อกอิน TikTok ด้วยบัญชีนี้แล้วกด "เพิ่มช่อง" ซ้ำ`);
  }

  const MAX_PAGES = 600;
  const DEADLINE_MS = 150_000;
  const MAX_429_RETRIES = 2;
  const started = Date.now();
  const headers = {
    accept: "application/json, text/plain, */*",
    cookie: cookieHeader(jar),
    "user-agent": UA,
    referer: `${SHOP_ORIGIN}/`,
  };

  const seen = new Set();
  const products = [];
  let count = 50;                     // try a big page; fall back to 6 if rejected
  let offset = 0;
  let pages = 0;
  let retries = 0;
  let outOfStock = 0;
  let partial = false;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const expired = (why) => {
    store.markTiktokSessionExpired(id, why);
    return new Error(`session ของช่อง "${row.name}" หมดอายุ — ล็อกอินใหม่แล้วกด "เพิ่มช่อง" ซ้ำ`);
  };

  while (pages < MAX_PAGES) {
    if (signal?.aborted) { partial = true; break; }
    if (Date.now() - started > DEADLINE_MS) { partial = true; break; }

    let res;
    try {
      res = await fetch(`${SHOWCASE_LIST}?${SHOP_QS}&offset=${offset}&count=${count}`, { headers, signal });
    } catch (e) {
      if (!seen.size) throw new Error(`เชื่อมต่อ shop.tiktok.com ไม่ได้ (${e?.message || e})`);
      partial = true; break;
    }

    if (!res.ok) {
      if (res.status === 429 && retries < MAX_429_RETRIES) {
        retries += 1;
        const ra = parseInt(res.headers.get("retry-after") || "", 10);
        // Retry the SAME offset. Advancing on a rate limit silently skips a page,
        // and the total then comes back wrong but perfectly plausible.
        await sleep(Number.isFinite(ra) ? Math.min(ra * 1000, 10_000) : 1000 * retries);
        continue;
      }
      if (pages === 0 && count !== 6) { count = 6; continue; }
      if (!seen.size) {
        if (res.status === 401 || res.status === 403) throw expired(`HTTP ${res.status}`);
        throw new Error(`showcase list -> HTTP ${res.status}`);
      }
      partial = true; break;
    }

    const body = await res.json().catch(() => null);
    if (!body) {
      if (pages === 0 && count !== 6) { count = 6; continue; }
      if (!seen.size) throw new Error("showcase list ตอบกลับไม่ใช่ JSON");
      partial = true; break;
    }
    // TikTok signals rate-limit AND auth-expiry as HTTP 200 with a non-zero JSON
    // `code`. Checking only res.ok reports a truncated pull as complete.
    if (body.code !== 0) {
      if (pages === 0 && count !== 6) { count = 6; continue; }
      if (!seen.size) {
        if (/login|session|auth/i.test(body.message || "")) throw expired(body.message);
        throw new Error(body.message || `showcase list code ${body.code}`);
      }
      partial = true; break;
    }
    retries = 0;

    const list = (body.data && body.data.products) || [];
    pages += 1;
    if (!list.length) break;                         // genuine end

    for (const raw of list) {
      const p = mapProduct(raw);
      if (!p.id || seen.has(p.id)) continue;
      seen.add(p.id);
      // Out-of-stock rows are KEPT, flagged. ref8 drops them, but ref8 also never
      // shows the operator a "หมดสต๊อก 52" figure — reporting a count for rows
      // that no filter can ever reveal is a dead end, and "52 of my products are
      // missing, which ones?" has no answer if they were thrown away here.
      p.available = isAvailable(p);
      if (!p.available) outOfStock += 1;
      products.push(p);
    }
    offset += list.length;
    onProgress?.(`ดึง showcase แล้ว ${seen.size} สินค้า (${pages} หน้า)`);
  }

  const pull = {
    accountId: id,
    total: seen.size,
    available: products.length - outOfStock,
    outOfStock,
    pages,
    products,
    ...(partial ? { partial: true } : {}),
  };
  store.setTiktokShowcase(id, pull);
  return pull;
}

/**
 * Prove a stored session still works, rather than trusting that cookies exist.
 *
 * `hasSession` only ever meant "we kept some cookies". This asks TikTok. One page,
 * one product — cheap enough to run across every account from a single button.
 */
export async function verifyAccount(id) {
  const row = store.tiktokAccount(id);
  if (!row) throw new Error("ไม่พบบัญชีนี้");
  if (!(row.cookies || []).length) return { id, live: false, error: "ไม่มี session เก็บไว้" };
  try {
    const res = await fetch(`${SHOWCASE_LIST}?${SHOP_QS}&offset=0&count=1`, {
      headers: {
        accept: "application/json, text/plain, */*",
        cookie: cookieHeader(row.cookies),
        "user-agent": UA,
        referer: `${SHOP_ORIGIN}/`,
      },
    });
    const body = res.ok ? await res.json().catch(() => null) : null;
    const live = Boolean(body && body.code === 0);
    if (!live) {
      const why = body?.message || `HTTP ${res.status}`;
      store.markTiktokSessionExpired(id, why);
      return { id, live: false, error: why };
    }
    store.upsertTiktokAccount({ ...row, sessionError: "", verifiedAt: Date.now() });
    return { id, live: true };
  } catch (err) {
    return { id, live: false, error: String(err.message || err) };
  }
}

export async function verifyAll() {
  const out = [];
  for (const row of store.tiktokAccounts()) out.push(await verifyAccount(row.id));
  const dead = out.filter((r) => !r.live).length;
  store.log(`ตรวจ session ${out.length} บัญชี · ใช้ไม่ได้ ${dead}`, dead ? "warn" : "info");
  return { checked: out.length, dead, results: out };
}

/** Chrome profiles that have said hello this run, with their live status. */
export function profiles() {
  return ext.tiktokProfiles().map((p) => ({
    installId: p.installId,
    label: p.label || (p.installId ? `Chrome ${p.installId.slice(-4)}` : "Chrome"),
    online: p.online,
    lastSeen: p.lastSeen,
    version: p.version,
    accounts: store.tiktokAccounts().filter((a) => a.installId === p.installId).length,
  }));
}

/** The last pull for a channel, as stored. Null when it has never been pulled. */
export function lastShowcase(accountId) {
  return store.tiktokShowcase(accountId || activeAccountId());
}

// ── posting ─────────────────────────────────────────────────────────────────
/** Which tiktok.com tabs are open. Cheap; used for the status dot. */
export function tabs() {
  requireExtension();
  return ext.command(ACTION.TIKTOK_TABS, {}, QUICK_TIMEOUT_MS, undefined, CHANNEL.TIKTOK);
}

/** The account this Chrome is signed into RIGHT NOW — not a bound channel. Used
 *  by "เพิ่มช่อง" to show what is about to be added. */
export function currentAccount() {
  requireExtension();
  return ext.command(ACTION.TIKTOK_ACCOUNTS, {}, QUICK_TIMEOUT_MS, undefined, CHANNEL.TIKTOK);
}

/** Stage a clip in TikTok Studio: upload, caption, optionally pin a product — and
 *  stop. Nothing is posted. */
export function stage({ mediaUrl, caption, hashtags, productId, productCta, signal }) {
  requireExtension();
  if (!mediaUrl) throw new Error("ต้องมี mediaUrl");
  return ext.command(
    ACTION.TIKTOK_STAGE,
    { mediaUrl, caption, hashtags, productId, productCta },
    PUBLISH_TIMEOUT_MS, signal, CHANNEL.TIKTOK,
  );
}

/**
 * Stage a clip and then finalise it.
 *
 * `finalize` defaults to NONE — staging only. That default is the one piece of
 * policy in this file: TikTok's default visibility is Everyone and a wrong public
 * post cannot be recalled, so posting is something the caller asks for by name,
 * never something it gets by leaving a field blank.
 */
export function publish({
  mediaUrl, caption, hashtags, productId, productCta,
  finalize = TIKTOK_FINALIZE.NONE, scheduleAt = 0, settings = {}, signal,
}) {
  requireExtension();
  if (!mediaUrl) throw new Error("ต้องมี mediaUrl");
  if (!FINALIZE_VALUES.has(finalize)) {
    throw new Error(`finalize ไม่ถูกต้อง: ${finalize} (ใช้ได้: ${[...FINALIZE_VALUES].map((v) => v || '""').join(", ")})`);
  }
  return ext.command(
    ACTION.TIKTOK_PUBLISH,
    { mediaUrl, caption, hashtags, productId, productCta, finalize, scheduleAt, settings },
    PUBLISH_TIMEOUT_MS, signal, CHANNEL.TIKTOK,
  );
}
