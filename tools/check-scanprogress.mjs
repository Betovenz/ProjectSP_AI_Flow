// The TikTok scan has to say what it is doing while it does it.
//
// A scan opens a browser tab, may wait on a person, then calls TikTok's APIs — it
// can take a minute, and the button that starts it used to give no sign of life
// until it was over. On a real run that reads as a hang, which is exactly how the
// last broken scan was reported: "ดึงโปรไฟล์ไม่มา" with nothing on screen between
// the press and the failure.
//
// Driven through the real bridge with a fake extension that answers SLOWLY, so
// the phases are observable in the snapshot while the scan is still running.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";

const dir = mkdtempSync(join(tmpdir(), "genclip-scanprog-"));
process.env.GENCLIP_DATA_DIR = dir;
process.env.GENCLIP_MEDIA_DIR = join(dir, "media");
process.env.GENCLIP_CONSOLE_LOG = "0";

// A stand-in for TikTok's own APIs, so the "resolve" phase has something to talk
// to and takes measurable time.
const tt = http.createServer((req, res) => {
  const json = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  setTimeout(() => {
    if (req.url.startsWith("/passport/web/account/info/")) {
      return json({ data: { user_info: { user_id: "700111", username: "genclip_shop", screen_name: "GenClip ช็อป" } } });
    }
    if (req.url.startsWith("/api/user/detail/")) {
      return json({ statusCode: 0, userInfo: { user: { id: "700111", uniqueId: "genclip_shop", nickname: "GenClip ช็อป", avatarMedium: "https://cdn/av.jpg" } } });
    }
    if (req.url.startsWith("/api/story/user_list/")) return json({ statusCode: 0, storyUsers: [] });
    res.writeHead(404); res.end("{}");
  }, 400);
});
await new Promise((r) => tt.listen(0, "127.0.0.1", r));
process.env.GENCLIP_TIKTOK_WEB_ORIGIN = `http://127.0.0.1:${tt.address().port}`;

const bridge = await import(new URL("../server/bridge.mjs", import.meta.url));
const started = await bridge.start({ port: 41990, attempts: 25 });
const BASE = `http://127.0.0.1:${started.port ?? started}`;

let pass = 0; const fails = [];
const ok = (n, c, x = "") => { if (c) { pass += 1; return; } fails.push(n); console.log("  FAIL " + n + (x ? ` — ${x}` : "")); };
const post = async (p, body) => (await fetch(BASE + p, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}),
})).json();
const scanState = async () => (await (await fetch(`${BASE}/api/state`)).json()).tiktok?.scan || {};

const INSTALL = "fake-prog-ext";
const JAR = [
  { name: "sessionid", value: "S1", domain: ".tiktok.com", path: "/" },
  { name: "msToken", value: "MSTOK", domain: ".tiktok.com", path: "/" },
];
let stop = false;
await post("/ext/hello", {
  v: 1, service: "genclip", type: "ext.hello", id: "",
  version: "0.2.9", channel: "tiktok", installId: INSTALL, label: "Chrome ทดสอบ",
});
(async function pump() {
  while (!stop) {
    let cmd = null;
    try {
      cmd = (await (await fetch(`${BASE}/ext/poll?channel=tiktok&install=${INSTALL}`)).json()).command;
    } catch { break; }
    if (!cmd) continue;
    let result = { ok: true };
    if (cmd.action === "tiktok.capture") {
      // Slow on purpose: this is the window in which the page must show
      // "กำลังดึง… เปิดหน้า tiktok.com อยู่".
      await new Promise((r) => setTimeout(r, 1500));
      result = { ok: true, id: "", username: "", cookies: JAR, cookieCount: JAR.length, tokens: { msToken: "MSTOK" }, needsServerAccountFetch: true };
    }
    await post("/ext/result", { v: 1, service: "genclip", type: "ext.result", id: cmd.id, ok: true, result });
  }
})();
await new Promise((r) => setTimeout(r, 300));

// ── watch the phases go past while the scan runs ───────────────────────────
const seen = [];
const watching = (async () => {
  for (let i = 0; i < 120; i += 1) {
    const s = await scanState();
    const key = `${s.phase}|${s.running}`;
    if (s.phase && seen[seen.length - 1] !== key) seen.push(key);
    if (!s.running && s.phase === "done") return;
    await new Promise((r) => setTimeout(r, 60));
  }
})();

const before = await scanState();
ok("nothing is running before the button is pressed", before.running !== true, JSON.stringify(before));

const out = await post("/api/tiktok/channels", { act: "scan" });
await watching;

ok("scan succeeded", out.ok === true, out.error);
ok("one account found", out.found === 1, String(out.found));

const phases = seen.map((s) => s.split("|")[0]);
// Not asserted: the "start" phase. It is real, but it lasts under a millisecond
// — the bridge sets it and scanProfiles reaches the first profile immediately —
// so a poller cannot reliably observe it. Asserting it would only ever be
// flaky. What matters is that the phases below are seen while running.
ok("the first thing seen was the browser half", phases[0] === "capture", JSON.stringify(phases));
ok("reported the browser half (capture)", phases.includes("capture"), JSON.stringify(phases));
ok("reported the bridge half (resolve)", phases.includes("resolve"), JSON.stringify(phases));
ok("reported finishing", phases.includes("done"), JSON.stringify(phases));
ok("capture came before resolve", phases.indexOf("capture") < phases.indexOf("resolve"), JSON.stringify(phases));
ok("the phases were visible WHILE running, not only at the end",
  seen.filter((s) => s.endsWith("|true")).length >= 2, JSON.stringify(seen));

const after = await scanState();
ok("running is cleared at the end", after.running === false, JSON.stringify(after));
ok("the final phase says done", after.phase === "done", after.phase);
ok("it reports how many it found", after.found === 1, String(after.found));

// ── a failed scan reports the reason, not just silence ─────────────────────
stop = true;                                   // the extension stops answering
await new Promise((r) => setTimeout(r, 1500)); // let the lane go quiet
const dead = await post("/api/tiktok/channels", { act: "scan", installId: "no-such-profile" });
ok("a scan that cannot run reports not-ok", dead.ok === false, JSON.stringify(dead).slice(0, 80));
const errState = await scanState();
ok("running is cleared after a failure too", errState.running === false, JSON.stringify(errState));
ok("the phase says error", errState.phase === "error", errState.phase);
ok("and carries the reason", Boolean(errState.error), JSON.stringify(errState));

tt.close();
rmSync(dir, { recursive: true, force: true });
console.log(`scanprogress: ${pass} ตรวจผ่าน`);
for (const f of fails) console.log("  x " + f);
process.exit(fails.length ? 1 : 0);
