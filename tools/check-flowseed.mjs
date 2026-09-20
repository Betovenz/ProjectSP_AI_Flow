// The seed the runner derives has to survive all the way onto the wire.
//
// server/runner.mjs computes seedForJob(orderNumber, sceneIndex, kind) so that
// re-running the same order reproduces the same clip — the only way to tell "the
// prompt is wrong" apart from "the model rolled badly this time". When that seed
// first shipped, flow-client.mjs threw it away: each generation function opened
// with its own `const seed = Math.floor(Math.random() * 1_000_000)`, which shadowed
// the argument. Every call still looked fine and every clip was still different,
// so the only visible symptom was that reproducibility never arrived.
//
// check-runner-robust proves the runner PASSES a seed; it asserts only that an
// integer reached the wire, which a client that ignores the argument and rolls its
// own still satisfies. So this suite compares the exact value: the number handed in
// must be the number in requests[0].seed, per function.
import { readFileSync } from "node:fs";

let pass = 0; const fails = [];
const ok = (n, c, x = "") => { if (c) { pass += 1; return; } fails.push(n); console.log("  FAIL " + n + (x ? ` — ${x}` : "")); };

const flow = await import(new URL("../server/flow-client.mjs", import.meta.url));
const clientSrc = readFileSync(new URL("../server/flow-client.mjs", import.meta.url), "utf8");

// ── a Flow that records what it was sent ───────────────────────────────────
const sent = [];
const reply = (obj) => ({
  ok: true, status: 200, url: "https://labs.google/", body: null,
  async json() { return obj; },
  async text() { return JSON.stringify(obj); },
});
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  // Parsed back from the SERIALISED body on purpose: a `seed: undefined` passes an
  // in-memory object check and then vanishes from the JSON Flow actually receives.
  const body = opts?.body ? JSON.parse(opts.body) : null;
  sent.push({ url: u, body });
  if (u.includes("batchGenerateImages")) return reply({ media: [{ name: "img-1", fifeUrl: "https://cdn.test/a.jpg" }] });
  if (u.includes("video:batchAsyncGenerateVideo")) return reply({ media: [{ name: "vid-1" }] });
  throw new Error(`unexpected fetch in this test: ${u}`);
};

const base = { accessToken: "T", projectId: "P", recaptchaToken: "R", prompt: "ทดสอบ", aspect: "portrait" };
const call = async (fn, extra) => {
  sent.length = 0;
  await fn({ ...base, ...extra });
  return sent[sent.length - 1]?.body?.requests?.[0];
};

// Deliberately entered through the SHORT names — submitR2V/startVideoFromImage are
// now one-line delegates in front of the "…Detailed" implementations, and a delegate
// that forgets to forward its options would drop the seed on the floor while every
// source-level check below still passed. Every wire assertion in sections 1-2
// therefore runs through the delegate, so the forwarding is measured, not assumed.
const image = (extra) => call(flow.generateImage, { model: "NARWHAL", referenceMediaIds: ["upload-1"], ...extra });
const r2v = (extra) => call(flow.submitR2V, { videoModel: "veo_test", referenceMediaIds: ["upload-1"], ...extra });
const i2v = (extra) => call(flow.startVideoFromImage, { videoModel: "veo_test", startImageMediaId: "img-1", ...extra });
// …and the same two through the long names, because that is what the extended chain
// calls: a seed that survives only the delegate is not a seed the runner can rely on.
const r2vDetailed = (extra) => call(flow.submitR2VDetailed, { videoModel: "veo_test", referenceMediaIds: ["upload-1"], ...extra });
const i2vDetailed = (extra) => call(flow.startVideoFromImageDetailed, { videoModel: "veo_test", startImageMediaId: "img-1", ...extra });

