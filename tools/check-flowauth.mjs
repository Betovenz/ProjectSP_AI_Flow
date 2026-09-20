// Flow's SESSION and Flow's APP live on two different hosts, and the extension
// has to treat them differently.
//
// The bug this pins down, measured on the operator's own browser:
//
//   [labs.google: ไม่มี · flow.google.com: ไม่มี · Google SSO 9 คุกกี้]
//
// Signed into Google, nine SSO cookies, and no Flow session — because everything
// in the app only ever opened flow.google.com, whose Set-Cookie is `NID` and
// nothing else. `next-auth.session-token` is issued by NextAuth on labs.google,
// so a profile that has never been there has no session to harvest no matter how
// long the retry loop spins.
//
// Two halves, and they pull in opposite directions:
//   1. HARVEST must be willing to visit labs.google — that is where the cookie is.
//   2. MINT and the room RPC must NOT accept a labs.google tab — grecaptcha and
//      WIZ_global_data exist only on the app host, so a labs tab is a page that
//      can never answer.
let pass = 0; const fails = [];
const ok = (n, c, x = "") => { if (c) { pass += 1; return; } fails.push(n); console.log("  FAIL " + n + (x ? ` — ${x}` : "")); };

// ── the fake browser ───────────────────────────────────────────────────────
const log = { created: [], removed: [], updated: [], scripted: [] };
let TABS = [];
let NEXT_ID = 100;
// Cookies keyed by domain. The point of the whole exercise: labs.google is empty
// until something actually GOES there.
let COOKIES = { "labs.google": [], "flow.google.com": [], "google.com": [] };
// Models a signed-in Google profile that has simply never been to labs.google —
// the state the operator was in.
let LABS_ISSUES_ON_VISIT = true;

const updatedListeners = new Set();

