// Bridge-side Google Flow direct-API client. Runs in Node — no CORS concept here at
// all, which is the whole reason this moved out of the browser (see the header
// comment in extension/src/content/flow-api.js for the "Failed to fetch" story).
//
// Every endpoint/header/body below was verified by importing ref6's COMPILED
// labs_generate.pyc directly with Python 3.11 (bytecode runs as-is, no decompiler
// needed) and disassembling get_access_token / create_project / upload_image /
// poll_video / _headers / _client_context / _session_id / _failure_reason, then
// cross-checking the R2V (reference-to-video) request body against ref1's
// flow-direct-adapter.py, which calls those exact primitives. Nothing here is
// guessed. This file is the Node port of that — same requests, same headers.
//
// Auth model: the labs.google endpoints (session, media redirect)
// are Cookie-authenticated — the extension harvests that cookie (server/../
// background.js, chrome.cookies API; the session cookie is HttpOnly so page JS
// can't read it) and hands it to the bridge per job. The aisandbox-pa (SANDBOX_BASE)
// endpoints are Bearer-token-authenticated instead (the access_token FROM the
// session call) and need no cookie at all.

import { readFileSync } from "node:fs";

const SANDBOX_BASE = "https://aisandbox-pa.googleapis.com/v1";
const SESSION_URL = "https://labs.google/fx/api/auth/session";
const MEDIA_REDIRECT_URL = "https://labs.google/fx/api/trpc/media.getMediaUrlRedirect?name=";
const TOOL = "PINHOLE";
// A real Chrome UA — confirmed as the exact string the working Python client sends
// (labs_generate._UA). Node's default fetch UA reads as "node" to the server, which
// this endpoint has no confirmed reason to trust, so match the browser exactly.
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

export const RECAPTCHA_ACTION_IMAGE = "IMAGE_GENERATION";
export const RECAPTCHA_ACTION_VIDEO = "VIDEO_GENERATION";

function sessionId() {
  return `;${Date.now()}`;
}

// Only used when a caller passes no `seed`. Every generation call below takes one as
// an argument because the runner derives it from the ORDER NUMBER
// (runner.seedForJob, FNV-1a): re-running the same order then reproduces the same
// clip, which is the only way to tell "the prompt is wrong" apart from "the model
// rolled badly this time". Rolling one here instead would make that impossible.
// The random default is kept so callers that deliberately want a fresh result each
// press — the one-off "ทดสอบสร้างรูป" preview — behave exactly as they did before.
function randomSeed() {
  return Math.floor(Math.random() * 1_000_000);
}

function clientContext(recaptchaToken, projectId) {
  return {
    projectId,
    tool: TOOL,
    sessionId: sessionId(),
    recaptchaContext: { token: recaptchaToken, applicationType: "RECAPTCHA_APPLICATION_TYPE_WEB" },
  };
}

function sandboxHeaders(accessToken) {
  return {
    authorization: `Bearer ${accessToken}`,
    "content-type": "text/plain;charset=UTF-8",
    accept: "*/*",
  };
}

// Deep-search a nested tRPC/JSON response for the first value at key `key` — tRPC
// wraps payloads as {result:{data:{json:{...}}}} and the sandbox responses nest
// similarly; this mirrors the confirmed Python client's _deep_find exactly.
function deepFind(value, key) {
  if (value && typeof value === "object") {
    if (!Array.isArray(value) && value[key] !== undefined && value[key] !== null && value[key] !== "") return value[key];
    for (const v of Object.values(value)) {
      const found = deepFind(v, key);
      if (found !== undefined && found !== null && found !== "") return found;
    }
  }
  return undefined;
}

// Which fields carry a human-readable failure reason, checked first —
// "raiMediaFilteredReason(s)" is Flow's own content-safety filter (Responsible AI)
// rejecting the request. Ported from labs_generate._failure_reason /
// _FAILURE_REASON_KEYS / _REASON_KEY_HINTS (confirmed via the same disassembly).
const FAILURE_REASON_KEYS = [
  "raiMediaFilteredReasons", "raiMediaFilteredReason", "failureReason",
  "errorMessage", "mediaGenerationStatusReason",
];
const REASON_KEY_HINTS = ["reason", "filtered", "failure", "error", "rejected", "blocked"];

