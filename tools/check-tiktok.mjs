// The TikTok account scan, checked against a fake Chrome and a fake TikTok.
//
// This exists because of one specific mistake and it is here to stop it coming
// back: the first version of the scan asked an endpoint ref8 never calls
// (`shop.tiktok.com/api/v1/streamer_desktop/user/info`), which answers "not signed
// in" to an ordinary creator account — so a browser that was signed in reported no
// accounts, and nothing in the build said otherwise. The assertions below are
// mostly about WHERE things are asked and WHICH tabs survive, not about happy-path
// output, because that is where that failure lived.
//
// Hermetic: no network, no browser, no data dir. Wired into `npm run check`.

// Drive the extension's tiktok-core.js against a fake Chrome.
//
// The thing under test is the account scan, so what the fake records is: which
// tabs were created, whether they were closed again, what was fetched, and what
// cookies were asked for.
import http from "node:http";

// The fake browser below replaces globalThis.fetch with a thrower so that any
// stray TikTok API call from the extension side is a loud failure. The bridge-side
// half of this file needs the real one back.
const REAL_FETCH = globalThis.fetch;

let pass = 0; const fails = [];
// One line per FAILURE only. `npm run check` runs four other checks alongside this
// and 50 lines of "ok" is how a real failure scrolls past unread.
const ok = (n, c, x = "") => {
  if (c) { pass += 1; return; }
  fails.push(n);
  console.log("  FAIL " + n + (x ? ` — ${x}` : ""));
};

const log = { created: [], removed: [], fetched: [], scripted: 0, activated: [], focused: [], reloaded: [] };

// What the fake browser believes.
let COOKIES = [];
let PAGE_USER = null;      // what readTikTokUserFromPage would return
let OPEN_TABS = [];
let nextTabId = 100;

globalThis.crypto ??= (await import("node:crypto")).webcrypto;

globalThis.chrome = {
  runtime: {
    onMessage: { addListener() {} },
    getManifest: () => ({ version: "0.1.0" }),
  },
  storage: { local: {
    _d: {},
    async get(keys) {
      const want = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(want.filter((k) => k in this._d).map((k) => [k, this._d[k]]));
    },
    async set(o) { Object.assign(this._d, o); },
  } },
  cookies: {
    // MODELS THE PERMISSION GAP THAT SHIPPED. Chrome returns a cookie from
    // getAll({domain}) only if the extension holds host permission for the
    // cookie's OWN domain. TikTok's sessionid lives on the apex .tiktok.com and
    // the manifest listed only www. and shop. — so this query came back EMPTY on
    // a browser that was signed in, and the scan sat waiting out a 150-second
    // login timer. The old fake answered both query shapes identically, which is
    // exactly why 69 green assertions still shipped a broken scan.
    async getAll(q = {}) {
      if (q.domain && !q.url) return [];          // the apex is not permitted
      return COOKIES;
    },
    async get({ name }) { return COOKIES.find((c) => c.name === name) || null; },
  },
  tabs: {
    async query({ url }) {
      const pats = (Array.isArray(url) ? url : [url]).map((u) => new RegExp("^" + u.replace(/[.]/g, "\\.").replace(/\*/g, ".*") + "$"));
      return OPEN_TABS.filter((t) => pats.some((p) => p.test(t.url)));
    },
    async create({ url, active }) {
      const t = { id: nextTabId += 1, url, status: "complete", windowId: 9, active: Boolean(active) };
      log.created.push(url);
      if (active) log.activated.push(t.id);
      OPEN_TABS.push(t);
      return t;
    },
    async reload(id) { log.reloaded.push(id); },
    async get(id) { return OPEN_TABS.find((t) => t.id === id) || null; },
    async remove(id) { log.removed.push(id); OPEN_TABS = OPEN_TABS.filter((t) => t.id !== id); },
    async update(id, props) { if (props?.active) log.activated.push(id); },
    async sendMessage() { return { ok: true }; },
  },
  windows: { async update(id) { log.focused.push(id); } },
  scripting: {
    async executeScript() { log.scripted += 1; return [{ result: PAGE_USER }]; },
  },
};
globalThis.fetch = async (u) => { log.fetched.push(String(u)); throw new Error("no network in this test"); };

const tiktok = await import(new URL("../extension-tiktok/src/lib/tiktok-core.js", import.meta.url));

