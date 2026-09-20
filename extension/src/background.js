// GenClip service worker: the only component that talks to both the local bridge
// and the provider tabs. It owns the poll loop, finds/creates the right tab for each
// command, and forwards the command to that tab's content script.

import { ACTION, CHANNEL } from "./lib/protocol.js";
import * as bridge from "./lib/bridge.js";
import * as tiktok from "./lib/tiktok-core.js";

const VERSION = chrome.runtime.getManifest().version;
const SHOPEE_URL = "https://shopee.co.th/";
// TWO URLs, because Flow's session and Flow's app live on different hosts and
// each one only does its own job:
//
//   FLOW_URL (flow.google.com) is the APP. grecaptcha loads here, and the room
//   RPC reads its tokens from this page. Its Set-Cookie is `NID` and nothing else.
//
//   FLOW_AUTH_URL (labs.google/fx) is the SESSION. It is NextAuth, and it is what
//   mints and refreshes `next-auth.session-token` — the credential the bridge
//   sends to labs.google's own API. Measured: this URL answers with
//   __Host-next-auth.csrf-token and __Secure-next-auth.callback-url;
//   flow.google.com answers with neither.
//
// Opening only the app is why a browser signed into Google reported
// "labs.google: ไม่มี · flow.google.com: ไม่มี · Google SSO 9 คุกกี้": there was
// nothing wrong with the login, nothing had ever asked NextAuth for a session.
const FLOW_URL = "https://flow.google.com/";
const FLOW_AUTH_URL = "https://labs.google/fx/tools/flow";

// The one place that decides what counts as a Flow tab. Tab-finding, tab-reuse
// and tab-closing all read it, because when those are written separately they
// drift — and the drift is exactly the failure this replaced: a finder that never
// matched, so it opened a tab every call, and a closer using the old test, so it
// never closed any of them.
//
// accounts.google.com is excluded on purpose: that is the sign-in page a Flow tab
// legitimately redirects THROUGH, and treating it as a stray Flow tab would close
// the window the operator is signing in on.
function isFlowTabUrl(url) {
  const value = String(url || "");
  if (value.includes("accounts.google.com")) return false;
  return value.includes("labs.google/fx") || value.startsWith("https://flow.google.com/");
}

/** The APP host specifically. grecaptcha and the room RPC exist only here, so a
 *  labs.google tab — which is a perfectly good Flow tab for the cookie's purpose —
 *  must never be the one picked to mint against. */
function isFlowAppUrl(url) {
  return String(url || "").startsWith("https://flow.google.com/");
}

// A freshly-opened tab has no behavioural signal for grecaptcha's risk model yet
// — no dwell time, no prior interaction — and mints a low-scoring token that
// Google is more likely to reject as PUBLIC_ERROR_UNUSUAL_ACTIVITY. A tab someone
// has actually been sitting on scores fine. Real interaction cannot be faked, so
// the next best thing is letting a brand-new tab sit before minting from it.
// Carried over from the Blue Viral extension, where this is what made Flow
// generation reliable rather than intermittent.
const FLOW_TAB_WARMUP_MS = 15_000;

// The bridge opens a Flow tab whenever it reconnects and never closes one, since
// the session has to stay alive. Left alone that is one orphaned tab per
// reconnect, so everything collapses back to the single tab actually in use.
async function closeStaleFlowTabs(keepTabId) {
  const tabs = await chrome.tabs.query({});
  const stale = tabs.filter((t) => Number.isInteger(t.id) && t.id !== keepTabId && isFlowTabUrl(t.url));
  await Promise.all(stale.map((t) => chrome.tabs.remove(t.id).catch(() => { /* already gone */ })));
}

// flow.google.com/ redirects to /about whenever Google does not consider the
// session signed in. That page is pure marketing — it carries no grecaptcha at
// all, so minting a token on it cannot succeed, and counting it as a usable Flow
// tab is how "grecaptcha.enterprise not ready" happens on a tab that looks right.
function isFlowMarketingUrl(url) {
  try {
    const parsed = new URL(String(url || ""));
    return parsed.hostname === "flow.google.com" && parsed.pathname.startsWith("/about");
  } catch {
    return false;
  }
}
const RECAPTCHA_SITE_KEY = "6LdsFiUsAAAAAIjVDZcuLhaHiDn5nnHVXVRQGeMV";

// MV3 stops an idle worker after ~30s. The alarm wakes it back up and the loop
// re-establishes itself; nothing is lost because pending commands live on the bridge.
const KEEPALIVE_MINUTES = 0.5;

let looping = false;

async function installId() {
  const { installId } = await chrome.storage.local.get("installId");
  if (installId) return installId;
  const fresh = crypto.randomUUID();
  await chrome.storage.local.set({ installId: fresh });
  return fresh;
}

async function siteStatus() {
  const [api, any, flow] = await Promise.all([
    chrome.tabs.query({ url: ["https://shopee.co.th/*", "https://www.shopee.co.th/*"] }),
    chrome.tabs.query({ url: ["https://shopee.co.th/*", "https://*.shopee.co.th/*"] }),
    chrome.tabs.query({ url: FLOW_PATTERNS }),
  ]);
  // BOTH origins are load-bearing now and both are kept open (openWorkTabs), so the
  // status reports both rather than only the www one: a commission search fails on
  // a missing affiliate tab exactly as a keyword search fails on a missing www tab,
  // and "1 แท็บ" said nothing about which one was there.
  const flowTabs = flow.filter((t) => isFlowTabUrl(t.url));
  const affiliate = any.length - api.length;
  const shopeeDetail = api.length || affiliate
    ? `www ${api.length} · affiliate ${Math.max(0, affiliate)}`
    : "ไม่มีแท็บ Shopee";
  return {
    shopee: { ok: api.length > 0 && affiliate > 0, detail: shopeeDetail },
    flow: { ok: flowTabs.length > 0, detail: flowTabs.length ? `${flowTabs.length} แท็บ` : "ไม่มีแท็บ Flow" },
    // Reported from here as well as from the tiktok lane's own hello, so the popup
    // has something to show before that lane has connected.
    tiktok: await tiktokStatus(),
  };
}

// Not "is a tab open" — there is no TikTok work tab any more, so that would read
// red on a browser that is signed in and working. The cookie is the thing the scan
// actually needs, so the cookie is what the dot reports.
async function tiktokStatus() {
  const who = await tiktok.identity();
  const ok = await tiktok.signedIn();
  const tabs = await tiktok.listTabs();
  return {
    ok,
    detail: ok
      ? `${who.label}${tabs.length ? ` · ${tabs.length} แท็บ` : ""}`
      : "ยังไม่ได้ล็อกอิน TikTok ใน Chrome นี้",
  };
}

async function ensureConnected() {
  await bridge.restorePort();
  const port = await bridge.connect({
    installId: await installId(),
    version: VERSION,
    sites: await siteStatus(),
  });
  await chrome.storage.local.set({ connected: Boolean(port), bridgePort: port });
  await setBadge(port ? "" : "!");
  return port;
}

async function setBadge(text) {
  try {
    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color: text ? "#d93025" : "#1a73e8" });
  } catch { /* action may be unavailable during startup */ }
}

// ------------------------------------------------------------------ tab plumbing
/** Find a tab matching `patterns`, or open `url` and wait for it to finish loading. */
/**
 * A tab in the tab strip is not necessarily RUNNING.
 *
 * Chrome's memory saver DISCARDS an inactive tab. It keeps its id and its URL, so
 * every check says "good tab" while the page behind it is gone — no app, no
 * session, no grecaptcha. Anything injected into that shell does nothing, and a
 * run stalls until a human happens to click the tab, which is what makes Chrome
 * reload it.
 *
 * Two signals, because neither covers both cases: the flags catch memory saver,
 * and the injection probe catches a crashed or blanked renderer that still flies
 * the right URL.
 */
// How long a revive may take, worst case. Deliberately well under the 90s the
// bridge allows flow.ensureTab: the first version budgeted 45s of waiting plus a
// 15s warm-up, which is exactly 60s — and the bridge's timeout was exactly 60s,
// so the very first tab that needed reviving killed the job it was reviving for.
// A ceiling that equals the caller's is not a ceiling.
const REVIVE_LOAD_MS = 25_000;
const PROBE_MS = 5_000;

async function reviveIfDead(tabId, warmupMs = 0) {
  let tab = null;
  try { tab = await chrome.tabs.get(tabId); } catch { return false; }
  let dead = tab.discarded === true || tab.frozen === true;
  if (!dead) {
    try {
      // Raced, because executeScript against a wedged renderer can hang with no
      // timeout of its own — and this runs on the path to every Flow command.
      const [probe] = await Promise.race([
        chrome.scripting.executeScript({
          target: { tabId }, world: "MAIN", func: () => document.readyState,
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("probe timeout")), PROBE_MS)),
      ]);
      // "loading" is ALIVE. A page part-way through loading becomes complete on
      // its own; reloading it throws away the load already in progress and costs
      // the whole budget to arrive back where it started.
      const state = probe?.result;
      dead = state !== "loading" && state !== "interactive" && state !== "complete";
    } catch {
      dead = true;                     // cannot even inject — do not mint against it
    }
  }
  if (!dead) return false;

  // The waiter goes on BEFORE the reload. waitForComplete only ever resolves on an
  // onUpdated event, so attaching it afterwards loses a "complete" that lands in
  // the gap — and that is not a rare race: a cached page reloads almost instantly,
  // and every one of those then waits out the entire timeout for an event that has
  // already been and gone.
  const loaded = waitForComplete(tabId, REVIVE_LOAD_MS).catch(() => {});
  await chrome.tabs.reload(tabId, { bypassCache: true }).catch(() => {});
  await loaded;
  if (warmupMs > 0) await wait(warmupMs);
  return true;
}

// One in-flight create per URL. N commands arriving together all find "no tab" at
// the same instant and each open one; sharing the promise means they share the
// tab instead. Keyed by url so Shopee and Flow do not block each other.
const tabCreating = new Map();

