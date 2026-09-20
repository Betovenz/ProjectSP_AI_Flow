// The Extended chain's one real RPC, ACTION.FLOW_EXTEND_SUBMIT.
//
// "ต่อฉากแบบต่อเนื่อง" was wired end to end long before anything could send it:
// server/flow-client.mjs's submitExtendedVideo() is still a stub that throws,
// because the wire format was unknown. It is known now — Flow's own Extended
// button emits the Boq RPC `fZytfe` on flow.google.com, and like `jHPbke` it can
// only be sent BY THE PAGE: `at` (SNlM0e), `f.sid` (FdrFJe) and `bl` (cfb2h)
// exist nowhere else, so a Node fetch cannot make this call however much of the
// rest of the generate path lives on the bridge.
//
// What is on trial here, in order of how expensive the mistake is:
//   1. the payload. Six ids in a positional array; sourceMediaId and sceneId
//      swapped still submits, and extends the WRONG clip.
//   2. the tab. The RPC needs the project's own page — a labs.google tab has no
//      WIZ_global_data at all, and Flow's root is not the project.
//   3. the missing-field message. A request with no sceneId and a request with a
//      dead captcha come back from Flow as the same shrug.
//   4. the envelope parse, with the escaped-quote trap that truncated the project
//      id in the room RPC (check-flowroom pins the same trap for `jHPbke`).
//
// The page function is not stubbed out: the fake executeScript RUNS it, against a
// fake WIZ page and a fake fetch, so the assertions below are made against the
// request the extension would really send.
import { readFileSync } from "node:fs";

let pass = 0; const fails = [];
const ok = (n, c, x = "") => { if (c) { pass += 1; return; } fails.push(n); console.log("  FAIL " + n + (x ? ` — ${x}` : "")); };

// ── the fake page ──────────────────────────────────────────────────────────
const WIZ = { SNlM0e: "XSRF-TOKEN-123", FdrFJe: "SID-456", cfb2h: "boq_build_789" };
// What the page replies with unless a test says otherwise, and what the page
// tokens are. `sent` collects every request the RPC actually made.
let PAGE = { wiz: WIZ, lang: "th", href: "https://flow.google.com/project/proj-1" };
let RESPONSE = null;
const sent = [];

/** A batchexecute envelope of the shape Flow really answers with: the )]}' guard,
 *  a length-prefixed chunk, and the payload as JSON *inside a JSON string* — which
 *  is what puts an escaped quote every few characters. */
const envelope = (payload) => ")]}'\n\n" + "217\n"
  + `[["wrb.fr","fZytfe",${JSON.stringify(JSON.stringify(payload))},null,null,null,"generic"],`
  + '["di",29],["af.httprm",29,"8675309",7]]';

const MEDIA_ID = "media-generation-abc123/xyz";
const okPayload = (mediaId = MEDIA_ID) => [null, null, null, [[[
  mediaId, "proj-1", "workflow-77", null, null, "scene-9",
]]]];

/** Run a MAIN-world function the way the tab would: only its argument and the
 *  page's own globals are in scope, so they are what gets installed here. */
async function runInPage(func, arg) {
  const saved = {
    window: globalThis.window, document: globalThis.document,
    location: globalThis.location, fetch: globalThis.fetch,
  };
  globalThis.window = { WIZ_global_data: PAGE.wiz };
  globalThis.document = { documentElement: { lang: PAGE.lang } };
  globalThis.location = { href: PAGE.href };
  globalThis.fetch = async (url, init) => {
    sent.push({ url, init });
    const r = RESPONSE || { status: 200, body: envelope(okPayload()) };
    return {
      ok: r.status < 400, status: r.status,
      async text() { return r.body; },
    };
  };
  try {
    return await func(arg);
  } finally {
    Object.assign(globalThis, saved);
  }
}

