// What a job runner owes the operator when things go wrong, driven for real.
//
// Four failures this pins down, all of them things that cost money or hide a
// diagnosis rather than things that merely look untidy:
//
//   1. A submitted clip is PAID FOR the moment Flow hands back a mediaName. The
//      runner then polls for minutes. Until the checkpoint existed, that name
//      lived in a local variable only — a crash, a power cut or the OOM the
//      data:-URI bloat used to cause during that window lost a finished, paid-for
//      clip with no way to ever find it again.
//   2. Rooms were opened without limit on retry. A fault that is not transient at
//      all (out of credits, signed out for good) fails identically in every room,
//      so the job never failed: the lane stayed busy forever and the Queue kept
//      claiming "กำลังทำงาน".
//   3. One Flow tab, one grecaptcha. Concurrent mints from N lanes are N calls
//      queueing on the same page with the bridge no longer knowing who has waited
//      how long — the same pile-up that produced "คำสั่ง flow.harvestCookies
//      หมดเวลา (30s)" for the cookie harvest.
//   4. The Shopee post step has to switch on "ครีเอเตอร์เพิ่มป้ายกำกับ AI" for a
//      Flow-generated clip, and the only place that knows the clip is AI is the
//      runner that generated it.
//   5. (section 13) A multi-scene job's clips are on disk the moment each one
//      finishes and are joined by the bundled ffmpeg — never by Flow's
//      runVideoFxConcatenation, which failed 4 of 4 times on real jobs and, run
//      first, left nothing on disk when it died.
//
// The queue is run FOR REAL against an in-process fake extension (server/
// ext-link.mjs's own poll/settle transport) and a stubbed Flow API, because every
// one of these is about ORDER and TIMING — a source read cannot tell whether the
// checkpoint lands before the poll or after it, and that is the whole point.
//
// ffmpeg is stubbed at the module boundary (tools/fixtures/ffmpeg-stub-hooks.mjs)
// so the exact spawn arguments are observable and no binary is needed; the same
// merge is driven against REAL ffmpeg in tools/check-localmerge.mjs.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";

register("./fixtures/ffmpeg-stub-hooks.mjs", import.meta.url);
const ffStub = (globalThis.__ffmpegStub ||= { calls: [], inspected: [] });

const dir = mkdtempSync(join(tmpdir(), "genclip-runner-robust-"));
process.env.GENCLIP_DATA_DIR = dir;
process.env.GENCLIP_MEDIA_DIR = join(dir, "media");
process.env.GENCLIP_CONSOLE_LOG = "0";
process.env.GENCLIP_JOB_GAP_MS = "0";
process.env.GENCLIP_LANE_STAGGER_MS = "0";
process.env.GENCLIP_LANE_IDLE_MS = "400";
process.env.GENCLIP_STEP_RETRY_MS = "1";     // the real 2s x attempt ladder is 90s per room
process.env.GENCLIP_POLL_MS = "60";          // the real 6s cadence is dead time here
process.env.GENCLIP_MAX_ROOMS = "5";         // = the shipped default; quoted in the assertions

let pass = 0; const fails = [];
const ok = (n, c, x = "") => { if (c) { pass += 1; return; } fails.push(n); console.log("  FAIL " + n + (x ? ` — ${x}` : "")); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const { JOB, ACTION, CHANNEL } = await import(new URL("../shared/protocol.mjs", import.meta.url));
const { FLOW_VIDEO_MODELS } = await import(new URL("../shared/catalog.mjs", import.meta.url));
const store = await import(new URL("../server/store.mjs", import.meta.url));
const ext = await import(new URL("../server/ext-link.mjs", import.meta.url));
const mediaStore = await import(new URL("../server/media-store.mjs", import.meta.url));
const runner = await import(new URL("../server/runner.mjs", import.meta.url));

const runnerSrc = readFileSync(new URL("../server/runner.mjs", import.meta.url), "utf8");
const clientSrc = readFileSync(new URL("../server/flow-client.mjs", import.meta.url), "utf8");

// ── the fake extension ─────────────────────────────────────────────────────
// Commands are handled CONCURRENTLY (each `handle()` is fired without awaiting it)
// so that overlapping requests are actually observable. A pump that awaited each
// command before polling again would serialize everything by itself and would
// "prove" the mint queue works even if it had been deleted — section 3 checks the
// room RPC really does overlap, which is what makes the mint result mean anything.
const extCalls = [];
const inFlight = new Map();
const peak = new Map();
let stopPump = false;
let roomSeq = 0;
let mintDelayMs = 0;
let failNextMints = 0;
let roomDelayMs = 0;
// One row per ACTION.FLOW_EXTEND_SUBMIT, with the EXACT payload the runner sent.
// The whole ต่อเนื่อง chain is decided by these eight fields, and every way of
// getting them wrong (the wrong source clip, a reused captcha, a missing aspect)
// still submits successfully — so the payloads are what has to be looked at.
const extendCalls = [];
let extendSeq = 0;

async function handle(cmd) {
  const n = (inFlight.get(cmd.action) || 0) + 1;
  inFlight.set(cmd.action, n);
  peak.set(cmd.action, Math.max(peak.get(cmd.action) || 0, n));
  extCalls.push({ action: cmd.action, data: cmd.data || {} });
  let result = { ok: true };
  if (cmd.action === ACTION.FLOW_MINT_CAPTCHA) {
    await wait(mintDelayMs);
    if (failNextMints > 0) {
      failNextMints -= 1;
      inFlight.set(cmd.action, inFlight.get(cmd.action) - 1);
      ext.settle({ id: cmd.id, ok: false, error: "reCAPTCHA พังชั่วคราว (ทดสอบ)" });
      return;
    }
    result = { token: `TOKEN-${extCalls.length}` };
  } else if (cmd.action === ACTION.FLOW_ROOM_CREATE) {
    await wait(roomDelayMs);
    roomSeq += 1;
    result = { projectId: `proj-${roomSeq}` };
  } else if (cmd.action === ACTION.FLOW_HARVEST_COOKIES) {
    result = { cookieHeader: "SID=test", cookieHeaderFull: "SID=test" };
  } else if (cmd.action === ACTION.FLOW_VIDEO_SUBMIT) {
    wireSeeds.push({ kind: "video" });
    if (onVideoSubmit) onVideoSubmit();
    if (failVideoSubmit) {
      inFlight.set(cmd.action, inFlight.get(cmd.action) - 1);
      ext.settle({ id: cmd.id, ok: false, error: "HTTP 500" });
      return;
    }
    const name = `video-${++videoSeq}`;
    result = { ok: true, mediaId: name, mediaName: name, projectId: cmd.data?.projectId || "", workflowId: `wf-${videoSeq}`, model: cmd.data?.videoModel || "" };
  } else if (cmd.action === ACTION.FLOW_EXTEND_SUBMIT) {
    extendCalls.push({ ...(cmd.data || {}) });
    extendSeq += 1;
    // The shape the real extension returns (extension/src/background.js's
    // FLOW_EXTEND_SUBMIT case): an OBJECT, with the media id under both spellings.
    // The bridge polls by `mediaName`; the RPC calls the same string a media id.
    result = {
      ok: true,
      mediaId: `extend-${extendSeq}`,
      mediaName: `extend-${extendSeq}`,
      projectId: cmd.data?.projectId || "",
      workflowId: `wf-extend-${extendSeq}`,
      sceneId: cmd.data?.sceneId || "",
      model: cmd.data?.videoModel || "",
    };
  }
  inFlight.set(cmd.action, inFlight.get(cmd.action) - 1);
  ext.settle({ id: cmd.id, ok: true, result });
}

(async function pump() {
  while (!stopPump) {
    const cmd = await ext.poll(CHANNEL.MAIN).catch(() => null);
    if (cmd) void handle(cmd);
  }
})();

const countCalls = (action, from = 0) => extCalls.slice(from).filter((c) => c.action === action).length;

// ── the fake Flow API ──────────────────────────────────────────────────────
const reply = (obj, extra = {}) => ({
  ok: true,
  status: 200,
  url: "https://labs.google/",
  body: null,
  async json() { return obj; },
  async text() { return JSON.stringify(obj); },
  async arrayBuffer() { return new Uint8Array([0, 1, 2, 3]).buffer; },
  ...extra,
});

let uploadSeq = 0; let imageSeq = 0; let videoSeq = 0; let sceneSeq = 0;
let failVideoSubmit = false;
let failScene = false;
const sceneRequests = [];     // every POST to .../projects/<id>/scenes, body included
let onVideoSubmit = null;   // fires mid-run, to imitate a caption typed while the clip is still polling
const wireSeeds = [];         // what flow-client actually PUT ON THE WIRE
const pollsSeen = [];         // one row per pollStatus, with what the store held at that moment
// Every hit on Flow's server-side concat. The endpoint still ANSWERS (below) so a
// runner that went back to it would succeed and be caught by the count, rather
// than fail the job and hide behind a status assertion.
let concatRequests = 0;
// The CDN's "video" bytes, per URL, so a downloaded scene file is recognisable
// as THAT scene and not merely a file that exists.
const cdnBytes = (u) => Buffer.from(`clip:${u}`);
let failDownloadFor = null;   // a cdn URL fragment whose download answers 500

function observePoll({ name, projectId }) {
  const owner = store.jobs().find((j) => (j.mediaCheckpoints || []).some((c) => c.mediaName === name));
  const row = (owner?.mediaCheckpoints || []).find((c) => c.mediaName === name);
  let onDisk = false;
  try { onDisk = readFileSync(join(dir, "genclip.json"), "utf8").includes(name); } catch { onDisk = false; }
  pollsSeen.push({ name, projectId, checkpointed: Boolean(row), sameRoom: row?.projectId === projectId, onDisk });
}

globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  const body = opts?.body ? JSON.parse(opts.body) : null;
  if (u.includes("/api/auth/session")) return reply({ access_token: "ACCESS-TOKEN" });
  if (u.includes("/flow/uploadImage")) return reply({ media: { name: `upload-${++uploadSeq}` } });
  if (u.includes("batchGenerateImages")) {
    wireSeeds.push({ kind: "image", seed: body?.requests?.[0]?.seed });
    const name = `image-${++imageSeq}`;
    return reply({ media: [{ name, fifeUrl: `https://cdn.test/${name}.jpg` }] });
  }
  if (u.includes("video:batchAsyncGenerateVideo")) {
    wireSeeds.push({ kind: "video", seed: body?.requests?.[0]?.seed });
    if (onVideoSubmit) onVideoSubmit();
    if (failVideoSubmit) return reply({ error: "flow said no" }, { ok: false, status: 500 });
    // A submit reply carries TWO ids: the media name to poll, and the workflowId a
    // Scene is keyed on. Spelled differently on purpose — a runner that passed the
    // media name off as a workflowId would be caught by the scenes request below.
    const name = `video-${++videoSeq}`;
    return reply({ media: [{ name }], workflows: [{ workflowId: `wf-${videoSeq}` }] });
  }
  if (/\/flow\/projects\/[^/]+\/scenes$/.test(u)) {
    sceneRequests.push({ url: u, body });
    if (failScene) return reply({ raiMediaFilteredReasons: ["ทดสอบ: สร้าง Scene ไม่ได้"] });
    sceneSeq += 1;
    return reply({ scene: { sceneId: `scene-${sceneSeq}`, primaryMediaId: `primary-${sceneSeq}` } });
  }
  if (u.includes("batchCheckAsyncVideoGenerationStatus")) {
    observePoll(body?.media?.[0] || {});
    return reply({ media: [{ mediaGenerationStatus: "MEDIA_GENERATION_STATUS_SUCCESSFUL" }] });
  }
  if (u.includes("media.getMediaUrlRedirect")) {
    const name = decodeURIComponent((u.split("name=")[1] || "clip"));
    return reply({}, { url: `https://cdn.test/${name}.mp4` });
  }
  if (u.includes("runVideoFxConcatenation")) { concatRequests += 1; return reply({ name: "concat-op-1" }); }
  if (u.includes("runVideoFxCheckConcatenationStatus")) {
    return reply({ status: "DONE", outputUri: "https://cdn.test/final.mp4" });
  }
  if (u.startsWith("https://cdn.test/")) {
    if (failDownloadFor && u.includes(failDownloadFor)) return reply({}, { ok: false, status: 500, url: u });
    return reply({}, { url: u, async arrayBuffer() { const b = cdnBytes(u); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); } });
  }
  throw new Error(`unexpected fetch in this test: ${u}`);
};