// ── 1. the number handed in is the number sent ─────────────────────────────
// Distinct values per function so a copy-paste that seeds all three from one
// variable cannot pass by accident.
for (const [name, run, seed] of [
  ["generateImage", image, 424242], ["submitR2V", r2v, 131313], ["startVideoFromImage", i2v, 987654],
  ["submitR2VDetailed", r2vDetailed, 606061], ["startVideoFromImageDetailed", i2vDetailed, 707071],
]) {
  const req = await run({ seed });
  ok(`${name} puts the seed it was given on the wire`, req?.seed === seed,
    `sent ${JSON.stringify(req?.seed)}, was given ${seed}`);
}

// 0 is a legal seed and the one a `seed || random()` fallback silently rerolls.
for (const [name, run] of [
  ["generateImage", image], ["submitR2V", r2v], ["startVideoFromImage", i2v],
  ["submitR2VDetailed", r2vDetailed], ["startVideoFromImageDetailed", i2vDetailed],
]) {
  const req = await run({ seed: 0 });
  ok(`${name} treats seed 0 as a seed, not as "unset"`, req?.seed === 0, JSON.stringify(req?.seed));
}

// ── 2. a caller that passes none keeps the old behaviour ───────────────────
// The one-off "ทดสอบสร้างรูป" preview passes no seed and should reroll each press,
// so the default has to stay random — and has to stay a NUMBER, because dropping
// the field entirely changes the request Flow receives.
for (const [name, run] of [
  ["generateImage", image], ["submitR2V", r2v], ["startVideoFromImage", i2v],
  ["submitR2VDetailed", r2vDetailed], ["startVideoFromImageDetailed", i2vDetailed],
]) {
  const a = await run({});
  const b = await run({});
  ok(`${name} still sends a seed when given none`,
    Number.isInteger(a?.seed) && a.seed >= 0 && a.seed < 1_000_000, JSON.stringify(a?.seed));
  ok(`${name} rerolls that default rather than pinning one constant`, a?.seed !== b?.seed,
    `${a?.seed} twice — a fixed fallback makes every unseeded preview identical`);
}