// ── the fake browser ───────────────────────────────────────────────────────
const log = { created: [], removed: [], updated: [], scripted: [] };
let TABS = [];
let NEXT_ID = 100;
const updatedListeners = new Set();
// Fired on create AND on navigation, unlike check-flowauth's fake. Not cosmetic:
// waitForComplete only ever resolves on this event, so a fake that never fires it
// for a navigation makes every project-page hop sit out its full 15s timeout and
// turns a two-second suite into a two-minute one.
const fireComplete = (tabId) => setTimeout(() => {
  for (const fn of [...updatedListeners]) fn(tabId, { status: "complete" });
}, 5);

globalThis.chrome = {
  runtime: {
    onMessage: { addListener() {} }, onInstalled: { addListener() {} }, onStartup: { addListener() {} },
    getManifest: () => ({ version: "test" }), getURL: (p) => "chrome-extension://test/" + p, id: "test",
  },
  storage: { local: { async get() { return {}; }, async set() {} } },
  cookies: { async getAll() { return []; }, async get() { return null; } },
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
      fireComplete(tab.id);
      return { ...tab };
    },
    async update(id, props) {
      log.updated.push([id, props]);
      const t = TABS.find((x) => x.id === id);
      if (t) Object.assign(t, props);
      if (props?.url) fireComplete(id);
      return t ? { ...t } : { id };
    },
    async remove(id) { log.removed.push(id); TABS = TABS.filter((t) => t.id !== id); },
    async reload() {},
    async sendMessage() { return { ok: true }; },
  },
  scripting: {
    async executeScript({ func, target, args }) {
      log.scripted.push(target?.tabId);
      const name = func?.name || "";
      if (name === "submitFlowExtendInPage") return [{ result: await runInPage(func, args?.[0]) }];
      if (name === "inspectRecaptcha") {
        return [{ result: { href: PAGE.href, ready: "complete", hasRecaptcha: true, scripts: 1, signedIn: true, title: "Flow" } }];
      }
      if (name === "mintRecaptchaInPage") return [{ result: { token: "FAKE-TOKEN" } }];
      return [{ result: "complete" }];
    },
  },
  alarms: { create() {}, onAlarm: { addListener() {} } },
  action: { setBadgeText() {}, setBadgeBackgroundColor() {}, setTitle() {} },
};
globalThis.fetch = async () => { throw new Error("no network in this test"); };

const { ACTION } = await import(new URL("../shared/protocol.mjs", import.meta.url));
const extProto = await import(new URL("../extension/src/lib/protocol.js", import.meta.url));
const bg = await import(new URL("../extension/src/background.js", import.meta.url));
const dispatch = bg.__test?.dispatch;
if (typeof dispatch !== "function") {
  console.log("FAIL: background.js does not export dispatch for testing");
  process.exit(1);
}
const src = readFileSync(new URL("../extension/src/background.js", import.meta.url), "utf8");

const GOOD = {
  projectId: "proj-1",
  sourceMediaId: "media-generation-source-0",
  sceneId: "scene-9",
  prompt: "{\"action\":\"Extend_Video\"} ต่อจากคลิปก่อนหน้า",
  captchaToken: "CAPTCHA-TOKEN-abc",
  videoModel: "veo_3_1_extension_lite_low_priority",
  position: 1,
};

const reset = (tabs) => {
  log.created.length = 0; log.removed.length = 0; log.updated.length = 0; log.scripted.length = 0;
  sent.length = 0;
  RESPONSE = null;
  PAGE = { wiz: WIZ, lang: "th", href: "https://flow.google.com/project/proj-1" };
  TABS = tabs || [{ id: 1, url: "https://flow.google.com/project/proj-1", status: "complete", lastAccessed: Date.now(), discarded: false, frozen: false }];
};

/** The request the extension actually built, decoded back out of the wire format.
 *
 * The empty case is handled rather than destructured, because the regressions this
 * suite exists to catch include "sends nothing at all" — and a bare
 * `const [{url}] = sent` turns that into a TypeError at this line, which aborts the
 * run and reports NONE of the checks after it. A falsification pass on this file
 * found exactly that: a mutation was caught only by crashing, so the operator saw a
 * stack trace instead of the name of what broke. */
