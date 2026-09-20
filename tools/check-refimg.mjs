// A queued job's reference photos must survive both the CDN and the operator.
//
// A stand-in image host stands for Shopee's CDN and the test takes it down
// between queueing and generating — the photo was there when the operator
// searched, and is not there when the job runs.
//
// Section 6 is the one that matters most and the one that was got wrong first:
// the copies are keyed by ORDER NUMBER, so clearing the ค้นหาสินค้า list after
// queueing a batch — the ordinary way of working — cannot take them away.
import http from "node:http";
import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "genclip-refimg-"));
process.env.GENCLIP_DATA_DIR = dir;
process.env.GENCLIP_MEDIA_DIR = join(dir, "media");
// The bridge narrates every queue and refusal. This check runs beside four others
// and only its own failures are worth printing.
process.env.GENCLIP_CONSOLE_LOG = "0";

// 1x1 PNG, so the bytes on disk can be compared to the bytes served.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

let cdnUp = true;
let hits = 0;
const cdn = http.createServer((req, res) => {
  hits += 1;
  if (!cdnUp) { res.writeHead(404); return res.end("gone"); }
  res.writeHead(200, { "content-type": "image/png" });
  res.end(PNG);
});
await new Promise((r) => cdn.listen(0, "127.0.0.1", r));
const CDN = `http://127.0.0.1:${cdn.address().port}`;

const store = await import(new URL("../server/store.mjs", import.meta.url));
const media = await import(new URL("../server/media-store.mjs", import.meta.url));
const bridge = await import(new URL("../server/bridge.mjs", import.meta.url));

const started = await bridge.start({ port: 41970, attempts: 25 });
const BASE = `http://127.0.0.1:${started.port ?? started}`;

let pass = 0; const fails = [];
// One line per FAILURE only — this runs beside four other checks.
const ok = (n, c, x = "") => { if (c) { pass += 1; return; } fails.push(n); console.log("  FAIL " + n + (x ? ` — ${x}` : "")); };
const post = async (p, body) => (await fetch(BASE + p, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}),
})).json();
const del = async (p, body) => (await fetch(BASE + p, {
  method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}),
})).json().catch(() => ({}));

store.upsertProduct({
  shopid: "1", itemid: "1", name: "ครีมกันแดด SPF50",
  price: 199, url: "https://shopee.co.th/x-i.1.1",
  images: [`${CDN}/a.png`, `${CDN}/b.png`, `${CDN}/c.png`],
});
const productId = store.products()[0].id;

// 1. queueing copies the photos to disk
hits = 0;
const q = await post("/api/jobs", { productIds: [productId] });
ok("job queued", Array.isArray(q.jobs) && q.jobs.length === 1, JSON.stringify(q).slice(0, 90));
const job = store.jobs()[0];
ok("job carries LOCAL paths, not URLs",
  job.referenceImages.length === 3 && job.referenceImages.every((f) => !/^https?:/.test(f)),
  JSON.stringify(job.referenceImages).slice(0, 110));
ok("job keeps the original URLs for fallback",
  job.referenceUrls?.length === 3 && job.referenceUrls.every((u) => u.startsWith("http")),
  JSON.stringify(job.referenceUrls));
ok("all three files exist", job.referenceImages.every((f) => existsSync(f)));
ok("the bytes on disk are the bytes served",
  job.referenceImages.every((f) => { try { return readFileSync(f).equals(PNG); } catch { return false; } }));
ok("the CDN was hit exactly 3 times", hits === 3, String(hits));
ok("the files are named after the ORDER NUMBER, so they belong to the job",
  job.referenceImages.every((f) => f.includes(job.orderNumber)), `${job.orderNumber} vs ${job.referenceImages[0]}`);

// 2. a second job for the same product gets its OWN copies
hits = 0;
await post("/api/jobs", { productIds: [productId] });
const job2 = store.jobs()[0];
ok("second job has a different order number", job2.orderNumber !== job.orderNumber);
ok("…and its own files", job2.referenceImages[0] !== job.referenceImages[0],
  `${job2.referenceImages[0]} / ${job.referenceImages[0]}`);
