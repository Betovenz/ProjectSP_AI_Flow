import { readFileSync } from "node:fs";

const bgPath = new URL("../extension/src/background.js", import.meta.url);
const bg = readFileSync(bgPath, "utf8");
const start = bg.indexOf("async function submitFlowVideoInPage(");
const end = bg.indexOf("// ------------------------------------------------- Flow extended chain", start);
if (start < 0 || end < 0) throw new Error("submitFlowVideoInPage source not found");
const fn = Function("return (" + bg.slice(start, end).trim() + ")")();

const sent = [];
const mediaId = "2c8cb6a4-5fe3-4d32-8aef-5510f5de2ae1";
const projectId = "03d45555-ccd0-4ffc-8238-91c194db29e4";
const workflowId = "c7ea7b5b-992a-4f42-9647-d8774b2f1280";
const payload = [null, 40, [], [[[mediaId, projectId, workflowId, "CAE"]]]];
const envelope = ")]}'\n\n123\n"
  + '[["wrb.fr","MZZa6b",' + JSON.stringify(JSON.stringify(payload)) + ',null,null,null,"generic"]]';

globalThis.window = { WIZ_global_data: { SNlM0e: "XSRF", FdrFJe: "SID", cfb2h: "BUILD" } };
globalThis.document = { documentElement: { lang: "th" } };
globalThis.location = { href: "https://flow.google.com/project/" + projectId };
globalThis.fetch = async (url, init) => {
  sent.push({ url: String(url), init });
  return { ok: true, status: 200, async text() { return envelope; } };
};

const input = {
  projectId,
  referenceMediaIds: ["1b4cd263-a6d5-4312-8582-28c8aeca34c7"],
  prompt: "ขายสินค้า",
  captchaToken: "CAPTCHA",
  videoModel: "veo_3_1_i2v_lite_low_priority",
  aspect: "portrait",
};
const out = await fn(input);
if (!out.ok || out.mediaName !== mediaId || out.workflowId !== workflowId) {
  throw new Error("response parse failed: " + JSON.stringify(out));
}
if (sent.length !== 1) throw new Error("expected one request");
const url = new URL(sent[0].url, "https://flow.google.com");
if (url.searchParams.get("rpcids") !== "MZZa6b") throw new Error("wrong rpcid");
if (url.searchParams.get("source-path") !== "/project/" + projectId) throw new Error("wrong source-path");
const form = new URLSearchParams(sent[0].init.body);
const freq = JSON.parse(form.get("f.req"));
const request = JSON.parse(freq[0][0][1]);
if (request[0][0][0][2][0][0][0] !== input.prompt) throw new Error("wrong prompt slot");
if (request[0][0][1][0][1] !== input.referenceMediaIds[0]) throw new Error("wrong reference slot");
if (request[0][0][2] !== input.videoModel) throw new Error("wrong model slot");
if (request[1][5] !== projectId || request[1][10][0] !== input.captchaToken) throw new Error("wrong context slots");
if (request[2][1] !== 2) throw new Error("captured request constant changed");

// The live extension run returned HTTP 200 with a null RPC payload and ErrorInfo.
// Preserve the reason instead of misreporting it as a missing response frame.
const liveError = ")]}'\n191\n[[\"wrb.fr\",\"MZZa6b\",null,null,null,[7,null,[[\"type.googleapis.com/google.rpc.ErrorInfo\",[\"PUBLIC_ERROR_UNUSUAL_ACTIVITY\"]]],\"generic\"]]";
globalThis.fetch = async () => ({ ok: true, status: 200, async text() { return liveError; } });
const rejected = await fn(input);
if (rejected.ok || rejected.error !== "PUBLIC_ERROR_UNUSUAL_ACTIVITY") throw new Error("Flow ErrorInfo was hidden: " + JSON.stringify(rejected));

const shared = await import(new URL("../shared/protocol.mjs", import.meta.url));
const ext = await import(new URL("../extension/src/lib/protocol.js", import.meta.url));
if (shared.ACTION.FLOW_VIDEO_SUBMIT !== "flow.videoSubmit") throw new Error("shared action missing");
if (ext.ACTION.FLOW_VIDEO_SUBMIT !== shared.ACTION.FLOW_VIDEO_SUBMIT) throw new Error("protocol drift");
const runner = readFileSync(new URL("../server/runner.mjs", import.meta.url), "utf8");
if (!runner.includes("ext.command(ACTION.FLOW_VIDEO_SUBMIT")) throw new Error("runner is not using page RPC");
if (runner.includes('model.family === "r2v"\n      ? flow.submitR2VDetailed')) throw new Error("old transport branch still active");
if (!runner.includes("cancelled|PUBLIC_ERROR_UNUSUAL_ACTIVITY|USER_QUOTA_REACHED")) throw new Error("account-risk refusal would still trigger room retries");

console.log("flow video MZZa6b: request shape, response parse, protocol, runner wiring OK");

// Optional: replay a real HAR response through the parser without sending traffic.
for (const harPath of process.argv.slice(2)) {
  const entries = JSON.parse(readFileSync(harPath, "utf8")).log.entries;
  const entry = entries.find((e) => new URL(e.request.url).searchParams.get("rpcids") === "MZZa6b");
  if (!entry) throw new Error("No MZZa6b request in " + harPath);
  const frame = /\["wrb\.fr","MZZa6b","((?:\\.|[^"\\])*)"/s.exec(entry.response.content.text || "");
  if (!frame) throw new Error("No MZZa6b response frame in " + harPath);
  const actual = JSON.parse(JSON.parse('"' + frame[1] + '"'));
  const expected = actual?.[3]?.[0];
  if (!Array.isArray(expected) || !expected[0] || !expected[2]) throw new Error("HAR response shape unexpected");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, async text() { return entry.response.content.text; } });
  try {
    const parsed = await fn(input);
    if (parsed.mediaId !== expected[0] || parsed.workflowId !== expected[2]) throw new Error("HAR response parsed incorrectly");
  } finally { globalThis.fetch = originalFetch; }
  console.log("HAR replay OK: " + harPath.split(/[\\/]/).pop());
}