const decode = () => {
  const [first] = sent;
  const { url = "", init = {} } = first || {};
  const params = new URLSearchParams(String(url).split("?")[1] || "");
  const body = new URLSearchParams(String(init?.body || ""));
  const freq = JSON.parse(body.get("f.req") || "[]");
  return { url, init, params, body, freq, request: JSON.parse(freq?.[0]?.[0]?.[1] || "[]") };
};

// ── 1. the action exists on every side that has to agree ───────────────────
ok("shared protocol has FLOW_EXTEND_SUBMIT", ACTION.FLOW_EXTEND_SUBMIT === "flow.extendSubmit", ACTION.FLOW_EXTEND_SUBMIT);
ok("the extension's mirror has the SAME string, not just some string",
  extProto.ACTION.FLOW_EXTEND_SUBMIT === ACTION.FLOW_EXTEND_SUBMIT,
  `${extProto.ACTION.FLOW_EXTEND_SUBMIT} vs ${ACTION.FLOW_EXTEND_SUBMIT}`);
{
  // Every action the two mirrors share must agree, not only the new one: a command
  // whose string drifted is sent by the bridge and answered by nobody.
  const drift = Object.keys(ACTION).filter((k) => k in extProto.ACTION && extProto.ACTION[k] !== ACTION[k]);
  ok("no action string has drifted between the mirrors", drift.length === 0, drift.join(","));
}
{
  const mac = readFileSync(new URL("../mac/extension/src/lib/protocol.js", import.meta.url), "utf8");
  ok("the hand-maintained mac mirror carries it too",
    mac.includes('FLOW_EXTEND_SUBMIT: "flow.extendSubmit"'));
}
ok("the extension answers that action", src.includes("case ACTION.FLOW_EXTEND_SUBMIT:"));

// ── 2. the payload, decoded off the wire ───────────────────────────────────
reset();
{
  const out = await dispatch({ action: ACTION.FLOW_EXTEND_SUBMIT, data: GOOD })
    .catch((err) => ({ error: err.message }));
  ok("the submit succeeded at all", !out.error, out.error);
  ok("exactly one request was sent", sent.length === 1, String(sent.length));

  const { url, init, params, body, freq, request } = decode();
  ok("it is a batchexecute POST", String(url).startsWith("/_/AiSandboxAngularFrontend/data/batchexecute?") && init.method === "POST", String(url));
  ok("rpcids names fZytfe", params.get("rpcids") === "fZytfe", params.get("rpcids"));
  ok("source-path points at THIS project's scene",
    params.get("source-path") === "/project/proj-1/scene/scene-9", params.get("source-path"));
  ok("bl is the page's build id", params.get("bl") === WIZ.cfb2h, params.get("bl"));
  ok("f.sid is the page's session", params.get("f.sid") === WIZ.FdrFJe, params.get("f.sid"));
  ok("rt=c, the chunked envelope this parser expects", params.get("rt") === "c", params.get("rt"));
  ok("at is the page XSRF token, sent in the body", body.get("at") === WIZ.SNlM0e, body.get("at"));
  ok("the request is cookied", init.credentials === "include", String(init.credentials));
  ok("X-Same-Domain is set, as Boq requires", init.headers["X-Same-Domain"] === "1", JSON.stringify(init.headers));
  ok("f.req is the one-rpc envelope", freq?.[0]?.[0]?.[0] === "fZytfe" && freq[0][0][3] === "generic", JSON.stringify(freq).slice(0, 120));

  const spec = request?.[0]?.[0] || [];
  ok("the SOURCE clip is the media being extended, not the scene",
    spec?.[0]?.[1] === GOOD.sourceMediaId, JSON.stringify(spec?.[0]));
  ok("the prompt rides in its own nested slot",
    spec?.[1]?.[2]?.[0]?.[0]?.[0] === GOOD.prompt, JSON.stringify(spec?.[1]));
  ok("the extend model is passed through untouched",
    spec?.[2] === GOOD.videoModel, String(spec?.[2]));
  ok("the scene id is in the spec's scene slot", spec?.[5]?.[0] === GOOD.sceneId, JSON.stringify(spec?.[5]));
  ok("the two per-request UUIDs are real and distinct",
    /^[0-9A-F-]{36}$/.test(String(spec?.[5]?.[4])) && spec[5][4] !== spec[5][5], JSON.stringify(spec?.[5]));
  ok("the project id is in the context block", request?.[1]?.[5] === GOOD.projectId, JSON.stringify(request?.[1]));
  ok("the captcha token the CALLER minted is what gets sent",
    request?.[1]?.[10]?.[0] === GOOD.captchaToken, JSON.stringify(request?.[1]?.[10]));
  ok("the hop position is sent with the scene", request?.[2]?.[3]?.[0] === GOOD.sceneId && request[2][3][1] === 1,
    JSON.stringify(request?.[2]));
  ok("portrait is the default frame shape", spec?.[0]?.[2] === 169 && spec?.[0]?.[3] === 192, JSON.stringify(spec?.[0]));

  ok("the new clip's id comes back", out.mediaId === MEDIA_ID, JSON.stringify(out));
  ok("…under mediaName as well, which is what the bridge polls with",
    out.mediaName === MEDIA_ID, JSON.stringify(out));
  ok("the ids the next hop needs come back too",
    out.projectId === "proj-1" && out.workflowId === "workflow-77" && out.sceneId === "scene-9", JSON.stringify(out));
  ok("the model used is reported back", out.model === GOOD.videoModel, String(out.model));
}

