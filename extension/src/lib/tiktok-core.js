// TikTok logic, shared by BOTH extensions.
//
// It lives here and is MIRRORED into extension/src/lib/tiktok-core.js, because a
// Chrome extension cannot import from outside its own root and GenClip has two
// roots. `npm run check` compares the copies byte for byte and fails on drift —
// the same rule the three protocol files already live under.
//
// Why both extensions carry it: one Chrome profile should install ONE GenClip
// extension. The account page identifies a profile by its extension's installId,
// so a profile running both extensions would report as two profiles and the
// operator would be told to fix a browser that does not exist. So the main
// extension does TikTok too, and extension-tiktok/ is the build for a profile
// that only ever posts — never both in the same profile.
//
// This module deliberately knows nothing about the bridge: it takes a command and
// returns a result. Each extension's own background.js owns the transport.
//
// Ported from ref8/TikTok Manager Pro (ai_studio_extension/src/background.js).

const STUDIO_UPLOAD = "https://www.tiktok.com/tiktokstudio/upload";
const TIKTOK_HOME = "https://www.tiktok.com/";

/**
 * This Chrome profile's identity.
 *
 * Chrome gives an extension NO way to read the profile's own name — there is no
 * API for it, and ref8 hit the same wall. So the id is generated once and stored,
 * and the label starts as a stub the operator renames on the account page. That
 * rename is not decoration: with three profiles, "Chrome 8f21" tells you nothing
 * about which browser window to go and fix.
 */
async function identity() {
  const got = await chrome.storage.local.get(["installId", "profileLabel"]);
  let id = got.installId;
  if (!id) {
    id = crypto.randomUUID();
    await chrome.storage.local.set({ installId: id });
  }
  return { installId: id, label: got.profileLabel || `Chrome ${id.slice(-4)}` };
}

async function setLabel(label) {
  const next = String(label || "").trim().slice(0, 60);
  if (!next) throw new Error("ชื่อโปรไฟล์ว่างไม่ได้");
  await chrome.storage.local.set({ profileLabel: next });
  // Returns the new identity rather than pushing it anywhere: the caller owns the
  // transport and re-identifies on it, which keeps this module bridge-free.
  return { ok: true, ...(await identity()) };
}

// ── who this Chrome is signed into ──────────────────────────────────────────
//
// PORTED FROM ref8, and it replaces something that never worked. The first
// version of this file asked `shop.tiktok.com/api/v1/streamer_desktop/user/info`
// for the signed-in account. ref8 does not have that endpoint anywhere — grep it,
// there are zero hits — and it does not answer an ordinary creator session, so
// every scan came back "Chrome นี้ยังไม่ได้ล็อกอิน TikTok" on a browser that was
// signed in perfectly well. shop.tiktok.com is used by ref8 for exactly two
// things, the showcase list and product_link/check, and identity is not one.
//
// ref8 splits identity two ways and so does this file:
//
//   IN THE BROWSER (here) — read the account out of the tiktok.com PAGE. The SSR
//   blob `__UNIVERSAL_DATA_FOR_REHYDRATION__` carries the signed-in user and is
//   language-independent, which the DOM is not; SIGI_STATE is the older shape and
//   still present on some builds. No API call, so nothing to be signed out of.
//
//   ON THE BRIDGE (server/tiktok-account.mjs) — replay the captured cookies
//   against TikTok's own JSON APIs. That path is the one that has to work when
//   there is no tab at all, and it is why a capture with no identity is still a
//   successful capture: it carries `needsServerAccountFetch`, exactly as ref8's
//   `runGetTikTokProfiles` does.

// ref8's `collectTikTokSessionSnapshot` list, verbatim. Filtering to these rather
// than taking everything matters: `getAll` on tiktok.com returns ~40 cookies of
// tracking state, and storing them all means storing more of the operator's
// browsing than the app has any use for.
const SESSION_COOKIE_NAMES = [
  "sessionid", "sessionid_ss", "sid_tt", "uid_tt", "uid_tt_ss", "ttwid",
  "msToken", "odin_tt", "passport_csrf_token", "passport_csrf_token_default",
  "csrf_session_id", "tt_chain_token", "s_v_web_id", "multi_sids",
  "sid_guard", "sid_ucp_v1", "ssid_ucp_v1",
];

