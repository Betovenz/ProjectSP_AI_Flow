// Shopee and TikTok products are kept apart — in the queue, and on disk.
//
// Three things this pins down, each of which was broken or missing:
//
//   1. "ส่งเข้าคิวเจน" on the Showcase page CREATES JOBS. It used to stop at
//      upsertProduct: the button said queue, the log said queue, and the Jobs
//      Queue stayed empty because nothing ever made a job.
//   2. A job records where its product came from, so the folder it writes into
//      cannot change if the product row is deleted while it waits.
//   3. Media folders are split -SP / -TTK, and anything left in the old
//      un-suffixed folders moves into -SP once, on boot.
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";

const dir = mkdtempSync(join(tmpdir(), "genclip-source-"));
const MEDIA = join(dir, "media");
process.env.GENCLIP_DATA_DIR = dir;
process.env.GENCLIP_MEDIA_DIR = MEDIA;
process.env.GENCLIP_CONSOLE_LOG = "0";

// Legacy layout, seeded BEFORE the bridge boots so the migration has work to do.
for (const [d, f] of [["video-final", "AX-0079-870-merge.mp4"], ["images", "AX-0079-870-scene-1.jpg"], ["connect", "AX-0079-870.json"]]) {
  mkdirSync(join(MEDIA, d), { recursive: true });
  writeFileSync(join(MEDIA, d, f), "x");
}

// Stands in for both product-image CDNs.
const cdn = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "image/png" });
  res.end(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
});
await new Promise((r) => cdn.listen(0, "127.0.0.1", r));
const CDN = `http://127.0.0.1:${cdn.address().port}`;

const store = await import(new URL("../server/store.mjs", import.meta.url));
const media = await import(new URL("../server/media-store.mjs", import.meta.url));
const tiktok = await import(new URL("../server/tiktok.mjs", import.meta.url));
const bridge = await import(new URL("../server/bridge.mjs", import.meta.url));

const started = await bridge.start({ port: 42000, attempts: 25 });
const BASE = `http://127.0.0.1:${started.port ?? started}`;

let pass = 0; const fails = [];
const ok = (n, c, x = "") => { if (c) { pass += 1; return; } fails.push(n); console.log("  FAIL " + n + (x ? ` — ${x}` : "")); };
const post = async (p, body) => (await fetch(BASE + p, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}),
})).json();

// ── 1. the migration ran on the way up ─────────────────────────────────────
ok("the old video-final file moved into -SP", existsSync(join(MEDIA, "video-final-SP", "AX-0079-870-merge.mp4")));
ok("images moved too", existsSync(join(MEDIA, "images-SP", "AX-0079-870-scene-1.jpg")));
ok("connect moved too", existsSync(join(MEDIA, "connect-SP", "AX-0079-870.json")));
ok("nothing was left behind in the old folder",
  (readdirSync(join(MEDIA, "video-final")).length) === 0, JSON.stringify(readdirSync(join(MEDIA, "video-final"))));
ok("it MOVED rather than copied — one file, not two",
  readdirSync(join(MEDIA, "video-final-SP")).length === 1);

// ── 2. sourceOf reads a product correctly ──────────────────────────────────
ok("a plain product is SP", media.sourceOf({ id: "123_456" }) === "SP");
ok("a showcase product is TTK", media.sourceOf({ id: "tiktok_9", source: "tiktok-showcase" }) === "TTK");
ok("…even with only the id to go on", media.sourceOf({ id: "tiktok_9" }) === "TTK");
ok("no product at all defaults to SP", media.sourceOf(null) === "SP");
ok("the two folder sets differ",
  media.orderPaths("", "SP").videoFinalDir !== media.orderPaths("", "TTK").videoFinalDir);
ok("and are named as asked", media.orderPaths("", "TTK").videoFinalDir.endsWith("video-final-TTK"),
  media.orderPaths("", "TTK").videoFinalDir);

// ── 3. a Shopee product queued from the product page ───────────────────────
store.upsertProduct({
  shopid: "1", itemid: "1", name: "ครีมกันแดด SPF50", price: 199,
  url: "https://shopee.co.th/x-i.1.1", images: [`${CDN}/a.png`],
});
const spId = store.products()[0].id;
const spOut = await post("/api/jobs", { productIds: [spId] });
ok("the Shopee product queued", Array.isArray(spOut.jobs) && spOut.jobs.length === 1, JSON.stringify(spOut).slice(0, 80));
ok("its job is tagged SP", store.jobs()[0]?.source === "SP", store.jobs()[0]?.source);

