// The connect log is what the PHONE reads. Everything here is about that file.
//
// One JSON per order under `connect-SP/` (or `-TTK`), and the posting side fills
// Shopee's form from it — link, caption, and the AI label switch. Three things
// this pins down, each of which was missing or wrong:
//
//   1. aiLabel. The merge runner wrote NO connect log at all
//      (`grep -c writeConnectLog server/merge-runner.mjs` was 0), so a video cut
//      from real buyer footage arrived at the post form indistinguishable from a
//      Flow clip. Ticking "ครีเอเตอร์เพิ่มป้ายกำกับ AI ไปยังเนื้อหานี้" for
//      footage a person filmed is a false declaration to the platform.
//   2. The product link is COPIED onto the job when the job is created, not
//      looked up when it finishes — the product row can be (and routinely is)
//      deleted while the job waits in the queue.
//   3. The caption. Typed on Jobs Queue or on Merge Clip, cut to the 150
//      characters Shopee keeps, and written into the order's log either when the
//      video finishes or — if it was already finished — into the file on disk.
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import http from "node:http";

const dir = mkdtempSync(join(tmpdir(), "genclip-connectlog-"));
const MEDIA = join(dir, "media");
process.env.GENCLIP_DATA_DIR = dir;
process.env.GENCLIP_MEDIA_DIR = MEDIA;
process.env.GENCLIP_CONSOLE_LOG = "0";

// Stands in for the Shopee product-image CDN: queueing a job copies every
// reference photo to disk first, and a URL it cannot fetch fails the submit.
const cdn = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "image/png" });
  res.end(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
});
await new Promise((r) => cdn.listen(0, "127.0.0.1", r));
const CDN = `http://127.0.0.1:${cdn.address().port}`;

const store = await import(new URL("../server/store.mjs", import.meta.url));
const media = await import(new URL("../server/media-store.mjs", import.meta.url));
const mergeRunner = await import(new URL("../server/merge-runner.mjs", import.meta.url));
const { ffmpegPath, ffprobePath } = await import(new URL("../server/ffmpeg.mjs", import.meta.url));
const bridge = await import(new URL("../server/bridge.mjs", import.meta.url));

const started = await bridge.start({ port: 42600, attempts: 25 });
const BASE = `http://127.0.0.1:${started.port ?? started}`;

let pass = 0; const fails = [];
const ok = (n, c, x = "") => { if (c) { pass += 1; return; } fails.push(n); console.log("  FAIL " + n + (x ? ` — ${x}` : "")); };
const post = async (p, body) => (await fetch(BASE + p, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}),
})).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readLog = (orderNumber, src = "SP") => {
  const f = join(MEDIA, `connect-${src}`, `${orderNumber}.json`);
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
};

// ── 1. the caption limit ───────────────────────────────────────────────────
// 150 is measured on the real posting form (it counted 146/150 for a
// 146-character Thai caption), not inferred from a byte budget.
{
  ok("the limit is 150", media.CAPTION_MAX === 150, String(media.CAPTION_MAX));
  ok("nothing to clean gives an empty string", media.cleanCaption(undefined) === "" && media.cleanCaption(null) === "");
  ok("surrounding spaces go", media.cleanCaption("  ตุ๊กตาหมูนุ่มมาก  ") === "ตุ๊กตาหมูนุ่มมาก");
  const exact = "ก".repeat(150);
  ok("exactly 150 Thai characters survive whole", media.cleanCaption(exact) === exact);
  const over = media.cleanCaption("ก".repeat(400));
  ok("401 characters are cut to 150", [...over].length === 150, String([...over].length));
  // Thai vowels and tone marks are separate code points and Shopee counts them,
  // so 150 "characters" is 150 code points — not 150 rendered clusters.
  const marks = media.cleanCaption("ที่".repeat(80));           // 3 code points each
  ok("tone marks count as characters, like Shopee counts them", [...marks].length === 150, String([...marks].length));
  const emoji = media.cleanCaption(`${"ก".repeat(149)}🎉`);
  ok("an emoji at the boundary stays whole", emoji.endsWith("🎉"), JSON.stringify(emoji.slice(-3)));
  const cutAtEmoji = media.cleanCaption(`${"ก".repeat(150)}🎉`);
  ok("and is dropped rather than halved when it does not fit",
    !/[\uD800-\uDFFF]/.test(cutAtEmoji) && [...cutAtEmoji].length === 150, JSON.stringify(cutAtEmoji.slice(-3)));
}