// The subset the bridge sends back as QUERY PARAMS rather than cookies.
// www.tiktok.com/api/* rejects a request whose msToken is missing, and a cookie
// header alone does not supply it — this is why the jar is not enough on its own.
const TOKEN_NAMES = ["msToken", "s_v_web_id", "ttwid", "sessionid", "sessionid_ss", "sid_tt", "odin_tt", "uid_tt"];

const AUTH_COOKIE = /^(sessionid|sessionid_ss|sid_tt)$/i;

/**
 * Read the signed-in account out of the page. Runs in the MAIN world.
 *
 * Verbatim from ref8's `readTikTokUserFromPage` — including the scoring, which is
 * there because the SSR blob holds several user records (the signed-in one, the
 * profile being viewed, feed authors) and the richest is the right one.
 * Self-contained on purpose: executeScript serialises it, so it can reference only
 * its own locals.
 */
function readTikTokUserFromPage() {
  function pickAccount(input) {
    var user = input && (input.user || input);
    var stats = input && (input.statsV2 || input.stats || {});
    var uniqueId = user && (user.uniqueId || user.unique_id);
    if (!uniqueId) return null;
    return {
      id: String(user.id || uniqueId),
      uniqueId: String(uniqueId),
      nickname: String(user.nickname || user.nickName || uniqueId),
      avatar: String(user.avatarMedium || user.avatarLarger || user.avatarThumb || ""),
      secUid: String(user.secUid || ""),
      followerCount: String(stats.followerCount || ""),
      videoCount: String(stats.videoCount || ""),
    };
  }
  function scoreAccount(account) {
    if (!account) return -1;
    var score = 0;
    if (account.uniqueId) score += 1;
    if (account.nickname && account.nickname !== account.uniqueId) score += 3;
    if (account.avatar) score += 4;
    if (account.secUid) score += 1;
    return score;
  }
  var candidates = [];
  try {
    var dataNode = document.getElementById("__UNIVERSAL_DATA_FOR_REHYDRATION__");
    if (dataNode && dataNode.textContent) {
      var data = JSON.parse(dataNode.textContent);
      var scope = data && data["__DEFAULT_SCOPE__"];
      if (scope) {
        // `webapp.app-context`.user is THE signed-in account. It is pushed first
        // so that when nothing scores higher it still wins on order.
        var ctx = scope["webapp.app-context"];
        candidates.push(pickAccount(ctx && ctx.user));
        var keys0 = Object.keys(scope);
        for (var a = 0; a < keys0.length; a++) {
          var block = scope[keys0[a]];
          if (!block) continue;
          if (/user-detail/i.test(keys0[a])) candidates.push(pickAccount(block.userInfo || block));
          if (block.userInfo) candidates.push(pickAccount(block.userInfo));
          if (block.user) candidates.push(pickAccount(block.user));
        }
      }
    }
  } catch (e) { /* SSR blob absent or not JSON — the next strategy still runs */ }
  try {
    var sigi = window.SIGI_STATE;
    var appUser = sigi && sigi.AppContext && sigi.AppContext.user;
    candidates.push(pickAccount(appUser));
  } catch (e2) { /* older shape, absent on current builds */ }
  try {
    // Last resort: the profile link in the nav. Thai/English aware, same as ref8.
    var nav = document.querySelector('a[data-e2e="nav-profile"],[data-e2e="nav-profile"] a,a[data-e2e*="profile" i][href^="/@"]');
    var href = nav && nav.getAttribute("href");
    var m = href && href.match(/^\/@([\w.\-]+)/);
    if (m) candidates.push({ id: m[1], uniqueId: m[1], nickname: m[1], avatar: "", secUid: "" });
  } catch (e3) { /* nav not rendered yet */ }
  candidates = candidates.filter(Boolean);
  candidates.sort(function (a, b) { return scoreAccount(b) - scoreAccount(a); });
  return candidates[0] || null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ref8's CAPTURE_TIMEOUT_MS is 5 minutes. This is shorter because GenClip scans
// every connected profile in one press and they queue: three profiles nobody
// signs into would hold the button for a quarter of an hour at ref8's figure.
// It still has to outlive a real login, hand-typed password and 2FA included.
const LOGIN_WAIT_MS = 150_000;
// ref8's CAPTURE_POLL_MS. It doubles as the thing that keeps this service worker
// alive: MV3 kills an idle worker after ~30s, and a chrome.cookies call every two
// seconds is activity, so the wait cannot outlive the worker running it.
const LOGIN_POLL_MS = 2000;

async function waitForTabLoad(tabId, tries = 40) {
  for (let i = 0; i < tries; i += 1) {
    const live = await chrome.tabs.get(tabId).catch(() => null);
    if (!live) throw new Error("แท็บ tiktok.com ถูกปิดระหว่างอ่านบัญชี");
    if (live.status === "complete") return;
    await sleep(500);
  }
}

/**
 * A tiktok.com tab to read from, and whether WE are the one who opened it.
 *
 * PORTED FROM ref8's `openSite`, including the two rules that look like details
 * and are not:
 *
 *   `visible` opens the tab ACTIVE and focuses its window. The scan is a button
 *   the operator just pressed, and a scan that opens nothing, shows nothing and
 *   then says "ยังไม่ได้ล็อกอิน" gives them nowhere to go. ref8 pops the tab up
 *   for exactly this reason. (The popup's own quiet read passes visible:false —
 *   it is opened casually and must not steal focus.)
 *
 *   `created` is tracked so only a tab THIS function opened is ever closed again.
 *   A tiktok.com tab the operator already had is theirs; closing it takes a page
 *   away from under them.
 */
async function tiktokReadTab({ allowOpen = false, visible = false } = {}) {
  const open = await chrome.tabs.query({ url: ["https://www.tiktok.com/*"] });
  // Not the Studio upload editor: it is a different SPA and does not carry the
  // app-context blob, so reading identity there comes back empty.
  const usable = open.find((t) => !String(t.url || "").includes("/tiktokstudio"));
  if (usable) {
    if (visible) {
      await chrome.tabs.update(usable.id, { active: true }).catch(() => {});
      if (usable.windowId != null) {
        await chrome.windows.update(usable.windowId, { focused: true }).catch(() => {});
      }
    }
    return { tabId: usable.id, created: false };
  }
  if (!allowOpen) return null;

  const tab = await chrome.tabs.create({ url: TIKTOK_HOME, active: visible });
  if (visible && tab.windowId != null) {
    // Best-effort, same as ref8: some window managers refuse the focus call and
    // the tab still works, so a failure here must not fail the scan.
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  }
  await waitForTabLoad(tab.id);
  return { tabId: tab.id, created: true };
}

// The URLs a TikTok cookie can be scoped to. Asking BY URL rather than by domain
// is not a style choice — it is the fix for a real failure:
//
//   `getAll({ domain: "tiktok.com" })` filters by the cookie's OWN domain, and
//   Chrome only returns a cookie if the extension holds host permission for that
//   domain. TikTok's `sessionid` is stored on the apex `.tiktok.com`, and the
//   manifest listed only `www.` and `shop.` — so every auth cookie was filtered
//   out. Meanwhile `get({ url: "https://www.tiktok.com", … })` found it, because
//   that asks "would this cookie be SENT to this URL", which the www permission
//   covers. Two functions in this file therefore disagreed about whether the user
//   was signed in, and the scan sat waiting 150 seconds for a login that had
//   already happened.
//
//   The manifest is fixed too (`https://*.tiktok.com/*`), but asking by URL means
//   a future permission edit cannot quietly reintroduce this.
const COOKIE_URLS = ["https://www.tiktok.com/", "https://shop.tiktok.com/", "https://tiktok.com/"];

/** Every TikTok cookie this profile holds, de-duplicated across the queries. */
async function allTiktokCookies() {
  const seen = new Map();
  const add = (rows) => {
    for (const c of rows || []) {
      if (!c?.name || !c.value) continue;
      seen.set(`${c.name}|${c.domain}|${c.path}`, c);
    }
  };
  const queries = [
    ...COOKIE_URLS.map((url) => chrome.cookies.getAll({ url }).catch(() => [])),
    chrome.cookies.getAll({ domain: "tiktok.com" }).catch(() => []),
  ];
  for (const rows of await Promise.all(queries)) add(rows);
  return [...seen.values()];
}

/** Every auth-cookie VALUE this profile holds right now. ref8's `sessionTokenValues`. */
async function authCookieValues() {
  const out = new Set();
  for (const c of await allTiktokCookies()) {
    if (AUTH_COOKIE.test(c.name) && c.value) out.add(c.value);
  }
  return out;
}

/**
 * Wait for the operator to sign in. ref8's `waitForLoginCookies`.
 *
 * `known` is the set of auth-cookie values present BEFORE the tab was opened, and
 * comparing against it is the whole trick: a value that was already there proves
 * nothing about the person now sitting in front of the browser. Passing an empty
 * set therefore means "any login will do", which is what a plain re-scan wants.
 */
async function waitForLogin(known, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let fresh = false;
    try {
      const all = await allTiktokCookies();
      fresh = all.some((c) => AUTH_COOKIE.test(c.name) && c.value && !known.has(c.value));
    } catch { /* cookies briefly unavailable */ }
    if (fresh) return true;
    if (Date.now() >= deadline) return false;
    await sleep(LOGIN_POLL_MS);
  }
}