async function ensureTab(patterns, url, { activate = false, accept, warmupMs = 0 } = {}) {
  const matched = await chrome.tabs.query({ url: patterns });
  // `patterns` is a coarse URL match; `accept` is the caller's real test. Flow
  // passes isFlowTabUrl so a sign-in page caught by the pattern is not mistaken
  // for a usable Flow tab — and so the finder agrees with everything else that
  // asks the same question.
  const found = accept ? matched.filter((t) => accept(t.url)) : matched;
  if (found.length) {
    // MOST RECENTLY USED, not "the first complete one". The operator's own tab is
    // the one they have been sitting on, and a tab with real dwell time on it is
    // also the one that mints a better reCAPTCHA score.
    const tab = [...found].sort((l, r) => Number(r.lastAccessed || 0) - Number(l.lastAccessed || 0))[0];
    if (activate) await chrome.tabs.update(tab.id, { active: true });
    await reviveIfDead(tab.id, warmupMs);
    return chrome.tabs.get(tab.id).catch(() => tab);
  }

  // Capture into a local: .finally() clears the shared slot as soon as it settles,
  // so reading the map again after the await can find nothing.
  let creating = tabCreating.get(url);
  if (!creating) {
    creating = (async () => {
      const tab = await chrome.tabs.create({ url, active: activate });
      await waitForComplete(tab.id);
      // Only a tab this call just created is cold; a reused one has already been
      // sitting there, which is the whole point of the warm-up.
      if (warmupMs > 0) await wait(warmupMs);
      return tab;
    })().finally(() => { tabCreating.delete(url); });
    tabCreating.set(url, creating);
  }
  return creating;
}

function waitForComplete(tabId, timeoutMs = 45_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error("แท็บโหลดไม่เสร็จภายในเวลาที่กำหนด"));
    }, timeoutMs);
    function listener(id, info) {
      if (id !== tabId || info.status !== "complete") return;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      // The content script needs a moment after "complete" to register its listener.
      setTimeout(resolve, 800);
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

/** Send a message to a tab's content script, retrying once after re-injection.
 *  Content scripts report failure as `{__error}` (an exception cannot cross the
 *  message boundary), so unwrap that back into a real rejection here.
 *
 *  `mainFiles` matters: a tab that was already open when the extension loaded has
 *  NO content scripts at all, and re-injecting only the ISOLATED ones leaves the
 *  MAIN-world fetch helper missing — which surfaces later as "helper ไม่ตอบ"
 *  rather than as the injection problem it actually is. Inject both worlds. */
async function askTab(tabId, message, { files = [], mainFiles = [] } = {}) {
  let reply;
  try {
    reply = await chrome.tabs.sendMessage(tabId, message);
  } catch (err) {
    if (!files.length) throw new Error(`ติดต่อ content script ไม่ได้: ${err.message}`);
    await injectAll(tabId, files, mainFiles);
    reply = await chrome.tabs.sendMessage(tabId, message);
  }
  await reportTrace(reply);
  if (reply && reply.__error) throw new Error(reply.__error);
  if (reply === undefined) throw new Error("content script ไม่ตอบกลับ");
  return reply;
}

/** Forward a content script's per-request trace to the bridge log, success or not —
 *  this is how the web UI can show whether the API call actually happened. */
async function reportTrace(reply) {
  const trace = reply?.__trace;
  if (!Array.isArray(trace) || !trace.length) return;
  if (reply.__origin) await bridge.sendLog(`ยิง API จาก ${reply.__origin}`, "debug");
  for (const entry of trace) {
    const ms = entry.ms != null ? ` (${entry.ms}ms)` : "";
    const tag = entry.label ? `[${entry.label}] ` : "";
    if (entry.ok) {
      await bridge.sendLog(`${tag}✓ ${entry.url}${ms}${entry.info ? ` — ${entry.info}` : ""}`, "debug");
    } else {
      await bridge.sendLog(`${tag}✗ ${entry.url}${ms} — ${entry.error}${entry.body ? ` | ${entry.body}` : ""}`, "error");
    }
  }
}

async function injectAll(tabId, files, mainFiles) {
  if (mainFiles.length) {
    await chrome.scripting.executeScript({ target: { tabId }, files: mainFiles, world: "MAIN" });
  }
  if (files.length) {
    await chrome.scripting.executeScript({ target: { tabId }, files });
  }
  await new Promise((r) => setTimeout(r, 600));
}

const SHOPEE_FILES = ["src/content/shopee.js"];
const SHOPEE_MAIN_FILES = ["src/content/shopee-api.js"];
const FLOW_FILES = ["src/content/flow.js"];
const FLOW_MAIN_FILES = ["src/content/flow-api.js"];
// Search and PDP live on the www origin. affiliate.shopee.co.th matches the manifest
// too, but a relative /api/v4/… fetch from there hits the WRONG host — so the API tab
// must be a www one specifically, and the affiliate tab is only used for commissions.
const SHOPEE_PATTERNS = ["https://shopee.co.th/*", "https://www.shopee.co.th/*"];
const SHOPEE_ANY_PATTERNS = ["https://shopee.co.th/*", "https://*.shopee.co.th/*"];
const FLOW_PATTERNS = ["https://flow.google.com/*", "https://labs.google/*"];

/** The tab used for Shopee API calls, injected in both worlds if it predates us. */
async function shopeeTab() {
  const tab = await ensureTab(SHOPEE_PATTERNS, SHOPEE_URL);
  return tab;
}

// The commission endpoint lives on the affiliate origin and needs the Shopee
// session cookie. Only a SAME-SITE caller gets that cookie sent: an extension
// service worker is cross-site, so its fetches arrive signed-out no matter what
// host permissions say. ref5/Shop Tool (ref/FindAff) sidesteps it by running inside the
// affiliate page itself — so do we.
const AFFILIATE_PATTERNS = ["https://affiliate.shopee.co.th/*"];
const AFFILIATE_URL = "https://affiliate.shopee.co.th/offer/product_offer";

// NO TIKTOK WORK TAB. Shopee needs one parked because its content script is the
// only thing that can call the Shopee API with the operator's session; TikTok
// needs nothing of the sort — the scan reads cookies, which Chrome hands over
// whether a tab is open or not, and it opens its own throwaway tiktok.com tab for
// the one moment it wants to read the page (tiktok-core.js `tiktokReadTab`), then
// closes it. ref8 does the same thing and calls it `openTemporarySite`. Parking
// shop.tiktok.com here bought nothing and left a tab in the operator's browser
// forever.

async function affiliateTab() {
  return ensureTab(AFFILIATE_PATTERNS, AFFILIATE_URL);
}

const SHOPEE_ASK = { files: SHOPEE_FILES, mainFiles: SHOPEE_MAIN_FILES };
const FLOW_ASK = { files: FLOW_FILES, mainFiles: FLOW_MAIN_FILES };

/** Ask a Flow tab what it is. Never throws: "could not tell" is a valid answer
 *  here and must not take down a command that only wanted a tab. */
async function probeFlowTab(tabId) {
  try {
    const [hit] = await Promise.race([
      chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: inspectRecaptcha }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("probe timeout")), 10_000)),
    ]);
    return {
      hasRecaptcha: Boolean(hit?.result?.hasRecaptcha),
      href: hit?.result?.href || "",
      ready: hit?.result?.ready || "",
      scripts: hit?.result?.scripts ?? null,
      signedIn: hit?.result?.signedIn ?? null,
      title: hit?.result?.title || "",
    };
  } catch (err) {
    return { hasRecaptcha: false, href: "", probeError: String(err?.message || err) };
  }
}

// Matches next-auth/authjs session-token cookies, with or without the __Secure-/
// __Host- prefix, and the .0/.1/… suffix NextAuth appends when the JWT is too big
// for one cookie and gets split across several. All matching cookies are joined
// into one Cookie header string; the server reassembles the chunks itself.
const FLOW_SESSION_COOKIE = /^(?:(?:__Secure-|__Host-)?(?:next-auth|authjs)\.session-token)(?:\.\d+)?$/;

// Google's own SSO cookies, on .google.com. NOT the credential — the next-auth
// token above is — but Flow's endpoints accept them alongside it, and ref1's
// working extension sends exactly this set as a second header for the calls that
// want it. They live on a DIFFERENT domain, so they need their own getAll: a
// `.google.com` cookie is not a subdomain of flow.google.com and never comes back
// from a query for one.
const GOOGLE_SSO_COOKIES = new Set([
  "SID", "HSID", "SSID", "APISID", "SAPISID", "LSID",
  "__Secure-1PSID", "__Secure-3PSID",
  "__Secure-1PAPISID", "__Secure-3PAPISID",
  "__Secure-1PSIDTS", "__Secure-3PSIDTS",
]);

// Both hosts, because which one holds the session depends on which page the
// operator happened to sign in through — and the page moved without the API
// moving with it.
const FLOW_COOKIE_DOMAINS = ["labs.google", "flow.google.com"];

async function harvestFlowCookieHeader() {
  const perDomain = await Promise.all(
    FLOW_COOKIE_DOMAINS.map((domain) => chrome.cookies.getAll({ domain }).catch(() => [])),
  );
  const seen = new Set();
  const out = [];
  for (const c of perDomain.flat()) {
    if (!c.value || seen.has(c.name)) continue;
    if (!FLOW_SESSION_COOKIE.test(c.name)) continue;
    seen.add(c.name);
    out.push(`${c.name}=${c.value}`);
  }
  return out.join("; ");
}

async function harvestGoogleSsoHeader() {
  try {
    const rows = await chrome.cookies.getAll({ domain: "google.com" });
    return rows
      .filter((c) => c.value && GOOGLE_SSO_COOKIES.has(c.name))
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");
  } catch {
    return "";                         // labs-only is enough for an active session
  }
}

/**
 * What the browser holds for Flow right now, in enough detail to act on.
 *
 * Returned even when there is no session, because "no cookie" and "no cookie AND
 * no Google login at all" are different problems with different fixes, and a
 * single "not found" cannot tell them apart. This is what makes the failure
 * message name the actual cause instead of guessing at one.
 */
