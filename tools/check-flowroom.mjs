// Flow rooms are created BY THE PAGE now, not by the bridge.
//
// The endpoint the bridge used to call — labs.google/fx/api/trpc/
// project.createProject — answers 404. Flow moved room creation onto
// flow.google.com's Boq `batchexecute` RPC, which needs three tokens (`at`,
// `f.sid`, `bl`) that exist only inside a loaded Flow page. So the bridge asks the
// extension and the extension runs the RPC in the tab.
//
// What this can and cannot check without a real Google session: the transport
// (bridge → extension → projectId) is driven for real against a fake extension;
// the RPC itself is verified by parsing a real-shaped batchexecute envelope with
// the extension's own regex, because the escaped-quote trap there is the one the
// spec singles out (§7.4) and a naive pattern silently truncates the project id.
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "genclip-flowroom-"));
process.env.GENCLIP_DATA_DIR = dir;
process.env.GENCLIP_MEDIA_DIR = join(dir, "media");
process.env.GENCLIP_CONSOLE_LOG = "0";

const { ACTION } = await import(new URL("../shared/protocol.mjs", import.meta.url));
const bridge = await import(new URL("../server/bridge.mjs", import.meta.url));
const ext = await import(new URL("../server/ext-link.mjs", import.meta.url));
const flow = await import(new URL("../server/flow-client.mjs", import.meta.url));

const started = await bridge.start({ port: 41980, attempts: 25 });
const BASE = `http://127.0.0.1:${started.port ?? started}`;

let pass = 0; const fails = [];
const ok = (n, c, x = "") => { if (c) { pass += 1; return; } fails.push(n); console.log("  FAIL " + n + (x ? ` — ${x}` : "")); };
const post = async (p, body) => (await fetch(BASE + p, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}),
})).json();

const bg = readFileSync(new URL("../extension/src/background.js", import.meta.url), "utf8");

// ── the bridge no longer owns a room-creation call ─────────────────────────
ok("flow-client exports no createProject", typeof flow.createProject !== "function", typeof flow.createProject);
const clientSrc = readFileSync(new URL("../server/flow-client.mjs", import.meta.url), "utf8");
ok("the dead REST URL is gone from the client", !clientSrc.includes("trpc/project.createProject"));
const runnerSrc = readFileSync(new URL("../server/runner.mjs", import.meta.url), "utf8");
ok("the runner asks the extension instead", runnerSrc.includes("ACTION.FLOW_ROOM_CREATE"));
ok("…and nothing in the runner still calls flow.createProject", !runnerSrc.includes("flow.createProject("));

// ── the action exists on every side that has to agree ──────────────────────
ok("shared protocol has FLOW_ROOM_CREATE", ACTION.FLOW_ROOM_CREATE === "flow.roomCreate", ACTION.FLOW_ROOM_CREATE);
const extProto = readFileSync(new URL("../extension/src/lib/protocol.js", import.meta.url), "utf8");
ok("the extension's protocol mirror has it too", extProto.includes('FLOW_ROOM_CREATE: "flow.roomCreate"'));
ok("the extension answers that action", bg.includes("case ACTION.FLOW_ROOM_CREATE:"));
ok("…by running the RPC in the page", bg.includes("func: createFlowRoomInPage"));

// The RPC must carry no captcha. Scanned over the FUNCTION BODY only — reaching
// past its closing brace picks up the minting code that legitimately lives
// further down the file and turns a true assertion into a false alarm.
{
  const from = bg.indexOf("function createFlowRoomInPage(");
  const body = from < 0 ? "" : bg.slice(from, bg.indexOf("\n}", from));
  ok("the room RPC body mentions no reCAPTCHA", from >= 0 && !/recaptcha/i.test(body),
    (body.match(/.{0,30}recaptcha.{0,30}/i) || [""])[0]);
  ok("…and it does POST to batchexecute", body.includes("batchexecute"));
}