// ── 3. nothing overwrites the argument inside the body ─────────────────────
// The exact shape of the regression: the argument arrives, and the first line of
// the function rolls over it. Sliced by index rather than matched by one big
// regex — the signature now contains `randomSeed()`, and a pattern that stops at
// the first ")" reads only half of it and then reports whatever it likes.
// The two video submits moved their bodies to "…Detailed" names when the extended
// chain needed the workflowId back as well (server/flow-client.mjs — the short names
// are now delegates). This follows the BODY, because the body is what can shadow the
// argument; asserting on the old names here would have read a one-line delegate,
// found no `const seed`, and passed while measuring nothing at all.
const sliceFn = (fn) => {
  const at = clientSrc.indexOf(`export async function ${fn}(`);
  const sigEnd = at < 0 ? -1 : clientSrc.indexOf(") {", at);
  const bodyEnd = sigEnd < 0 ? -1 : clientSrc.indexOf("\n}", sigEnd);
  return {
    signature: at < 0 ? "" : clientSrc.slice(at, sigEnd),
    body: sigEnd < 0 ? "" : clientSrc.slice(sigEnd, bodyEnd),
  };
};
for (const fn of ["generateImage", "submitR2VDetailed", "startVideoFromImageDetailed"]) {
  const { signature, body } = sliceFn(fn);
  ok(`${fn} was found in the source at all`, signature.length > 20 && body.length > 40, fn);
  ok(`${fn} takes seed with a default`, /\bseed\s*=/.test(signature), signature.slice(-90));
  ok(`${fn} does not roll its own seed inside`, !/\b(const|let|var)\s+seed\b/.test(body),
    "a `const seed = …` in the body shadows the argument and the caller's value never ships");
  ok(`${fn} builds the request itself`, /sandboxPost\(/.test(body),
    "if the implementation moved again, the two assertions above are reading the wrong text");
}

// …and the delegates stay delegates. A wrapper that grows a body of its own is a
// SECOND request builder: a second place to roll a seed, and a second request shape
// to drift. Both would leave every assertion above green.
for (const [wrapper, impl] of [["submitR2V", "submitR2VDetailed"], ["startVideoFromImage", "startVideoFromImageDetailed"]]) {
  const { signature, body } = sliceFn(wrapper);
  ok(`${wrapper} is still exported for the callers that only poll`, signature.length > 20, wrapper);
  ok(`${wrapper} delegates to ${impl} rather than repeating it`,
    new RegExp(`await ${impl}\\(`).test(body) && !/sandboxPost\(/.test(body), body.trim().slice(0, 120));
  ok(`${wrapper} forwards its options untouched`,
    !/\bseed\b/.test(signature + body) && body.replace(/\s+/g, " ").trim().length < 120,
    "anything the wrapper reads or rewrites is a field it can also drop — " + body.trim().slice(0, 120));
  // The whole point of keeping the short name: runner.mjs assigns it to `mediaName`
  // and checkpoints that. A String object would satisfy /string/ checks in review and
  // then land in the checkpoint file as an object, so `typeof` is asserted directly.
  const returned = await flow[wrapper]({
    ...base, videoModel: "veo_test", referenceMediaIds: ["upload-1"], startImageMediaId: "img-1",
  });
  ok(`${wrapper} still returns a primitive string media name`,
    typeof returned === "string" && returned === "vid-1", `${typeof returned} ${JSON.stringify(returned)}`);
}

// ── 4. the Extend hop has no seed at all, and that is measured ────────────
// This section used to assert that flow-client's submitExtendedVideo() stub took a
// seed "for the day the request is captured". That day came: the request WAS
// captured (extension/src/background.js submitFlowExtendInPage), and it turned out
// to have no seed slot anywhere in it, so the honest assertions changed shape.
//
// Two opposite regressions are now possible and both are silent:
//   a) someone re-adds a Node-side submitExtendedVideo and the extend hops start
//      going out over the wrong transport (no page tokens → rejected, or worse,
//      accepted against the wrong project);
//   b) someone "restores seed support" by inventing a slot in the captured array,
//      which is how a request starts being refused for a reason nobody can trace.
// Neither shows up as a failing generation until a chain is run end to end.
ok("flow-client no longer carries submitExtendedVideo",
  typeof flow.submitExtendedVideo === "undefined"
  && !/export async function submitExtendedVideo\s*\(/.test(clientSrc),
  "the extend submit is the extension's fZytfe RPC — a Node copy cannot hold the page tokens");
ok("…and says where it went instead of vanishing",
  /FLOW_EXTEND_SUBMIT/.test(clientSrc) && /fZytfe/.test(clientSrc),
  "the next reader has to be able to find the other half from here");

const bgSrc = readFileSync(new URL("../extension/src/background.js", import.meta.url), "utf8");
const extendAt = bgSrc.indexOf("async function submitFlowExtendInPage(");
const extendFn = bgSrc.slice(extendAt, bgSrc.indexOf("async function ensureFlowProjectTab("));
// The doc block immediately above the function: that is where anyone about to "add
// seed support" looks first, so that is where the reason has to be.
const extendDoc = bgSrc.slice(Math.max(0, extendAt - 2000), extendAt);
ok("the captured extend request was found to read at all",
  extendAt > 0 && extendFn.length > 600, `${extendAt} / ${extendFn.length}`);
ok("the extend request carries no seed", !/\bseed\b/i.test(extendFn),
  "no position in the captured fZytfe array holds one — adding a slot invents wire format");
// Not merely "the word seed appears nearby": that passes on a stray mention, and on
// the closing sentence about capturing a fixed-seed Extend some day. The claim under
// test is the specific one — there is no slot, and an argument handed in is dropped.
ok("and the drop is stated outright where it would be re-added",
  /\bno seed slot\b/i.test(extendDoc) && /\bDROPPED\b/.test(extendDoc),
  "an undocumented omission reads as an oversight and gets \"fixed\"");

console.log(`flowseed: ${pass} ตรวจผ่าน`);
for (const f of fails) console.log("  x " + f);
process.exit(fails.length ? 1 : 0);