// ── 3. landscape, and the hop position ─────────────────────────────────────
reset();
await dispatch({ action: ACTION.FLOW_EXTEND_SUBMIT, data: { ...GOOD, aspect: "landscape", position: 2 } }).catch(() => {});
{
  const { request } = decode();
  ok("landscape flips the frame shape", request?.[0]?.[0]?.[0]?.[2] === 192 && request[0][0][0][3] === 108,
    JSON.stringify(request?.[0]?.[0]?.[0]));
  ok("hop 2 is sent as position 2", request?.[2]?.[3]?.[1] === 2, JSON.stringify(request?.[2]?.[3]));
}

reset();
await dispatch({ action: ACTION.FLOW_EXTEND_SUBMIT, data: { ...GOOD, position: 7 } }).catch(() => {});
ok("a position out of range is clamped into 1..2 rather than sent as-is",
  decode().request?.[2]?.[3]?.[1] === 2, JSON.stringify(decode().request?.[2]?.[3]));
reset();
await dispatch({ action: ACTION.FLOW_EXTEND_SUBMIT, data: { ...GOOD, position: undefined } }).catch(() => {});
ok("a missing position defaults to the first hop, not to 0",
  decode().request?.[2]?.[3]?.[1] === 1, JSON.stringify(decode().request?.[2]?.[3]));

// ── 4. the missing-field message names the field ───────────────────────────
for (const field of ["projectId", "sourceMediaId", "sceneId", "prompt", "captchaToken", "videoModel"]) {
  reset();
  const data = { ...GOOD };
  delete data[field];
  let msg = "";
  try { await dispatch({ action: ACTION.FLOW_EXTEND_SUBMIT, data }); } catch (err) { msg = err.message; }
  ok(`a missing ${field} is refused by name`, msg.includes(field), msg || "(no error thrown)");
  ok(`…without sending anything to Flow (${field})`, sent.length === 0, JSON.stringify(sent.map((s) => s.url)));
  ok(`…and without touching a tab (${field})`,
    log.created.length === 0 && log.scripted.length === 0 && log.updated.length === 0,
    JSON.stringify({ created: log.created, scripted: log.scripted, updated: log.updated }));
}
{
  reset();
  let msg = "";
  try { await dispatch({ action: ACTION.FLOW_EXTEND_SUBMIT, data: {} }); } catch (err) { msg = err.message; }
  ok("an empty request lists every missing field, not just the first",
    ["projectId", "sourceMediaId", "sceneId", "prompt", "captchaToken", "videoModel"].every((f) => msg.includes(f)), msg);
}
{
  reset();
  let msg = "";
  try { await dispatch({ action: ACTION.FLOW_EXTEND_SUBMIT, data: { ...GOOD, prompt: "   " } }); } catch (err) { msg = err.message; }
  ok("a whitespace-only prompt counts as missing", msg.includes("prompt"), msg || "(no error thrown)");
}