// ── 2. the link is copied onto the job when the job is created ─────────────
const LONG_NAME = "COD ตุ๊กตาหมู ตุ๊กตาของเล่น 35cm ดวงอาทิตย์ หมู ผ้า ตุ๊กตา ของเล่นเด็ก ของขวัญวันเกิด พร้อมส่งจากไทย";
const PDP = "https://shopee.co.th/product/1647116281/53560110817";
store.upsertProduct({
  shopid: "1647116281", itemid: "53560110817", name: LONG_NAME, price: 199,
  url: PDP, images: [`${CDN}/a.png`],
});
const productId = "1647116281_53560110817";
const queued = await post("/api/jobs", { productIds: [productId], caption: "แคปชั่นตอนส่งเข้าคิว" });
ok("the product queued", queued.jobs?.length === 1, JSON.stringify(queued).slice(0, 120));

const flowJob = store.jobs().find((j) => j.id === queued.jobs[0].id);
ok("the job carries the product link", flowJob?.productUrl === PDP, flowJob?.productUrl);
ok("…and the full product name, not the 70-character row title",
  flowJob?.productName === LONG_NAME, `${flowJob?.productName?.length} chars`);
ok("the row title is still the short one", flowJob?.title.length <= 70, String(flowJob?.title.length));
ok("a caption sent with the submit is kept", flowJob?.postCaption === "แคปชั่นตอนส่งเข้าคิว", flowJob?.postCaption);

// THE POINT of copying it: the ordinary way of working is search → send to the
// queue → clear the list, and that last step used to take the link away from
// every job still waiting.
store.deleteProduct(productId);
ok("the product row is gone", !store.product(productId));
ok("the queued job still has its link", store.job(flowJob.id)?.productUrl === PDP, store.job(flowJob.id)?.productUrl);
{
  const snap = await (await fetch(`${BASE}/api/state`)).json();
  ok("and the page sees it too", (snap.jobs || []).find((j) => j.id === flowJob.id)?.productUrl === PDP);
}

// ── 3. a merge job is given the same three things at queue time ────────────
// Two products: one whose row still exists (the link comes off the record) and
// one whose row is gone (the link is rebuilt from the ids the clip carries — a
// post with no link is the one failure nobody can fix from the phone).
const KNOWN_URL = "https://shopee.co.th/product/222/333";
store.upsertProduct({ shopid: "222", itemid: "333", name: "ครีมกันแดด SPF50 กันน้ำ", url: KNOWN_URL, images: [`${CDN}/b.png`] });

const clipDir = join(dir, "clips");
mkdirSync(clipDir, { recursive: true });
const ffmpeg = ffmpegPath();
const haveFfmpeg = spawnSync(ffmpeg, ["-version"]).status === 0
  && spawnSync(ffprobePath(), ["-version"]).status === 0;

function makeClip(name) {
  const dest = join(clipDir, name);
  if (!haveFfmpeg) { writeFileSync(dest, "x"); return dest; }
  const r = spawnSync(ffmpeg, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=1",
    "-pix_fmt", "yuv420p", dest,
  ]);
  if (r.status !== 0) throw new Error(`ffmpeg could not make a test clip: ${String(r.stderr).slice(0, 200)}`);
  return dest;
}

const added = store.addReviewClips([
  { productId: "222_333", productName: "ครีมกันแดด SPF50 กันน้ำ", shopid: "222", itemid: "333",
    url: "https://cdn/x1.mp4", path: makeClip("a1.mp4"), seconds: 1, comment: "ของดีจริง" },
  { productId: "222_333", productName: "ครีมกันแดด SPF50 กันน้ำ", shopid: "222", itemid: "333",
    url: "https://cdn/x2.mp4", path: makeClip("a2.mp4"), seconds: 1, comment: "ส่งไว" },
  // A product the app no longer holds a row for — exactly what deleting it on
  // the ค้นหาสินค้า page leaves behind.
  { productId: "999_888", productName: "กางเกงยีนส์ฟ้าวินเทจ", shopid: "999", itemid: "888",
    url: "https://cdn/y1.mp4", path: makeClip("b1.mp4"), seconds: 1, comment: "ใส่สบาย" },
]);
ok("three review clips are in the pool", added.length === 3, String(added.length));