globalThis.chrome = {
  runtime: {
    onMessage: { addListener() {} }, onInstalled: { addListener() {} }, onStartup: { addListener() {} },
    getManifest: () => ({ version: "test" }), getURL: (p) => "chrome-extension://test/" + p, id: "test",
  },
  storage: { local: { async get() { return {}; }, async set() {} } },
  cookies: {
    async getAll({ domain }) { return (COOKIES[domain] || []).map((c) => ({ ...c, domain })); },
    async get() { return null; },
  },
  windows: { async update() {} },
  tabs: {
    onUpdated: { addListener: (fn) => updatedListeners.add(fn), removeListener: (fn) => updatedListeners.delete(fn) },
    onRemoved: { addListener() {} }, onActivated: { addListener() {} }, onCreated: { addListener() {} },
    async get(id) { const t = TABS.find((x) => x.id === id); if (!t) throw new Error("no tab"); return { ...t }; },
    async query({ url }) {
      const pats = [].concat(url || []).map((p) =>
        new RegExp("^" + p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$"));
      return TABS.filter((t) => pats.some((re) => re.test(t.url))).map((t) => ({ ...t }));
    },
    async create({ url, active }) {
      const tab = { id: NEXT_ID++, url, status: "complete", active: !!active, lastAccessed: Date.now(), discarded: false, frozen: false };
      TABS.push(tab);
      log.created.push(url);
      // Going to labs.google is what makes NextAuth hand out a session — the
      // whole reason the hop exists.
      if (LABS_ISSUES_ON_VISIT && url.startsWith("https://labs.google/")) {
        COOKIES["labs.google"] = [{ name: "__Secure-next-auth.session-token", value: "SESSION-FROM-LABS" }];
      }
      setTimeout(() => { for (const fn of [...updatedListeners]) fn(tab.id, { status: "complete" }); }, 5);
      return { ...tab };
    },
    async update(id, props) {
      log.updated.push([id, props]);
      const t = TABS.find((x) => x.id === id);
      if (t) Object.assign(t, props);
      return t ? { ...t } : { id };
    },
    async remove(id) { log.removed.push(id); TABS = TABS.filter((t) => t.id !== id); },
    async reload() {},
    async sendMessage() { return { ok: true }; },
  },
  scripting: {
    // Answer each injected function the way a healthy Flow page would. A single
    // canned reply is what made this suite take two minutes: the mint saw no
    // reCAPTCHA, bounced the tab, and waited out 20s+10s+10s+20s of real timers
    // before failing — sixty seconds spent proving nothing, since what is on
    // trial here is WHICH TAB it picked, and that is decided before the wait.
    async executeScript({ func, target }) {
      log.scripted.push(target?.tabId);
      const name = func?.name || "";
      if (name === "inspectRecaptcha") {
        return [{ result: { href: "https://flow.google.com/", ready: "complete", hasRecaptcha: true, scripts: 1, signedIn: true, title: "Flow" } }];
      }
      if (name === "mintRecaptchaInPage") return [{ result: { token: "FAKE-TOKEN" } }];
      if (name === "createFlowRoomInPage") return [{ result: { ok: true, projectId: "proj-1" } }];
      return [{ result: "complete" }];
    },
  },
  alarms: { create() {}, onAlarm: { addListener() {} } },
  action: { setBadgeText() {}, setBadgeBackgroundColor() {}, setTitle() {} },
};
globalThis.fetch = async () => { throw new Error("no network in this test"); };

const { ACTION } = await import(new URL("../shared/protocol.mjs", import.meta.url));
const bg = await import(new URL("../extension/src/background.js", import.meta.url));
const dispatch = bg.__test?.dispatch;
if (typeof dispatch !== "function") {
  console.log("FAIL: background.js does not export dispatch for testing");
  process.exit(1);
}

const SSO = ["SID", "HSID", "SSID", "APISID", "SAPISID", "__Secure-1PSID", "__Secure-3PSID", "NID", "SIDCC"];
const reset = () => {
  log.created.length = 0; log.removed.length = 0; log.updated.length = 0; log.scripted.length = 0;
  TABS = [{ id: 1, url: "https://flow.google.com/", status: "complete", lastAccessed: Date.now(), discarded: false, frozen: false }];
  COOKIES = {
    "labs.google": [],
    "flow.google.com": [{ name: "NID", value: "n" }],
    "google.com": SSO.map((name) => ({ name, value: "g" })),
  };
  LABS_ISSUES_ON_VISIT = true;
};

// ── 1. the hop: signed into Google, no Flow session, a Flow tab already open ─
reset();
{
  const t0 = Date.now();
  // Caught, not left to throw: without the hop this rejects, and an uncaught
  // rejection ends the run with a stack trace instead of a named failure — the
  // regression would be visible but the other twenty checks would never run.
  const out = await dispatch({ action: ACTION.FLOW_HARVEST_COOKIES, data: {} })
    .catch((err) => ({ cookieHeader: "", cookieHeaderFull: "", error: err.message }));
  const ms = Date.now() - t0;
  ok("the harvest succeeded at all", !out.error, out.error);
  ok("it went to labs.google when the app host had no session",
    log.created.some((u) => u.startsWith("https://labs.google/fx")), JSON.stringify(log.created));
  ok("and came back with the session cookie",
    out.cookieHeader.includes("SESSION-FROM-LABS"), out.cookieHeader);
  ok("the throwaway tab was closed again", log.removed.length === 1, JSON.stringify(log.removed));
  ok("…and it was the labs tab, not the operator's Flow tab", !log.removed.includes(1), JSON.stringify(log.removed));
  ok("the Flow tab was never navigated away",
    !log.updated.some(([id, p]) => id === 1 && p.url), JSON.stringify(log.updated));
  ok("cookieHeaderFull carries the Google SSO set as well",
    out.cookieHeaderFull.includes("SAPISID=") && out.cookieHeaderFull.includes("SESSION-FROM-LABS"), out.cookieHeaderFull);
  ok("it did not spend the whole retry budget first", ms < 20_000, `${ms}ms`);
}

// ── 2. a session already present: no hop, no wasted tab ────────────────────
reset();
COOKIES["labs.google"] = [{ name: "__Secure-next-auth.session-token", value: "ALREADY" }];
{
  const out = await dispatch({ action: ACTION.FLOW_HARVEST_COOKIES, data: {} });
  ok("an existing session is used as-is", out.cookieHeader.includes("ALREADY"), out.cookieHeader);
  ok("no labs.google tab was opened", !log.created.some((u) => u.includes("labs.google")), JSON.stringify(log.created));
  ok("nothing was closed", log.removed.length === 0, JSON.stringify(log.removed));
}

// ── 3. the hop happens and STILL fails: say so, do not claim otherwise ──────
reset();
LABS_ISSUES_ON_VISIT = false;          // signed out of Google entirely
{
  let msg = "";
  try { await dispatch({ action: ACTION.FLOW_HARVEST_COOKIES, data: {} }); }
  catch (err) { msg = err.message; }
  ok("it still fails rather than returning an empty credential", msg.length > 0);
  ok("the message says labs.google was already tried", msg.includes("labs.google"), msg);
  ok("…and it reports what the browser actually holds", msg.includes("flow.google.com:"), msg);
  ok("the throwaway tab is closed even on the failing path", log.removed.length === 1, JSON.stringify(log.removed));
  ok("the operator's tab was brought forward to sign in",
    log.updated.some(([id, p]) => id === 1 && p.active === true), JSON.stringify(log.updated));
}

// ── 4. minting must not aim at labs.google ─────────────────────────────────
{
  const { isFlowAppUrl, isFlowTabUrl } = bg.__test;
  ok("a labs.google page counts as a Flow tab (for the cookie's purpose)",
    isFlowTabUrl("https://labs.google/fx/tools/flow") === true);
  ok("…but is NOT the app", isFlowAppUrl("https://labs.google/fx/tools/flow") === false);
  ok("the app host is", isFlowAppUrl("https://flow.google.com/project/abc") === true);
  ok("and nothing else is", isFlowAppUrl("https://accounts.google.com/") === false);
}

// The real proof, not just the predicate: with ONLY a labs.google tab open, the
// room RPC and the mint have to open the app host rather than run against a page
// that has no WIZ_global_data and no grecaptcha on it.
const onlyLabsTab = () => {
  reset();
  TABS = [{ id: 2, url: "https://labs.google/fx/tools/flow", status: "complete", lastAccessed: Date.now(), discarded: false, frozen: false }];
  log.created.length = 0;
};

onlyLabsTab();
{
  const out = await dispatch({ action: ACTION.FLOW_ROOM_CREATE, data: { title: "GenClip" } })
    .catch((err) => ({ error: err.message }));
  ok("the room RPC opened the app host instead of reusing the labs tab",
    log.created.includes("https://flow.google.com/"), JSON.stringify(log.created));
  ok("…and got its project id from there", out.projectId === "proj-1", JSON.stringify(out));
}

// Minting is checked with BOTH tabs open rather than with only the labs one. It
// is the stronger question — picking correctly between two candidates, not merely
// opening one when there are none — and it skips the 15s warm-up a freshly
// created tab is given, which is real behaviour but not what this is measuring.
onlyLabsTab();
TABS.push({ id: 3, url: "https://flow.google.com/", status: "complete", lastAccessed: Date.now() + 1, discarded: false, frozen: false });
{
  log.scripted.length = 0;
  const out = await dispatch({ action: ACTION.FLOW_MINT_CAPTCHA, data: { action: "VIDEO_GENERATION", projectId: "proj-1" } })
    .catch((err) => ({ error: err.message }));
  ok("minting picked the app tab, not the labs one that was also open",
    log.scripted.every((id) => id === 3) && log.scripted.length > 0, JSON.stringify(log.scripted));
  ok("no third tab was opened when a usable one was already there",
    log.created.length === 0, JSON.stringify(log.created));
  ok("…and it minted", out.token === "FAKE-TOKEN", JSON.stringify(out));
}

console.log(`flowauth: ${pass} ตรวจผ่าน`);
for (const f of fails) console.log("  x " + f);
process.exit(fails.length ? 1 : 0);