async function flowCookieReport() {
  const perDomain = await Promise.all(
    FLOW_COOKIE_DOMAINS.map(async (domain) => [domain, await chrome.cookies.getAll({ domain }).catch(() => [])]),
  );
  const found = {};
  for (const [domain, rows] of perDomain) {
    found[domain] = rows.filter((c) => c.value && FLOW_SESSION_COOKIE.test(c.name)).map((c) => c.name);
  }
  const sso = await harvestGoogleSsoHeader();
  return {
    perDomain: found,
    ssoCount: sso ? sso.split("; ").length : 0,
    total: Object.values(found).reduce((n, list) => n + list.length, 0),
  };
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Runs INSIDE the Flow tab via chrome.scripting.executeScript({world:"MAIN"}) —
// no closure over anything in this file, only its own params and the page's own
// `grecaptcha` (which only exists in that page context, not here in the service
// worker). Ported from ref1's mintRecaptchaInPage verbatim.
// Page-side, and deliberately synchronous: it answers instantly so the service
// worker keeps getting events while we wait. `scripts` is what separates "the app
// has not loaded reCAPTCHA yet" from "this page will never load it" — the /about
// marketing page has zero of them.
function inspectRecaptcha() {
  // SNlM0e is Boq's per-session XSRF token. It is only emitted into the page for a
  // SIGNED-IN visit, which makes its absence the cleanest available answer to "is
  // this the app, or the logged-out landing page wearing the same URL". The
  // logged-out page looks identical in the tab list and loads no reCAPTCHA at all,
  // so without this the two are indistinguishable from here.
  const wiz = globalThis.WIZ_global_data || {};
  return {
    href: location.href,
    ready: document.readyState,
    hasRecaptcha: typeof grecaptcha !== "undefined" && Boolean(grecaptcha && grecaptcha.enterprise),
    scripts: document.querySelectorAll('script[src*="recaptcha"]').length,
    signedIn: Boolean(wiz.SNlM0e),
    title: (document.title || "").slice(0, 60),
  };
}

// ---------------------------------------------------------------- Flow room (Boq RPC)
//
// Creating a Flow room used to be one bridge-side REST call to
// labs.google/fx/api/trpc/project.createProject. That endpoint is GONE — it
// answers 404, and ref1's own source records the move: "Flow moved off
// labs.google's REST API onto flow.google.com's Boq batchexecute RPC".
//
//   POST /_/AiSandboxAngularFrontend/data/batchexecute?rpcids=jHPbke&bl=<build>
//        &f.sid=<session>&hl=<lang>&_reqid=<n>&rt=c
//   f.req=[[["jHPbke","[\"projects/*\",[null,[\"<title>\"]],[null,22]]",null,"generic"]]]&at=<xsrf>
//   -> the jHPbke frame of the response carries ["<projectId>",["<title>"]]
//
// The three values it needs — `at` (XSRF), `f.sid`, `bl` (frontend build id) —
// exist only inside the loaded page, which is why this cannot move back to the
// bridge. There is NO reCAPTCHA in this call; do not add one.
//
// Runs in the MAIN world with no closure over anything in this file: executeScript
// serialises it, so it may reference only its own argument and the page's globals.
function createFlowRoomInPage(title) {
  const data = (typeof window !== "undefined" && window.WIZ_global_data) || {};
  const at = String(data.SNlM0e || "");
  const sid = String(data.FdrFJe || "");
  const bl = String(data.cfb2h || "");
  if (!at || !bl) {
    return { ok: false, error: `หน้าเว็บยังไม่มี token (at=${Boolean(at)} bl=${Boolean(bl)}) — ยังไม่ได้ล็อกอิน หรือหน้ายังโหลดไม่เสร็จ` };
  }

  const inner = JSON.stringify(["projects/*", [null, [String(title || "GenClip")]], [null, 22]]);
  const freq = JSON.stringify([[["jHPbke", inner, null, "generic"]]]);
  const params = new URLSearchParams({
    rpcids: "jHPbke",
    "source-path": "/",
    bl,
    hl: document.documentElement.lang || "en",
    _reqid: String(Math.floor(Math.random() * 900000) + 100000),
    rt: "c",
  });
  if (sid) params.set("f.sid", sid);

  return fetch(`/_/AiSandboxAngularFrontend/data/batchexecute?${params}`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8", "X-Same-Domain": "1" },
    body: `f.req=${encodeURIComponent(freq)}&at=${encodeURIComponent(at)}&`,
  }).then(async (response) => {
    const text = await response.text();
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}`, body: text.slice(0, 300) };
    // Google's chunked-JSON envelope, prefixed with )]}'. The payload is JSON
    // inside a JSON string, so a naive /"(.*?)"/ stops at the first escaped quote —
    // this pattern walks the escapes instead.
    const frame = /\["wrb\.fr","jHPbke","((?:\\.|[^"\\])*)"/s.exec(text);
    if (!frame) return { ok: false, error: "ไม่เจอคำตอบของ jHPbke", body: text.slice(0, 300) };
    const payload = JSON.parse(JSON.parse(`"${frame[1]}"`));
    const projectId = Array.isArray(payload) ? String(payload[0] || "") : "";
    if (!projectId) return { ok: false, error: "คำตอบไม่มี projectId", body: text.slice(0, 300) };
    return { ok: true, projectId };
  }).catch((error) => ({ ok: false, error: String(error?.message || error) }));
}

// Only ever called once grecaptcha is known to be present, so this no longer
// waits for anything — it just mints.
async function mintRecaptchaInPage(siteKey, captchaAction) {
  const pageSiteKey = () => {
    try {
      for (const script of document.querySelectorAll('script[src*="recaptcha/"]')) {
        const key = String(script.src || "").match(/[?&]render=([0-9A-Za-z_-]{20,})/)?.[1];
        if (key && key !== "explicit") return key;
      }
    } catch { /* use the page config or fallback */ }
    try {
      const clients = window.___grecaptcha_cfg?.clients;
      const scan = (value, depth) => {
        if (!value || typeof value !== "object" || depth > 6) return null;
        for (const item of Object.values(value)) {
          if (typeof item === "string" && /^6L[0-9A-Za-z_-]{20,}$/.test(item)) return item;
          if (item && typeof item === "object") {
            const found = scan(item, depth + 1);
            if (found) return found;
          }
        }
        return null;
      };
      for (const client of Object.values(clients || {})) {
        const key = scan(client, 0);
        if (key) return key;
      }
    } catch { /* use the fallback */ }
    return siteKey;
  };
  try {
    if (typeof grecaptcha === "undefined" || !grecaptcha.enterprise) {
      return { token: null, error: `grecaptcha.enterprise vanished at ${location.href}` };
    }
    await new Promise((resolve) => grecaptcha.enterprise.ready(resolve));
    const key = pageSiteKey();
    const token = await Promise.race([
      grecaptcha.enterprise.execute(key, { action: captchaAction }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("reCAPTCHA execute timed out")), 15_000)),
    ]);
    return { token, error: null, siteKeyDiffered: key !== siteKey };
  } catch (error) {
    return { token: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Poll the tab until the app has loaded reCAPTCHA. Runs in the WORKER, one short
 *  injection at a time, so the idle timer keeps being reset. */
async function waitForRecaptcha(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = { href: "", ready: "", hasRecaptcha: false, scripts: 0 };
  for (;;) {
    try {
      const [hit] = await chrome.scripting.executeScript({
        target: { tabId }, world: "MAIN", func: inspectRecaptcha,
      });
      if (hit?.result) last = hit.result;
      if (last.hasRecaptcha) return last;
    } catch (err) {
      last = { ...last, error: String(err?.message || err) };
    }
    if (Date.now() >= deadline) return last;
    await wait(1_000);
  }
}


// ------------------------------------------------- Flow initial video (Boq RPC)
//
// Captured from Flow's current Generate button in both supplied HAR files.
// MZZa6b receives prompt, reference media ids, the selected model id, project id,
// and a VIDEO_GENERATION reCAPTCHA token. The model id is copied unchanged.
async function submitFlowVideoInPage(input) {
  const data = (typeof window !== "undefined" && window.WIZ_global_data) || {};
  const at = String(data.SNlM0e || "");
  const sid = String(data.FdrFJe || "");
  const bl = String(data.cfb2h || "");
  if (!at || !bl) return { ok: false, error: "หน้าเว็บยังไม่มี token (at=" + Boolean(at) + " bl=" + Boolean(bl) + ") (" + location.href + ")" };
  const projectId = String(input?.projectId || "").trim();
  const prompt = String(input?.prompt || "").trim();
  const captchaToken = String(input?.captchaToken || "").trim();
  const videoModel = String(input?.videoModel || "").trim();
  const referenceMediaIds = Array.isArray(input?.referenceMediaIds) ? input.referenceMediaIds.map((id) => String(id || "").trim()).filter(Boolean) : [];
  if (!projectId || !prompt || !captchaToken || !videoModel || !referenceMediaIds.length) return { ok: false, error: "ข้อมูลสำหรับสร้างวิดีโอไม่ครบ (page)" };
  const uuid = () => crypto.randomUUID().toUpperCase();
  const generationId = uuid();
  const request = [
    [[[null, null, [[[prompt]]]], referenceMediaIds.map((mediaId) => [null, mediaId]), videoModel, 1, null, [null, null, null, null, uuid(), uuid()]]],
    [null, 22, null, null, null, projectId, null, null, null, null, [captchaToken, 1]],
    [generationId, 2],
  ];
  const freq = JSON.stringify([[["MZZa6b", JSON.stringify(request), null, "generic"]]]);
  const params = new URLSearchParams({ rpcids: "MZZa6b", "source-path": "/project/" + encodeURIComponent(projectId), bl, hl: document.documentElement.lang || "en", _reqid: String(Math.floor(Math.random()*900000)+100000), rt: "c" });
  if (sid) params.set("f.sid", sid);
  let text="";
  try {
    const response=await fetch("/_/AiSandboxAngularFrontend/data/batchexecute?"+params,{method:"POST",credentials:"include",headers:{"Content-Type":"application/x-www-form-urlencoded;charset=UTF-8","X-Same-Domain":"1"},body:"f.req="+encodeURIComponent(freq)+"&at="+encodeURIComponent(at)+"&"});
    text=await response.text();
    if(!response.ok) return {ok:false,error:"HTTP "+response.status,body:text.slice(0,300)};
  } catch(error) { return {ok:false,error:String(error?.message||error)}; }
  try {
    const frame = /\["wrb\.fr","MZZa6b","((?:\\.|[^"\\])*)"/s.exec(text);
    if (!frame) {
      // Boq returns HTTP 200 with a null payload and ErrorInfo in another frame
      // for provider refusals. Name the reason so the runner can stop promptly.
      const reason = /PUBLIC_ERROR_UNUSUAL_ACTIVITY|USER_QUOTA_REACHED/i.exec(text)?.[0];
      if (reason) return { ok: false, error: reason, body: text.slice(0, 300) };
      return { ok: false, error: "ไม่เจอคำตอบของ MZZa6b", body: text.slice(0, 300) };
    }
    const payload=JSON.parse(JSON.parse("\""+frame[1]+"\""));
    const responseRecord=payload?.[3]?.[0];
    const record=Array.isArray(responseRecord?.[0])?responseRecord[0]:responseRecord;
    const mediaId=Array.isArray(record)?String(record[0]||""):"";
    if(!mediaId) {
      if(/USER_QUOTA_REACHED/i.test(JSON.stringify(payload))) return {ok:false,error:"โควตา Google Flow หมด (USER_QUOTA_REACHED)",body:text.slice(0,300)};
      return {ok:false,error:"คำตอบ MZZa6b ไม่มี mediaId",body:text.slice(0,300)};
    }
    return {ok:true,mediaId,mediaName:mediaId,projectId:String(record[1]||projectId),workflowId:String(record[2]||""),model:videoModel,generationId};
  } catch(error) { return {ok:false,error:"อ่านคำตอบของ MZZa6b ไม่ได้: "+(error?.message||error),body:text.slice(0,300)}; }
}

// ------------------------------------------------- Flow extended chain (Boq RPC)
//
// "เพิ่มฉากแบบต่อเนื่อง" asks Flow to keep generating from an existing clip's last
// frame. Flow's own Extended button emits exactly one request for that, and it is
// NOT a member of the aisandbox-pa REST family server/flow-client.mjs calls — it
// is the Boq RPC `fZytfe` on flow.google.com, sent by the page with the same three
// page-only tokens `jHPbke` needs (`at` = SNlM0e, `f.sid` = FdrFJe, `bl` = cfb2h).
// That is why this cannot live with the rest of the generate path on the bridge,
// exactly as room creation cannot.
//
//   POST /_/AiSandboxAngularFrontend/data/batchexecute?rpcids=fZytfe
//        &source-path=/project/<projectId>/scene/<sceneId>&bl=<build>&f.sid=…&rt=c
//   f.req=[[["fZytfe","<request JSON>",null,"generic"]]]&at=<xsrf>
//   -> the fZytfe frame carries […,[[["<mediaId>","<projectId>","<workflowId>",…]]]]
//
// UNLIKE the room RPC, this one DOES carry a reCAPTCHA token: it starts a
// generation, so Flow's own request includes one. It is minted separately
// (ACTION.FLOW_MINT_CAPTCHA) and passed in — never minted here, because minting
// inside this call would spend a token on whichever page happened to answer and
// leave the caller unable to retry with the one it already holds.
//
// The request array is copied from a captured Extended request verbatim, padding
// nulls included. Every slot is a position Flow's parser reads, and "this one
// looks redundant" is not something that can be tested from this side.
//
// There is NO seed slot in it. server/runner.mjs computes a per-hop seed and
// server/flow-client.mjs's signature accepts one, so this is worth saying out
// loud: a `seed` passed in here is DROPPED, because no position in the captured
// request holds one and inventing a slot is how a request starts being rejected
// for reasons nobody can trace. Capture an Extend made with a fixed seed if that
// ever needs to work.
//
// Runs in the MAIN world with no closure over anything in this file: executeScript
// serialises it, so it may reference only its own argument and the page's globals.
async function submitFlowExtendInPage(input) {
  const data = (typeof window !== "undefined" && window.WIZ_global_data) || {};
  const at = String(data.SNlM0e || "");
  const sid = String(data.FdrFJe || "");
  const bl = String(data.cfb2h || "");
  if (!at || !bl) {
    return { ok: false, error: `หน้าเว็บยังไม่มี token (at=${Boolean(at)} bl=${Boolean(bl)}) — ยังไม่ได้ล็อกอิน หรือหน้ายังโหลดไม่เสร็จ (${location.href})` };
  }

  const projectId = String(input?.projectId || "").trim();
  const sourceMediaId = String(input?.sourceMediaId || "").trim();
  const sceneId = String(input?.sceneId || "").trim();
  const prompt = String(input?.prompt || "").trim();
  const captchaToken = String(input?.captchaToken || "").trim();
  const videoModel = String(input?.videoModel || "").trim();
  // Second guard, after the dispatch's named one. The dispatch is what tells the
  // operator WHICH field is missing; this exists because executeScript can be
  // driven from anywhere, and a half-filled request would otherwise come back as
  // an unexplained Flow rejection instead of a local error.
  if (!projectId || !sourceMediaId || !sceneId || !prompt || !captchaToken || !videoModel) {
    return { ok: false, error: "ข้อมูลสำหรับต่อฉากไม่ครบ (page)" };
  }
  // Flow allows two extend hops off one clip, so position is 1 or 2. Clamped
  // rather than rejected: a wrong position costs one oddly-ordered clip, while a
  // throw costs the whole chain after it, and the runner already caps the chain.
  const position = Math.max(1, Math.min(2, Number(input?.position) || 1));

  // 192×108 and 169×192 are the pair the captured requests carry for landscape and
  // portrait. They are ratio hints, not pixel sizes — a portrait clip is not 169px
  // wide — so they are copied as measured rather than "corrected" to 1080×1920.
  const width = input?.aspect === "landscape" ? 192 : 169;
  const height = input?.aspect === "landscape" ? 108 : 192;
  const uuid = () => crypto.randomUUID().toUpperCase();
  const request = [
    [[
      [null, sourceMediaId, width, height],
      [null, null, [[[prompt]]]],
      videoModel,
      1,
      null,
      [sceneId, null, null, null, uuid(), uuid()],
    ]],
    [null, 22, null, null, null, projectId, null, null, null, null, [captchaToken, 1]],
    [uuid(), 1, null, [sceneId, position]],
  ];
  const freq = JSON.stringify([[["fZytfe", JSON.stringify(request), null, "generic"]]]);
  const params = new URLSearchParams({
    rpcids: "fZytfe",
    // The real button sends the scene's own path. Boq echoes it into the RPC
    // context, and it is the only part of the envelope outside the request body
    // that says which scene this extend belongs to.
    "source-path": `/project/${encodeURIComponent(projectId)}/scene/${encodeURIComponent(sceneId)}`,
    bl,
    hl: document.documentElement.lang || "en",
    _reqid: String(Math.floor(Math.random() * 900000) + 100000),
    rt: "c",
  });
  if (sid) params.set("f.sid", sid);

  let text = "";
  try {
    const response = await fetch(`/_/AiSandboxAngularFrontend/data/batchexecute?${params}`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8", "X-Same-Domain": "1" },
      body: `f.req=${encodeURIComponent(freq)}&at=${encodeURIComponent(at)}&`,
    });
    text = await response.text();
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}`, body: text.slice(0, 300) };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }

  try {
    // Same envelope, same trap as jHPbke: the payload is JSON inside a JSON string,
    // so a naive /"(.*?)"/ stops at the first escaped quote and truncates the media
    // id. This pattern walks the escapes instead.
    const extendFrame = /\["wrb\.fr","fZytfe","((?:\\.|[^"\\])*)"/s.exec(text);
    if (!extendFrame) return { ok: false, error: "ไม่เจอคำตอบของ fZytfe", body: text.slice(0, 300) };
    const payload = JSON.parse(JSON.parse(`"${extendFrame[1]}"`));
    const responseRecord = payload?.[3]?.[0];
    const record = Array.isArray(responseRecord?.[0]) ? responseRecord[0] : responseRecord;
    const mediaId = Array.isArray(record) ? String(record[0] || "") : "";
    if (!mediaId) {
      // Out of credit answers 200 with a perfectly well-formed frame that simply
      // carries no media. Reported as its own thing, because "คำตอบไม่มี mediaId"
      // sends whoever reads it hunting a parser bug that is not there.
      if (/USER_QUOTA_REACHED/i.test(JSON.stringify(payload))) {
        return { ok: false, error: "โควตา Google Flow หมด (USER_QUOTA_REACHED) — รอโควตารอบใหม่หรือสลับบัญชี", body: text.slice(0, 300) };
      }
      return { ok: false, error: "คำตอบไม่มี mediaId", body: text.slice(0, 300) };
    }
    return {
      ok: true,
      // mediaId and mediaName are the SAME string under two names on purpose: the
      // bridge polls with `mediaName` (flow-client pollStatus) while this RPC calls
      // it a media id, and either spelling being absent is how a hop that really
      // was submitted gets lost between the two sides.
      mediaId,
      mediaName: mediaId,
      projectId: String(record[1] || projectId),
      workflowId: String(record[2] || ""),
      sceneId: String(record[record.length - 1] || sceneId),
      model: videoModel,
    };
  } catch (error) {
    return { ok: false, error: `อ่านคำตอบของ fZytfe ไม่ได้: ${error?.message || error}`, body: text.slice(0, 300) };
  }
}