// Merge with the settings a fast, boring cut needs: no effects, no music, small
// export — this test is about the log, not about the filter graph.
store.updateSettings({
  merge: {
    fancyFx: false, music: "none", export: "720x1280@30", maxSeconds: 0,
    shuffle: false, deleteSource: false, voiceover: false, autoMerge: false,
  },
});

const LONG_CAPTION = `${"ครีมกันแดดตัวนี้ดีมาก ".repeat(20)}`;   // well past 150
const mergeOut = await post("/api/merge/start", {
  clipIds: added.map((c) => c.id),
  caption: LONG_CAPTION,
});
ok("one merge job per product, not one per clip", mergeOut.jobs?.length === 2, JSON.stringify(mergeOut.jobs?.length));

const jobA = store.mergeJobs().find((j) => j.productId === "222_333");
const jobB = store.mergeJobs().find((j) => j.productId === "999_888");
ok("the known product's job took the link off the record", jobA?.productUrl === KNOWN_URL, jobA?.productUrl);
ok("the deleted product's job rebuilt one from the clip's own ids",
  jobB?.productUrl === "https://shopee.co.th/product/999/888", jobB?.productUrl);
ok("both jobs know which source folder they write into", jobA?.source === "SP" && jobB?.source === "SP",
  `${jobA?.source}/${jobB?.source}`);
ok("the caption was cut to 150 on the way in", jobA?.postCaption === media.cleanCaption(LONG_CAPTION),
  `${[...(jobA?.postCaption || "")].length} chars`);
// merge-runner.mjs already reads `job.caption` as the words to burn ON SCREEN.
// Reusing that key would print the post caption over the video.
ok("the post caption did NOT land on the on-screen-text key", !jobA?.caption, JSON.stringify(jobA?.caption));

// ── 4. the payload a merged video writes ───────────────────────────────────
{
  const payload = mergeRunner.mergeConnectPayload(
    { orderNumber: "ZZ-0001-111", productId: "222_333", productName: "ครีมกันแดด SPF50 กันน้ำ",
      productUrl: KNOWN_URL, postCaption: "ของดีบอกต่อ", createdAt: 1700000000000 },
    { clips: [{ path: "C:\\clips\\a1.mp4" }, { path: "" }], finalVideo: "C:\\out\\ZZ-0001-111-merge.mp4", finishedAt: 1700000009999 },
  );
  ok("a merged video is NOT labelled AI", payload.aiLabel === false, JSON.stringify(payload.aiLabel));
  ok("aiLabel is a real boolean, not a missing key", "aiLabel" in payload && typeof payload.aiLabel === "boolean");
  ok("the caption comes from the job", payload.caption === "ของดีบอกต่อ", payload.caption);
  ok("so does the link", payload.productUrl === KNOWN_URL, payload.productUrl);
  ok("and the product id", payload.productId === "222_333", payload.productId);
  ok("no model is claimed — nothing was generated", payload.videoModel === "", JSON.stringify(payload.videoModel));
  ok("the source clips are listed as the scenes", payload.sceneCount === 2 && payload.scenes.length === 2,
    JSON.stringify(payload.sceneCount));
  ok("a scene whose file is gone has an empty path, not a broken one",
    payload.scenes[1].video === "" && payload.scenes[0].video === "C:\\clips\\a1.mp4", JSON.stringify(payload.scenes));
  ok("it names the finished file", payload.finalVideo.endsWith("ZZ-0001-111-merge.mp4"), payload.finalVideo);
  ok("createdAt comes from the job, finishedAt from the caller",
    payload.createdAt === 1700000000000 && payload.finishedAt === 1700000009999);
  // The Flow log's key set, so nothing downstream has to know which pipeline
  // produced the file it is reading.
  for (const key of ["productId", "productName", "productUrl", "videoModel", "sceneCount", "textMode",
    "character", "scenes", "finalVideo", "status", "createdAt", "finishedAt", "caption", "aiLabel"]) {
    ok(`the payload has ${key}`, key in payload);
  }
}