function reasonLikeItems(obj, out = []) {
  if (Array.isArray(obj)) {
    for (const item of obj) reasonLikeItems(item, out);
  } else if (obj && typeof obj === "object") {
    for (const [key, val] of Object.entries(obj)) {
      const low = key.toLowerCase();
      if (REASON_KEY_HINTS.some((hint) => low.includes(hint)) && (typeof val === "string" || Array.isArray(val))) {
        out.push([key, val]);
      }
      reasonLikeItems(val, out);
    }
  }
  return out;
}

export function failureReason(data) {
  const parts = [];
  const seen = new Set();
  const add = (key, val) => {
    if (seen.has(key) || val === null || val === undefined || val === "") return;
    let text;
    if (Array.isArray(val)) text = val.filter((v) => v !== null && v !== "").map(String).join(", ");
    else if (val && typeof val === "object") text = String(val.message || JSON.stringify(val));
    else text = String(val);
    text = text.trim();
    if (text) { seen.add(key); parts.push(`${key}=${text}`); }
  };
  for (const key of FAILURE_REASON_KEYS) add(key, deepFind(data, key));
  for (const [key, val] of reasonLikeItems(data)) add(key, val);
  return parts.join(" · ");
}

// ------------------------------------------------------------------ tracing
// Every call is recorded (label/url/ok/status/ms) so the Log dock's Dev mode shows
// the exact request sequence, same as every other provider call in this app.
let trace = [];
export function resetTrace() { trace = []; return trace; }
export function currentTrace() { return trace; }

async function tracedFetch(label, url, opts = {}) {
  const startedAt = Date.now();
  let res;
  try {
    res = await fetch(url, opts);
  } catch (err) {
    const ms = Date.now() - startedAt;
    const message = err.name === "AbortError" ? "cancelled by user" : err.message;
    trace.push({ ts: Date.now(), label, url, ok: false, ms, error: message });
    throw new Error(`[${label}] request to ${url} failed: ${message}`);
  }
  const ms = Date.now() - startedAt;
  trace.push({ ts: Date.now(), label, url, ok: res.ok, status: res.status, ms });
  return res;
}

// ------------------------------------------------------------------ session
export async function getAccessToken(cookieHeader, signal) {
  if (!cookieHeader) throw new Error("no cookie to authenticate with");
  const res = await tracedFetch("session", SESSION_URL, {
    signal,
    headers: {
      cookie: cookieHeader,
      "user-agent": UA,
      accept: "application/json",
      referer: "https://labs.google/fx/tools/flow",
    },
  });
  if (res.status === 401 || res.status === 403) throw new Error("cookie rejected (signed out or expired)");
  if (res.status >= 400) throw new Error(`session HTTP ${res.status}`);
  const data = await res.json().catch(() => { throw new Error("session response was not JSON"); });
  const token = data?.access_token;
  if (!token) throw new Error("no access_token in session (signed out?)");
  return token;
}

// ------------------------------------------------------------------ project
//
// There is no createProject here any more. `labs.google/fx/api/trpc/
// project.createProject` answers 404 — Flow moved room creation onto
// flow.google.com's Boq `batchexecute` RPC, which needs three tokens that exist
// only inside the loaded page (`at`, `f.sid`, `bl`). So a room is created BY THE
// PAGE, through the extension: server/runner.mjs's createFlowRoom() sends
// ACTION.FLOW_ROOM_CREATE and the extension runs the RPC in the Flow tab.
//
// Kept as a comment rather than deleted quietly, because "why is this one call
// not here with the others" is the question the next reader will have.