const SIGNED_IN = [
  { name: "sessionid", value: "S1", domain: ".tiktok.com", path: "/" },
  { name: "sid_tt", value: "S1", domain: ".tiktok.com", path: "/" },
  { name: "msToken", value: "MSTOK", domain: ".tiktok.com", path: "/" },
  { name: "ttwid", value: "TTW", domain: ".tiktok.com", path: "/" },
  { name: "odin_tt", value: "ODIN", domain: ".tiktok.com", path: "/" },
  // Noise the filter must drop — this is real tracking state that getAll returns.
  { name: "_ttp", value: "junk", domain: ".tiktok.com", path: "/" },
  { name: "tt_csrf_token", value: "junk2", domain: ".tiktok.com", path: "/" },
  { name: "delay_guest_mode_vid", value: "junk3", domain: ".tiktok.com", path: "/" },
];
const reset = () => {
  for (const k of ["created", "removed", "fetched", "activated", "focused", "reloaded"]) log[k].length = 0;
  log.scripted = 0;
  OPEN_TABS = [];
  chrome.storage.local._d = {};
};

// 1. signed in, no tab open — the scan opens one and CLOSES it
reset();
COOKIES = SIGNED_IN;
PAGE_USER = { id: "700111", uniqueId: "genclip_shop", nickname: "GenClip ช็อป", avatar: "https://cdn/av.jpg", secUid: "SEC" };
let got = await tiktok.captureSession();
ok("capture ok", got.ok === true, got.error);
ok("account id read from the page", got.id === "700111", got.id);
ok("username", got.username === "genclip_shop", got.username);
ok("opened www.tiktok.com, not shop.tiktok.com",
  log.created.length === 1 && log.created[0] === "https://www.tiktok.com/", JSON.stringify(log.created));
ok("opened it ACTIVE, where the operator can see it (ref8 openSite)",
  log.activated.length === 1, JSON.stringify(log.activated));
ok("focused the window too", log.focused.length === 1, JSON.stringify(log.focused));
ok("closed the tab it opened", log.removed.length === 1, JSON.stringify(log.removed));
ok("did not reload — nothing was signed in during the scan", log.reloaded.length === 0);
ok("no tab left behind", OPEN_TABS.length === 0);
ok("never called shop.tiktok.com", !log.fetched.some((u) => u.includes("shop.tiktok.com")), JSON.stringify(log.fetched));
ok("never called any TikTok API at all", log.fetched.length === 0, JSON.stringify(log.fetched));

// 2. cookie jar
ok("filtered to ref8's names (5 of 8 kept)", got.cookies?.length === 5, String(got.cookies?.length));
ok("tracking noise dropped", !(got.cookies || []).some((c) => c.name.startsWith("_ttp") || c.name === "tt_csrf_token"));
ok("tokens map has msToken", (got.tokens || {}).msToken === "MSTOK");
ok("tokens map has odin_tt (story/user_list needs it)", (got.tokens || {}).odin_tt === "ODIN");
ok("tokens map does not invent absent names", !("s_v_web_id" in (got.tokens || {})), JSON.stringify(Object.keys(got.tokens || {})));

// 3. signed in, but the page will not say who — still a good capture
reset();
PAGE_USER = null;
got = await tiktok.captureSession();
ok("capture still ok", got.ok === true, got.error);
ok("no id", got.id === "");
ok("flagged for the bridge to resolve", got.needsServerAccountFetch === true);
ok("cookies still came back", got.cookies?.length === 5);
ok("temp tab still cleaned up", log.removed.length === 1 && OPEN_TABS.length === 0);

// 4. NOT signed in, and the bridge said do not wait (targeted re-scan)
reset();
PAGE_USER = { id: "700111", uniqueId: "genclip_shop", nickname: "GenClip ช็อป", avatar: "https://cdn/av.jpg" };
COOKIES = [{ name: "ttwid", value: "TTW", domain: ".tiktok.com", path: "/" }];
got = await tiktok.captureSession({ waitForLoginMs: 0 });
ok("capture refused", got.ok === false);
ok("message tells them to log in", /ล็อกอิน/.test(got.error || ""), got.error);
// It STILL opens the page. That is the whole change: a scan that reports
// "not logged in" and shows nothing leaves the operator nowhere to go.
ok("opened tiktok.com anyway, visibly", log.created.length === 1 && log.activated.length === 1,
  JSON.stringify({ created: log.created, activated: log.activated }));
ok("cleaned the tab up", OPEN_TABS.length === 0);

// 5. NOT signed in — waits, and the login lands mid-wait (ref8 waitForLoginCookies)
reset();
COOKIES = [{ name: "ttwid", value: "TTW", domain: ".tiktok.com", path: "/" }];
// Sign in after ~2.5s, i.e. one poll interval in.
const signInTimer = setTimeout(() => { COOKIES = SIGNED_IN; }, 2500);
const startedAt = Date.now();
got = await tiktok.captureSession({ waitForLoginMs: 20_000 });
clearTimeout(signInTimer);
ok("waited rather than failing", got.ok === true, got.error);
ok("actually waited (did not return instantly)", Date.now() - startedAt >= 2000, String(Date.now() - startedAt));
ok("collected the jar that appeared during the wait", got.cookies?.length === 5, String(got.cookies?.length));
ok("flagged that the login happened during the scan", got.signedInDuringScan === true);
// ref8 reloads once after a login: the SSR blob still describes the logged-OUT
// render because sign-in mints the cookie over XHR with no page load.
ok("reloaded the page before reading the account", log.reloaded.length === 1, JSON.stringify(log.reloaded));
ok("read the account", got.id === "700111", got.id);