/**
 * Read the signed-in account out of an OPEN tab.
 *
 * `reloadFirst` exists for one case and it is ref8's: signing in mints `sessionid`
 * over XHR with no page load, so the SSR blob still describes the logged-OUT
 * render and the profile nav has not re-rendered. Reading it then comes back empty
 * and the channel gets a generic name. ref8 reloads once and polls; so does this.
 */
async function readUserFromTab(tabId, { reloadFirst = false, tries = 6 } = {}) {
  if (reloadFirst) {
    await chrome.tabs.reload(tabId).catch(() => {});
    await sleep(700);
    await waitForTabLoad(tabId).catch(() => {});
  }
  for (let attempt = 0; attempt < tries; attempt += 1) {
    const out = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: readTikTokUserFromPage,
    }).catch(() => null);
    const user = out && out[0] && out[0].result;
    if (user?.uniqueId) {
      const acct = {
        accountId: String(user.id || user.uniqueId),
        name: user.nickname || user.uniqueId,
        username: String(user.uniqueId).replace(/^@/, ""),
        avatar: user.avatar || "",
        secUid: user.secUid || "",
      };
      await chrome.storage.local.set({ lastAccount: acct }).catch(() => {});
      return acct;
    }
    await sleep(700);
  }
  return null;
}

/**
 * Which TikTok account this Chrome profile is signed into.
 *
 * `allowOpen: false` (the default) reads only a tab that is already open, so the
 * popup can call it on every open without conjuring tabs or stealing focus. The
 * scan goes through captureSession() instead, which owns the tab for longer.
 */