// ── fixtures ───────────────────────────────────────────────────────────────
const refImage = join(dir, "ref.jpg");
writeFileSync(refImage, Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0, 1, 2, 3]));

store.upsertProduct({
  id: "5551_9001", shopid: 5551, itemid: 9001,
  name: "ครีมกันแดดทดสอบ SPF50", url: "https://shopee.co.th/test", images: [refImage],
});
store.updatePreset(store.activePreset().id, { concurrency: 2 });
ok("the preset really is set to 2 lanes (the whole point of the mint check)",
  store.activePreset().concurrency === 2, String(store.activePreset().concurrency));

const queueJob = (patch) => store.addJob({
  productId: "5551_9001", title: patch.orderNumber, status: JOB.QUEUED,
  aspect: "portrait", imageModel: "NARWHAL", characterMode: "random", sceneMode: "separate",
  direction: {}, scenePlan: [], referenceImages: [refImage], referenceUrls: [], source: "SP",
  ...patch,
});

async function drainQueue(timeoutMs) {
  runner.startQueue(() => {});
  const deadline = Date.now() + timeoutMs;
  while (runner.runnerState().draining) {
    if (Date.now() > deadline) {
      runner.requestStop();
      await wait(2000);
      return false;
    }
    await wait(50);
  }
  return true;
}

// ── 1. two real jobs, two lanes ────────────────────────────────────────────
mintDelayMs = 40;    // long enough that two lanes minting at once would overlap
roomDelayMs = 40;
const jobA = queueJob({ orderNumber: "SPTESTA", videoModel: "veo_3_1_i2v_lite", textMode: "withText", sceneCount: 2 });
const jobB = queueJob({ orderNumber: "SPTESTB", videoModel: "abra_r2v_4s", textMode: "withText", sceneCount: 1 });

const finished = await drainQueue(90_000);
ok("the queue drained instead of hanging", finished);

const doneA = store.job(jobA.id);
const doneB = store.job(jobB.id);
ok("job A finished", doneA?.status === JOB.DONE, `${doneA?.status} ${doneA?.error || ""}`);
ok("job B finished", doneB?.status === JOB.DONE, `${doneB?.status} ${doneB?.error || ""}`);

// ── 2. the checkpoint exists BEFORE the first poll for that clip ────────────
ok("clips were actually polled for", pollsSeen.length >= 3, String(pollsSeen.length));
const unsaved = pollsSeen.filter((p) => !p.checkpointed);
ok("every poll ran against a mediaName the job had ALREADY saved",
  unsaved.length === 0,
  `${unsaved.length} poll(s) started with the clip unsaved: ${JSON.stringify(unsaved.slice(0, 3))}`);
ok("…and the room it was submitted into was saved with it",
  pollsSeen.every((p) => p.sameRoom),
  "pollStatus takes projectId + name, so the name alone cannot recover a clip");
ok("…and it was on DISK, not only in memory, before the wait began",
  pollsSeen.every((p) => p.onDisk),
  "the crash this exists for takes the process with it — an unflushed record is no record");

const checkpointsA = doneA?.mediaCheckpoints || [];
ok("a 2-scene job checkpoints both scenes", checkpointsA.length === 2, JSON.stringify(checkpointsA));
ok("…one row per scene, in order",
  checkpointsA.map((c) => c.sceneIndex).join(",") === "0,1", JSON.stringify(checkpointsA.map((c) => c.sceneIndex)));
ok("…each row names a real clip and its room",
  checkpointsA.every((c) => /^video-\d+$/.test(c.mediaName) && /^proj-\d+$/.test(c.projectId)),
  JSON.stringify(checkpointsA));
ok("the checkpoint survives the job finishing (it is the audit trail, not a scratch pad)",
  (doneB?.mediaCheckpoints || []).length === 1, JSON.stringify(doneB?.mediaCheckpoints));

// ── 3. mints are serialized; other commands are not ────────────────────────
ok("more than one mint happened (otherwise this proves nothing)",
  countCalls(ACTION.FLOW_MINT_CAPTCHA) >= 3, String(countCalls(ACTION.FLOW_MINT_CAPTCHA)));
ok("never two mints in flight at once",
  (peak.get(ACTION.FLOW_MINT_CAPTCHA) || 0) === 1,
  `peak ${peak.get(ACTION.FLOW_MINT_CAPTCHA)} — one tab, one grecaptcha`);
ok("the harness CAN see overlap (the room RPC overlapped across the two lanes)",
  (peak.get(ACTION.FLOW_ROOM_CREATE) || 0) >= 2,
  `peak ${peak.get(ACTION.FLOW_ROOM_CREATE)} — if this is 1 the mint result above means nothing`);
ok("every mint in the runner goes through the one queue",
  (runnerSrc.match(/ACTION\.FLOW_MINT_CAPTCHA/g) || []).length === 1,
  "a second raw ext.command() jumps the queue and races the lane mid-generation");
// Two independent guards against a rejected mint poisoning the chain, and either
// one alone is enough — which is why 5b (the behaviour) is the real check and
// these two only say WHERE it comes from. Removing both is what kills a batch.
ok("the queue advances on BOTH of a mint's settle paths",
  /const next = mintQueue\.then\(run, run\);/.test(runnerSrc),
  "then(run) alone would leave the chain rejected after the first failed mint");
ok("…and the stored tail is a copy that is settled either way",
  /mintQueue = next\.then\(\(\) => \{\}, \(\) => \{\}\);/.test(runnerSrc),
  "storing the caller's promise itself makes the next mint inherit its rejection");