// 6. NOT signed in and nobody signs in — gives up, says how long it waited
reset();
COOKIES = [{ name: "ttwid", value: "TTW", domain: ".tiktok.com", path: "/" }];
got = await tiktok.captureSession({ waitForLoginMs: 3000 });
ok("gives up", got.ok === false);
ok("says how long it waited", /3 วินาที/.test(got.error || ""), got.error);
ok("tab cleaned up even after a timeout", OPEN_TABS.length === 0);

// 7. an existing tiktok.com tab is REUSED and brought to the front, never closed
reset();
COOKIES = SIGNED_IN;
OPEN_TABS = [{ id: 77, url: "https://www.tiktok.com/foryou", status: "complete", windowId: 3 }];
got = await tiktok.captureSession();
ok("reused it", got.ok === true && log.created.length === 0, JSON.stringify(log.created));
ok("brought it to the front", log.activated.includes(77), JSON.stringify(log.activated));
ok("did NOT close the operator's tab", log.removed.length === 0 && OPEN_TABS.length === 1);

// 8. readAccount() default must never conjure a tab or steal focus (the popup calls it)
reset();
COOKIES = SIGNED_IN;
PAGE_USER = { uniqueId: "genclip_shop", nickname: "GenClip ช็อป" };
let acct = await tiktok.readAccount();
ok("no tab created", log.created.length === 0, JSON.stringify(log.created));
ok("reports not signed in rather than opening one", acct.signedIn === false, JSON.stringify(acct));
ok("did not steal window focus", log.focused.length === 0, JSON.stringify(log.focused));

// 9. …but it reuses a tab the operator already has open
reset();
OPEN_TABS = [{ id: 55, url: "https://www.tiktok.com/foryou", status: "complete" }];
acct = await tiktok.readAccount();
ok("read it", acct.signedIn === true && acct.username === "genclip_shop", JSON.stringify(acct));
ok("did not create a tab", log.created.length === 0);
ok("did not close the operator's tab", log.removed.length === 0, JSON.stringify(log.removed));

// 10. the Studio upload tab is not an identity source
reset();
OPEN_TABS = [{ id: 56, url: "https://www.tiktok.com/tiktokstudio/upload", status: "complete" }];
acct = await tiktok.readAccount();
ok("skipped it and reported no tab", acct.signedIn === false, JSON.stringify(acct));
ok("still created nothing", log.created.length === 0);

// 11. cached identity survives having no tab
reset();
OPEN_TABS = [{ id: 57, url: "https://www.tiktok.com/", status: "complete" }];
await tiktok.readAccount();                       // seeds the cache
OPEN_TABS = [];
acct = await tiktok.readAccount();
ok("falls back to the cache", acct.signedIn === true && acct.cached === true, JSON.stringify(acct));
ok("marked cached, never presented as live", acct.cached === true);

// 12. signedIn() is cookie-only
reset();
COOKIES = SIGNED_IN;
ok("true when sessionid is present", (await tiktok.signedIn()) === true);
COOKIES = [{ name: "ttwid", value: "x" }];
ok("false without an auth cookie", (await tiktok.signedIn()) === false);
ok("touched no tab and no network", log.created.length === 0 && log.fetched.length === 0);

// ── the bridge-side resolver ───────────────────────────────────────────────
globalThis.fetch = REAL_FETCH;
// Drive server/tiktok-account.mjs against a stub that answers the way TikTok does,
// including the ways it answers badly.

let PORT = 0;
let mode = "full";
const seen = [];