async function readAccount({ allowOpen = false, visible = false } = {}) {
  let handle = null;
  try {
    handle = await tiktokReadTab({ allowOpen, visible });
  } catch (e) {
    return { ok: false, signedIn: false, error: String(e?.message || e) };
  }
  if (!handle) {
    // No tab and not allowed to open one. The last successful read is still worth
    // showing — flagged as cached, never as live.
    const got = await chrome.storage.local.get("lastAccount").catch(() => ({}));
    const last = got.lastAccount;
    if (last?.accountId) return { ok: true, signedIn: true, cached: true, ...last };
    return { ok: false, signedIn: false, error: "ยังไม่ได้เปิดหน้า tiktok.com ในโปรไฟล์นี้" };
  }
  try {
    const acct = await readUserFromTab(handle.tabId);
    if (acct) return { ok: true, signedIn: true, ...acct };
    return { ok: false, signedIn: false, error: "หน้า tiktok.com ไม่ได้บอกว่าล็อกอินอยู่" };
  } finally {
    if (handle.created) await chrome.tabs.remove(handle.tabId).catch(() => {});
  }
}

/**
 * The signed-in account's session cookies, and its identity when the page will
 * give one up. This is what the "สแกน" button runs, once per Chrome profile.
 *
 * The cookies are the whole point: one Chrome profile holds one TikTok session,
 * so the only way the app can later pull channel B's showcase while Chrome sits
 * on channel A is to replay B's cookies from the bridge. ref8 reached the same
 * conclusion — its extension captures exactly these names and hands them over
 * with `needsServerAccountFetch: true`.
 *
 * THE ORDER HERE IS THE POINT, and it is ref8's:
 *
 *   1. Note which auth cookies already exist, before anything is opened.
 *   2. Open tiktok.com WHERE THE OPERATOR CAN SEE IT. A scan that works silently
 *      and then reports "ยังไม่ได้ล็อกอิน" leaves them with nothing to act on;
 *      ref8 pops the page up so the answer is in front of them.
 *   3. If there is no session, WAIT for them to sign in — up to LOGIN_WAIT_MS,
 *      polling every two seconds. This is the step that was missing, and it is
 *      the difference between "scan found nothing" and "scan collected the
 *      cookies itself".
 *   4. Read the account off the page, reloading first if they just signed in.
 *   5. Close the tab only if we opened it.
 *
 * IDENTITY IS NOT REQUIRED FOR SUCCESS. An auth cookie is. The browser is the
 * wrong place to insist on resolving a name — the page may be a feed, a profile
 * or a redirect, while the cookies are the same either way — so when the page
 * says nothing the capture still goes back with the jar and the bridge resolves
 * the account from it.
 */