// ── 4. THE BUG: the showcase button has to create jobs ─────────────────────
const ACCOUNT = "700111";
store.upsertTiktokAccount({ id: ACCOUNT, name: "GenClip ช็อป", username: "genclip_shop", cookies: [{ name: "sessionid", value: "S1" }] });
store.setTiktokShowcase(ACCOUNT, {
  accountId: ACCOUNT, total: 2, available: 2, outOfStock: 0, pages: 1,
  products: [
    { id: "p1", title: "รองเท้ากีฬา oxyflow", price: "฿660", image: `${CDN}/s1.png`, shop: "steapex.th", available: true, canAdd: true },
    { id: "p2", title: "กางเกงยีนส์ฟ้าวินเทจ", price: "฿99", image: `${CDN}/s2.png`, shop: "ioir2059fs1", available: true, canAdd: true },
  ],
});

const jobsBefore = store.jobs().length;
const sent = await post("/api/tiktok/showcase/send", { accountId: ACCOUNT, ids: ["p1", "p2"] });
ok("the send succeeded", sent.ok === true, sent.error);
ok("it reports how many JOBS it made, not how many products it touched", sent.added === 2, String(sent.added));
ok("the Jobs Queue actually grew", store.jobs().length === jobsBefore + 2, `${store.jobs().length} vs ${jobsBefore}`);

const ttkJobs = store.jobs().filter((j) => j.source === "TTK");
ok("both new jobs are tagged TTK", ttkJobs.length === 2, String(ttkJobs.length));
ok("they carry the product titles", ttkJobs.some((j) => j.title.includes("รองเท้ากีฬา")), JSON.stringify(ttkJobs.map((j) => j.title)));
ok("the Shopee job is untouched", store.jobs().filter((j) => j.source === "SP").length === 1);

// ── 5. the queue the UI sees carries the tag ───────────────────────────────
const state = await (await fetch(`${BASE}/api/state`)).json();
const tags = (state.jobs || []).map((j) => j.source).sort();
ok("every job in the snapshot has a source", tags.every(Boolean), JSON.stringify(tags));
ok("both kinds are present", tags.includes("SP") && tags.includes("TTK"), JSON.stringify(tags));

// ── 6. the library reads both folder sets ──────────────────────────────────
writeFileSync(join(MEDIA, "video-final-TTK", "ZZ-0001-111-merge.mp4"), "x");
const lib = await post("/api/library", { act: "list" });
const bySource = Object.fromEntries((lib.videos || []).map((v) => [v.name, v.source]));
ok("it sees the migrated Shopee clip", bySource["AX-0079-870-merge.mp4"] === "SP", JSON.stringify(bySource));
ok("and the TikTok one", bySource["ZZ-0001-111-merge.mp4"] === "TTK", JSON.stringify(bySource));
ok("two rows in total", (lib.videos || []).length === 2, String((lib.videos || []).length));

// ── 7. the page renders the tag ────────────────────────────────────────────
{
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
  ok("the queue row prints a source tag", app.includes("${srcTag(j.source)}"));
  ok("the header has a column for it", html.includes("<span>แหล่ง</span>"));
  const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  const cols = css.match(/\.qrow \{[\s\S]*?grid-template-columns:([\s\S]*?);/);
  // Collapse minmax(a, b) to one token before counting. Splitting on whitespace
  // counts it as two and reports 10 tracks for a correct 8.
  const tracks = cols
    // One level of nesting matters: minmax(var(--qcol-project), 1.5fr) contains a
    // `)` of its own, so [^)]* stops early and leaves ", 1.5fr)" behind to be
    // counted as two more tracks. Same shape as the batchexecute envelope trap.
    ? cols[1].replace(/minmax\((?:[^()]|\([^()]*\))*\)/g, "T").trim().split(/\s+/).filter(Boolean).length
    : 0;
  ok("the grid has 8 tracks to match the 8 header cells", tracks === 8,
    `${tracks} tracks`);
  ok("the source tag has a style", css.includes(".src-tag"));
}

console.log(`source: ${pass} ตรวจผ่าน`);
for (const f of fails) console.log("  x " + f);
cdn.close();
// A tick for the server's handles to unwind before the process goes. Exiting in
// the same tick as close() trips an assertion inside libuv on Windows and the
// run reports 127 with every assertion green.
await new Promise((r) => setTimeout(r, 150));
rmSync(dir, { recursive: true, force: true });
process.exit(fails.length ? 1 : 0);