ok("a queued mint is not charged the wait as part of its timeout",
  /const run = async \(\) => \{[\s\S]*?MINT_TIMEOUT_MS, signal\);/.test(runnerSrc),
  "the 90s budget has to start when the request reaches the extension, not when it joins the queue");

// ── 4. the connect log says the clip is AI ─────────────────────────────────
const connectA = join(dir, "media", "connect-SP", "SPTESTA.json");
ok("the connect log was written", existsSync(connectA), connectA);
const connect = existsSync(connectA) ? JSON.parse(readFileSync(connectA, "utf8")) : {};
ok("it flags the clip as AI so the Shopee post step ticks the AI label",
  connect.aiLabel === true, JSON.stringify(connect.aiLabel));
ok("…as a real boolean, not a string the poster would have to guess at",
  typeof connect.aiLabel === "boolean");
ok("the rest of the log is untouched",
  connect.finalVideo && connect.status === "done" && connect.sceneCount === 2,
  JSON.stringify({ f: Boolean(connect.finalVideo), s: connect.status, n: connect.sceneCount }));

// ── 5. the room cap ────────────────────────────────────────────────────────
// Every video submit answers HTTP 500 — a fault that is not transient, which is
// the case the uncapped loop could never fail.
const mark = extCalls.length;
failVideoSubmit = true;
mintDelayMs = 0;
roomDelayMs = 0;
const submitsBefore = wireSeeds.filter((w) => w.kind === "video").length;
const jobC = queueJob({ orderNumber: "SPTESTC", videoModel: "veo_3_1_i2v_lite", textMode: "noText", sceneCount: 1 });

const gaveUp = await drainQueue(60_000);
const doneC = store.job(jobC.id);
ok("the job gives up instead of retrying forever", gaveUp && doneC?.status === JOB.FAILED,
  `${doneC?.status} — an uncapped runner leaves the lane busy and the Queue saying กำลังทำงาน`);
ok("the error says how many rooms were opened",
  /เปิดห้อง Flow ใหม่ไปแล้ว 5 ห้อง/.test(doneC?.error || ""), doneC?.error);
ok("…and what the cap is",
  /เพดาน 5 ห้องต่องาน/.test(doneC?.error || ""), doneC?.error);
ok("…and carries the underlying failure, because the cap is never the diagnosis",
  /HTTP 500/.test(doneC?.error || ""), doneC?.error);
ok("exactly 1 + 5 rooms were opened for the job",
  countCalls(ACTION.FLOW_ROOM_CREATE, mark) === 6, String(countCalls(ACTION.FLOW_ROOM_CREATE, mark)));
const submits = wireSeeds.filter((w) => w.kind === "video").length - submitsBefore;
ok("…and each room really did get its full 10 attempts before the switch",
  submits === 60, `${submits} submit attempts (6 rooms x 10)`);
ok("the counter lives on the per-JOB session, not per step",
  /session\.roomsOpened = opened \+ 1;/.test(runnerSrc) && /const opened = session\.roomsOpened \|\| 0;/.test(runnerSrc),
  "counting per step lets a 3-scene job open 3x the rooms for the same dead account");

// ── 5b. one mint failing must not take the queue down with it ─────────
// Every mint after a rejected one goes through the same promise chain. Advancing
// that chain with the REJECTED promise leaves it rejected forever: the first
// captcha failure would then fail every mint of every remaining job in the batch,
// which is the whole batch, silently, from one transient error.
failVideoSubmit = false;
failNextMints = 1;
const mintMark = extCalls.length;
const jobD = queueJob({ orderNumber: "SPTESTD", videoModel: "veo_3_1_i2v_lite", textMode: "noText", sceneCount: 1 });
const recovered = await drainQueue(60_000);
const doneD = store.job(jobD.id);
ok("the job survives a mint that failed", recovered && doneD?.status === JOB.DONE,
  `${doneD?.status} ${doneD?.error || ""} — a rejected mint must not be left as the queue's tail`);
ok("…and the mints that followed it actually ran",
  countCalls(ACTION.FLOW_MINT_CAPTCHA, mintMark) >= 2, String(countCalls(ACTION.FLOW_MINT_CAPTCHA, mintMark)));
ok("…and it still checkpointed its clip before polling",
  (doneD?.mediaCheckpoints || []).length === 1, JSON.stringify(doneD?.mediaCheckpoints));

// ── 6. the message builder, and the numbers it must contain ────────────────
const capMsg = runner.roomCapMessage("งานทดสอบ [ฉาก 1/1]", 5, new Error("HTTP 429: rate limited"));
ok("the cap message is Thai", /[฀-๿]/.test(capMsg), capMsg);
ok("…names the step it gave up on", capMsg.startsWith("งานทดสอบ [ฉาก 1/1]:"), capMsg);
ok("…contains the count that was reached", capMsg.includes(" 5 ห้อง"), capMsg);
ok("…and the last error verbatim", capMsg.includes("HTTP 429: rate limited"), capMsg);
const capMsgNoErr = runner.roomCapMessage("งานทดสอบ", 5, undefined);
ok("a missing last error does not print 'undefined' at the operator",
  !/undefined/.test(capMsgNoErr), capMsgNoErr);