/**
 * A tab parked on THIS project's page, ready for a page-side RPC.
 *
 * Not merely "a Flow tab": Flow's root loads a shell that never asks for the
 * project, and the extend RPC is sent with `source-path=/project/<id>/scene/<id>`
 * — the same reason FLOW_MINT_CAPTCHA steers to the project page before waiting
 * for grecaptcha (measured there as "readyState=complete, recaptcha scripts=0" on
 * the root).
 *
 * isFlowAppUrl, not isFlowTabUrl: a labs.google tab passes the latter and carries
 * no WIZ_global_data at all, so it can never answer this.
 */
async function ensureFlowProjectTab(projectId) {
  let tab = await ensureTab(FLOW_PATTERNS, FLOW_URL, { accept: isFlowAppUrl, warmupMs: FLOW_TAB_WARMUP_MS });
  if (isFlowMarketingUrl(tab.url)) {
    await chrome.tabs.update(tab.id, { url: FLOW_URL });
    await waitForComplete(tab.id, 10_000).catch(() => {});
    tab = await chrome.tabs.get(tab.id).catch(() => tab);
  }
  if (!String(tab.url || "").includes(`/project/${projectId}`)) {
    try {
      await chrome.tabs.update(tab.id, { url: `${FLOW_URL}project/${projectId}` });
      // Swallowed: the page tokens are read at the moment of use inside the RPC,
      // so a load that reports late still works — while throwing here would lose a
      // hop the chain cannot regenerate.
      await waitForComplete(tab.id, 15_000).catch(() => {});
      tab = await chrome.tabs.get(tab.id).catch(() => tab);
    } catch { /* stay on whatever page this is; the RPC reports what it found */ }
  }
  return tab;
}