// ── 5. the merge really writes it ──────────────────────────────────────────
if (!haveFfmpeg) {
  console.log("  ข้าม: ไม่มี ffmpeg/ffprobe บนเครื่องนี้ — ข้ามการเรนเดอร์จริง");
  // Not a substitute for the run below, but it does catch the call being deleted.
  const src = readFileSync(new URL("../server/merge-runner.mjs", import.meta.url), "utf8");
  ok("merge-runner still writes a connect log", /writeConnectLog\(job\.orderNumber/.test(src));
} else {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const live = store.mergeJobs().filter((j) => j.status === "queued" || j.status === "running");
    if (!live.length) break;
    await sleep(200);
  }
  const doneA = store.mergeJobs().find((j) => j.id === jobA.id);
  const doneB = store.mergeJobs().find((j) => j.id === jobB.id);
  ok("both merges finished", doneA?.status === "done" && doneB?.status === "done",
    `${doneA?.status}: ${doneA?.error || ""} / ${doneB?.status}: ${doneB?.error || ""}`);

  const logA = readLog(jobA.orderNumber);
  ok("the merged order got a connect log", Boolean(logA), join(MEDIA, "connect-SP", `${jobA.orderNumber}.json`));
  if (logA) {
    ok("it is not labelled AI", logA.aiLabel === false, JSON.stringify(logA.aiLabel));
    ok("it carries the caption that was typed", logA.caption === media.cleanCaption(LONG_CAPTION),
      `${[...(logA.caption || "")].length} chars`);
    ok("it carries the product link", logA.productUrl === KNOWN_URL, logA.productUrl);
    ok("it names the order it belongs to", logA.orderNumber === jobA.orderNumber, logA.orderNumber);
    ok("it counts the two clips that went in", logA.sceneCount === 2, String(logA.sceneCount));
    ok("the file it names actually exists", Boolean(logA.finalVideo) && existsSync(logA.finalVideo), logA.finalVideo);
    ok("the source clips are named and still on disk",
      logA.scenes?.length === 2 && logA.scenes.every((s) => s.video && existsSync(s.video)), JSON.stringify(logA.scenes));
  }
  const logB = readLog(jobB.orderNumber);
  ok("the second product got its own log with its own link",
    logB?.productUrl === "https://shopee.co.th/product/999/888", logB?.productUrl);

  // A test render is a preview of the fx settings, not an order. A connect log
  // for it would hand the posting side a throwaway file to publish.
  const tested = await post("/api/merge/test", {});
  ok("the fx test render started", tested.ok === true, JSON.stringify(tested).slice(0, 100));
  const testDeadline = Date.now() + 120_000;
  while (Date.now() < testDeadline) {
    const j = store.mergeJobs().find((x) => x.id === tested.job.id);
    if (j && j.status !== "queued" && j.status !== "running") break;
    await sleep(200);
  }
  const testJob = store.mergeJobs().find((x) => x.id === tested.job.id);
  ok("the test render finished", testJob?.status === "done", `${testJob?.status}: ${testJob?.error || ""}`);
  ok("and wrote NO connect log", readLog(tested.job.orderNumber) === null, tested.job.orderNumber);
}