// ------------------------------------------------------------------ sandbox POST
async function sandboxPost(label, url, accessToken, body, signal) {
  const res = await tracedFetch(label, url, {
    method: "POST",
    signal,
    headers: sandboxHeaders(accessToken),
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (res.status === 401) throw new Error("labs.google session expired (HTTP 401) - sign in again");
  if (res.status === 403) throw new Error(`HTTP 403 (possibly blocked by reCAPTCHA): ${text.slice(0, 300)}`);
  if (res.status >= 400) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("sandbox response was not JSON");
  }
}

// ------------------------------------------------------------------ upload
// No reCAPTCHA needed for this one (confirmed) — fetching the reference image is a
// plain Node fetch too, no CORS concern for that either now.
/**
 * `source` is a LOCAL FILE PATH for anything queued through the app — the photos
 * are copied to disk at submit time (server/media-store.mjs ensureJobImages)
 * so a job never depends on Shopee still serving the original at run time. An
 * http(s) URL is still accepted, for the fallback when a local copy has gone
 * missing and for the one-off "ทดสอบสร้างรูป" path.
 */
export async function uploadReferenceImage(accessToken, projectId, source, signal) {
  let buf;
  if (/^https?:/i.test(source)) {
    const imgRes = await tracedFetch("fetchReferenceImage", source, { signal });
    if (!imgRes.ok) throw new Error(`could not fetch reference image (HTTP ${imgRes.status}): ${source}`);
    buf = Buffer.from(await imgRes.arrayBuffer());
  } else {
    try {
      buf = readFileSync(source);
    } catch (err) {
      throw new Error(`could not read reference image ${source}: ${err.message || err}`);
    }
  }
  const imageBytes = buf.toString("base64");

  const data = await sandboxPost("uploadImage", `${SANDBOX_BASE}/flow/uploadImage`, accessToken, {
    clientContext: { projectId, tool: TOOL },
    imageBytes,
  }, signal);
  const name = data?.media?.name || deepFind(data, "name");
  if (!name) throw new Error("uploadImage returned no media name");
  return name;
}

// ------------------------------------------------------------------ image (I2V step 1)
const ASPECT_TO_IMAGE_RATIO = {
  portrait: "IMAGE_ASPECT_RATIO_PORTRAIT",
  landscape: "IMAGE_ASPECT_RATIO_LANDSCAPE",
  square: "IMAGE_ASPECT_RATIO_SQUARE",
};

/**
 * Generate the I2V start frame (Nano Banana / Imagen etc). Reference mediaIds are
 * the SAME uploaded-image ids uploadReferenceImage() returns — Flow lets an image
 * generation be steered by reference images too, which is what keeps the product
 * recognisable in the generated frame. Flow returns the signed URL synchronously in
 * the common case (confirmed); an "acknowledged but pending" async shape has been
 * observed live by ref1 but its poll contract for IMAGES specifically is not
 * confirmed here, so that case surfaces as a clear error rather than a guess.
 */
export async function generateImage({ accessToken, projectId, recaptchaToken, prompt, aspect, model, referenceMediaIds = [], seed = randomSeed(), signal }) {
  const imageInputs = referenceMediaIds.filter(Boolean).map((name) => ({ imageInputType: "IMAGE_INPUT_TYPE_REFERENCE", name }));
  const ctx = clientContext(recaptchaToken, projectId);
  const body = {
    clientContext: ctx,
    mediaGenerationContext: { batchId: crypto.randomUUID() },
    useNewMedia: true,
    requests: [{
      clientContext: ctx,
      imageModelName: model,
      imageAspectRatio: ASPECT_TO_IMAGE_RATIO[aspect] || ASPECT_TO_IMAGE_RATIO.portrait,
      structuredPrompt: { parts: [{ text: prompt }] },
      seed,
      imageInputs,
    }],
  };
  const data = await sandboxPost("generateImage", `${SANDBOX_BASE}/projects/${projectId}/flowMedia:batchGenerateImages`, accessToken, body, signal);

  const url = deepFind(data, "fifeUrl");
  const mediaId = deepFind(data, "name");
  if (!url) {
    const reason = failureReason(data) || (data && typeof data === "object" ? `response shape: ${Object.keys(data).sort().join(", ") || "empty"}` : "");
    throw new Error(`Flow returned no image URL synchronously${reason ? ` - ${reason}` : ""} (may be the acknowledge-then-poll shape, which is not supported)`);
  }
  return { mediaId, url };
}

// ------------------------------------------------------------------ R2V generate
const ASPECT_TO_VIDEO_RATIO = {
  portrait: "VIDEO_ASPECT_RATIO_PORTRAIT",
  landscape: "VIDEO_ASPECT_RATIO_LANDSCAPE",
};

/**
 * Pull the workflowId out of a video-submit reply.
 *
 * A submitted clip carries TWO ids and they are not interchangeable: the media name
 * (what pollStatus/resolveVideoUrl take) and the workflowId (what Flow keys a Scene
 * on — createFlowScene below). Only the second can start an extended chain, and the
 * submit reply is the only place it appears: the poll reply does not carry one, so a
 * client that throws the submit reply away has lost it for good.
 *
 * Every read below is a port, none of it a guess:
 *   * `workflows[0].workflowId`, then `workflows[0].name`, then a deep `workflowId`
 *     — the sibling BlueSPite/Blue SP_ai client reads exactly that chain off these
 *     same two endpoints (its server/flow-client.mjs:371-372 and :412-413).
 *   * `workflow_id` — the reference reads the SAME submit result through
 *     pickFlowValue(result, ["workflowId", "workflow_id"]) one layer up, in its
 *     runner (its server/runner.mjs:958-981). Our runner has no such helper, so the
 *     snake_case spelling the reference accepts has to be accepted here or this port
 *     quietly drops half of what the shipping pair handles.
 *
 * A missing workflowId is deliberately NOT an error here: only the extended chain
 * needs one, and failing an ordinary submit over a field its clip never uses would
 * break every job that is not extended. The absence is reported where it actually
 * blocks something — createFlowScene(), by name, in Thai.
 */
function workflowIdOf(data) {
  const workflow = Array.isArray(data?.workflows) ? data.workflows[0] : data?.workflows;
  return String(
    workflow?.workflowId || workflow?.name
    || deepFind(data, "workflowId") || deepFind(data, "workflow_id") || "",
  ).trim();
}

/**
 * Submit a Reference-to-Video generation (Omni Flash / Veo R2V Lite — the models
 * that take product photos directly as reference images).
 *
 * This "…Detailed" name holds the whole implementation; submitR2V() below is a
 * one-line delegate returning only the media name. Two names rather than one
 * changed return type: the bare string is what the existing caller assigns to
 * `mediaName` (server/runner.mjs:911-923, used at :927 and :942), and returning an
 * object from the old name would keep working right up to the point where the media
 * name lands in the checkpoint file as "[object Object]" — a silent break of the one
 * record that survives a crash mid-generation. So callers opt IN to the extra fields
 * by calling the longer name, and there is exactly one body, so the two cannot drift.
 *
 * @returns {Promise<{mediaName:string, workflowId:string, seed:number}>}
 *          `workflowId` is "" when Flow sent none — see workflowIdOf() above.
 */
export async function submitR2VDetailed({ accessToken, projectId, recaptchaToken, prompt, videoModel, aspect, referenceMediaIds, seed = randomSeed(), signal }) {
  const body = {
    mediaGenerationContext: {
      batchId: crypto.randomUUID(),
      audioFailurePreference: "BLOCK_SILENCED_VIDEOS",
    },
    clientContext: clientContext(recaptchaToken, projectId),
    requests: [{
      aspectRatio: ASPECT_TO_VIDEO_RATIO[aspect] || ASPECT_TO_VIDEO_RATIO.portrait,
      textInput: { structuredPrompt: { parts: [{ text: prompt }] } },
      videoModelKey: videoModel,
      seed,
      metadata: {},
      referenceImages: referenceMediaIds.map((mediaId) => ({
        mediaId, imageUsageType: "IMAGE_USAGE_TYPE_ASSET",
      })),
    }],
    useV2ModelConfig: true,
  };
  const data = await sandboxPost("submitR2V", `${SANDBOX_BASE}/video:batchAsyncGenerateVideoReferenceImages`, accessToken, body, signal);
  const mediaName = data?.media?.[0]?.name || deepFind(data, "name");
  if (!mediaName) throw new Error("Flow returned no media name for the submitted job");
  return { mediaName, workflowId: workflowIdOf(data), seed };
}

/**
 * Submit an Image-to-Video generation (Veo I2V models) from an already-generated
 * start frame (generateImage()'s mediaId). Two endpoints exist depending on whether
 * an end frame is supplied — this app only ever uses the start-image-only one, since
 * nothing in the catalog does first→last-frame transitions. Poll/resolve are shared
 * with R2V (same batchCheckAsyncVideoGenerationStatus + media.getMediaUrlRedirect —
 * confirmed: ref1's poll_video is one function used by both paths).
 *
 * Same "…Detailed" split as submitR2VDetailed above, for the same reason.
 *
 * @returns {Promise<{mediaName:string, workflowId:string, seed:number}>}
 */
export async function startVideoFromImageDetailed({ accessToken, projectId, recaptchaToken, prompt, videoModel, aspect, startImageMediaId, seed = randomSeed(), signal }) {
  const body = {
    mediaGenerationContext: {
      batchId: crypto.randomUUID(),
      audioFailurePreference: "BLOCK_SILENCED_VIDEOS",
    },
    clientContext: clientContext(recaptchaToken, projectId),
    requests: [{
      aspectRatio: ASPECT_TO_VIDEO_RATIO[aspect] || ASPECT_TO_VIDEO_RATIO.portrait,
      textInput: { structuredPrompt: { parts: [{ text: prompt }] } },
      videoModelKey: videoModel,
      seed,
      metadata: {},
      startImage: { mediaId: startImageMediaId },
    }],
    useV2ModelConfig: true,
  };
  const data = await sandboxPost("startVideoFromImage", `${SANDBOX_BASE}/video:batchAsyncGenerateVideoStartImage`, accessToken, body, signal);
  const mediaName = data?.media?.[0]?.name || deepFind(data, "name");
  if (!mediaName) throw new Error("Flow returned no media name for the submitted job");
  return { mediaName, workflowId: workflowIdOf(data), seed };
}

// The media name alone, for the callers that only ever poll it — server/runner.mjs's
// non-extended path is the only one today. Deliberately kept as thin delegates with
// NO body of their own: a second copy of the request builder is a second place for a
// seed to be re-rolled (tools/check-flowseed.mjs section 3 exists because that
// happened once), and a second place for a request shape to drift out of sync.
//
// These stay until the last string caller is gone. When the runner has moved to the
// "…Detailed" pair for both branches, these two have no callers left and should be
// deleted in that same change rather than lingering as a second way to do it.
export async function submitR2V(options) {
  return (await submitR2VDetailed(options)).mediaName;
}
export async function startVideoFromImage(options) {
  return (await startVideoFromImageDetailed(options)).mediaName;
}

// ------------------------------------------------------------------ extended chain
//
// "ต่อเนื่อง" hands Flow the PREVIOUS CLIP and asks it to keep going from that
// clip's last frame. It takes two steps, and only ONE of them can be a Node call:
//
//   1. create a Scene from the FIRST clip's workflowId — a plain Bearer-authenticated
//      sandbox REST call, so it lives here (createFlowScene below).
//   2. submit the extend itself — an in-page Boq RPC, so it does NOT live here;
//      see the block after createFlowScene for why.
//
// Both shapes are taken from the sibling BlueSPite/Blue SP_ai project, which ships
// this exact pair against these exact two hosts (its server/flow-client.mjs:209
// `createScene`, its server/runner.mjs:169 `submitExtendedVideo`). Nothing here is
// inferred from the endpoints this file already had — guessing a fourth
// `video:batchAsync…` sibling is precisely how `project.createProject` came to be
// called for months while answering 404.

/**
 * Create the Flow Scene an extended chain hangs off.
 *
 * `workflowId` is the one the FIRST clip's generation returned, not that clip's
 * media name — two different strings, and the reference asserts on it by name
 * (its flow-client.mjs:212 `required(workflowId, "workflowId")`), so this checks it
 * by name too rather than letting Flow answer with a shape error nobody can read.
 *
 * Where a caller gets one: submitR2VDetailed() / startVideoFromImageDetailed()
 * return it under this exact key, so the first clip's result feeds straight in.
 * Passing that clip's mediaName/primaryMediaId here instead is the mistake this
 * argument name is spelled out to prevent — Flow keys a Scene on the workflow, and
 * a media id in this slot buys a wasted round trip and an unreadable shape error.
 *
 * No reCAPTCHA token: the reference's createScene takes none and its runner does not
 * mint one around this step (its runner.mjs:1095 wraps the call in rate-limit retry
 * only, unlike every submit, which goes through its captcha wrapper).
 *
 * @returns {Promise<{projectId:string, sceneId:string, primaryMediaId:string, workflowId:string}>}
 */
export async function createFlowScene({ accessToken, projectId, workflowId, signal } = {}) {
  if (!accessToken) throw new Error("สร้าง Scene ของโหมดต่อเนื่องไม่ได้: ไม่มี accessToken");
  if (!projectId) throw new Error("สร้าง Scene ของโหมดต่อเนื่องไม่ได้: ไม่มี projectId");
  if (!workflowId) throw new Error("สร้าง Scene ของโหมดต่อเนื่องไม่ได้: ไม่มี workflowId ของคลิปแรก");

  const data = await sandboxPost(
    "createFlowScene",
    `${SANDBOX_BASE}/flow/projects/${encodeURIComponent(projectId)}/scenes`,
    accessToken,
    { workflowIds: [workflowId] },
    signal,
  );

  // Both casings are read because the sandbox answers proto-JSON and which spelling
  // arrives depends on the field mask Flow applied; the reference reads both
  // (its flow-client.mjs:220-222) and this is a port of that, not a new opinion.
  let sceneId = String(deepFind(data, "sceneId") || deepFind(data, "scene_id") || "").trim();
  let primaryMediaId = String(
    deepFind(data, "primaryMediaId") || deepFind(data, "primary_media_id") || deepFind(data, "mediaId") || "",
  ).trim();
  // deepFind only matches KEYS, so a bare positional array reaches it as nothing at
  // all. The reference carries this fallback (its flow-client.mjs:224-227); dropping
  // a branch the shipping client has is not something this file can verify away.
  if (Array.isArray(data)) {
    if (!sceneId && typeof data[0] === "string") sceneId = data[0].trim();
    if (!primaryMediaId && typeof data[1] === "string") primaryMediaId = data[1].trim();
  }
  if (!sceneId) {
    // failureReason() first: an RAI/quota refusal answers 200 with the reason buried
    // several levels deep, and "no sceneId" alone would throw that away.
    const reason = failureReason(data);
    throw new Error(`Flow ไม่คืน sceneId สำหรับโหมดต่อเนื่อง${reason ? ` — ${reason}` : ""}`
      + ` — response: ${JSON.stringify(data ?? null).slice(0, 400)}`);
  }
  return { projectId, sceneId, primaryMediaId, workflowId };
}

// There is no submitExtendedVideo here, and there cannot be one. The extend submit
// is not a sandbox REST call at all: it is flow.google.com's Boq `batchexecute` RPC
// `fZytfe`, whose request carries the three tokens that exist only inside the loaded
// page (`at`/SNlM0e, `f.sid`/FdrFJe, `bl`/cfb2h) plus a `source-path` of
// /project/{projectId}/scene/{sceneId}. Node holds none of them, so the call is made
// BY THE PAGE through the extension — the runner sends ACTION.FLOW_EXTEND_SUBMIT and
// the extension runs the RPC in the Flow tab, exactly the division of labour room
// creation already uses above. (Reference: its server/runner.mjs:169 forwards to
// ext.command(ACTION.FLOW_EXTEND_SUBMIT, …); its extension/src/background.js
// submitFlowExtendInPage builds the fZytfe payload.)
//
// Kept as a comment rather than deleted quietly, because "why is the second half of
// Extended missing from the Flow client" is the question the next reader will have.

// ------------------------------------------------------------------ poll + resolve
/** One status check (the caller owns the poll loop/cadence). */
export async function pollStatus(accessToken, projectId, mediaName, signal) {
  const data = await sandboxPost("pollStatus", `${SANDBOX_BASE}/video:batchCheckAsyncVideoGenerationStatus`, accessToken, {
    media: [{ name: mediaName, projectId }],
  }, signal);

  if (deepFind(data, "fifeUrl")) return { done: true };
  const status = String(deepFind(data, "mediaGenerationStatus") || "").toUpperCase();
  if (status.includes("SUCCESS")) return { done: true };
  if (status.includes("FAIL") || status.includes("ERROR")) {
    const reason = failureReason(data) || `raw: ${JSON.stringify(data).slice(0, 600)}`;
    throw new Error(`Flow reported the job failed: ${status || "unknown"} - ${reason}`);
  }
  return { done: false, status };
}

/** Resolve the pending media name to its signed, downloadable clip URL. */
export async function resolveVideoUrl(cookieHeader, mediaName, signal) {
  const res = await tracedFetch("resolveUrl", MEDIA_REDIRECT_URL + encodeURIComponent(mediaName), {
    signal,
    headers: { cookie: cookieHeader, "user-agent": UA, accept: "*/*", referer: "https://labs.google/fx/tools/flow" },
  });
  if (!res.ok && !res.url) throw new Error(`could not resolve the video URL (HTTP ${res.status})`);
  res.body?.cancel?.();
  return res.url;
}

// ------------------------------------------------------------------ concat (multi-scene)
// Confirmed by disassembling LabsGenerateClient.concatenate_videos in labs_generate.pyc
// (Python 3.11, same technique as every other endpoint in this file). ref6 does NOT run
// local ffmpeg for its scene merge — it asks Flow itself to concatenate the clips
// server-side. Bearer-only, no reCAPTCHA, no projectId in the body at all.
const VIDEO_CONCAT_PATH = "runVideoFxConcatenation";
const VIDEO_CONCAT_STATUS_PATH = "runVideoFxCheckConcatenationStatus";
const CONCAT_POLL_INTERVAL_MS = 5_000;
const CONCAT_POLL_TIMEOUT_MS = 600_000;
const NS_PER_SECOND = 1_000_000_000;

// Abortable — a plain setTimeout sleep would let a cancel sit unnoticed for the
// full backoff/poll interval, which is exactly the "ควรหยุดเลย" (should stop right
// away) complaint this exists to fix.
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("cancelled by user"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Error("cancelled by user")); }, { once: true });
  });
}