const srv = http.createServer((req, res) => {
  seen.push(req.url.split("?")[0]);
  const json = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  const url = req.url;

  if (url.startsWith("/passport/web/account/info/")) {
    if (mode === "no-passport") { res.writeHead(401); res.end("{}"); return; }
    if (mode === "passport-empty") return json({ message: "success", data: {} });
    // The real shape: the account is buried, not at a fixed path.
    return json({
      message: "success",
      data: { user_info: { user_id: "700111", username: "genclip_shop", screen_name: "GenClip ช็อป" } },
    });
  }
  if (url.startsWith("/api/user/detail/")) {
    if (mode === "thin-detail") return json({ statusCode: 0, userInfo: { user: { uniqueId: "genclip_shop" } } });
    return json({
      statusCode: 0,
      userInfo: {
        user: { id: "700111", uniqueId: "genclip_shop", nickname: "GenClip ช็อป", avatarMedium: "https://cdn/av.jpg", secUid: "MS4wLjAB" },
        statsV2: { followerCount: "1234", videoCount: "42" },
      },
    });
  }
  if (url.startsWith("/api/story/user_list/")) {
    if (mode === "thin-detail") {
      return json({
        statusCode: 0,
        storyUsers: [
          { user: { uniqueId: "someone_else", nickname: "ไม่ใช่คนนี้", avatarMedium: "https://cdn/wrong.jpg" } },
          { user: { id: "700111", uniqueId: "genclip_shop", nickname: "GenClip ช็อป", avatarMedium: "https://cdn/story.jpg" }, stats: { followerCount: "1234" } },
        ],
      });
    }
    return json({ statusCode: 0, storyUsers: [] });
  }
  res.writeHead(404); res.end("{}");
});

await new Promise((r) => srv.listen(0, "127.0.0.1", r));
PORT = srv.address().port;
process.env.GENCLIP_TIKTOK_WEB_ORIGIN = `http://127.0.0.1:${PORT}`;

const { resolveAccount, cookieHeader } = await import(new URL("../server/tiktok-account.mjs", import.meta.url));

const JAR = [
  { name: "sessionid", value: "abc123" },
  { name: "sid_tt", value: "abc123" },
  { name: "msToken", value: "MSTOK" },
];

// 1. full chain
seen.length = 0;
let a = await resolveAccount({ cookies: JAR, tokens: { msToken: "MSTOK" } });
ok("resolves an account", Boolean(a), JSON.stringify(a));
ok("uniqueId from passport", a?.uniqueId === "genclip_shop", a?.uniqueId);
ok("id from user/detail", a?.id === "700111", a?.id);
ok("nickname is the Thai one", a?.nickname === "GenClip ช็อป", a?.nickname);
ok("avatar filled in", a?.avatar === "https://cdn/av.jpg", a?.avatar);
ok("stats carried", a?.followerCount === "1234" && a?.videoCount === "42");
ok("all three endpoints hit, in ref8's order",
  JSON.stringify(seen) === JSON.stringify(["/passport/web/account/info/", "/api/user/detail/", "/api/story/user_list/"]),
  JSON.stringify(seen));

// 2. thin user/detail — story must supply the avatar
mode = "thin-detail";
a = await resolveAccount({ cookies: JAR });
ok("still resolves", a?.uniqueId === "genclip_shop");
ok("avatar came from story/user_list", a?.avatar === "https://cdn/story.jpg", a?.avatar);
ok("did NOT take the wrong row from the story list", a?.nickname !== "ไม่ใช่คนนี้", a?.nickname);

// 3. passport dead, no hint → null (never a half-built row)
mode = "no-passport";
a = await resolveAccount({ cookies: JAR });
ok("returns null", a === null, JSON.stringify(a));

// 4. passport dead, extension had read a username → hint carries it
a = await resolveAccount({ cookies: JAR }, { uniqueId: "@genclip_shop" });
ok("resolves from the hint", a?.uniqueId === "genclip_shop", a?.uniqueId);
ok("@ stripped", !String(a?.uniqueId || "").startsWith("@"));
ok("enriched anyway", a?.avatar === "https://cdn/av.jpg", a?.avatar);

// 5. passport answers 200 with nothing usable
mode = "passport-empty";
a = await resolveAccount({ cookies: JAR });
ok("returns null rather than an empty account", a === null, JSON.stringify(a));

// 6. no cookies at all → no network call
seen.length = 0;
a = await resolveAccount({ cookies: [] });
ok("null", a === null);
ok("nothing was requested", seen.length === 0, JSON.stringify(seen));

// 7. cookie header
ok("joins name=value", cookieHeader(JAR) === "sessionid=abc123; sid_tt=abc123; msToken=MSTOK", cookieHeader(JAR));
ok("drops empties", cookieHeader([{ name: "a", value: "" }, { name: "", value: "b" }]) === "");

srv.close();

// ── the manifests must permit the apex domain ─────────────────────────────
{
  const { readFileSync } = await import("node:fs");
  for (const p of ["../extension/manifest.json", "../extension-tiktok/manifest.json"]) {
    const m = JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
    const tk = (m.host_permissions || []).filter((h) => h.includes("tiktok"));
    ok(`${p.replace("../", "")} permits *.tiktok.com (which includes the apex)`,
      tk.includes("https://*.tiktok.com/*"), JSON.stringify(tk));
  }
}

console.log(`tiktok: ${pass} ตรวจผ่าน`);
if (fails.length) { for (const f of fails) console.log("  x " + f); process.exit(1); }