// ── the transport, driven for real against a fake extension ────────────────
const INSTALL = "fake-flow-ext";
let stop = false;
const asked = [];
await post("/ext/hello", {
  v: 1, service: "genclip", type: "ext.hello", id: "",
  version: "0.2.7", installId: INSTALL, label: "Chrome ทดสอบ",
});
(async function pump() {
  while (!stop) {
    let cmd = null;
    try {
      cmd = (await (await fetch(`${BASE}/ext/poll?install=${INSTALL}`)).json()).command;
    } catch { break; }
    if (!cmd) continue;
    asked.push({ action: cmd.action, data: cmd.data || {} });
    const result = cmd.action === "flow.roomCreate"
      ? { projectId: `proj-${asked.length}` }
      : { ok: true };
    await post("/ext/result", { v: 1, service: "genclip", type: "ext.result", id: cmd.id, ok: true, result });
  }
})();
await new Promise((r) => setTimeout(r, 300));

const got = await ext.command(ACTION.FLOW_ROOM_CREATE, { title: "GenClip ทดสอบ" }, 15_000);
ok("the bridge got a projectId back", String(got?.projectId || "").startsWith("proj-"), JSON.stringify(got));
const roomAsk = asked.find((a) => a.action === "flow.roomCreate");
ok("the extension was asked for a room", Boolean(roomAsk), JSON.stringify(asked.map((a) => a.action)));
ok("the title was passed through", roomAsk?.data?.title === "GenClip ทดสอบ", JSON.stringify(roomAsk?.data));
ok("no captcha was minted for a room", !asked.some((a) => a.action === "flow.mintCaptcha"),
  JSON.stringify(asked.map((a) => a.action)));

// ── the envelope parser, with the escaped-quote trap ───────────────────────
const m = bg.match(/const frame = (\/.*?\/s)\.exec\(text\);/);
ok("the parser pattern is in the extension", Boolean(m));
if (m) {
  // eslint-disable-next-line no-eval
  const re = eval(m[1]);
  const text = ")]}'\n\n174\n"
    + '[["wrb.fr","jHPbke","[\\"proj-abc123\\",[\\"GenClip \\\\u0e17\\\\u0e14\\\\u0e2a\\\\u0e2d\\\\u0e1a\\"]]",null,null,null,"generic"],'
    + '["di",29],["af.httprm",29,"123456",7]]';
  const hit = re.exec(text);
  ok("found the jHPbke frame in a real-shaped envelope", Boolean(hit));
  if (hit) {
    const payload = JSON.parse(JSON.parse(`"${hit[1]}"`));
    ok("project id read whole, not truncated at the first escaped quote", payload[0] === "proj-abc123", String(payload[0]));
    ok("a thai title survives the double decode", String(payload[1]?.[0] || "").includes("ทดสอบ"), JSON.stringify(payload[1]));
  }
  // The naive pattern must fail on the same input, or this proves nothing.
  let naiveBroke = true;
  try {
    const naive = /\["wrb\.fr","jHPbke","(.*?)"/s.exec(text);
    naiveBroke = !Array.isArray(JSON.parse(JSON.parse(`"${naive[1]}"`)));
  } catch { naiveBroke = true; }
  ok("the naive pattern really does break here (so the check is meaningful)", naiveBroke);
}

// ── the cookie harvest carries the Google SSO set as well ──────────────────
ok("the harvest knows Google's SSO cookie names", bg.includes("__Secure-1PSIDTS") && bg.includes("SAPISID"));
ok("SSO cookies are read from google.com, their own domain",
  /getAll\(\{\s*domain:\s*"google\.com"\s*\}\)/.test(bg));
ok("the harvest returns both headers", bg.includes("cookieHeaderFull"));
ok("a missing cookie now reports what the browser DOES have", bg.includes("flowCookieReport"));

// ── a discarded tab is revived rather than minted against ──────────────────
ok("the extension checks for discarded/frozen tabs", bg.includes("tab.discarded === true") && bg.includes("tab.frozen === true"));
ok("…and probes readyState as a second signal", /func: \(\) => document\.readyState/.test(bg));
ok("tab creation is de-duplicated", bg.includes("tabCreating"));
ok("the most recently used tab wins", bg.includes("lastAccessed"));

stop = true;
await new Promise((r) => setTimeout(r, 250));
rmSync(dir, { recursive: true, force: true });
console.log(`flowroom: ${pass} ตรวจผ่าน`);
for (const f of fails) console.log("  x " + f);
process.exit(fails.length ? 1 : 0);