async function captureSession({ waitForLoginMs = LOGIN_WAIT_MS } = {}) {
  const known = await authCookieValues();
  const hadSession = known.size > 0;

  let handle = null;
  try {
    handle = await tiktokReadTab({ allowOpen: true, visible: true });
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }

  try {
    let justSignedIn = false;
    if (!hadSession) {
      if (waitForLoginMs <= 0) {
        return { ok: false, error: "Chrome นี้ยังไม่ได้ล็อกอิน TikTok — ล็อกอินแล้วกดสแกนใหม่" };
      }
      // Compare against the empty baseline: any auth cookie appearing now is the
      // login we are waiting for.
      justSignedIn = await waitForLogin(known, waitForLoginMs);
      if (!justSignedIn) {
        return {
          ok: false,
          error: `เปิดหน้า tiktok.com ให้แล้วแต่ยังไม่ได้ล็อกอินภายใน ${Math.round(waitForLoginMs / 1000)} วินาที — ล็อกอินแล้วกดสแกนใหม่`,
        };
      }
    }

    const jar = [];
    const wanted = new Set(SESSION_COOKIE_NAMES.map((n) => n.toLowerCase()));
    try {
      for (const c of await allTiktokCookies()) {
        if (!wanted.has(String(c.name || "").toLowerCase())) continue;
        const key = `${c.name}|${c.domain}|${c.path}`;
        if (jar.some((x) => `${x.name}|${x.domain}|${x.path}` === key)) continue;
        jar.push({
          name: c.name, value: c.value, domain: c.domain, path: c.path || "/",
          expirationDate: c.expirationDate || null,
          httpOnly: Boolean(c.httpOnly), secure: Boolean(c.secure),
        });
      }
    } catch (e) {
      return { ok: false, error: `อ่าน cookie ของ Chrome ไม่ได้: ${String(e?.message || e)}` };
    }

    // Without one of these the jar authenticates nothing, and the bridge would
    // store a channel that fails on its first pull with an opaque 401. Reachable
    // even after a successful wait: `sid_guard` can land before `sessionid`.
    if (!jar.some((c) => AUTH_COOKIE.test(c.name))) {
      return {
        ok: false,
        error: "อ่าน cookie การล็อกอินไม่ได้ (sessionid) — รีเฟรชหน้า tiktok.com แล้วกดสแกนใหม่",
      };
    }

    const tokens = {};
    for (const name of TOKEN_NAMES) {
      const hit = jar.find((c) => c.name === name);
      if (hit?.value) tokens[name] = hit.value;
    }

    const acct = await readUserFromTab(handle.tabId, { reloadFirst: justSignedIn });
    return {
      ok: true,
      id: acct?.accountId || "",
      name: acct?.name || "",
      username: acct?.username || "",
      avatar: acct?.avatar || "",
      cookies: jar,
      cookieCount: jar.length,
      tokens,
      // ref8's flag, and it means the same thing here: the jar is good, the name
      // is not resolved, the bridge should ask TikTok itself.
      needsServerAccountFetch: !acct,
      ...(acct ? {} : { pageError: "หน้า tiktok.com ไม่ได้บอกว่าล็อกอินเป็นบัญชีไหน" }),
      ...(justSignedIn ? { signedInDuringScan: true } : {}),
    };
  } finally {
    if (handle?.created) await chrome.tabs.remove(handle.tabId).catch(() => {});
  }
}

/**
 * Does this Chrome profile hold a TikTok login?
 *
 * Cookie-only — no tab, no network, no page. That is the point: GenClip no longer
 * parks a tiktok.com tab in the operator's browser just to have something to point
 * at, so the status dot needs a signal that survives having no tab at all.
 */
async function signedIn() {
  // Same reader as the scan, deliberately. These were two different queries once,
  // and they disagreed: the status dot said signed in while the scan waited out a
  // 150-second login timer. One source of truth or the UI lies about the other.
  return (await authCookieValues()).size > 0;
}

// ── tabs ────────────────────────────────────────────────────────────────────
const TIKTOK_PATTERNS = ["https://www.tiktok.com/*", "https://shop.tiktok.com/*"];

async function listTabs() {
  const tabs = await chrome.tabs.query({ url: TIKTOK_PATTERNS });
  return tabs.map((t) => ({ id: t.id, url: t.url, active: t.active }));
}