// ── 5. which tab it aims at ────────────────────────────────────────────────
// A labs.google tab is a perfectly good Flow tab for the COOKIE's purpose and a
// useless one here: no WIZ_global_data, so no `at` and no `bl`.
reset([
  { id: 2, url: "https://labs.google/fx/tools/flow", status: "complete", lastAccessed: Date.now() + 5, discarded: false, frozen: false },
  { id: 3, url: "https://flow.google.com/project/proj-1", status: "complete", lastAccessed: Date.now(), discarded: false, frozen: false },
]);
{
  const out = await dispatch({ action: ACTION.FLOW_EXTEND_SUBMIT, data: GOOD }).catch((err) => ({ error: err.message }));
  ok("it ran in the app tab, not the more-recent labs.google one",
    log.scripted.length > 0 && log.scripted.every((id) => id === 3), JSON.stringify(log.scripted));
  ok("…and opened no extra tab to do it", log.created.length === 0, JSON.stringify(log.created));
  ok("…and got a media id back", out.mediaId === MEDIA_ID, JSON.stringify(out));
  ok("a tab already on the project page is not navigated again",
    !log.updated.some(([, p]) => p?.url), JSON.stringify(log.updated));
}

// A Flow tab on the WRONG project. Flow's root and another project's page carry no
// scene for this request; FLOW_MINT_CAPTCHA already learned this the hard way
// ("readyState=complete, recaptcha scripts=0" on the root).
reset([{ id: 4, url: "https://flow.google.com/", status: "complete", lastAccessed: Date.now(), discarded: false, frozen: false }]);
{
  await dispatch({ action: ACTION.FLOW_EXTEND_SUBMIT, data: GOOD }).catch(() => {});
  ok("a tab on Flow's root is steered to the project page first",
    log.updated.some(([id, p]) => id === 4 && p?.url === "https://flow.google.com/project/proj-1"),
    JSON.stringify(log.updated));
  ok("…before the RPC runs", log.scripted.length > 0 && log.scripted.every((id) => id === 4), JSON.stringify(log.scripted));
}

reset([{ id: 5, url: "https://flow.google.com/project/OTHER", status: "complete", lastAccessed: Date.now(), discarded: false, frozen: false }]);
{
  await dispatch({ action: ACTION.FLOW_EXTEND_SUBMIT, data: GOOD }).catch(() => {});
  ok("a tab on a DIFFERENT project is moved to this one",
    log.updated.some(([id, p]) => id === 5 && p?.url === "https://flow.google.com/project/proj-1"),
    JSON.stringify(log.updated));
}

// /about is the signed-out marketing page — no app, no tokens, ever.
reset([{ id: 6, url: "https://flow.google.com/about", status: "complete", lastAccessed: Date.now(), discarded: false, frozen: false }]);
{
  await dispatch({ action: ACTION.FLOW_EXTEND_SUBMIT, data: GOOD }).catch(() => {});
  ok("the marketing page is left behind before anything is sent",
    log.updated.some(([id, p]) => id === 6 && p?.url === "https://flow.google.com/project/proj-1"),
    JSON.stringify(log.updated));
}

// ── 6. what the page reports back ──────────────────────────────────────────
reset();
PAGE = { wiz: {}, lang: "th", href: "https://flow.google.com/project/proj-1" };
{
  let msg = "";
  try { await dispatch({ action: ACTION.FLOW_EXTEND_SUBMIT, data: GOOD }); } catch (err) { msg = err.message; }
  ok("a page with no WIZ tokens fails instead of sending a tokenless request",
    msg.includes("token") && sent.length === 0, `${msg} | sent=${sent.length}`);
  ok("…and the message says which page that was", msg.includes("flow.google.com"), msg);
}