/**
 * Buyer review videos, with ref4's product-page fallback.
 *
 * The fallback is the part that actually makes this work, and leaving it out is
 * why the first version came back "สแกนรีวิว 0 รายการ" for every product.
 * `get_ratings` is served differently depending on what page is asking: fired
 * from the Shopee home page it answers 200 with an EMPTY ratings array (or an
 * error code like 903099), and fired from the product's own page it answers
 * properly. `fetch()` cannot fake that — Referer is a forbidden header, so the
 * browser drops any we set. The only way to have the right referer is to
 * genuinely be on the right page.
 *
 * So: try where we are, and if that comes back empty or refused, navigate the
 * tab to the product and ask again. Ported from ref4/shopee-finder
 * (src/background.js fetchReviews).
 */
async function fetchReviewsWithFallback(tabId, data) {
  const productUrl = `https://shopee.co.th/product/${data.shopid}/${data.itemid}`;

  const ask = () => askTab(tabId, { bsp: "shopee.reviews", data }, SHOPEE_ASK);

  let out = null;
  let firstError = "";
  try {
    out = await ask();
  } catch (err) {
    firstError = err.message;
  }

  // "Scanned nothing" is the signature of asking from the wrong page — a product
  // with genuinely no reviews still reports the ratings it scanned.
  const emptyScan = out && !out.scannedRatings;
  if (out && !emptyScan) return out;

  await chrome.tabs.update(tabId, { url: productUrl, active: false });
  await waitForComplete(tabId);
  // Shopee's PDP finishes "loading" before its client-side session wiring is up;
  // asking immediately gets the same empty answer the navigation was meant to fix.
  await wait(1500);

  try {
    return await ask();
  } catch (err) {
    // Report the SECOND failure — it happened on the page that was supposed to
    // work, so it is the one worth acting on.
    throw new Error(firstError && firstError !== err.message
      ? `${err.message} (ก่อนหน้านี้: ${firstError})`
      : err.message);
  }
}

let shopeeScanChain = Promise.resolve();
function serializeShopeeScan(fn) {
  const run = shopeeScanChain.then(fn, fn);
  shopeeScanChain = run.then(() => {}, () => {});
  return run;
}

function isShopeeVerify(url) {
  const s = String(url || "");
  return s.includes("/verify/captcha") || s.includes("/verify/traffic") ||
    s.includes("anti_bot_tracking") || s.includes("scene=crawler");
}

/** Scrape a product by NAVIGATING a warm, logged-in Shopee tab to its page and reading
 *  the get_pc response the page fetched itself — no bot-looking crafted API call. If
 *  Shopee shows a verify/captcha page instead, bring it forward and raise a blocking
 *  error so the render-service pauses the job for the operator to solve it, then resume. */
async function bringTabForward(tabId, { focusWindow = true } = {}) {
  try {
    await chrome.tabs.update(tabId, { active: true });
    const t = await chrome.tabs.get(tabId);
    // focusWindow:false → make the tab ACTIVE in its window (so Chrome keeps rendering it and
    // the in-page SPA navigation isn't throttled) but do NOT pull the browser window in front
    // of whatever the operator is doing. The Shopee scan uses this so it stops stealing focus.
    if (focusWindow && Number.isInteger(t.windowId)) await chrome.windows.update(t.windowId, { focused: true });
    return t;
  } catch { return null; }
}

