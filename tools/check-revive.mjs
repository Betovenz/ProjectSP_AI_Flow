// reviveIfDead, run against a fake Chrome.
//
// This exists because of one shipped bug: the revive path budgeted 45s of waiting
// plus a 15s warm-up — exactly the 60s the bridge allowed for flow.ensureTab — so
// the first tab that needed reviving killed the job it was reviving for. The
// assertions here are about TIME and about which branch runs, not about output.
let pass = 0; const fails = [];
// One line per FAILURE only — this runs beside five other checks.
const ok = (n, c, x = "") => { if (c) { pass += 1; return; } fails.push(n); console.log("  FAIL " + n + (x ? ` — ${x}` : "")); };

const log = { reloads: [], scripted: 0 };
let TAB = { id: 7, url: "https://flow.google.com/", status: "complete", discarded: false, frozen: false };
let READY = "complete";
let PROBE_THROWS = false;
let PROBE_HANGS = false;
// How long after a reload the fake fires its "complete" update. 0 = before the
// caller could possibly have attached a listener, which is the race that bit us.
let COMPLETE_DELAY_MS = 0;

const updatedListeners = new Set();

globalThis.chrome = {
  runtime: {
    onMessage: { addListener() {} },
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
    getManifest: () => ({ version: "0.2.8" }),
    getURL: (p) => "chrome-extension://test/" + p,
    id: "test",
  },
  storage: { local: { _d: {}, async get() { return {}; }, async set() {} } },
  cookies: { async getAll() { return []; }, async get() { return null; } },
  windows: { async update() {} },
  tabs: {
    onUpdated: {
      addListener: (fn) => updatedListeners.add(fn),
      removeListener: (fn) => updatedListeners.delete(fn),
    },
    async get(id) { if (id !== TAB.id) throw new Error("no tab"); return { ...TAB }; },
    async query() { return [{ ...TAB }]; },
    async create({ url }) { TAB = { ...TAB, url, status: "complete" }; return { ...TAB }; },
    async update() {},
    async remove() {},
    async reload(id) {
      log.reloads.push(id);
      TAB = { ...TAB, discarded: false, frozen: false, status: "loading" };
      const fire = () => {
        TAB = { ...TAB, status: "complete" };
        for (const fn of [...updatedListeners]) fn(id, { status: "complete" });
      };
      // delay 0 fires SYNCHRONOUSLY, before reload() itself resolves. That is the
      // real shape of the race: a cached page finishes loading while the caller is
      // still inside the reload call, so a listener attached afterwards never sees
      // it. A setTimeout(…, 0) here would land after the caller had already
      // attached one and would quietly prove nothing.
      if (COMPLETE_DELAY_MS === 0) fire();
      else setTimeout(fire, COMPLETE_DELAY_MS);
    },
    async sendMessage() { return { ok: true }; },
    onRemoved: { addListener() {} },
    onActivated: { addListener() {} },
    onCreated: { addListener() {} },
  },
  scripting: {
    async executeScript() {
      log.scripted += 1;
      if (PROBE_THROWS) throw new Error("cannot inject");
      if (PROBE_HANGS) return new Promise(() => {});   // never settles
      return [{ result: READY }];
    },
  },
  alarms: { create() {}, onAlarm: { addListener() {} } },
  action: { setBadgeText() {}, setBadgeBackgroundColor() {}, setTitle() {} },
  // background.js registers lifecycle listeners at import time; the fake has to
  // offer all of them or the module throws before a single test runs.

};
globalThis.fetch = async () => { throw new Error("no network in this test"); };

// The module runs a long poll loop on import; the fake bridge just never connects.
const bg = await import(new URL("../extension/src/background.js", import.meta.url));
const revive = bg.__test?.reviveIfDead;
if (typeof revive !== "function") {
  console.log("FAIL: background.js does not export reviveIfDead for testing");
  process.exit(1);
}

const reset = () => { log.reloads.length = 0; log.scripted = 0; PROBE_THROWS = false; PROBE_HANGS = false; };
const timed = async (fn) => { const t = Date.now(); const out = await fn(); return { ms: Date.now() - t, out }; };

reset();
TAB = { id: 7, url: "https://flow.google.com/", status: "complete", discarded: false, frozen: false };
READY = "complete";
let r = await timed(() => revive(7, 200));
ok("reported not-dead", r.out === false);
ok("no reload", log.reloads.length === 0);
ok("returned fast", r.ms < 1000, `${r.ms}ms`);

reset();
READY = "loading";
r = await timed(() => revive(7, 200));
ok("not treated as dead", r.out === false, "reloading a page part-way through its load throws that load away");
ok("no reload", log.reloads.length === 0, JSON.stringify(log.reloads));

reset();
READY = "complete";
TAB = { ...TAB, discarded: true };
COMPLETE_DELAY_MS = 0;              // fires the instant reload() is called
r = await timed(() => revive(7, 300));
ok("reloaded", log.reloads.length === 1);
ok("did NOT wait out the timeout", r.ms < 3000,
  `${r.ms}ms — the listener has to be attached BEFORE the reload or the event is lost`);
ok("warm-up still applied", r.ms >= 300, `${r.ms}ms`);
TAB = { ...TAB, discarded: false };

reset();
TAB = { ...TAB, frozen: true };
COMPLETE_DELAY_MS = 600;
r = await timed(() => revive(7, 100));
ok("waited for the load", r.ms >= 600, `${r.ms}ms`);
ok("reloaded once", log.reloads.length === 1);
TAB = { ...TAB, frozen: false };
COMPLETE_DELAY_MS = 0;

reset();
PROBE_THROWS = true;
r = await timed(() => revive(7, 50));
ok("treated as dead", r.out === true);
ok("reloaded", log.reloads.length === 1);

reset();
PROBE_HANGS = true;
r = await timed(() => revive(7, 50));
ok("returned instead of hanging", typeof r.out === "boolean", String(r.out));
ok("gave up on the probe in a few seconds", r.ms < 12_000, `${r.ms}ms`);

console.log(`revive: ${pass} ตรวจผ่าน`);
for (const f of fails) console.log("  x " + f);
process.exit(fails.length ? 1 : 0);