/** Open (or reuse) the Studio upload editor and wait for the content script. */
async function studioTab() {
  const open = await chrome.tabs.query({ url: "https://www.tiktok.com/tiktokstudio/*" });
  let tab = open.find((t) => t.url.includes("/upload")) || open[0];
  if (tab && !tab.url.includes("/upload")) {
    await chrome.tabs.update(tab.id, { url: STUDIO_UPLOAD });
  } else if (!tab) {
    tab = await chrome.tabs.create({ url: STUDIO_UPLOAD, active: false });
  }
  // The upload page is a heavy SPA; the content script answers only once it is
  // parsed. Poll rather than sleeping a guessed constant.
  for (let i = 0; i < 60; i += 1) {
    try {
      const pong = await chrome.tabs.sendMessage(tab.id, { tag: "genclip.tiktok", op: "ping" });
      if (pong?.ok) return tab;
    } catch { /* not injected yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("เปิดหน้า TikTok Studio upload ไม่สำเร็จ (content script ไม่ตอบ) — ตรวจว่าล็อกอินอยู่");
}

// ── dispatch ────────────────────────────────────────────────────────────────
/**
 * Run one TikTok command.
 *
 * `ACTION` and `version` are passed in rather than imported: each extension has
 * its own protocol mirror and its own manifest version, and reaching for either
 * from here would tie this file to one root.
 */
export async function execute(command, ACTION, version = "") {
  const { action, data = {} } = command;

  if (action === ACTION.PING || action === ACTION.TIKTOK_PING) {
    return { pong: true, version, ...(await identity()) };
  }
  if (action === ACTION.TIKTOK_LABEL) return setLabel(data.label);
  if (action === ACTION.TIKTOK_TABS || action === ACTION.STATUS) return { tabs: await listTabs() };
  // The bridge asks for this to show "what is about to be added"; opening a tab
  // for it is fine because the operator pressed a button to get here.
  if (action === ACTION.TIKTOK_ACCOUNTS) return readAccount({ allowOpen: true });
  // `waitForLoginMs` comes from the bridge: a full scan grants the login wait,
  // a targeted re-scan of one profile sends 0 so it cannot sit there.
  if (action === ACTION.TIKTOK_CAPTURE) return captureSession(data);

  if (action === ACTION.TIKTOK_STAGE || action === ACTION.TIKTOK_PUBLISH) {
    if (!data.mediaUrl) throw new Error("ไม่ได้ส่ง mediaUrl มา");
    const tab = await studioTab();
    // A stage command is a publish command with no finalize step — one code path,
    // so the two can never drift into behaving differently before the Post button.
    const job = {
      ...data,
      finalize: action === ACTION.TIKTOK_STAGE ? "" : (data.finalize || ""),
    };
    const reply = await chrome.tabs.sendMessage(tab.id, { tag: "genclip.tiktok", op: "run", job });
    if (!reply) throw new Error("content script ไม่ตอบกลับ");
    if (reply.ok === false) throw new Error(reply.error || "โพสต์ไม่สำเร็จ");
    return reply;
  }

  throw new Error(`unknown action ${action}`);
}


// ── media relay ─────────────────────────────────────────────────────────────
/**
 * Fetch a clip on the content script's behalf.
 *
 * `TB.fetchAsFile` tries a direct fetch first and falls back to this. It has to:
 * the clip lives on GenClip's own bridge at 127.0.0.1, and a page-context fetch
 * from inside tiktok.com is a cross-origin request the bridge does not answer with
 * CORS headers. The service worker has host permissions and no CORS to satisfy.
 *
 * Registered at module scope so BOTH extensions get it by importing this file —
 * one of them forgetting to install it would look like "TikTok refuses my video".
 */
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.__tb !== true || msg.type !== "fetchMedia") return undefined;
  (async () => {
    try {
      const res = await fetch(msg.url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = new Uint8Array(await res.arrayBuffer());
      // Chunked so a large clip does not blow the argument limit of
      // String.fromCharCode, which is how this fails on a 40 MB video.
      let bin = "";
      for (let i = 0; i < buf.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      }
      sendResponse({ ok: true, base64: btoa(bin), type: res.headers.get("content-type") || "" });
    } catch (e) {
      sendResponse({ ok: false, error: String(e?.message || e) });
    }
  })();
  return true;
});

// ── what each extension's background.js needs ───────────────────────────────
export { identity, setLabel, readAccount, captureSession, signedIn, listTabs, studioTab, TIKTOK_PATTERNS };