function pageSpaClick(shopid, itemid) {
  const target = "/product/" + shopid + "/" + itemid;
  if (!location.pathname.includes(target)) {
    const a = document.createElement("a");
    a.href = target;
    a.setAttribute("data-sqe", "link");
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { a.remove(); }, 0);
  }
  return { url: location.href };
}
// Cheap "did the SPA land on the product page yet?" — checks the URL only, NO API call
// (so we never hammer get_pc while waiting, which is what got the account flagged).
function pageLandedCheck(shopid, itemid) {
  if (/\/verify\//.test(location.href)) return { verify: true, url: location.href };
  const target = "/product/" + shopid + "/" + itemid;
  return { onProduct: location.pathname.includes(target), url: location.href };
}
// DOM-only product scrape (videostoryboard method) — NO API call, so it never trips
// Shopee's anti-bot / get_pc flag. Reads the product gallery straight off the rendered
// page: susercontent images, naturalWidth/Height >= 300 (drops icons), and scoped to the
// TOP region of the page (rect.top small) so recommendation/other-shop photos further
// down are excluded. Self-contained (runs in MAIN world via executeScript).
function pageScrapeProduct(shopid, itemid) {
  if (/\/verify\//.test(location.href)) return { verify: true, url: location.href };
  const target = "/product/" + shopid + "/" + itemid;
  if (!location.pathname.includes(target)) return { pending: true, url: location.href };
  const HOST = /susercontent\.com/i;
  const norm = function (u) {
    try { const x = new URL(u, location.href); if (HOST.test(x.hostname)) { x.search = ""; x.pathname = x.pathname.replace(/@.*$/, "").replace(/_tn(\.[a-z0-9]+)?$/i, "$1"); } return x.toString(); } catch (e) { return u; }
  };
  const raw = Array.prototype.slice.call(document.querySelectorAll("img")).map(function (i) {
    const r = i.getBoundingClientRect();
    return { src: i.currentSrc || i.src, productAlt: /^Product image\s/i.test(i.alt || ''), w: i.naturalWidth || 0, h: i.naturalHeight || 0,
      displayW: r.width || 0, displayH: r.height || 0, left: r.left || 0,
      videoCover: /_cover(?:@|\.|\?|$)/i.test(i.currentSrc || i.src || ''),
      excluded: /avatar|profile|banner|overlay|promotion|กรอบ|โปรไฟล์/i.test([i.alt, i.className, i.getAttribute?.('data-testid')].join(' ')) ||
        /_cover(?:@|\.|\?|$)/i.test(i.currentSrc || i.src || '') ||
        !!i.closest?.('[data-testid*="video"], [data-sqe*="video"]'),
      top: (r ? r.top : 99999) + (window.scrollY || 0) };
  }).filter(function (c) { return c.src && HOST.test(c.src); }).map(function (c) { c.src = norm(c.src); return c; });
  // Find the thumbnail strip directly below a large product image. Geometry is
  // independent of Shopee's generated CSS classes; never include the variation
  // buttons to its right, avatars, or recommendation cards below the product.
  const mains = raw.filter(c => !c.excluded && c.displayW >= 250 && c.displayH >= 250 && c.top < 1200);
  let strip = [];
  for (const main of mains.sort((a, b) => a.left - b.left || a.top - b.top)) {
    const bottom = main.top + main.displayH;
    const thumbs = raw.filter(c => !c.excluded && !raw.some(v => v.videoCover &&
      Math.abs(v.left - c.left) < 8 && Math.abs(v.top - c.top) < 8 &&
      Math.abs(v.displayW - c.displayW) < 8) && c.displayW >= 45 && c.displayW <= 140 &&
      c.displayH >= 45 && c.displayH <= 140 && c.left >= main.left - 8 &&
      c.left + c.displayW <= main.left + main.displayW + 8 &&
      c.top >= bottom - 8 && c.top <= bottom + 100);
    if (thumbs.length >= 1) {
      const rowTop = Math.min(...thumbs.map(c => c.top));
      strip = thumbs.filter(c => Math.abs(c.top - rowTop) < 20 && c.w > 0 && c.h > 0).sort((a, b) => a.left - b.left);
      // Shopee renders a promotion frame as a SECOND img on top of the first
      // thumbnail. It has the same bounds but no descriptive class/alt. Keep
      // the base image (first in DOM order) once per thumbnail slot, not every img.
      strip = strip.filter((c, index, row) => !row.slice(0, index).some(p =>
        Math.abs(p.left - c.left) < Math.min(p.displayW, c.displayW) * 0.5 &&
        Math.abs(p.top - c.top) < Math.min(p.displayH, c.displayH) * 0.5));
      if (strip.length >= 1) break;
      strip = [];
    }
  }
  const best = new Map();
  raw.forEach(function (c) { const p = best.get(c.src); if (!p || c.w * c.h > p.w * p.h) best.set(c.src, c); });
  const uniq = Array.from(best.values());
  const big = uniq.filter(function (c) { return !c.excluded && c.w >= 300 && c.h >= 300 && c.displayW >= 250 && c.displayH >= 250; });
  const gallery = big.filter(function (c) { return c.top < 1200; }).sort(function (a, b) { return a.top - b.top; });
  let images = [...new Set(strip.map(c => c.src))].slice(0, 10);
  // Accessible product-gallery images remain identifiable even when browser zoom
  // makes the thumbnail geometry smaller than our desktop thresholds.
  if (!images.length) images = [...new Set(raw.filter(c => c.productAlt && !c.excluded &&
    c.w > 0 && c.h > 0 && c.top < 1200).map(c => c.src))].slice(0, 10);
  const meta = function (p) { const m = document.querySelector('meta[property="' + p + '"]') || document.querySelector('meta[name="' + p + '"]'); return m ? m.content : null; };
  // Product metadata can supply the full-size image even before lazy-loaded pixels
  // arrive. Only trust it when its URL identifies THIS product, not a stale SPA page.
  const metaUrl = meta('og:url') || '';
  const identifiesProduct = function (u) {
    try {
      const p = new URL(u, location.href).pathname;
      return p === target || p === target + '/' || p.endsWith('-i.' + shopid + '.' + itemid);
    } catch { return false; }
  };
  const ogImage = meta('og:image');
  if (!images.length && identifiesProduct(metaUrl) && ogImage) {
    try {
      const u = new URL(ogImage, location.href);
      if (u.protocol === 'https:' && /(^|\.)susercontent\.com$/i.test(u.hostname) &&
          !/_cover(?:@|\.|\?|$)/i.test(u.href)) images = [norm(u.href)];
    } catch { /* wait for the rendered gallery */ }
  }
  // Last resort: the page rendered large product image(s) but the thumbnail STRIP
  // couldn't be located (some product layouts differ — e.g. a single-image product).
  // Fall back to the big product-gallery images (already excludes banners/promo/cover)
  // so a valid product still scrapes instead of failing with imageCount>0 &
  // galleryCount>0 but images=[] (the "อ่านรูปสินค้าไม่ได้" the operator hit).
  if (!images.length && gallery.length) {
    images = [...new Set(gallery.map((c) => c.src))].slice(0, 10);
  }
  const h1el = document.querySelector("h1");
  const h1 = h1el ? h1el.textContent.trim() : "";
  const title = (document.title || "").replace(/\s*\|\s*Shopee.*$/i, "").trim();
  const name = h1 || title || meta("og:title") || "";
  if (!name || !images.length) return { noData: true, ready: document.readyState === "complete", url: location.href, imageCount: raw.length, galleryCount: gallery.length, hasName: !!name };
  return { ok: true, product: {
    itemid: String(itemid), shopid: String(shopid),
    name: name, description: meta("og:description") || "",
    images: images, image: images[0] || "", price: 0,
  } };
}
function runInPage(tabId, func, args) {
  let timer;
  return Promise.race([
    chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func, args })
      .then((res) => (res && res[0] && res[0].result) || null),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Shopee อ่านหน้าไม่ตอบกลับ: ${func.name} — รีเฟรชแท็บสินค้าแล้วลองใหม่`)), 8000); }),
  ]).finally(() => clearTimeout(timer));
}

async function scrapeProductByNavigation({ shopid, itemid, url }) {
  if (!shopid || !itemid) throw new Error("ไม่มี shopid/itemid ของสินค้า");
  const tab = await ensureTab(SHOPEE_PATTERNS, SHOPEE_URL);
  // The scan MUST run with the Shopee tab ACTIVE in its window (a truly backgrounded tab is
  // throttled by Chrome, so the in-page SPA <a>.click() below doesn't navigate — the symptom:
  // "อ่านหน้าไม่ตอบกลับ: pageSpaClick"). But do NOT focus the browser WINDOW (focusWindow:false)
  // — the operator asked that a scan stop yanking the whole browser in front of their other work.
  await bringTabForward(tab.id, { focusWindow: false });
  let fresh = await chrome.tabs.get(tab.id);
  const cur = String(fresh.url || "");
  // Need a live Shopee SPA page for the in-page link click. If on the verify dead-end,
  // affiliate host, or off-site, do ONE safe full load of home first (only direct
  // /product/ loads get flagged, not home).
  const onApp = /(^|\.)shopee\.co\.th\//.test(cur) && !/\/verify\//.test(cur) && !/affiliate\./.test(cur);
  if (!onApp) {
    await chrome.tabs.update(tab.id, { url: SHOPEE_URL });
    await waitForComplete(tab.id, 45_000);
  }
  // 1) SPA-navigate to the product via an in-page <a> click (client-side; not flagged).
  await runInPage(tab.id, pageSpaClick, [String(shopid), String(itemid)]);
  // 2) Wait for the SPA to actually be ON the product page — polling the URL ONLY, never
  //    the API (hammering get_pc while waiting is what got the account flagged). Shopee's
  //    client-side routing can lag, so be patient (up to 22s) rather than fail a slow load.
  const landDeadline = Date.now() + 22_000;
  let landed = false, last = {};
  while (Date.now() < landDeadline) {
    await new Promise((r) => setTimeout(r, 700));
    // URL readiness belongs to Chrome, not page JS (which may be busy navigating).
    const currentTab = await chrome.tabs.get(tab.id);
    const currentUrl = new URL(currentTab.url || SHOPEE_URL);
    const targetPath = `/product/${shopid}/${itemid}`;
    const st = { url: currentUrl.href, verify: /\/verify\//.test(currentUrl.pathname),
      onProduct: currentUrl.pathname === targetPath || currentUrl.pathname === targetPath + '/' };
    last = st;
    if (st.verify) { landed = false; break; }
    if (st.onProduct) { landed = true; break; }
  }
  // 3) On the product page → wait for it to FINISH loading its product data, THEN
  //    DOM-scrape (videostoryboard method, NO API call so nothing trips the anti-bot /
  //    get_pc flag). All DOM-only, so polling is safe. Be patient with a slow Shopee:
  //    keep retrying until the gallery appears or an overall deadline. Crucially we tell
  //    "page still loading/navigating" (keep waiting) apart from "page settled but has no
  //    product data" (a genuinely empty/blocked page — give up a bit sooner so one dead
  //    product doesn't burn the whole budget).
  if (landed) {
    await bringTabForward(tab.id, { focusWindow: false });
    const scrapeDeadline = Date.now() + 30_000;
    let settledEmpty = 0;
    let firstTry = true;
    while (Date.now() < scrapeDeadline) {
      await new Promise((r) => setTimeout(r, firstTry ? 1500 : 1200));
      firstTry = false;
      const res = (await runInPage(tab.id, pageScrapeProduct, [String(shopid), String(itemid)])) || {};
      last = res;
      if (res.ok && res.product && Array.isArray(res.product.images) && res.product.images.length) return res.product;
      if (res.verify) break;
      // pending = SPA still routing; ready === false = document still loading → keep
      // waiting without counting it as a failed settle.
      if (res.pending || res.ready === false) { settledEmpty = 0; continue; }
      // Page has finished loading but no gallery yet — usually lazy images still arriving.
      // Allow several more passes, then stop early rather than wait out the full deadline.
      settledEmpty += 1;
      if (settledEmpty >= 10) break;
    }
  }
  // Blocked / challenge / no data — bring the tab forward so the operator can browse to
  // the product manually (pass any Shopee verification), then pause the job.
  fresh = (await bringTabForward(tab.id)) || fresh;
  const finalUrl = String(fresh?.url || "");
  // Treat it as a verification challenge if the scrape saw /verify, OR the tab actually
  // ended up on a Shopee anti-bot page (/verify/captcha, /verify/traffic, anti_bot_tracking,
  // scene=crawler_item). Otherwise Shopee's challenge can slip through as a generic
  // "อ่านรูปสินค้าไม่ได้" — which the desktop app treats as a missing product and keeps
  // firing the queue at the wall instead of PAUSING for the operator to solve the captcha.
  const isVerify = !!last.verify || isShopeeVerify(finalUrl);
  throw new Error(
    (isVerify ? "Shopee ให้ยืนยันตัวตน (captcha/anti_bot) — ยืนยันตัวตนในแท็บ Shopee แล้วกด 'ทำงานต่อ'" :
      "Shopee อ่านรูปสินค้าไม่ได้ — รอให้รูปสินค้าปรากฏในแท็บ Shopee แล้วกด 'ทำงานต่อ'") +
    " · รายละเอียด: " + JSON.stringify(last) + " · หน้า: " + finalUrl
  );
}

// ------------------------------------------------------------------ dispatch
async function dispatch(command) {
  const { action, data } = command;

  switch (action) {
    case ACTION.PING:
      return { pong: true, version: VERSION };

    case ACTION.STATUS:
      return { sites: await siteStatus() };

    case ACTION.SHOPEE_SEARCH: {
      const tab = await shopeeTab();
      return askTab(tab.id, { bsp: "shopee.search", data }, SHOPEE_ASK);
    }

    case ACTION.SHOPEE_PRODUCT: {
      // Resolving a short link is a navigation, not an API call: open it in a
      // background tab, read where it landed, then close it.
      if (data.resolveUrl) return resolveShortLink(data.resolveUrl);
      return serializeShopeeScan(() => scrapeProductByNavigation(data));
    }

    case ACTION.SHOPEE_REVIEWS: {
      // get_ratings lives on the www origin, NOT affiliate — same tab as search.
      const tab = await shopeeTab();
      return fetchReviewsWithFallback(tab.id, data);
    }

    case ACTION.SHOPEE_OFFER: {
      // MUST run in a tab on the affiliate origin — see AFFILIATE_PATTERNS below.
      const tab = await affiliateTab();
      return askTab(tab.id, { bsp: "shopee.offer", data }, SHOPEE_ASK);
    }

    case ACTION.SHOPEE_OFFER_ITEM:
      return offerItemDetail(data);

    case ACTION.FLOW_ENSURE_TAB: {
      // Opened in the BACKGROUND (ensureTab defaults active:false) — a real,
      // signed-in Flow tab scores a clean reCAPTCHA whether or not the operator is
      // looking at it, and there is no UI left to click. Pulling them to the page
      // also tempts a fresh sign-in, which rotates the session token and
      // invalidates the cookie a running job is already holding.
      let tab = await ensureTab(FLOW_PATTERNS, FLOW_URL, { accept: isFlowTabUrl, warmupMs: FLOW_TAB_WARMUP_MS });

      // Parked on the marketing page: steer back to the app and wait, because a
      // token minted on /about can never succeed.
      if (isFlowMarketingUrl(tab.url)) {
        await chrome.tabs.update(tab.id, { url: FLOW_URL });
        await waitForComplete(tab.id, 10_000).catch(() => {});
        tab = await chrome.tabs.get(tab.id);
      }

      // Reported rather than thrown: the caller only needs to know a tab exists,
      // and what is missing is more useful as a label than as a failure.
      const probe = await probeFlowTab(tab.id);
      return { ok: true, tabId: tab.id, url: tab.url || "", ...probe };
    }

    case ACTION.FLOW_HARVEST_COOKIES: {
      // The Flow session lives in an HttpOnly NextAuth cookie — page JS (even a
      // MAIN-world script) cannot read it; only chrome.cookies can. The bridge
      // uses it as the Cookie header for its own calls to labs.google, which is
      // still where the API lives: the PAGE moved to flow.google.com, the API did
      // not move with it.
      //
      // The tab is ensured BEFORE reading, because a browser that has never had a
      // Flow tab open has no cookie to find, and a freshly opened one needs a beat
      // before its cookie is set.
      let tab = await ensureTab(FLOW_PATTERNS, FLOW_URL, { accept: isFlowTabUrl, warmupMs: FLOW_TAB_WARMUP_MS });
      if (isFlowMarketingUrl(tab.url)) {
        await chrome.tabs.update(tab.id, { url: FLOW_URL });
        await waitForComplete(tab.id, 10_000).catch(() => {});
        tab = await chrome.tabs.get(tab.id);
      }

      let cookieHeader = "";
      for (let attempt = 0; attempt < 8 && !cookieHeader; attempt += 1) {
        cookieHeader = await harvestFlowCookieHeader();
        if (!cookieHeader) await wait(attempt === 0 ? 400 : 900);
      }

      // Still nothing: nobody has been to labs.google in this profile, so NextAuth
      // has never issued a session here. Go there once — signed in, it hands out
      // the cookie on the way through and redirects to the app. This is the step
      // the operator was doing by hand.
      //
      // A THROWAWAY tab, not the app tab: navigating the shared Flow tab away and
      // back costs its warm-up and pulls the page out from under anything minting
      // at the same time.
      if (!cookieHeader) {
        const authTab = await chrome.tabs.create({ url: FLOW_AUTH_URL, active: false }).catch(() => null);
        if (authTab?.id != null) {
          try {
            await waitForComplete(authTab.id, 30_000).catch(() => {});
            for (let attempt = 0; attempt < 6 && !cookieHeader; attempt += 1) {
              cookieHeader = await harvestFlowCookieHeader();
              if (!cookieHeader) await wait(700);
            }
            if (cookieHeader) {
              await bridge.sendLog("ขอ session ของ Flow จาก labs.google ให้แล้ว").catch(() => {});
            }
          } finally {
            await chrome.tabs.remove(authTab.id).catch(() => { /* already closed */ });
          }
        }
      }

      if (!cookieHeader) {
        // Bring the tab forward: this always means a human has to sign in, and a
        // background tab gives them nothing to act on.
        try {
          await chrome.tabs.update(tab.id, { active: true });
          const fresh = await chrome.tabs.get(tab.id);
          if (Number.isInteger(fresh.windowId)) await chrome.windows.update(fresh.windowId, { focused: true });
        } catch { /* best effort — the error below still says what to do */ }
        // Say WHICH cookie is missing and what the browser DOES have. "not found"
        // on its own sent this session down the wrong path for an hour: signed
        // into Google but not into Flow reads identically to signed into neither,
        // and the two are fixed differently.
        const report = await flowCookieReport();
        const where = Object.entries(report.perDomain)
          .map(([d, names]) => `${d}: ${names.length ? names.join(",") : "ไม่มี"}`).join(" · ");
        throw new Error("ไม่พบ session cookie ของ Flow (next-auth) — เปิด labs.google/fx/tools/flow"
          + " ให้แล้วแต่ยังไม่ได้ session · ล็อกอินในแท็บที่เปิดไว้แล้วลองใหม่"
          + ` [${where} · Google SSO ${report.ssoCount} คุกกี้`
          + `${report.ssoCount ? " — ล็อกอิน Google แล้วแต่ Flow ยังไม่ออก session ให้" : ""}]`);
      }
      const ssoHeader = await harvestGoogleSsoHeader();
      // Two headers, not one. `cookieHeader` is the credential; `cookieHeaderFull`
      // is it plus Google's SSO set, which some Flow endpoints want and which the
      // reference implementation sends as a separate "inject" payload.
      return { cookieHeader, cookieHeaderFull: [cookieHeader, ssoHeader].filter(Boolean).join("; ") };
    }

    case ACTION.FLOW_ROOM_CREATE: {
      // Runs INSIDE the Flow page: same origin, same cookies, and the three page
      // tokens the RPC needs (`at`, `f.sid`, `bl`) are read at the moment of use,
      // so nothing can go stale between reading them and sending. Ported from
      // ref1's createFlowRoomInPage.
      // isFlowAppUrl, not isFlowTabUrl: a labs.google tab satisfies the latter
      // and carries no grecaptcha and no WIZ_global_data, so accepting one here
      // aims at a page that can never answer.
      let tab = await ensureTab(FLOW_PATTERNS, FLOW_URL, { accept: isFlowAppUrl, warmupMs: FLOW_TAB_WARMUP_MS });
      if (isFlowMarketingUrl(tab.url)) {
        await chrome.tabs.update(tab.id, { url: FLOW_URL });
        await waitForComplete(tab.id, 15_000).catch(() => {});
        tab = await chrome.tabs.get(tab.id);
      }
      const [hit] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "MAIN",
        func: createFlowRoomInPage,
        args: [typeof data?.title === "string" && data.title ? data.title : "GenClip"],
      });
      const out = hit?.result;
      if (!out?.ok) {
        throw new Error(`สร้างห้อง Flow ไม่สำเร็จ: ${out?.error || "ไม่มีคำตอบจากหน้าเว็บ"}`
          + ` (${tab.url || "?"})`
          + (out?.body ? ` [${String(out.body).slice(0, 140)}]` : ""));
      }
      return { projectId: out.projectId };
    }

    case ACTION.FLOW_MINT_CAPTCHA: {
      // One hop from the worker into the page (chrome.scripting.executeScript,
      // world:"MAIN"), never a content-script relay: a relay adds two listeners
      // that can be stale after a reload, each with its own timeout, and any weak
      // link hangs the whole thing.
      // isFlowAppUrl, not isFlowTabUrl: a labs.google tab satisfies the latter
      // and carries no grecaptcha and no WIZ_global_data, so accepting one here
      // aims at a page that can never answer.
      let tab = await ensureTab(FLOW_PATTERNS, FLOW_URL, { accept: isFlowAppUrl, warmupMs: FLOW_TAB_WARMUP_MS });
      if (isFlowMarketingUrl(tab.url)) {
        await chrome.tabs.update(tab.id, { url: FLOW_URL });
        await waitForComplete(tab.id, 10_000).catch(() => {});
        tab = await chrome.tabs.get(tab.id);
      }
      const captchaAction = typeof data?.action === "string" && data.action ? data.action : "VIDEO_GENERATION";
      const projectId = typeof data?.projectId === "string" ? data.projectId : "";

      // Flow's root page never loads reCAPTCHA — only a project page does. Waiting
      // on the root is waiting for something that is not coming, which is exactly
      // what "readyState=complete, recaptcha scripts=0" was telling us.
      const projectUrl = projectId ? `${FLOW_URL}project/${projectId}` : "";
      if (projectUrl && !String(tab.url || "").includes(`/project/${projectId}`)) {
        try {
          await chrome.tabs.update(tab.id, { url: projectUrl });
          await waitForComplete(tab.id, 15_000).catch(() => {});
          tab = await chrome.tabs.get(tab.id);
        } catch { /* the wait below still gets its chance on whatever page this is */ }
      }

      let state = await waitForRecaptcha(tab.id, 20_000);
      if (!state.hasRecaptcha) {
        // The app can settle on a view that never asks for reCAPTCHA. Bouncing the
        // tab through a different URL and back makes it load the app fresh, which
        // is what the Blue Viral extension's refreshCharacterCaptcha does.
        try {
          await chrome.tabs.update(tab.id, { url: `${FLOW_URL}?reload=1` });
          await waitForComplete(tab.id, 10_000).catch(() => {});
          await chrome.tabs.update(tab.id, { url: projectUrl || FLOW_URL });
          await waitForComplete(tab.id, 10_000).catch(() => {});
        } catch { /* the second wait still gets its chance */ }
        state = await waitForRecaptcha(tab.id, 20_000);
      }
      if (!state.hasRecaptcha) {
        // Everything known about the page goes in the message: which URL, whether
        // it finished loading, and whether it pulled any reCAPTCHA script at all.
        // "0 scripts" means this page never will; a positive count means it is
        // still coming and the wait was simply too short.
        if (state.signedIn === false) {
          try {
            await chrome.tabs.update(tab.id, { active: true });
            const fresh = await chrome.tabs.get(tab.id);
            if (Number.isInteger(fresh.windowId)) await chrome.windows.update(fresh.windowId, { focused: true });
          } catch { /* the message below still says what to do */ }
          throw new Error("ยังไม่ได้ล็อกอิน flow.google.com — แท็บเปิดให้แล้ว ล็อกอินแล้วลองใหม่"
            + ` (${state.href || tab.url || "?"})`);
        }
        throw new Error(`grecaptcha.enterprise not ready at ${state.href || tab.url || "?"}`
          + (projectId ? "" : " (ไม่ได้ส่ง projectId มา — Flow โหลด reCAPTCHA เฉพาะในหน้าโปรเจกต์)")
          + ` (readyState=${state.ready || "?"}, recaptcha scripts=${state.scripts}`
          + `, signedIn=${state.signedIn}, title="${state.title}")`
          + (state.error ? ` [${state.error}]` : ""));
      }

      let lastError = "reCAPTCHA Enterprise is not ready";
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const results = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            world: "MAIN",
            func: mintRecaptchaInPage,
            args: [RECAPTCHA_SITE_KEY, captchaAction],
          });
          const result = results?.[0]?.result;
          if (typeof result?.token === "string" && result.token) return { token: result.token };
          lastError = result?.error || lastError;
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
        }
        if (attempt === 0) await wait(2_000);
      }
      throw new Error(lastError);
    }


    case ACTION.FLOW_VIDEO_SUBMIT: {
      const fields = { projectId: String(data?.projectId || "").trim(), prompt: String(data?.prompt || "").trim(), captchaToken: String(data?.captchaToken || "").trim(), videoModel: String(data?.videoModel || "").trim() };
      const referenceMediaIds = Array.isArray(data?.referenceMediaIds) ? data.referenceMediaIds.map((id) => String(id || "").trim()).filter(Boolean) : [];
      const missing = Object.entries(fields).filter(([, value]) => !value).map(([name]) => name);
      if (!referenceMediaIds.length) missing.push("referenceMediaIds");
      if (missing.length) throw new Error("ข้อมูลสำหรับสร้างวิดีโอไม่ครบ: ขาด " + missing.join(", "));
      const tab = await ensureFlowProjectTab(fields.projectId);
      const [hit] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", func: submitFlowVideoInPage, args: [{ ...fields, referenceMediaIds, aspect: data?.aspect }] });
      const out = hit?.result;
      if (!out?.ok || !out.mediaId) throw new Error("สร้างวิดีโอใน Flow ไม่สำเร็จ: " + (out?.error || "ไม่มีคำตอบจากหน้าเว็บ") + " (" + (tab.url || "?") + ")" + (out?.body ? " [" + String(out.body).replace(/\s+/g, " ").slice(0, 140) + "]" : ""));
      return out;
    }

    case ACTION.FLOW_EXTEND_SUBMIT: {
      // Validated HERE, before a tab is touched. A request missing `sceneId` and a
      // request with a stale captcha both come back from Flow as the same shrug,
      // and the operator cannot tell them apart; naming the field costs one line
      // and is the difference between a thirty-second fix and another capture
      // session. Doing it first also means an incomplete request never navigates
      // the operator's tab or spends a minted token.
      const fields = {
        projectId: String(data?.projectId || "").trim(),
        sourceMediaId: String(data?.sourceMediaId || "").trim(),
        sceneId: String(data?.sceneId || "").trim(),
        prompt: String(data?.prompt || "").trim(),
        captchaToken: String(data?.captchaToken || "").trim(),
        videoModel: String(data?.videoModel || "").trim(),
      };
      const missing = Object.entries(fields).filter(([, value]) => !value).map(([name]) => name);
      if (missing.length) {
        throw new Error(`ข้อมูลสำหรับต่อฉาก (Extended) ไม่ครบ: ขาด ${missing.join(", ")}`);
      }

      const tab = await ensureFlowProjectTab(fields.projectId);
      const [hit] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "MAIN",
        func: submitFlowExtendInPage,
        // Passed as ONE object rather than positionally: this argument is
        // serialised across the world boundary, and six same-typed strings in a row
        // is a swap waiting to happen — sourceMediaId and sceneId in the wrong
        // order would still submit, and would extend the wrong clip.
        args: [{ ...fields, position: data?.position, aspect: data?.aspect }],
      });
      const out = hit?.result;
      if (!out?.ok || !out.mediaId) {
        throw new Error(`ต่อฉากใน Flow ไม่สำเร็จ: ${out?.error || "ไม่มีคำตอบจากหน้าเว็บ"}`
          + ` (${tab.url || "?"})`
          + (out?.body ? ` [${String(out.body).replace(/\s+/g, " ").slice(0, 140)}]` : ""));
      }
      return out;
    }

    default:
      throw new Error(`ไม่รู้จักคำสั่ง ${action}`);
  }
}

/**
 * One product's affiliate commission, taken from the offer page itself.
 *
 * There is no by-item-id endpoint to call — see the long comment in
 * content/shopee-api.js. So this does what ref5/Shop Tool does: navigate a tab to
 * the product's own offer page, let the page make its request, and read the
 * response the MAIN-world helper captured on the way past.
 *
 * The tab is opened in the BACKGROUND and closed afterwards. A dedicated
 * throwaway tab rather than reusing the operator's affiliate tab, because this
 * navigates — hijacking a tab they were reading, once per product, for a run that
 * can be dozens of products long, is not a reasonable thing to do to someone.
 */
async function offerItemDetail(data) {
  const itemid = String(data?.itemid || "");
  if (!itemid) throw new Error("ต้องมี itemid");
  const url = `https://affiliate.shopee.co.th/offer/product_offer/${itemid}?utm_content=genclip`;

  const tab = await chrome.tabs.create({ url, active: false });
  try {
    await waitForComplete(tab.id, 45_000);
    // A verify wall replaces the document, so the offer page never loads and there
    // is nothing to capture. Say which it was rather than reporting an empty result.
    const fresh = await chrome.tabs.get(tab.id);
    if (/\/verify\/(captcha|traffic)/.test(fresh.url || "")) {
      return { itemid, payload: null, verified: true };
    }
    return await askTab(tab.id, { bsp: "shopee.offerItem", data: { itemid } }, SHOPEE_ASK);
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}

async function resolveShortLink(url) {
  const tab = await chrome.tabs.create({ url, active: false });
  try {
    await waitForComplete(tab.id, 30_000);
    const fresh = await chrome.tabs.get(tab.id);
    return { url: fresh.url || url };
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}

// ------------------------------------------------------------------ poll loop
async function loop() {
  if (looping) return;
  looping = true;
  try {
    for (;;) {
      const port = await ensureConnected();
      if (!port) { await sleep(5000); continue; }

      let command;
      try {
        command = await bridge.pollCommand();
      } catch {
        // Bridge restarted or moved ports — rediscover on the next pass.
        await sleep(2000);
        continue;
      }
      if (!command) continue;   // poll window expired; immediately re-poll

      try {
        const result = await dispatch(command);
        // Some commands report the wall in their RESULT rather than by throwing —
        // the offer browse keeps the pages it managed to read and sets `verified`.
        // Same wall, same response.
        if (result?.verified) await recycleWorkTabs("Shopee ขอยืนยันตัวตน");
        await bridge.sendResult(command.id, result);
      } catch (err) {
        if (isShopeeWall(err?.message)) await recycleWorkTabs(err.message);
        await bridge.sendError(command.id, err);
      }
    }
  } finally {
    looping = false;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------- tiktok lane
// A SECOND long-poll, on its own channel. The bridge queues Shopee/Flow and TikTok
// separately (see the lane comment in server/ext-link.mjs), so one poll would only
// ever drain one of them and the other queue would sit there full.
//
// The TikTok work itself is lib/tiktok-core.js — byte-identical to the copy in
// extension-tiktok/. This extension exists so a Chrome profile installs ONE
// GenClip extension: the account page identifies a profile by its extension's
// installId, and two installs in one profile would report as two browsers.
let tiktokLooping = false;

async function tiktokLoop() {
  if (tiktokLooping) return;
  tiktokLooping = true;
  try {
    for (;;) {
      if (!bridge.baseUrl()) { await sleep(3000); continue; }
      const who = await tiktok.identity();
      await bridge.helloOn(CHANNEL.TIKTOK, {
        installId: who.installId,
        label: who.label,
        version: VERSION,
        sites: { tiktok: { ok: await tiktok.signedIn() } },
      });

      let command;
      try {
        command = await bridge.pollCommand(CHANNEL.TIKTOK, who.installId);
      } catch {
        await sleep(2000);
        continue;
      }
      if (!command) continue;

      try {
        await bridge.sendResult(command.id, await tiktok.execute(command, ACTION, VERSION));
      } catch (err) {
        await bridge.sendError(command.id, err);
      }
    }
  } finally {
    tiktokLooping = false;
  }
}

// ------------------------------------------------------------------ lifecycle

/**
 * Open both Shopee tabs and leave them open, rather than opening one the first
 * time a command happens to need it.
 *
 * Every Shopee call has to run inside a tab on the right origin — www for search,
 * PDP and reviews; affiliate for commission — because those requests only carry
 * the session cookie when they come from the page itself. Opening the tabs lazily
 * meant the first call of a run paid for a page load, and a burst of
 * open-work-close is a stranger traffic pattern than a tab that is simply there.
 *
 * Both open in the BACKGROUND. They are plumbing, not somewhere the operator is
 * meant to look, and pulling focus to Shopee mid-task is its own annoyance.
 */
/** Does this failure mean Shopee put a wall up, rather than something being broken? */
function isShopeeWall(message) {
  return /verify|captcha|ยืนยันตัวตน|903099|HTTP 403/i.test(String(message || ""));
}

/**
 * Throw both work tabs away and open fresh ones.
 *
 * A tab that has met the verify page is not a tab that will work again: it is
 * sitting on a challenge document, its content scripts are gone with the old
 * page, and every later request from it meets the same wall. ref4/shopee-finder
 * reaches the same conclusion from the other direction — its reopenOfferTab()
 * replaces the tab outright rather than trying to navigate it back.
 *
 * BOTH are recycled even though only one hit the wall: they share the session, so
 * a challenge served to one is a challenge the other is about to meet.
 */
let recyclingTabs = false;

async function recycleWorkTabs(why = "") {
  if (recyclingTabs) return;
  recyclingTabs = true;
  try {
    const stale = await chrome.tabs.query({ url: SHOPEE_ANY_PATTERNS });
    await bridge.sendLog(
      `Shopee: ปิดแท็บทิ้งแล้วเปิดใหม่ ${stale.length} แท็บ${why ? ` — ${why.slice(0, 90)}` : ""}`,
      "warn",
    ).catch(() => {});
    for (const tab of stale) {
      await chrome.tabs.remove(tab.id).catch(() => { /* already gone */ });
    }
    // Fresh tabs, fresh content scripts. Not gated on the bridge being connected:
    // this only ever runs as a reaction to a command the bridge just sent.
    await openWorkTabsOnce();
  } finally {
    recyclingTabs = false;
  }
}

let openingTabs = false;

async function openWorkTabs({ onlyWhenConnected = false } = {}) {
  // The keepalive fires every 30s and ensureTab waits up to 45s for a load, so
  // ticks would otherwise stack up and open the same tab several times over.
  if (openingTabs) return;
  // Reopening is for keeping the app's plumbing up while it is RUNNING. Summoning
  // Shopee tabs back on a machine where GenClip Studio is closed would be the
  // extension fighting the person using the browser.
  if (onlyWhenConnected && !bridge.baseUrl()) return;

  openingTabs = true;
  try {
    await openWorkTabsOnce();
  } finally {
    openingTabs = false;
  }
}

async function openWorkTabsOnce() {
  for (const [patterns, url, what] of [
    [SHOPEE_PATTERNS, SHOPEE_URL, "shopee.co.th"],
    [AFFILIATE_PATTERNS, AFFILIATE_URL, "affiliate.shopee.co.th"],
  ]) {
    try {
      await ensureTab(patterns, url);
    } catch (err) {
      // Never fatal: whichever command needs the tab reopens it, so a failure
      // here costs one page load later rather than the run.
      await bridge.sendLog(`เปิดแท็บ ${what} ตอนเริ่มไม่สำเร็จ: ${err.message}`, "warn").catch(() => {});
    }
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create("genclip-keepalive", { periodInMinutes: KEEPALIVE_MINUTES });
  openWorkTabs();
  loop();
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create("genclip-keepalive", { periodInMinutes: KEEPALIVE_MINUTES });
  openWorkTabs();
  loop();
});
chrome.alarms.onAlarm.addListener(() => {
  tiktokLoop();
  // MV3 tears the service worker down when idle and this alarm is what revives
  // it, which makes it the only reliable moment to notice that one of the work
  // tabs was closed and put it back — but only while the app is actually running.
  openWorkTabs({ onlyWhenConnected: true });
  loop();
});

// Report tab availability whenever the operator opens/closes a provider tab, so the
// web UI's status chips stay honest without polling.
const reportStatus = debounce(async () => {
  if (!bridge.baseUrl()) return;
  await bridge.sendStatus(await siteStatus());
}, 1200);
chrome.tabs.onUpdated.addListener(reportStatus);
chrome.tabs.onRemoved.addListener(reportStatus);

function debounce(fn, ms) {
  let t = null;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

// The popup asks for a live snapshot and can force a reconnect.
chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  if (msg?.bsp === "popup.state") {
    (async () => {
      const { bridgePort, connected } = await chrome.storage.local.get(["bridgePort", "connected"]);
      respond({ version: VERSION, bridgePort, connected, sites: await siteStatus() });
    })();
    return true;
  }
  if (msg?.bsp === "popup.reconnect") {
    ensureConnected().then((port) => respond({ port })).catch((e) => respond({ error: e.message }));
    return true;
  }
  return false;
});

loop();
tiktokLoop();

// Exported for tools/check-revive.mjs only. reviveIfDead decides whether to throw
// away a loaded page and reload it, and it does that on the path to every Flow
// command — the version that shipped budgeted exactly the caller's whole timeout,
// so the first tab that needed it killed the job. That is worth a test, and a
// test needs a handle.
export const __test = { reviveIfDead, dispatch, isFlowAppUrl, isFlowTabUrl, submitFlowVideoInPage, submitFlowExtendInPage };