/**
 * Merge N already-generated scene clips (their `mediaName`s, in order) into one
 * continuous video. `clipSeconds` is applied uniformly to every input — fine here
 * since one job always uses one video model for every scene, so every clip in a job
 * has the same duration.
 */
export async function concatenateVideos({ accessToken, cookieHeader, mediaIds, clipSeconds, signal }) {
  const ids = (mediaIds || []).filter(Boolean);
  if (!ids.length) throw new Error("no scene clips to concatenate");
  const seconds = Math.round(clipSeconds) || 8;
  const lengthNs = String(seconds * NS_PER_SECOND);
  const body = {
    inputVideos: ids.map((mediaGenerationId) => ({
      mediaGenerationId, length: lengthNs, startTimeOffset: "0s", endTimeOffset: `${seconds}s`,
    })),
  };

  let start;
  for (let attempt = 0; ; attempt += 1) {
    try {
      start = await sandboxPost("concatStart", `${SANDBOX_BASE}:${VIDEO_CONCAT_PATH}`, accessToken, body, signal);
      break;
    } catch (err) {
      if (attempt < 2 && /HTTP 500/.test(err.message)) { await sleep(3000, signal); continue; }
      throw err;
    }
  }
  const opName = deepFind(start, "name");
  if (!opName) throw new Error("Flow returned no operation name for the concat job");

  const pollBody = { operation: { operation: { name: opName } } };
  const deadline = Date.now() + CONCAT_POLL_TIMEOUT_MS;
  for (;;) {
    const st = await sandboxPost("concatPoll", `${SANDBOX_BASE}:${VIDEO_CONCAT_STATUS_PATH}`, accessToken, pollBody, signal);
    const status = String(deepFind(st, "status") || "");
    const su = status.toUpperCase();
    const encoded = deepFind(st, "encodedVideo");
    const mediaId = deepFind(st, "mediaGenerationId");
    const out = deepFind(st, "outputUri") || deepFind(st, "fifeUrl");

    if (typeof encoded === "string" && encoded.trim()) {
      return { mediaId: opName, url: `data:video/mp4;base64,${encoded.trim()}` };
    }
    if (typeof mediaId === "string" && mediaId.trim()) {
      const url = await resolveVideoUrl(cookieHeader, mediaId.trim(), signal);
      return { mediaId: mediaId.trim(), url };
    }
    if (typeof out === "string" && out.trim()) {
      return { mediaId: opName, url: out.trim() };
    }
    if (su.includes("FAIL") || su.includes("ERROR")) {
      const reason = failureReason(st) || `raw: ${JSON.stringify(st).slice(0, 600)}`;
      throw new Error(`Flow could not concatenate the video: ${status || "unknown"} - ${reason}`);
    }
    if (Date.now() >= deadline) throw new Error("timed out waiting for the concat result");
    await sleep(CONCAT_POLL_INTERVAL_MS, signal);
  }
}