reset();
RESPONSE = { status: 403, body: "<html>denied</html>" };
{
  let msg = "";
  try { await dispatch({ action: ACTION.FLOW_EXTEND_SUBMIT, data: GOOD }); } catch (err) { msg = err.message; }
  ok("an HTTP failure is reported with its status", msg.includes("403"), msg);
  ok("…and with what Flow actually said", msg.includes("denied"), msg);
}

reset();
RESPONSE = { status: 200, body: envelope([null, null, null, [[["", "proj-1", "", null, null, "scene-9"]]]]) };
{
  let msg = "";
  try { await dispatch({ action: ACTION.FLOW_EXTEND_SUBMIT, data: GOOD }); } catch (err) { msg = err.message; }
  ok("a frame with no media id is a failure, not a success with an empty id",
    msg.includes("mediaId"), msg || "(no error thrown)");
}

reset();
RESPONSE = { status: 200, body: envelope(["PUBLIC_ERROR_USER_QUOTA_REACHED", null, null, []]) };
{
  let msg = "";
  try { await dispatch({ action: ACTION.FLOW_EXTEND_SUBMIT, data: GOOD }); } catch (err) { msg = err.message; }
  ok("running out of Flow credit says so", /USER_QUOTA_REACHED/.test(msg), msg);
  ok("…in Thai, since an operator reads it", /โควตา/.test(msg), msg);
}

reset();
RESPONSE = { status: 200, body: ")]}'\n\n42\n[[\"di\",29],[\"af.httprm\",29,\"1\",7]]" };
{
  let msg = "";
  try { await dispatch({ action: ACTION.FLOW_EXTEND_SUBMIT, data: GOOD }); } catch (err) { msg = err.message; }
  ok("an envelope with no fZytfe frame is reported as exactly that", msg.includes("fZytfe"), msg);
}

// ── 7. the escaped-quote trap, on this RPC's own pattern ───────────────────
{
  const m = src.match(/const extendFrame = (\/.*?\/s)\.exec\(text\);/);
  ok("the extend parser pattern is in the extension", Boolean(m));
  if (m) {
    // eslint-disable-next-line no-eval
    const re = eval(m[1]);
    const text = envelope(okPayload("media-generation-\"quoted\"-id"));
    const hit = re.exec(text);
    ok("found the fZytfe frame in a real-shaped envelope", Boolean(hit));
    if (hit) {
      const payload = JSON.parse(JSON.parse(`"${hit[1]}"`));
      ok("the media id survives an escaped quote inside it",
        payload?.[3]?.[0]?.[0]?.[0] === "media-generation-\"quoted\"-id",
        JSON.stringify(payload?.[3]?.[0]?.[0]?.[0]));
    }
    // If the naive pattern coped with this input, the check above would prove
    // nothing — same argument as check-flowroom makes for jHPbke.
    let naiveBroke = true;
    try {
      const naive = /\["wrb\.fr","fZytfe","(.*?)"/s.exec(text);
      naiveBroke = !Array.isArray(JSON.parse(JSON.parse(`"${naive[1]}"`)));
    } catch { naiveBroke = true; }
    ok("the naive pattern really does break here (so the check is meaningful)", naiveBroke);
  }
}

// ── 8. the RPC mints nothing of its own ────────────────────────────────────
// Scanned over the FUNCTION BODY only — the file's minting code legitimately lives
// further down, and reaching past the closing brace turns a true assertion into a
// false alarm. The rule differs from the room RPC's: this call DOES carry a token,
// it just must not be the one to create it, or a retry can never reuse the token
// the caller already paid for.
{
  const from = src.indexOf("async function submitFlowExtendInPage(");
  const body = from < 0 ? "" : src.slice(from, src.indexOf("\r\n}", from));
  ok("the extend RPC body never calls grecaptcha itself",
    from >= 0 && !/grecaptcha/i.test(body), (body.match(/.{0,30}grecaptcha.{0,30}/i) || [""])[0]);
  ok("…but it does send the token it was given", body.includes("captchaToken"));
  ok("…and it POSTs to batchexecute", body.includes("batchexecute"));
}

console.log(`flowextend: ${pass} ตรวจผ่าน`);
for (const f of fails) console.log("  x " + f);
process.exit(fails.length ? 1 : 0);