// ── 7. no poll anywhere starts without a checkpoint in front of it ─────────
// Read off the source, and then ALSO driven for real in section 11 below: a lost
// hop costs the whole chain after it, since each hop is generated FROM the previous
// clip's mediaName and nothing can recreate it. The source read is what survives a
// refactor that moves the run out of this harness's reach.
const pollSites = [...runnerSrc.matchAll(/(?:await |return )pollUntilDone\(/g)].map((m) => m.index);
ok("both poll sites are still there (separate + extended)", pollSites.length === 2, String(pollSites.length));
const uncheckpointed = pollSites.filter((at) => !runnerSrc.slice(Math.max(0, at - 700), at).includes("checkpointSubmittedMedia("));
ok("every poll site checkpoints the clip immediately before waiting on it",
  uncheckpointed.length === 0, `${uncheckpointed.length} poll site(s) start unsaved`);
ok("the extended hop checkpoints under its own kind",
  /checkpointSubmittedMedia\(job, \{ sceneIndex: hop, projectId: session\.projectId, mediaName, kind: "extended" \}\)/.test(runnerSrc));
ok("the checkpoint is append-only",
  /mediaCheckpoints: \[\.\.\.previous, \{/.test(runnerSrc),
  "replacing a re-submitted scene's row throws away a clip Flow will still deliver, and that was paid for");

// ── 8. the seed is derived from the order number ───────────────────────────
const s1 = runner.seedForJob("SPTESTA", 0, "video");
ok("the same order number and scene give the same seed every time",
  s1 === runner.seedForJob("SPTESTA", 0, "video"), String(s1));
ok("…in the range Flow's seed field takes", Number.isInteger(s1) && s1 >= 0 && s1 < 1_000_000, String(s1));
ok("a different scene of the same job differs",
  runner.seedForJob("SPTESTA", 1, "video") !== s1);
ok("a different order number differs",
  runner.seedForJob("SPTESTB", 0, "video") !== s1);
ok("the image, character and video steps of one scene do not share a seed",
  new Set([
    runner.seedForJob("SPTESTA", 0, "video"),
    runner.seedForJob("SPTESTA", 0, "image"),
    runner.seedForJob("SPTESTA", 0, "character"),
  ]).size === 3);
ok("a job with no order number still gets a stable seed of its own",
  /function orderNumberOf\(job\) \{\s*return job\.orderNumber \|\| `LEGACY-\$\{job\.id\}`;/.test(runnerSrc));
ok("the HAR video submit has no invented seed",
  /ext\.command\(ACTION\.FLOW_VIDEO_SUBMIT/.test(runnerSrc)
  && !/const seed = seedForJob\(orderNumberOf\(job\), sceneIndex, "video"\);/.test(runnerSrc));
ok("…and to both image calls",
  /seed: seedForJob\(orderNumberOf\(job\), sceneIndex, "image"\)/.test(runnerSrc)
  && /seed: seedForJob\(orderNumberOf\(job\), 0, "character"\)/.test(runnerSrc));
// …and DELIBERATELY NOT to the extended hop. That submit is the page-side `fZytfe`
// RPC, whose captured request has no seed slot at all — the extension says so and
// drops any `seed` it is handed. A seed computed and passed here would read as a
// reproducible chain to everyone maintaining this file while Flow rolled its own
// every hop, which is a worse state than not offering it.
// Read off the PAYLOAD OBJECT itself, not the whole file: `seed` appears all over
// this runner legitimately, and a file-wide search would pass no matter what the
// extend hop sends.
const extendPayload = (runnerSrc.match(/ext\.command\(ACTION\.FLOW_EXTEND_SUBMIT, \{[\s\S]*?\n(\s*)\}, /) || [""])[0];
ok("the extend hop's payload is readable at all", extendPayload.length > 60, extendPayload.slice(0, 80));
ok("the extended hop sends NO seed, because the wire has nowhere to put one",
  !/\bseed\b/.test(extendPayload) && !/seed: seedForJob\(orderNumber, hop, "extended"\)/.test(runnerSrc),
  "extension/src/background.js drops it; passing one only looks like it works");
ok("…and the runner says why in the hop itself, so nobody 'fixes' it back",
  /No `seed`: the captured request has no\s*\n?\s*\/\/ slot for one and the page code drops it/.test(runnerSrc)
  || /captured request has no[\s\S]{0,40}slot for one and the page code drops it/.test(runnerSrc),
  "an unexplained absence gets re-added by the next reader");
ok("the one-off image preview is deliberately NOT seeded (pressing ทดสอบ again should reroll)",
  !/testGenerateImage[\s\S]{0,1200}seed: seedForJob/.test(runnerSrc));

// Not an assertion, a HANDOFF: server/flow-client.mjs is flow-api's file, and it
// still rolls its own seed and ignores the one passed in, so nothing above is
// reproducible on the wire yet. Printed rather than failed so this suite stays
// green either side of that change.
const clientRolls = /const seed = Math\.floor\(Math\.random\(\) \* 1_000_000\);/.test(clientSrc);
const wireVideo = wireSeeds.find((w) => w.kind === "video");
if (clientRolls) {
  console.log("  note: flow-client.mjs ยังสุ่ม seed เอง — ต้องให้ flow-api รับ `seed` เข้ามาก่อน");
  console.log("        (generateImage / submitR2V / startVideoFromImage: `seed = Math.floor(...)` "
    + "→ รับ `seed` จาก argument แล้ว fallback เป็นการสุ่ม)");
  console.log(`        seed ที่ออกไปจริงตอนนี้: ${wireVideo?.seed} (runner ส่ง ${s1})`);
} else {
  ok("image calls still carry deterministic seeds", wireSeeds.filter((w) => w.kind === "image").every((w) => Number.isInteger(w.seed)),
    JSON.stringify(wireSeeds.slice(0, 3)));
}

// ── 9. the caption the phone will type into Shopee's box ───────────────────
// The connect log is the ONLY thing the posting side reads, so a caption that
// does not reach the file may as well never have been typed. Three timings, and
// the runner is the only writer for two of them (POST /api/jobs/caption can only
// patch a file that already exists, and the log does not exist until the job
// finishes) — which is exactly why the runner cannot skip the field.
const connectPath = (order) => join(dir, "media", "connect-SP", `${order}.json`);
const readLog = (order) => (existsSync(connectPath(order)) ? JSON.parse(readFileSync(connectPath(order), "utf8")) : {});

// 9a — typed on the form, i.e. already on the job when it was queued.
const CAPTION_QUEUED = "ครีมกันแดดตัวนี้ทาแล้วไม่วอก 🌞 #ครีมกันแดด";
const jobE = queueJob({
  orderNumber: "SPTESTE", videoModel: "veo_3_1_i2v_lite", textMode: "noText", sceneCount: 1,
  postCaption: CAPTION_QUEUED,
});
ok("the caption job finished", await drainQueue(60_000) && store.job(jobE.id)?.status === JOB.DONE,
  `${store.job(jobE.id)?.status} ${store.job(jobE.id)?.error || ""}`);
ok("the connect log carries the caption typed when the job was queued",
  readLog("SPTESTE").caption === CAPTION_QUEUED,
  `${JSON.stringify(readLog("SPTESTE").caption)} — this is what the phone types into Shopee's caption box`);

// 9b — typed WHILE the job runs, the common case: a clip polls for minutes and
// that is when the operator writes the caption. store.updateJob() replaces the
// row object, so the `job` the runner was handed never sees it; and the route's
// own patch is a no-op because there is no file yet. `patchedMidRun` records
// that no-op, so this can only pass if the RUNNER carried the caption itself.
const CAPTION_MIDRUN = "พร้อมส่ง ส่งไว ทักแชทได้เลย";
let patchedMidRun = null;
const jobF = queueJob({ orderNumber: "SPTESTF", videoModel: "veo_3_1_i2v_lite", textMode: "noText", sceneCount: 1 });
onVideoSubmit = () => {
  if (patchedMidRun !== null) return;
  store.updateJob(jobF.id, { postCaption: CAPTION_MIDRUN });          // what POST /api/jobs/caption does
  patchedMidRun = mediaStore.patchConnectLog("SPTESTF", { caption: CAPTION_MIDRUN }, "SP");
};
ok("the mid-run caption job finished", await drainQueue(60_000) && store.job(jobF.id)?.status === JOB.DONE,
  `${store.job(jobF.id)?.status} ${store.job(jobF.id)?.error || ""}`);
onVideoSubmit = null;
ok("the caption route had NOTHING to patch mid-run (so only the runner can have written it)",
  patchedMidRun === "", JSON.stringify(patchedMidRun));
ok("a caption typed while the job was running still reaches the connect log",
  readLog("SPTESTF").caption === CAPTION_MIDRUN,
  `${JSON.stringify(readLog("SPTESTF").caption)} — reading the job snapshot the runner was handed loses it silently`);

// 9c — the other direction: the log already carries a caption the route patched
// in, and the order is run again. writeConnectLog replaces the file wholesale, so
// a runner that writes its own idea of the caption unconditionally deletes the
// operator's. Only the FILE is patched here, never the db, so a runner that just
// re-read the store would still wipe it.
const CAPTION_EDITED = "แก้แคปชั่นทีหลัง ห้ามโดนทับ";
const jobG = queueJob({ orderNumber: "SPTESTG", videoModel: "veo_3_1_i2v_lite", textMode: "noText", sceneCount: 1 });
await drainQueue(60_000);
ok("the re-run fixture finished with an empty caption", store.job(jobG.id)?.status === JOB.DONE
  && readLog("SPTESTG").caption === "", JSON.stringify(readLog("SPTESTG").caption));
mediaStore.patchConnectLog("SPTESTG", { caption: CAPTION_EDITED }, "SP");
const jobG2 = queueJob({ orderNumber: "SPTESTG", videoModel: "veo_3_1_i2v_lite", textMode: "noText", sceneCount: 1 });
ok("the re-run finished", await drainQueue(60_000) && store.job(jobG2.id)?.status === JOB.DONE,
  `${store.job(jobG2.id)?.status} ${store.job(jobG2.id)?.error || ""}`);
ok("re-running the order does not wipe the caption already on disk",
  readLog("SPTESTG").caption === CAPTION_EDITED,
  `${JSON.stringify(readLog("SPTESTG").caption)} — the file is the last resort, not the first`);
ok("…and the re-run really did rewrite the file (otherwise the check above is vacuous)",
  readLog("SPTESTG").finishedAt >= readLog("SPTESTF").finishedAt && readLog("SPTESTG").sceneCount === 1,
  `${readLog("SPTESTG").finishedAt} vs ${readLog("SPTESTF").finishedAt}`);

// ── 10. the link in the log is the job's own copy ──────────────────────────
// bridge.mjs copies productUrl/productName onto the job at submit time precisely
// because the product row can be deleted while the job waits. Reading the row at
// write time throws that copy away for nothing — so the copy must win, and be
// seen to win, which is why the fixture's copies differ from the row's values.
const JOB_URL = "https://shopee.co.th/affiliate-link-from-the-job";
const JOB_NAME = "ชื่อสินค้าเต็มที่ก็อปไว้ตอนเข้าคิว";
const jobH = queueJob({
  orderNumber: "SPTESTH", videoModel: "veo_3_1_i2v_lite", textMode: "noText", sceneCount: 1,
  productUrl: JOB_URL, productName: JOB_NAME,
});
ok("the copied-fields job finished", await drainQueue(60_000) && store.job(jobH.id)?.status === JOB.DONE,
  `${store.job(jobH.id)?.status} ${store.job(jobH.id)?.error || ""}`);
ok("the connect log uses the link copied onto the job, not the one on the product row",
  readLog("SPTESTH").productUrl === JOB_URL, readLog("SPTESTH").productUrl);
ok("…and the full product name copied with it",
  readLog("SPTESTH").productName === JOB_NAME, readLog("SPTESTH").productName);
ok("…while the product row it came from really does say something else",
  store.product("5551_9001").url !== JOB_URL && store.product("5551_9001").name !== JOB_NAME);

// ── 11. a deleted product row must not kill a queued job ───────────────────
// The Products page is cleared and re-scraped while a long queue is still
// draining. The job already carries the link, the name and its own copies of the
// images, so there is nothing left to look the row up for — failing here threw
// away a job for a reason that has no effect on how it runs.
store.upsertProduct({
  id: "5551_9002", shopid: 5551, itemid: 9002,
  name: "สินค้าที่จะถูกลบทิ้ง", url: "https://shopee.co.th/gone", images: [refImage],
});
const jobI = queueJob({
  productId: "5551_9002", orderNumber: "SPTESTI", videoModel: "veo_3_1_i2v_lite",
  textMode: "noText", sceneCount: 1, productUrl: JOB_URL, productName: JOB_NAME,
});
ok("the product row was really deleted before the job ran",
  store.deleteProduct("5551_9002") && store.product("5551_9002") === null);
const logMark = store.logTail(400).length;
ok("the job runs to completion with its product row gone",
  await drainQueue(60_000) && store.job(jobI.id)?.status === JOB.DONE,
  `${store.job(jobI.id)?.status} ${store.job(jobI.id)?.error || ""} — the job carries everything the run needs`);
ok("…and it still produced a video file",
  Boolean(readLog("SPTESTI").finalVideo) && existsSync(readLog("SPTESTI").finalVideo),
  JSON.stringify(readLog("SPTESTI").finalVideo));
ok("…and the log still carries the link, from the job's copy",
  readLog("SPTESTI").productUrl === JOB_URL && readLog("SPTESTI").productName === JOB_NAME,
  JSON.stringify({ u: readLog("SPTESTI").productUrl, n: readLog("SPTESTI").productName }));
const missingWarn = store.logTail(400).slice(logMark).find((e) => /แถวสินค้าถูกลบ/.test(e.msg));
ok("…and it said so, in Thai, instead of doing it silently",
  Boolean(missingWarn) && missingWarn.level === "warn", JSON.stringify(missingWarn || null));

// A job with the row gone AND nothing copied onto it is genuinely unrunnable —
// that one still has to fail, and the message has to name what is missing rather
// than say "deleted?" and leave the operator guessing.
const jobJ = queueJob({
  productId: "5551_9003", orderNumber: "SPTESTJ", videoModel: "veo_3_1_i2v_lite", textMode: "noText",
  sceneCount: 1, referenceImages: [], referenceUrls: [], productUrl: "", productName: "",
});
await drainQueue(60_000);
const doneJ = store.job(jobJ.id);
ok("a job with no row, no link and no image copies still fails", doneJ?.status === JOB.FAILED, doneJ?.status);
ok("…in Thai", /[฀-๿]/.test(doneJ?.error || ""), doneJ?.error);
ok("…naming both things it is missing",
  /ลิงก์สินค้า/.test(doneJ?.error || "") && /รูปอ้างอิง/.test(doneJ?.error || ""), doneJ?.error);
ok("…and no connect log was written for it (a row with no video is worse than no row)",
  !existsSync(connectPath("SPTESTJ")));

// ── 12. the ต่อเนื่อง (Extended) chain, driven end to end ──────────────────
// Everything about this chain is ORDER, and every way of getting it wrong still
// succeeds: extending the wrong clip succeeds, reusing one captcha for both hops
// succeeds, sending no aspect succeeds. Only the payloads that actually went out
// can tell them apart, so they are captured above and read here.
//
// Two hops, so "the previous clip" and "the first clip" are different values —
// with a single hop, extendedVideos[0] and extendedVideos[hop-1] are the same
// thing and the check proves nothing.
const extendMark = extendCalls.length;
const sceneMark = sceneRequests.length;
const ffMarkK = ffStub.calls.length;
const concatMarkK = concatRequests;
const jobK = queueJob({
  orderNumber: "SPTESTK", videoModel: "veo_3_1_i2v_lite", textMode: "noText",
  sceneCount: 3, sceneMode: "extended", aspect: "landscape",
  scenePlan: [{ text: "" }, { text: "" }, { text: "" }],
  sceneVideoPrompts: ["", "หมุนสินค้าให้เห็นด้านข้าง", ""],
});
ok("the extended job finished", await drainQueue(90_000) && store.job(jobK.id)?.status === JOB.DONE,
  `${store.job(jobK.id)?.status} ${store.job(jobK.id)?.error || ""}`);
const doneK = store.job(jobK.id);
const hopsK = extendCalls.slice(extendMark);
// Job K's ffmpeg activity, sliced NOW (section 13a reads it after other jobs ran).
const ffCallsK = ffStub.calls.slice(ffMarkK);
const inspectedK = ffStub.inspected.slice(-3);
const concatRequestsK = concatRequests - concatMarkK;

ok("3 scenes = 1 original + 2 extend hops", hopsK.length === 2, String(hopsK.length));

// The Scene call, on the wire. `workflowIds: [undefined]` is what a runner that
// still passes primaryMediaId produces, and the media name is what a runner that
// grabbed the wrong id of the two produces — both are visible only here.
const sceneReq = sceneRequests[sceneMark];
ok("a Scene was created for the chain", Boolean(sceneReq), String(sceneRequests.length - sceneMark));
ok("…keyed on the FIRST CLIP'S WORKFLOW id",
  /^wf-\d+$/.test(sceneReq?.body?.workflowIds?.[0] || ""), JSON.stringify(sceneReq?.body));
ok("…and never on its media name",
  !/^video-\d+$/.test(sceneReq?.body?.workflowIds?.[0] || ""),
  `${JSON.stringify(sceneReq?.body)} — a media id sent to the scenes endpoint is a wasted round trip`);
ok("…and the scene record was saved on the job",
  doneK?.extendedScenes?.[0]?.sceneId === `scene-${sceneSeq}`, JSON.stringify(doneK?.extendedScenes));

// The chain itself: hop 1 continues the ORIGINAL, hop 2 continues HOP 1.
const firstClip = (doneK?.mediaCheckpoints || []).find((c) => c.kind === "scene")?.mediaName;
ok("the original clip is identifiable", /^video-\d+$/.test(firstClip || ""), String(firstClip));
ok("hop 1 extends the original clip", hopsK[0]?.sourceMediaId === firstClip,
  `${hopsK[0]?.sourceMediaId} vs ${firstClip}`);
ok("hop 2 extends HOP 1's clip, not the original",
  hopsK[1]?.sourceMediaId !== firstClip,
  `${hopsK[1]?.sourceMediaId} — extendedVideos[0] every hop makes both clips continue scene 1`);
ok("…and it is exactly what hop 1 handed back",
  hopsK[1]?.sourceMediaId === `extend-${extendSeq - 1}`,
  `${hopsK[1]?.sourceMediaId} vs extend-${extendSeq - 1}`);
ok("positions count up from 1", hopsK.map((h) => h.position).join(",") === "1,2",
  JSON.stringify(hopsK.map((h) => h.position)));

// A captcha is single-use and action-scoped. Reusing one across both hops is the
// mistake the extension deliberately refuses to paper over by minting its own.
ok("every hop carries a captcha token", hopsK.every((h) => Boolean(h.captchaToken)),
  JSON.stringify(hopsK.map((h) => h.captchaToken)));
ok("…a FRESHLY MINTED one per hop, never the same token twice",
  new Set(hopsK.map((h) => h.captchaToken)).size === hopsK.length,
  JSON.stringify(hopsK.map((h) => h.captchaToken)));

// The hop model, ON THE WIRE. Spelled out as a literal rather than fetched back
// through extendedModelFor(): asking the mapping under test what it expects makes
// the assertion agree with any mapping at all, including a broken one.
// jobK is veo_3_1_i2v_lite — a PAID Veo model, so its hops belong on the paid Veo
// extension, not on the free _low_priority lane a single constant used to send
// every chain to.
ok("the hops use the extend model, not the job's own",
  hopsK.every((h) => h.videoModel === "veo_3_1_extension_lite"),
  JSON.stringify(hopsK.map((h) => h.videoModel)));
ok("…and the job's videoModel really is something else (or the check above is vacuous)",
  doneK?.videoModel === "veo_3_1_i2v_lite", String(doneK?.videoModel));
ok("…and a paid model's hops did NOT land on the free x20-only lane",
  hopsK.every((h) => h.videoModel !== "veo_3_1_extension_lite_low_priority"),
  JSON.stringify(hopsK.map((h) => h.videoModel)));
ok("every hop names the scene it belongs to",
  hopsK.every((h) => h.sceneId === `scene-${sceneSeq}`), JSON.stringify(hopsK.map((h) => h.sceneId)));
ok("every hop carries its own prompt, built per scene",
  hopsK.every((h) => typeof h.prompt === "string" && h.prompt.trim().startsWith("Scene "))
  && hopsK[0].prompt !== hopsK[1].prompt,
  JSON.stringify(hopsK.map((h) => String(h.prompt).slice(0, 20))));
ok("…and the operator's own box reached the hop it was typed against",
  hopsK[0].prompt.includes("หมุนสินค้าให้เห็นด้านข้าง") && !hopsK[1].prompt.includes("หมุนสินค้าให้เห็นด้านข้าง"),
  "sceneVideoPrompts[hop] must reach the matching extend call");
ok("every hop is told the aspect, or the page silently makes it portrait",
  hopsK.every((h) => h.aspect === "landscape"), JSON.stringify(hopsK.map((h) => h.aspect)));
ok("no hop sends a seed the wire cannot carry",
  hopsK.every((h) => !("seed" in h)), JSON.stringify(hopsK.map((h) => Object.keys(h))));
ok("every hop is sent into the room the chain lives in",
  hopsK.every((h) => /^proj-\d+$/.test(h.projectId || "")), JSON.stringify(hopsK.map((h) => h.projectId)));

// What survives on the job: the hops are useless if the ids they produced are not
// recorded, and each one was paid for.
ok("all three clips are checkpointed", (doneK?.mediaCheckpoints || []).length === 3,
  JSON.stringify(doneK?.mediaCheckpoints?.map((c) => c.mediaName)));
ok("…the original as a scene, the hops as extends",
  (doneK?.mediaCheckpoints || []).map((c) => c.kind).join(",") === "scene,extended,extended",
  JSON.stringify(doneK?.mediaCheckpoints?.map((c) => c.kind)));
ok("…and every poll still ran against an already-saved clip",
  pollsSeen.slice(-3).every((p) => p.checkpointed && p.onDisk),
  JSON.stringify(pollsSeen.slice(-3)));
ok("extendedVideos holds the whole chain in order",
  (doneK?.extendedVideos || []).length === 3 && doneK.extendedVideos[0] === firstClip
  && doneK.extendedVideos[1] === hopsK[1].sourceMediaId,
  JSON.stringify(doneK?.extendedVideos));
ok("the job ends with three scenes", (doneK?.scenes || []).length === 3,
  JSON.stringify(doneK?.scenes?.map((s) => s.index)));
ok("…and the connect log agrees", readLog("SPTESTK").sceneCount === 3,
  JSON.stringify(readLog("SPTESTK").sceneCount));

// The aspect fallback, on a job that carries none at all.
const extendMarkL = extendCalls.length;
const jobL = queueJob({
  orderNumber: "SPTESTL", videoModel: "veo_3_1_i2v_lite", textMode: "noText",
  sceneCount: 2, sceneMode: "extended", aspect: "",
});
ok("the aspect-less extended job finished",
  await drainQueue(90_000) && store.job(jobL.id)?.status === JOB.DONE,
  `${store.job(jobL.id)?.status} ${store.job(jobL.id)?.error || ""}`);
ok("a job with no aspect still sends one explicitly",
  extendCalls.slice(extendMarkL).every((h) => h.aspect === "portrait"),
  JSON.stringify(extendCalls.slice(extendMarkL).map((h) => h.aspect)));

// ── 12a. a chain generates ONE start frame; separate scenes generate one EACH ──
// Operator's ruling: "กรณีใช้โหมดฉากต่อเนื่อง ไม่ต้องสร้างฉาก 2". A hop continues the
// previous CLIP (sourceMediaId), never an image, so an image for scene 2+ of a
// chain is a paid Flow call for a file nothing reads — two real jobs showed
// scenes[1].imageUrl === "" with only scene-1.jpg on disk. Counted on the wire
// (batchGenerateImages hits on the fake API), under "มีข้อความ" because noText
// never generates an image in either mode and would make both counts 0.
//
// Both modes are driven, 3 scenes each, in the same process: a runner that only
// ever makes one image (the regression in the other direction, which would break
// the separate mode's "every start frame exists before any video" rule) passes
// the chained count and fails the separate one.
const imageMarkP = imageSeq;
// characterMode pinned: the catalog default became "same", and a character
// sheet is one more generateImage that these counts are not about.
const jobP = queueJob({
  orderNumber: "SPTESTP", videoModel: "veo_3_1_i2v_lite", textMode: "withText",
  sceneCount: 3, sceneMode: "extended", aspect: "portrait", characterMode: "random",
  scenePlan: [{ text: "" }, { text: "" }, { text: "" }],
});
ok("a withText 3-scene CHAIN finished",
  await drainQueue(90_000) && store.job(jobP.id)?.status === JOB.DONE,
  `${store.job(jobP.id)?.status} ${store.job(jobP.id)?.error || ""}`);
const imagesP = imageSeq - imageMarkP;
ok("…and generated exactly ONE start frame for its three scenes", imagesP === 1,
  `${imagesP} generateImage call(s) — every one past the first is a paid image nothing reads`);
const doneP = store.job(jobP.id);
ok("…scene 1 owns that image", /^https:\/\/cdn\.test\/image-\d+\.jpg$/.test(doneP?.scenes?.[0]?.imageUrl || ""),
  JSON.stringify(doneP?.scenes?.[0]));
ok("…and the hops carry none, as before", (doneP?.scenes || []).slice(1).every((s) => s.imageUrl === ""),
  JSON.stringify(doneP?.scenes?.map((s) => s.imageUrl)));
ok("…while still making both hops", (doneP?.extendedVideos || []).length === 3,
  JSON.stringify(doneP?.extendedVideos));

const imageMarkQ = imageSeq;
const jobQ = queueJob({
  orderNumber: "SPTESTQ", videoModel: "veo_3_1_i2v_lite", textMode: "withText",
  sceneCount: 3, sceneMode: "separate", aspect: "portrait", characterMode: "random",
  scenePlan: [{ text: "" }, { text: "" }, { text: "" }],
});
ok("a withText 3-scene SEPARATE job finished",
  await drainQueue(90_000) && store.job(jobQ.id)?.status === JOB.DONE,
  `${store.job(jobQ.id)?.status} ${store.job(jobQ.id)?.error || ""}`);
const imagesQ = imageSeq - imageMarkQ;
ok("…and generated THREE start frames, one per scene", imagesQ === 3,
  `${imagesQ} generateImage call(s) — the separate mode's rule (every frame first) is unchanged`);
const doneQ = store.job(jobQ.id);
ok("…every separate scene has its own image",
  (doneQ?.scenes || []).length === 3 && doneQ.scenes.every((s) => /^https:\/\/cdn\.test\/image-\d+\.jpg$/.test(s.imageUrl)),
  JSON.stringify(doneQ?.scenes?.map((s) => s.imageUrl)));
ok("…and they are three DIFFERENT images",
  new Set((doneQ?.scenes || []).map((s) => s.imageUrl)).size === 3,
  JSON.stringify(doneQ?.scenes?.map((s) => s.imageUrl)));
// The pair, read together: the difference IS the mode, not the scene count.
ok("same scene count, same textMode, same model — the mode alone changed the image count 3 → 1",
  imagesP === 1 && imagesQ === 3, `chained=${imagesP} separate=${imagesQ}`);
// And in the separate mode all three images exist BEFORE the first video submit —
// the operator's earlier correction that the chained exception must not erode.
{
  const order = wireSeeds.slice(-6).map((w) => w.kind).join(",");
  ok("separate: all three images were generated before any video was submitted",
    order === "image,image,image,video,video,video", order);
}

// ── 12b. scene 1 is paid for the moment it finishes ────────────────────────
// The chain can die at createFlowScene — the step immediately after scene 1 — and
// that scene has already been generated and billed. Writing the job's scene list
// only inside the hop loop erased it.
failScene = true;
const extendMarkM = extendCalls.length;
const jobM = queueJob({
  orderNumber: "SPTESTM", videoModel: "veo_3_1_i2v_lite", textMode: "noText",
  sceneCount: 2, sceneMode: "extended",
});
await drainQueue(90_000);
failScene = false;
const doneM = store.job(jobM.id);
ok("a chain that cannot create its Scene fails the job", doneM?.status === JOB.FAILED,
  `${doneM?.status} ${doneM?.error || ""}`);
ok("…carrying Flow's own reason rather than a shape error",
  /ทดสอบ: สร้าง Scene ไม่ได้/.test(doneM?.error || ""), doneM?.error);
ok("…and scene 1 is STILL on the job, because it was generated and paid for",
  (doneM?.scenes || []).length === 1,
  `${JSON.stringify(doneM?.scenes)} — writing the scene list only inside the hop loop loses it`);
ok("…with the clip it produced, not an empty row",
  Boolean(doneM?.scenes?.[0]?.videoUrl) && doneM.scenes[0].index === 0,
  JSON.stringify(doneM?.scenes));
ok("…and its checkpoint too", (doneM?.mediaCheckpoints || []).length === 1,
  JSON.stringify(doneM?.mediaCheckpoints));
ok("…and no hop was ever attempted (the Scene is what failed, not the extend)",
  extendCalls.length === extendMarkM,
  `${extendCalls.length - extendMarkM} hop(s) made by job M — expected 0`);

// ── 12c. the hop model FOLLOWS THE JOB'S MODEL, on the wire ────────────────
// Flow decides the hop model from the family the first scene was generated in. The
// runner used to send one constant (the free veo extension) for every job, so an
// Omni Flash chain asked Flow to continue an abra clip with a veo model — and no
// source read can tell that apart from a correct runner, because the constant and
// the mapped value are the same string for the model every other section uses.
// Driven for real on an abra job, and read off the payload that actually went out.
const extendMarkN = extendCalls.length;
const jobN = queueJob({
  orderNumber: "SPTESTN", videoModel: "abra_r2v_8s", textMode: "noText",
  sceneCount: 2, sceneMode: "extended", aspect: "portrait",
});
ok("an Omni Flash extended job finished",
  await drainQueue(90_000) && store.job(jobN.id)?.status === JOB.DONE,
  `${store.job(jobN.id)?.status} ${store.job(jobN.id)?.error || ""}`);
const hopsN = extendCalls.slice(extendMarkN);
ok("…and made its one hop", hopsN.length === 1, String(hopsN.length));
ok("…continuing the abra clip with abra_extension",
  hopsN.every((h) => h.videoModel === "abra_extension"),
  `${JSON.stringify(hopsN.map((h) => h.videoModel))} — a constant here sends a veo`
  + " model to continue an Omni Flash clip");
ok("…and never with the veo extension the constant used to send",
  hopsN.every((h) => !String(h.videoModel).startsWith("veo")),
  JSON.stringify(hopsN.map((h) => h.videoModel)));
// The pair is what proves the value is MAPPED and not a constant: two jobs in the
// same process, two different models on the wire.
ok("two chains on different models sent two different hop models",
  hopsK[0]?.videoModel !== hopsN[0]?.videoModel,
  `${hopsK[0]?.videoModel} vs ${hopsN[0]?.videoModel} — one value for both is the constant`);
// Every model in the dropdown has to be able to START a chain. A model with no
// extendModel fails the job, and it must fail BEFORE scene 1 is generated and paid
// for — so the runner resolves it up front. Asserted here because it is the one
// thing about the mapping that costs money when it is wrong.
ok("every model in the dropdown can start a chain at all",
  FLOW_VIDEO_MODELS.every((m) => typeof m.extendModel === "string" && m.extendModel),
  JSON.stringify(FLOW_VIDEO_MODELS.filter((m) => !m.extendModel).map((m) => m.id)));

// ── 13. scene files first, ffmpeg merge second, Flow's concat never ──────────
// Two real jobs: Flow's runVideoFxConcatenation failed 4 of 4 times (59s, then
// 109s + 89s + 61s ending in HTTP 500 after 4m20s), and because the scene files
// were only downloaded AFTER it, the job that died there left NOTHING on disk for
// two clips that had been generated and paid for. The same two clips joined
// locally with ffmpeg took 10 seconds. Everything below is about that order.
const videoSP = join(dir, "media", "video-SP");
const finalSP = join(dir, "media", "video-final-SP");
const sceneFileK = (n) => join(videoSP, `SPTESTK-scene-${n}.mp4`);
const finalK = join(finalSP, "SPTESTK-final.mp4");

// 13a — the 3-scene chain of section 12, read back off the disk and the stub.
ok("no request went to Flow's concat during the chain", concatRequestsK === 0,
  `${concatRequestsK} runVideoFxConcatenation request(s) — the endpoint answers, so this is the only place it shows`);
ok("…and none in the whole run so far", concatRequests === 0, String(concatRequests));
ok("every scene of the chain is on disk under its own name",
  [1, 2, 3].every((n) => existsSync(sceneFileK(n))), [1, 2, 3].map((n) => `${n}:${existsSync(sceneFileK(n))}`).join(" "));
// The bytes say WHICH clip each file is: scene N's file holds the clip scene N's
// checkpoint names, so a download that wrote the right file from the wrong URL
// (or the same URL three times) is visible.
const clipsK = (doneK?.mediaCheckpoints || []).map((c) => c.mediaName);
ok("…each file holds ITS scene's clip, in scene order",
  clipsK.length === 3 && [1, 2, 3].every((n) => readFileSync(sceneFileK(n), "utf8") === `clip:https://cdn.test/${clipsK[n - 1]}.mp4`),
  [1, 2, 3].map((n) => (existsSync(sceneFileK(n)) ? readFileSync(sceneFileK(n), "utf8") : "-")).join(" | "));
ok("the job record points at those files (recovery starts from the record)",
  (doneK?.scenes || []).length === 3 && doneK.scenes.every((s) => s.videoFile === sceneFileK(s.index + 1)),
  JSON.stringify(doneK?.scenes?.map((s) => s.videoFile)));
ok("…while still carrying the remote URL beside each one",
  (doneK?.scenes || []).every((s) => /^https:\/\/cdn\.test\//.test(s.videoUrl)),
  JSON.stringify(doneK?.scenes?.map((s) => s.videoUrl)));
ok("the final video exists at the name every consumer already expects", existsSync(finalK), finalK);
ok("…and the job's finalVideoPath/finalVideoUrl still point at it",
  doneK?.finalVideoPath === finalK && doneK?.finalVideoUrl === "/media/video-final-SP/SPTESTK-final.mp4",
  JSON.stringify({ p: doneK?.finalVideoPath, u: doneK?.finalVideoUrl }));
ok("…and the connect log lists the three scene files and the final",
  readLog("SPTESTK").finalVideo === finalK
  && (readLog("SPTESTK").scenes || []).map((s) => s.video).join("|") === [1, 2, 3].map(sceneFileK).join("|"),
  JSON.stringify(readLog("SPTESTK").scenes));

// The spawn arguments, which are the merge. `ffCallsK` is what the runner asked
// ffmpeg to do for job K, in order (sliced in section 12, right after it ran).
const encodesK = ffCallsK.filter((c) => c.args.includes("-filter_complex"));
const concatsK = ffCallsK.filter((c) => c.listFile);
ok("three per-scene normalise passes, then ONE concat",
  encodesK.length === 3 && concatsK.length === 1 && ffCallsK.indexOf(concatsK[0]) > ffCallsK.indexOf(encodesK[2]),
  `${encodesK.length} normalise, ${concatsK.length} concat — ${JSON.stringify(ffCallsK.map((c) => c.args.slice(0, 6)))}`);
ok("each normalise reads THAT scene's downloaded file, in scene order",
  encodesK.map((c) => c.args[c.args.indexOf("-i") + 1]).join("|") === [1, 2, 3].map(sceneFileK).join("|"),
  JSON.stringify(encodesK.map((c) => c.args[c.args.indexOf("-i") + 1])));
ok("…keeps the scene's own audio (the generated speech), never the merge page's silence",
  encodesK.every((c) => c.args.some((a) => a.includes("[0:a:0]")) && !c.args.some((a) => a.includes("anullsrc"))),
  JSON.stringify(encodesK.map((c) => c.args.find((a) => a.includes("[a]")))));
ok("…normalises resolution and framerate before the join (a mismatched concat freezes, it does not fail)",
  encodesK.every((c) => /scale=720:1280.*fps=24/.test(c.args.find((a) => a.includes("[0:v:0]")) || "")),
  JSON.stringify(encodesK.map((c) => c.args.find((a) => a.includes("[0:v:0]")))));
ok("…to H.264 + AAC", encodesK.every((c) => c.args.includes("libx264") && c.args.includes("aac")));
ok("the concat list names the normalised scenes in order 1, 2, 3",
  /scene-01\.mp4'\nfile '.*scene-02\.mp4'\nfile '.*scene-03\.mp4'$/.test(concatsK[0]?.listFile || ""),
  JSON.stringify(concatsK[0]?.listFile));
ok("…and writes straight to the final path", concatsK[0]?.args[concatsK[0].args.length - 1] === finalK,
  String(concatsK[0]?.args.slice(-1)));
ok("every ffmpeg/ffprobe call for the job carried the abort signal",
  ffCallsK.length > 0 && ffCallsK.every((c) => c.hasSignal) && inspectedK.length === 3 && inspectedK.every((i) => i.hasSignal),
  JSON.stringify({ ffmpeg: ffCallsK.map((c) => c.hasSignal), ffprobe: inspectedK.map((i) => i.hasSignal) }));
ok("the scratch dir was cleaned up (the scene files themselves are not scratch)",
  !existsSync(join(dir, "media", "merge-work", "SPTESTK-scenes")) && [1, 2, 3].every((n) => existsSync(sceneFileK(n))));

// 13b — no ffmpeg: fail BEFORE Flow is asked for anything.
ffStub.missing = true;
const extMarkR = extCalls.length;
const imageMarkR = imageSeq; const videoMarkR = videoSeq;
const jobR = queueJob({ orderNumber: "SPTESTR", videoModel: "veo_3_1_i2v_lite", textMode: "withText", sceneCount: 3 });
await drainQueue(60_000);
ffStub.missing = false;
const doneR = store.job(jobR.id);
ok("a multi-scene job on a machine with no ffmpeg fails", doneR?.status === JOB.FAILED, `${doneR?.status} ${doneR?.error || ""}`);
ok("…in Thai, naming the fix", /[฀-๿]/.test(doneR?.error || "") && /npm run get-ffmpeg/.test(doneR?.error || ""), doneR?.error);
ok("…and says no credit was spent", /ไม่เสียเครดิต/.test(doneR?.error || ""), doneR?.error);
ok("…BEFORE any Flow call: no room, no mint, no upload, no image, no video",
  extCalls.length === extMarkR && imageSeq === imageMarkR && videoSeq === videoMarkR,
  `${extCalls.length - extMarkR} ext call(s), ${imageSeq - imageMarkR} image(s), ${videoSeq - videoMarkR} video(s) after the check should have failed`);
ok("…and no connect log", !existsSync(connectPath("SPTESTR")));
// A single scene never needs ffmpeg, so its job must not be held to it.
ffStub.missing = true;
const jobS = queueJob({ orderNumber: "SPTESTS", videoModel: "veo_3_1_i2v_lite", textMode: "noText", sceneCount: 1 });
await drainQueue(60_000);
ffStub.missing = false;
ok("a single-scene job runs without ffmpeg at all", store.job(jobS.id)?.status === JOB.DONE,
  `${store.job(jobS.id)?.status} ${store.job(jobS.id)?.error || ""}`);

// 13c — one scene's download fails: the job goes on, and the MERGE refuses by name.
// The runner must not join what it has and hand back a shorter video.
failDownloadFor = `video-${videoSeq + 2}.mp4`;       // scene 2 of the next separate job
const ffMarkT = ffStub.calls.length;
const jobT = queueJob({ orderNumber: "SPTESTT", videoModel: "veo_3_1_i2v_lite", textMode: "noText", sceneCount: 2 });
await drainQueue(60_000);
failDownloadFor = null;
const doneT = store.job(jobT.id);
ok("the job with a lost scene download fails rather than merging short", doneT?.status === JOB.FAILED,
  `${doneT?.status} ${doneT?.error || ""}`);
ok("…naming the scene that is missing", /ไฟล์ฉาก 2 ไม่อยู่ในเครื่อง/.test(doneT?.error || ""), doneT?.error);
ok("…and not the one that is there", !/ไฟล์ฉาก 1[, ]/.test(doneT?.error || "") && !/ฉาก 1, 2/.test(doneT?.error || ""), doneT?.error);
ok("scene 1 IS on disk (downloaded the moment it finished, before anything else)",
  existsSync(join(videoSP, "SPTESTT-scene-1.mp4")));
ok("the download failure was a warning that let the job continue to the merge",
  store.logTail(300).some((e) => e.level === "warn" && /SPTESTT: บันทึกคลิปฉาก 2 ไม่สำเร็จ/.test(e.msg)),
  JSON.stringify(store.logTail(300).filter((e) => /SPTESTT/.test(e.msg)).map((e) => e.msg).slice(-6)));
ok("scene 2 keeps its URL on the record for a later recovery, with no file",
  doneT?.scenes?.[1]?.videoUrl === `https://cdn.test/video-${videoSeq}.mp4` && doneT?.scenes?.[1]?.videoFile === "",
  JSON.stringify(doneT?.scenes?.[1]));
ok("no ffmpeg ran at all (nothing to join, nothing spent joining)",
  ffStub.calls.slice(ffMarkT).filter((c) => !c.args.includes("-version")).length === 0,
  JSON.stringify(ffStub.calls.slice(ffMarkT).map((c) => c.args.slice(0, 8))));

// 13d — ยกเลิก during the merge kills the encode.
// The stub blocks the first encode until its signal aborts — an encode reached
// WITHOUT a signal blocks forever, so a timeout here is the bug, not the harness.
ffStub.hang = true;
const ffMarkU = ffStub.calls.length;
const jobU = queueJob({ orderNumber: "SPTESTU", videoModel: "veo_3_1_i2v_lite", textMode: "noText", sceneCount: 2 });
runner.startQueue(() => {});
{
  const until = Date.now() + 30_000;
  while (Date.now() < until && !ffStub.calls.slice(ffMarkU).some((c) => c.args.includes("-filter_complex"))) await wait(25);
}
const hung = ffStub.calls.slice(ffMarkU).find((c) => c.args.includes("-filter_complex"));
ok("the merge was reached and is blocked inside ffmpeg", Boolean(hung));
const cancelAt = Date.now();
ok("cancelJob() found the running job", runner.cancelJob(jobU.id));
{
  const until = Date.now() + 5_000;
  while (Date.now() < until && store.job(jobU.id)?.status === JOB.RUNNING) await wait(25);
}
const doneU = store.job(jobU.id);
ok("the job is CANCELLED, not failed, not still running", doneU?.status === JOB.CANCELLED,
  `${doneU?.status} ${doneU?.error || ""} — fetch's AbortError and ffmpeg's exit both have to be filed as a cancel`);
ok("…within a second of the click, i.e. the signal reached the spawn",
  Date.now() - cancelAt < 1_000 && hung?.hasSignal === true, `${Date.now() - cancelAt}ms, signal=${hung?.hasSignal}`);
ok("…and the scene files it had already downloaded are still there",
  existsSync(join(videoSP, "SPTESTU-scene-1.mp4")) && existsSync(join(videoSP, "SPTESTU-scene-2.mp4")));
ok("…with the scratch dir gone", !existsSync(join(dir, "media", "merge-work", "SPTESTU-scenes")));
await drainQueue(30_000);

// 13e — the merge page's own recipe is untouched: the default call still emits
// the exact argument list it always did (silence in, source audio never mapped),
// and only the runner's opt-in changes the audio input.
const mergeRunner = await import(new URL("../server/merge-runner.mjs", import.meta.url));
const ffMarkV = ffStub.calls.length;
const scratch = join(dir, "scratch"); mkdirSync(scratch, { recursive: true });
await mergeRunner.normaliseShot({ src: "in.mp4", dest: join(scratch, "out.mp4"), startSeconds: 0, seconds: 3, preset: { w: 1080, h: 1920, fps: 30 } });
const defaultArgs = ffStub.calls[ffMarkV]?.args || [];
ok("merge-runner's default normalise is byte-for-byte what it was",
  JSON.stringify(defaultArgs) === JSON.stringify([
    "-hide_banner", "-loglevel", "error", "-y", "-i", "in.mp4",
    "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100",
    "-filter_complex",
    "[0:v:0]scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black,fps=30,"
    + "tpad=stop_mode=clone:stop_duration=3,trim=duration=3,setpts=PTS-STARTPTS,format=yuv420p[v];"
    + "[1:a:0]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,aresample=async=1:first_pts=0,apad,atrim=duration=3,asetpts=PTS-STARTPTS[a]",
    "-map", "[v]", "-map", "[a]", "-t", "3",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
    "-c:a", "aac", "-b:a", "128k", "-ar", "44100",
    "-movflags", "+faststart", join(scratch, "out.mp4"),
  ]), JSON.stringify(defaultArgs));
await mergeRunner.normaliseShot({ src: "in.mp4", dest: join(scratch, "out2.mp4"), startSeconds: 0, seconds: 3, preset: { w: 1080, h: 1920, fps: 30 }, keepAudio: true });
const keepArgs = ffStub.calls[ffMarkV + 1]?.args || [];
ok("keepAudio swaps ONLY the audio input: source track in, silence input gone, video chain identical",
  !keepArgs.includes("lavfi") && keepArgs.some((a) => a.includes("[0:a:0]aformat="))
  && keepArgs.find((a) => a.startsWith("[0:v:0]")).split("[v];")[0] === defaultArgs.find((a) => a.startsWith("[0:v:0]")).split("[v];")[0],
  JSON.stringify(keepArgs));
// Every normaliseShot() CALL in merge-runner, with its argument object — none may
// opt in, or review footage would start carrying the reviewer's kitchen audio.
const mergeCalls = readFileSync(new URL("../server/merge-runner.mjs", import.meta.url), "utf8").match(/await normaliseShot\(\{[\s\S]*?\}, signal\)/g) || [];
ok("…and the merge page never asks for it",
  mergeCalls.length >= 3 && mergeCalls.every((c) => !/keepAudio/.test(c)), JSON.stringify(mergeCalls.filter((c) => /keepAudio/.test(c))));

// 13f — read off the source: the Flow concat is gone from the runner, kept in the client.
ok("runner.mjs no longer calls flow.concatenateVideos", !/flow\.concatenateVideos\(\{/.test(runnerSrc),
  "the reactive-retry wrapper around it is what spent 4m20s before dying");
ok("…and flow-client.mjs still exports it (flow-api's file; not deleted from here)",
  /export async function concatenateVideos\(/.test(clientSrc));
ok("the runner checks ffmpeg before it opens a Flow session",
  runnerSrc.indexOf("await ensureLocalMergeTools(sceneCount, signal);") > 0
  && runnerSrc.indexOf("await ensureLocalMergeTools(sceneCount, signal);") < runnerSrc.indexOf("const session = await ensureFlowSession(projectCache, signal, flowRoomTitle(product));"));
ok("every scene push is followed by persistScene before the store write",
  (runnerSrc.match(/await persistScene\(\{ job, orderNumber, paths, scene: scenes\[/g) || []).length === 3,
  "separate loop, chain's scene 1, and each hop — a path that skips it leaves a paid clip only on Flow");

stopPump = true;
try { rmSync(dir, { recursive: true, force: true }); } catch { /* windows file locks */ }
console.log(`runner-robust: ${pass} ตรวจผ่าน`);
for (const f of fails) console.log("  x " + f);
process.exit(fails.length ? 1 : 0);