// ── 6. captioning an order that has already finished ───────────────────────
// The Flow runner writes its log when the job finishes. A caption typed after
// that has to reach the FILE, or the app and the phone disagree about the post.
{
  const orderNumber = flowJob.orderNumber;
  media.writeConnectLog(orderNumber, {
    productId, productName: LONG_NAME, productUrl: PDP,
    videoModel: "veo_3_1_i2v_lite_low_priority", sceneCount: 2, textMode: "withText",
    character: "", scenes: [], finalVideo: join(MEDIA, "video-final-SP", `${orderNumber}-final.mp4`),
    caption: "แคปชั่นตอนส่งเข้าคิว", aiLabel: true, status: "done", createdAt: 1, finishedAt: 2,
  }, "SP");

  const LATE = "แก้แคปชั่นทีหลัง ".repeat(30);
  const out = await post("/api/jobs/caption", { ids: [flowJob.id], caption: LATE });
  ok("the caption call reports the job it changed", out.updated === 1, JSON.stringify(out).slice(0, 120));
  ok("…and that it rewrote the log already on disk", out.patched === 1, JSON.stringify(out.patched));
  ok("the job record holds the new caption", store.job(flowJob.id)?.postCaption === media.cleanCaption(LATE),
    String([...(store.job(flowJob.id)?.postCaption || "")].length));

  const log = readLog(orderNumber);
  ok("the file holds it too — cut at 150, not stored whole", log?.caption === media.cleanCaption(LATE),
    `${[...(log?.caption || "")].length} chars`);
  ok("patching changed ONLY the caption — the AI label survived", log.aiLabel === true, JSON.stringify(log.aiLabel));
  ok("…and the link", log.productUrl === PDP, log.productUrl);
  ok("…and the model", log.videoModel === "veo_3_1_i2v_lite_low_priority", log.videoModel);
  ok("…and the final file", String(log.finalVideo).endsWith(`${orderNumber}-final.mp4`), log.finalVideo);

  // A job that has not produced a video yet has no log, and captioning it must
  // not invent one: a connect log with no video in it is a row the posting side
  // would try to publish.
  const ghost = store.addJob({ status: "queued", orderNumber: "QQ-0002-222", title: "ยังไม่ได้รัน", source: "SP" });
  const out2 = await post("/api/jobs/caption", { id: ghost.id, caption: "ยังไม่เสร็จ" });
  ok("captioning an unfinished order updates the job", out2.updated === 1, JSON.stringify(out2));
  ok("…and creates no connect log for it", out2.patched === 0 && readLog("QQ-0002-222") === null);
  ok("patchConnectLog refuses to create a file on its own",
    media.patchConnectLog("NO-0000-000", { caption: "x" }, "SP") === "" && readLog("NO-0000-000") === null);

  // A merged order is re-captionable too — same post form, same log, and the two
  // queues are separate lists only because their lifecycles are.
  if (haveFfmpeg) {
    const out3 = await post("/api/jobs/caption", { id: jobA.id, caption: "แคปชั่นใหม่หลังดูคลิปแล้ว" });
    ok("a merge job takes a caption from the same route", out3.updated === 1, JSON.stringify(out3).slice(0, 120));
    ok("…and its finished log is rewritten", readLog(jobA.orderNumber)?.caption === "แคปชั่นใหม่หลังดูคลิปแล้ว",
      readLog(jobA.orderNumber)?.caption);
    ok("…without turning the AI label on", readLog(jobA.orderNumber)?.aiLabel === false);
    ok("the merge job record kept it too",
      store.mergeJobs().find((m) => m.id === jobA.id)?.postCaption === "แคปชั่นใหม่หลังดูคลิปแล้ว");
  }

  const bad = await post("/api/jobs/caption", { ids: [], caption: "ไม่มีงาน" });
  ok("no jobs named is an error, in Thai", /แคปชั่น/.test(bad.error || ""), JSON.stringify(bad).slice(0, 120));
}

// ── 7. the two pages that write captions ───────────────────────────────────
{
  const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");

  ok("the Jobs Queue page has a caption box", html.includes('id="queueCaption"'));
  ok("the Merge Clip page has one too", html.includes('id="mergeCaption"'));
  ok("both boxes stop at 150 characters",
    (html.match(/maxlength="150"/g) || []).length >= 2, String((html.match(/maxlength="150"/g) || []).length));
  ok("each box has a live counter", html.includes('id="queueCaptionCount"') && html.includes('id="mergeCaptionCount"'));
  ok("the Jobs Queue box has a button that applies it", html.includes('id="queueCaptionApply"'));

  ok("the page agrees with the server about the limit", /const CAPTION_MAX = 150;/.test(app));
  ok("the queue button posts to the caption route", app.includes('api("/api/jobs/caption"'));
  // Both merge calls, named separately. One regex for "clipIds, caption:" passes
  // on the retry line alone — `card.clipIds, caption:` contains it — so a start
  // button that stopped sending the caption went unnoticed.
  ok("the เริ่ม button's body carries the caption",
    /body: \{ clipIds, caption: \$\("mergeCaption"\)\.value\.trim\(\) \}/.test(app));
  ok("and so does ลองใหม่ — a replacement job must not post silently",
    /body: \{ clipIds: card\.clipIds, caption: \$\("mergeCaption"\)\.value\.trim\(\) \}/.test(app));
  ok("a captioned row says so", app.includes("captionTag(j.postCaption)"));
}

console.log(`connectlog: ${pass} ตรวจผ่าน`);
for (const f of fails) console.log("  x " + f);
cdn.close();
// A tick for the server's handles to unwind before the process goes — exiting in
// the same tick as close() trips an assertion inside libuv on Windows.
await new Promise((r) => setTimeout(r, 150));
rmSync(dir, { recursive: true, force: true });
process.exit(fails.length ? 1 : 0);