ok("which cost a second download", hits === 3, String(hits));

// 3. THE CDN GOES AWAY — the job still has its photos
cdnUp = false;
ok("files still on disk after the CDN died", job.referenceImages.every((f) => existsSync(f)));
const flow = await import(new URL("../server/flow-client.mjs", import.meta.url));
hits = 0;
let readOk = true;
for (const f of job.referenceImages) {
  try {
    await flow.uploadReferenceImage("t", "p", f);
  } catch (err) {
    // The upload to Flow is expected to fail (there is no Flow here). What must
    // NOT happen is a failure to READ the image — that is the part under test.
    if (/could not read reference image/.test(String(err.message))) readOk = false;
  }
}
ok("every image was readable with the CDN down", readOk);
ok("reading a local copy makes no network call to the CDN", hits === 0, String(hits));

// 4. a NEW product cannot be queued while the CDN is down — and says why
store.upsertProduct({
  shopid: "2", itemid: "2", name: "เซรั่มวิตซี",
  price: 299, url: "https://shopee.co.th/y-i.2.2", images: [`${CDN}/z.png`],
});
const p2 = store.products().find((p) => p.id !== productId).id;
const before = store.jobs().length;
const bad = await post("/api/jobs", { productIds: [p2] });
ok("submit refused", !Array.isArray(bad.jobs), JSON.stringify(bad).slice(0, 80));
ok("the message names the product", /เซรั่มวิตซี/.test(bad.error || ""), bad.error);
ok("the message says it was the photo", /รูปสินค้า/.test(bad.error || ""), bad.error);
ok("NOTHING was queued — not even a partial batch", store.jobs().length === before, String(store.jobs().length));

// 5. a mixed batch adds nothing rather than half, and leaves no files behind
const filesBefore = readdirSync(media.refImagesDir()).length;
store.upsertProduct({
  shopid: "3", itemid: "3", name: "ลิปแมตต์",
  price: 99, url: "https://shopee.co.th/z-i.3.3", images: [`${CDN}/q.png`],
});
const p3 = store.products().find((p) => p.id !== productId && p.id !== p2).id;
const mixed = await post("/api/jobs", { productIds: [productId, p3] });
ok("mixed batch refused", !Array.isArray(mixed.jobs), JSON.stringify(mixed).slice(0, 80));
ok("no job from the good product either", store.jobs().length === before, String(store.jobs().length));
ok("the failed batch left no orphan files",
  readdirSync(media.refImagesDir()).length === filesBefore,
  `${readdirSync(media.refImagesDir()).length} vs ${filesBefore}`);

// 6. deleting the PRODUCT must not touch a queued job's photos
cdnUp = true;
ok("the job is still queued", store.jobs().some((j) => j.id === job.id && j.status === "queued"));
await del("/api/products", { id: productId });
ok("product is gone", !store.product(productId));
ok("the queued job's photos are untouched",
  job.referenceImages.every((f) => existsSync(f)), job.referenceImages[0]);

// …and the same for clearing the whole product list, which is what an operator
// does right after queueing a batch.
await del("/api/products", { all: true });
ok("clearing every product still leaves the job's photos",
  job.referenceImages.every((f) => existsSync(f)));

// 7. removing the JOB takes its photos
const mine = job.referenceImages.slice();
await del("/api/jobs", { ids: [job.id] });
ok("job removed", !store.jobs().some((j) => j.id === job.id));
ok("its photos are gone", mine.every((f) => !existsSync(f)), mine[0]);
ok("the OTHER job's photos survive", job2.referenceImages.every((f) => existsSync(f)));

cdn.close();
rmSync(dir, { recursive: true, force: true });
console.log(`refimg: ${pass} ตรวจผ่าน`);
for (const f of fails) console.log("  x " + f);
process.exit(fails.length ? 1 : 0);
