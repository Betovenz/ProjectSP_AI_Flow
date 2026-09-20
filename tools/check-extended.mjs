// The "ต่อเนื่อง (Extended)" scene mode, against EXTENDED_FUNCTION_GUIDE.md.
//
// Two ways to add scenes, and the difference is only in HOW the clips are made:
//   separate  each scene generated on its own, files joined at the end — the
//             person and the room can drift between scenes
//   extended  each scene continues from the PREVIOUS CLIP's last frame
//
// The scene count and the running time mean the same thing in both. Two scenes is
// 2 × 8 = 16 seconds either way; asserted below, because that was the operator's
// explicit constraint and it is the sort of thing a "modes" refactor breaks.
//
// The guide's checklist is the spec, and each of its lines is an assertion here.
import { readFileSync } from "node:fs";

let pass = 0; const fails = [];
const ok = (n, c, x = "") => { if (c) { pass += 1; return; } fails.push(n); console.log("  FAIL " + n + (x ? ` — ${x}` : "")); };

const prompt = await import(new URL("../shared/prompt.mjs", import.meta.url));
const catalog = await import(new URL("../shared/catalog.mjs", import.meta.url));

const PRODUCT = { name: "ตู้เก็บของมัลติฟังก์ชั่น", brand: "HomeFit", category: "ของใช้ในบ้าน" };
const DIRECTION = { voiceType: "female-clear", speakingStyle: "Friendly", speechContentStyle: "promo-explain" };
// `over` carries the two things a scene now depends on besides its index: the job's
// textMode and the direction's videoStyle (which is what decides silence).
// ── 1. the mode exists and defaults to today's behaviour ───────────────────
ok("both modes are offered", catalog.SCENE_MODES.length === 2
  && catalog.SCENE_MODES.some((m) => m.id === "separate")
  && catalog.SCENE_MODES.some((m) => m.id === "extended"));
ok("the DEFAULT is the current behaviour", catalog.DEFAULT_SCENE_MODE === "separate",
  "flipping the default would change every existing preset's output");
ok("one function decides what a stored value means",
  catalog.sceneMode("extended") === "extended" && catalog.sceneMode("") === "separate"
  && catalog.sceneMode("nonsense") === "separate");
ok("the chain is capped at 3", catalog.MAX_EXTENDED_SCENES === 3,
  "Flow can extend one clip twice");

// ── 1b. the hop model follows the FIRST SCENE'S model ──────────────────────
// Flow does not let you continue a clip with an arbitrary model: the hop model is
// decided by the family the first scene was generated in. This was one constant
// (EXTENDED_VIDEO_MODEL = the free veo extension) applied to every job, so an Omni
// Flash chain asked Flow to continue an abra clip with a veo model, and a paid Veo
// chain silently ran its hops on the free x20-only lane.
//
// The operator's table, written out in full rather than derived — a test that
// recomputes the rule the source uses agrees with the source by construction and
// proves nothing.
const EXTEND_BY_MODEL = {
  abra_r2v_4s: "abra_extension",
  abra_r2v_6s: "abra_extension",
  abra_r2v_8s: "abra_extension",
  abra_r2v_10s: "abra_extension",
  veo_3_1_r2v_lite_low_priority: "veo_3_1_extension_lite_low_priority",
  veo_3_1_r2v_lite: "veo_3_1_extension_lite",
  veo_3_1_i2v_lite_low_priority: "veo_3_1_extension_lite_low_priority",
  veo_3_1_i2v_lite: "veo_3_1_extension_lite",
  veo_3_1_i2v_s_fast_portrait_ultra: "veo_3_1_extension_lite",
};
// extendedModelFor THROWS on anything it cannot answer for (see below), so every
// call here goes through this: a throw must be reported as the named assertion that
// failed, not as an uncaught stack trace that hides the 20 assertions after it.
const mapOf = (id) => { try { return catalog.extendedModelFor(id); } catch (err) { return `THREW: ${err.message}`; } };

for (const [id, want] of Object.entries(EXTEND_BY_MODEL)) {
  ok(`${id} extends with ${want}`, mapOf(id) === want, mapOf(id));
}

// NOTHING MAY FALL THROUGH. Three separate ways a newly added model can be missed,
// and each one has to be red on its own:
//   a) the catalog entry has no extendModel at all
//   b) extendedModelFor() cannot answer for it
//   c) it was added to the catalog but not to the table above, so (a) and (b) pass
//      while no human has ever checked what Flow actually wants for it
ok("every model in the dropdown declares an extendModel",
  catalog.FLOW_VIDEO_MODELS.every((m) => typeof m.extendModel === "string" && m.extendModel),
  JSON.stringify(catalog.FLOW_VIDEO_MODELS.filter((m) => !m.extendModel).map((m) => m.id)));
ok("…and extendedModelFor answers for every one of them",
  catalog.FLOW_VIDEO_MODELS.every((m) => {
    try { return Boolean(catalog.extendedModelFor(m.id)); } catch { return false; }
  }), "a model the runner cannot start a chain for");
ok("…and the table above covers the whole dropdown, no model unreviewed",
  catalog.FLOW_VIDEO_MODELS.length === Object.keys(EXTEND_BY_MODEL).length
  && catalog.FLOW_VIDEO_MODELS.every((m) => m.id in EXTEND_BY_MODEL),
  `${catalog.FLOW_VIDEO_MODELS.map((m) => m.id).filter((id) => !(id in EXTEND_BY_MODEL)).join(",") || "—"}`
  + " — a new model must be checked against Flow and written into this table, not"
  + " inherited from a neighbour");
ok("…and every extend model is one this file actually knows about",
  catalog.FLOW_VIDEO_MODELS.every((m) => m.extendModel in catalog.EXTEND_MODEL_INFO),
  JSON.stringify(catalog.FLOW_VIDEO_MODELS.map((m) => m.extendModel)));

// The two FAMILY mistakes, stated as invariants so they are caught even if someone
// edits the table above to match a broken source.
ok("no Omni Flash clip is continued with a veo model",
  catalog.FLOW_VIDEO_MODELS.filter((m) => m.id.startsWith("abra"))
    .every((m) => mapOf(m.id) === "abra_extension"),
  JSON.stringify(catalog.FLOW_VIDEO_MODELS.filter((m) => m.id.startsWith("abra"))
    .map((m) => mapOf(m.id))));
ok("no Veo clip is continued with an Omni Flash model",
  catalog.FLOW_VIDEO_MODELS.filter((m) => m.id.startsWith("veo"))
    .every((m) => mapOf(m.id).startsWith("veo_3_1_extension_lite")),
  JSON.stringify(catalog.FLOW_VIDEO_MODELS.filter((m) => m.id.startsWith("veo"))
    .map((m) => mapOf(m.id))));

// Credits are the operator's money (both directions matter): a paid model whose
// hops run on the free lane charges nothing but needs x20 and a slow queue nobody
// asked for, and a free model whose hops run on the paid lane bills an operator who
// chose the 0-credit option precisely so it would not.
const FREE_EXTEND = "veo_3_1_extension_lite_low_priority";
ok("a free model's hops stay on the free extension",
  catalog.FLOW_VIDEO_MODELS.filter((m) => m.free)
    .every((m) => mapOf(m.id) === FREE_EXTEND),
  JSON.stringify(catalog.FLOW_VIDEO_MODELS.filter((m) => m.free).map((m) => mapOf(m.id))));
// "not the free one" would also be satisfied by a throw, and by a typo'd model id
// Flow has never heard of — so it has to be a KNOWN extension that is not the free
// one, not merely a string that differs from it.
ok("…and a model that COSTS credits never silently drops onto it",
  catalog.FLOW_VIDEO_MODELS.filter((m) => !m.free)
    .every((m) => mapOf(m.id) !== FREE_EXTEND && mapOf(m.id) in catalog.EXTEND_MODEL_INFO),
  JSON.stringify(catalog.FLOW_VIDEO_MODELS.filter((m) => !m.free)
    .map((m) => `${m.id}→${mapOf(m.id)}`)));

// Unknown input THROWS rather than falling back the way sceneMode() does: this
// value goes out on the wire, so a fallback either kills the chain after scene 1 is
// paid for, or bills a model nobody chose.
let mapErr = "";
try { catalog.extendedModelFor("no_such_model"); } catch (err) { mapErr = err.message; }
ok("an unknown model is refused, not guessed at", Boolean(mapErr), "returned instead of throwing");
ok("…in Thai, naming the model", /[฀-๿]/.test(mapErr) && /no_such_model/.test(mapErr), mapErr);
ok("…and it did NOT quietly fall back to a working model",
  !/veo_3_1_extension|abra_extension/.test(mapErr) || /ไม่รู้จัก/.test(mapErr), mapErr);

// The one that matters for the future: a model added to the dropdown with no
// extendModel. Driven for real against the live array rather than asserted on the
// source, because "it throws" is the whole behaviour.
catalog.FLOW_VIDEO_MODELS.push({
  id: "zzz_probe_model", label: "probe", group: "probe",
  family: "r2v", seconds: 8, credits: 1, tiers: ["x20"],
});
let gapErr = "";
try { catalog.extendedModelFor("zzz_probe_model"); } catch (err) { gapErr = err.message; }
catalog.FLOW_VIDEO_MODELS.pop();
ok("a new model with no extendModel fails loudly instead of inheriting one",
  Boolean(gapErr), "it returned a hop model for a model nobody has checked");
ok("…and says which model and which field to fill in",
  /zzz_probe_model/.test(gapErr) && /extendModel/.test(gapErr), gapErr);
ok("…and the probe left the dropdown as it found it",
  catalog.FLOW_VIDEO_MODELS.length === Object.keys(EXTEND_BY_MODEL).length);

// The costs, and what they must not claim. The old single EXTENDED_VIDEO_MODEL_INFO
// said `credits: 0, free: true` for the whole feature, which was true of the free
// lane only — read as the price of เพิ่มฉากแบบต่อเนื่อง on an Omni Flash job it was
// a lie about money.
ok("the free extension is the only one marked free",
  Object.values(catalog.EXTEND_MODEL_INFO).filter((m) => m.free).length === 1
  && catalog.EXTEND_MODEL_INFO[FREE_EXTEND].free === true
  && catalog.EXTEND_MODEL_INFO[FREE_EXTEND].credits === 0,
  JSON.stringify(Object.values(catalog.EXTEND_MODEL_INFO).map((m) => [m.id, m.credits, m.free || false])));
ok("…and the unmeasured ones say \"not known\" rather than 0",
  ["abra_extension", "veo_3_1_extension_lite"].every((id) =>
    catalog.EXTEND_MODEL_INFO[id].credits === null && !catalog.EXTEND_MODEL_INFO[id].free),
  JSON.stringify(["abra_extension", "veo_3_1_extension_lite"]
    .map((id) => catalog.EXTEND_MODEL_INFO[id])));
ok("…and every one of them explains its own number in Thai",
  Object.values(catalog.EXTEND_MODEL_INFO).every((m) => /[฀-๿]/.test(m.note || "")),
  JSON.stringify(Object.values(catalog.EXTEND_MODEL_INFO).map((m) => m.note)));

// The old constant must be GONE, not merely unused: left exported, the next reader
// wires the runner back to it and every chain silently runs on the free veo lane.
ok("the one-size-fits-all constant is gone",
  catalog.EXTENDED_VIDEO_MODEL === undefined && catalog.EXTENDED_VIDEO_MODEL_INFO === undefined,
  "a constant hop model is the bug this section exists for");

// ── 2. AutomateTik scene instructions replace only the leading block ─────
const original = prompt.buildPrompt({
  product: PRODUCT, direction: DIRECTION, videoModel: "veo_3_1_i2v_lite",
  textMode: "withText", sceneIndex: 0,
});
const resolve = (sceneIndex, sceneInstruction = "") => prompt.resolveSceneVideoPrompt({
  basePrompt: original.videoPrompt,
  baseInstruction: original.videoScenePrompt,
  sceneIndex, sceneCount: 3, sceneMode: "continuous",
  videoModel: "veo_3_1_i2v_lite", product: PRODUCT, sceneInstruction,
});
const firstPrompt = resolve(0);
const secondPrompt = resolve(1, "หมุนสินค้าให้เห็นด้านข้าง");
const thirdPrompt = resolve(2);
ok("the first scene is labeled BASE SCENE", firstPrompt.startsWith("Scene 1/3 — BASE SCENE"));
ok("the next scene is labeled CONTINUOUS EXTENDED SCENE",
  secondPrompt.startsWith("Scene 2/3 — CONTINUOUS EXTENDED SCENE"));
ok("the custom scene box reaches only its selected hop",
  secondPrompt.includes("หมุนสินค้าให้เห็นด้านข้าง") && !thirdPrompt.includes("หมุนสินค้าให้เห็นด้านข้าง"));
ok("product facts survive a scene instruction edit",
  secondPrompt.includes("ชื่อสินค้า: " + PRODUCT.name));
ok("the original scene instruction is replaced, not doubled",
  !secondPrompt.includes(original.videoScenePrompt));
ok("the default next-scene instruction continues the previous frame",
  thirdPrompt.includes("ต่อเนื่องจากเฟรมสุดท้าย"));
ok("the default scene instruction fills product and duration variables",
  resolve(1, "โชว์ {สินค้า} ใน {จำนวนวินาที} วินาที").includes("โชว์ " + PRODUCT.name + " ใน 8 วินาที"));

ok("all six prompt sets exist",
  prompt.PROMPT_SET_KEYS.join(",") ===
    "textRulesPrompt,speechRulesPrompt,extraPrompt,imageContentPrompt,imageTextPrompt,imageMandatoryPrompt");
ok("an empty set uses the live default",
  prompt.resolvePromptSet("", prompt.DEFAULT_MANDATORY_PROMPT) === prompt.DEFAULT_MANDATORY_PROMPT);
ok("an omitted set sends nothing",
  prompt.resolvePromptSet(prompt.PROMPT_OMITTED, prompt.DEFAULT_MANDATORY_PROMPT) === "");
const customImage = prompt.buildPrompt({
  product: PRODUCT, videoModel: "veo_3_1_i2v_lite", textMode: "withText",
  imageContentPrompt: "CUSTOM VISUAL STYLE", imageTextPrompt: "CUSTOM THAI HEADER",
}).imagePrompt;
ok("the fixed UGC opening stays at the top with custom image style",
  customImage.startsWith("UGC style, natural lighting.") && customImage.includes("CUSTOM VISUAL STYLE"));
ok("the fixed background hint separates the two editable image blocks",
  customImage.indexOf("CUSTOM VISUAL STYLE") < customImage.indexOf("Background style hint:")
  && customImage.indexOf("Background style hint:") < customImage.indexOf("CUSTOM THAI HEADER"));
ok("custom image blocks replace their defaults without duplication",
  !customImage.includes("PRODUCT FIDELITY — STRICT") && !customImage.includes("Compose a short, punchy Thai advertising headline"));
const omittedImage = prompt.buildPrompt({
  product: PRODUCT, imageContentPrompt: prompt.PROMPT_OMITTED,
  imageTextPrompt: prompt.PROMPT_OMITTED,
}).imagePrompt;
ok("omitting both editable blocks retains the permanent opening and background hint",
  omittedImage.startsWith("UGC style, natural lighting.")
  && omittedImage.includes("Background style hint:")
  && !omittedImage.includes("PRODUCT FIDELITY — STRICT")
  && !omittedImage.includes("Add a professional graphic design text overlay"));
ok("No Text ignores a saved with-text overlay",
  !prompt.buildPrompt({
    product: PRODUCT, textMode: "noText", imageTextPrompt: "CUSTOM THAI HEADER",
  }).imagePrompt.includes("CUSTOM THAI HEADER"));
ok("the two Default buttons have separate live defaults",
  prompt.defaultImageStylePrompt().includes("PRODUCT FIDELITY — STRICT")
  && prompt.defaultImageTextPrompt().includes("Compose a short, punchy Thai advertising headline")
  && !prompt.defaultImageStylePrompt().includes("Background style hint:"));
const oldImage = "Realistic photo, " + prompt.IMAGE_FIXED_PREFIX
  + "LEGACY STYLE\n" + prompt.IMAGE_FIXED_BACKGROUND_HINT + "\nLEGACY TEXT";
const migratedImage = prompt.promptSetsFrom({ imageContentPrompt: oldImage });
ok("a saved one-box image prompt splits into style and text without its old fixed lines",
  migratedImage.imageContentPrompt === "LEGACY STYLE"
  && migratedImage.imageTextPrompt === "LEGACY TEXT");
ok("No Text image mode uses AutomateTik's clean image rule",
  prompt.buildPrompt({ product: PRODUCT, videoModel: "veo_3_1_i2v_lite", textMode: "noText" })
    .imagePrompt.includes("NO AD OVERLAY"));
ok("scene 2 has no on-screen text even when scene 1 does",
  prompt.buildPrompt({ product: PRODUCT, videoModel: "veo_3_1_i2v_lite", textMode: "withText", sceneIndex: 1 })
    .textMode === "noText");

const runnerSrc = readFileSync(new URL("../server/runner.mjs", import.meta.url), "utf8");
ok("runner resolves every hop with AutomateTik's scene resolver",
  /const prompt = resolveSceneVideoPrompt\(\{/.test(runnerSrc));
ok("runner reads the saved box for the exact hop",
  /sceneInstruction: job\.sceneVideoPrompts\?\.\[hop\] \|\| ""/.test(runnerSrc));
ok("runner uses the first scene's base prompt for the chain",
  /basePrompt: sceneStates\[0\]\.baseVideoPrompt/.test(runnerSrc));

// ── 7. count and duration are untouched by the mode ────────────────────────
// The operator's constraint, in as many words: "จำนวนฉากนับเหมือนเดิม เวลาเท่าเดิม".
const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
ok("the seconds shown come from the MODEL, not from the mode",
  /const secs = modelSeconds\(draft\.videoModel\);/.test(app));
// Scoped to the EXTENDED branch. A file-wide search for "count × secs" passes on
// the separate branch's copy of the same string, so deleting the multiplication
// from the extended note went undetected — the assertion has to read the branch
// whose behaviour is on trial.
const extNote = (app.match(/sceneMode === "extended" && draft\.scenes\.length > 1\)[\s\S]*?\n  \} else/) || [""])[0];
ok("the extended note exists at all", extNote.length > 80);
ok("…and its total is still count × seconds",
  /draft\.scenes\.length \* secs/.test(extNote),
  "extended must not silently become one clip of N seconds");
ok("…and it still shows the multiplication, not just a total",
  /\$\{draft\.scenes\.length\} × \$\{secs\}/.test(extNote));

// ── 8. the cap is enforced where it cannot be edited around ────────────────
const bridge = readFileSync(new URL("../server/bridge.mjs", import.meta.url), "utf8");
ok("submit clamps the scene plan", /planned\.slice\(0, sceneCap\)/.test(bridge));
ok("…and says so rather than trimming silently", /โหมดต่อเนื่องรองรับสูงสุด/.test(bridge));
ok("the job carries the mode it was submitted under",
  /sceneMode: sceneMode\(preset\.sceneMode\),/.test(bridge),
  "editing the preset while a job waits must not change what it generates");
ok("the editor caps the number box too", /function sceneCap\(\)/.test(app));
ok("…and trims when the mode changes under it",
  /if \(draft\.scenes\.length > sceneCap\(\)\) await setSceneCount\(sceneCap\(\)\)/.test(app));

const store = readFileSync(new URL("../server/store.mjs", import.meta.url), "utf8");
ok("a new preset takes the catalog default (separate)",
  /sceneMode: DEFAULT_SCENE_MODE,/.test(store) && catalog.DEFAULT_SCENE_MODE === "separate");

// ── 9. the chain itself ────────────────────────────────────────────────────
// The guide's own warning: "ฉาก 3 ต้องใช้ mediaId ของฉาก 2 ห้ามย้อนกลับไปใช้
// Original". A chain that reads index 0 every hop produces two clips that both
// continue scene 1 — and it LOOKS fine, because every hop succeeds.
const runner = readFileSync(new URL("../server/runner.mjs", import.meta.url), "utf8");
ok("the extended branch exists", /const chained = sceneMode\(job\.sceneMode\) === "extended"/.test(runner));
ok("…and only when there is more than one scene", /&& sceneCount > 1;/.test(runner));
ok("each hop extends the PREVIOUS hop's clip",
  /const sourceMediaId = extendedVideos\[hop - 1\];/.test(runner),
  "extendedVideos[0] every time would make every hop continue scene 1");
ok("the first scene seeds the chain", /const extendedVideos = \[sceneStates\[0\]\.mediaName\];/.test(runner));
ok("hops run one at a time", /for \(let hop = 1; hop <= hops; hop \+= 1\)/.test(runner),
  "the next hop's input does not exist until this one finishes");
ok("the hop count respects Flow's cap",
  /Math\.min\(sceneCount, MAX_EXTENDED_SCENES\) - 1/.test(runner));
ok("the extend hops use the extension model, not the job's own",
  /videoModel: extendModel,/.test(runner));
ok("…and that model is MAPPED from the job's model, never a constant",
  /const extendModel = extendedModelFor\(model\.id\);/.test(runner)
  && !/EXTENDED_VIDEO_MODEL/.test(runner),
  "a literal or a constant here sends a veo model to continue an abra clip");
// Resolved before scene 1 is submitted: a catalog gap discovered mid-chain has
// already cost the operator the first clip.
// Anchored on the SCENE 1 SUBMIT, not on some later line of the chained branch:
// "before the hop loop" is not the property that matters — anywhere after
// runSceneVideo(sceneIndex: 0) has already spent the operator's credits.
ok("…and it is resolved before the first scene is generated, not after",
  runner.indexOf("const extendModel = extendedModelFor(model.id);") >= 0
  && runner.indexOf("const extendModel = extendedModelFor(model.id);")
    < runner.indexOf("sceneIndex: 0, sceneCount, session, signal, state: sceneStates[0],"),
  "a missing extendModel must fail the job before it pays for scene 1");
// `model` here is videoModel(job.videoModel) — the job's OWN pick, validated. Using
// DEFAULT_VIDEO_MODEL or job.videoModel raw would both still "work" on the default.
ok("…mapped from the job's validated model record",
  /const model = videoModel\(job\.videoModel\);/.test(runner)
  && !/extendedModelFor\((DEFAULT_VIDEO_MODEL|job\.videoModel)\)/.test(runner));
ok("…and position counts up from 1", /position: hop,/.test(runner));
ok("the prompt for each hop is resolved per scene", /const prompt = resolveSceneVideoPrompt\(\{/.test(runner));
ok("…fed from the saved per-scene box", /sceneInstruction: job\.sceneVideoPrompts\?\.\[hop\]/.test(runner));

// Checkpoints, by the names the guide uses — and asserted on the WRITE, not on the
// name appearing somewhere in the file. A bare /extendedVideos/ passed with the
// field deleted from updateJob, because the local variable spells it the same way.
const hopWrite = (runner.match(/store\.updateJob\(job\.id, \{\s*\n\s*extendedVideos[\s\S]*?\}\);/) || [""])[0];
ok("the hop writes its checkpoint", hopWrite.length > 40);
for (const field of ["extendedVideos", "sceneVideoPrompts", "scenes"]) {
  ok(`checkpoint written each hop: ${field}`, new RegExp(`\\b${field}[,:]`).test(hopWrite), hopWrite.slice(0, 90));
}
ok("the scene record is written once, up front",
  /store\.updateJob\(job\.id, \{ extendedScenes: \[scene\] \}\);/.test(runner));

// ── 10. the two halves of the Extend chain, split by who can make the call ──
// Step 1 (create the Scene) is a Bearer sandbox REST call and lives in the Node
// client. Step 2 (the extend submit) is flow.google.com's Boq `batchexecute`
// `fZytfe`, which needs page-only WIZ tokens — Node cannot make it, so it must NOT
// be in this file at all.
const client = readFileSync(new URL("../server/flow-client.mjs", import.meta.url), "utf8");

// Signature/body sliced by BALANCING brackets rather than by /\([^)]*\)/: that
// pattern stops at the first ")" and so reads `({ … } = {}` as the whole signature
// — any default value containing parentheses (randomSeed(), = {}) silently truncates
// it and the assertions below then judge the wrong text. Braces inside strings would
// fool the counter, but every one in this file is either code or a balanced `${}`.
function fnSource(src, name) {
  const at = src.indexOf(`export async function ${name}(`);
  if (at < 0) return { signature: "", body: "" };
  let i = src.indexOf("(", at);
  for (let depth = 0; i < src.length; i += 1) {
    if (src[i] === "(") depth += 1;
    else if (src[i] === ")" && (depth -= 1) === 0) break;
  }
  const signature = src.slice(at, i + 1);
  const open = src.indexOf("{", i);
  let j = open;
  for (let depth = 0; j < src.length; j += 1) {
    if (src[j] === "{") depth += 1;
    else if (src[j] === "}" && (depth -= 1) === 0) break;
  }
  return { signature, body: src.slice(open + 1, j) };
}
// Proof the slicer survives what the old regex did not: generateImage's signature
// carries `seed = randomSeed()`, i.e. a nested pair of parentheses.
const nested = fnSource(client, "generateImage");
ok("the signature slicer reads past nested parentheses",
  /seed = randomSeed\(\)/.test(nested.signature) && nested.signature.endsWith(")"),
  nested.signature.slice(-60));
ok("…and the body it returns is the whole body",
  /sandboxPost\(/.test(nested.body) && /return \{ mediaId, url \};/.test(nested.body));

const scene = fnSource(client, "createFlowScene");
ok("createFlowScene is a real call now, not a stub",
  /sandboxPost\(/.test(scene.body) && !/EXTENDED_TODO/.test(client),
  "the wire format came from the sibling project that ships this same pair");
ok("…on the scenes endpoint of the Bearer sandbox host",
  /\$\{SANDBOX_BASE\}\/flow\/projects\/\$\{encodeURIComponent\(projectId\)\}\/scenes/.test(scene.body),
  "labs.google/aisandbox split: this one is Bearer, and the id has to be encoded");
ok("…taking the workflowId, which is what Flow keys a Scene on",
  /\bworkflowId\b/.test(scene.signature) && /\{ workflowIds: \[workflowId\] \}/.test(scene.body));

// Node must not grow a second, invented half. A `video:batchAsyncGenerateVideoExtend`
// -shaped guess is exactly the mistake project.createProject was.
ok("submitExtendedVideo is gone from the Node client",
  !/submitExtendedVideo\s*\(/.test(client) && !/export async function submitExtendedVideo/.test(client),
  "it is an in-page RPC; a Node copy could only ever be a guess");
// Read off the URLs THEMSELVES — every sandbox call builds its path from
// `${SANDBOX_BASE}…`, so an invented extend endpoint has to show up in one of them.
// (A plain file-wide /extend/i search cannot be used: the comment that explains the
// absence names submitExtendedVideo, and would fail its own assertion.)
const sandboxUrls = [...client.matchAll(/\$\{SANDBOX_BASE\}[^`]*/g)].map((m) => m[0]);
ok("the sandbox URLs are still all accounted for", sandboxUrls.length >= 5, String(sandboxUrls.length));
ok("…and no extend endpoint was invented among them",
  !sandboxUrls.some((u) => /extend/i.test(u)), sandboxUrls.filter((u) => /extend/i.test(u)).join(" · "));
// The absence is documented, the way createProject's is — otherwise the next reader
// re-adds it.
ok("the absence is explained, not silent", /fZytfe/.test(client) && /FLOW_EXTEND_SUBMIT/.test(client));
ok("…naming the page-only tokens that make it impossible from Node",
  /SNlM0e/.test(client) && /FdrFJe/.test(client) && /cfb2h/.test(client));

// ── 11. createFlowScene on the wire ────────────────────────────────────────
// Run against a fake Flow: the shape of the request and what is read back out of
// the reply are what break silently, and no source regex can see either.
const flow = await import(new URL("../server/flow-client.mjs", import.meta.url));
const sent = [];
const realFetch = globalThis.fetch;
let replyWith = { scene: { sceneId: "sc-1", primaryMediaId: "media-1" } };
globalThis.fetch = async (url, opts = {}) => {
  // Parsed back from the SERIALISED body: a field that is `undefined` in memory
  // passes an object check and then is simply absent from what Flow receives.
  sent.push({ url: String(url), opts, body: opts?.body ? JSON.parse(opts.body) : null });
  const text = JSON.stringify(replyWith);
  return { ok: true, status: 200, url: String(url), body: null, async text() { return text; }, async json() { return replyWith; } };
};
const callScene = async (extra = {}) => {
  sent.length = 0;
  return flow.createFlowScene({ accessToken: "TOKEN", projectId: "proj/1", workflowId: "wf-1", ...extra });
};

flow.resetTrace();
let out = await callScene();
const req = sent[0];
ok("createFlowScene sends exactly one request", sent.length === 1, String(sent.length));
ok("…to the project's scenes collection",
  req?.url === "https://aisandbox-pa.googleapis.com/v1/flow/projects/proj%2F1/scenes", req?.url);
ok("…with the projectId percent-encoded, not pasted raw",
  !String(req?.url).includes("proj/1/scenes"), req?.url);
ok("…as a POST", req?.opts?.method === "POST", String(req?.opts?.method));
ok("…authenticated with the sandbox Bearer token, no cookie",
  req?.opts?.headers?.authorization === "Bearer TOKEN" && !req?.opts?.headers?.cookie,
  JSON.stringify(req?.opts?.headers));
ok("the body is the workflow list and nothing else",
  Object.keys(req?.body || {}).join(",") === "workflowIds"
  && Array.isArray(req.body.workflowIds) && req.body.workflowIds.length === 1
  && req.body.workflowIds[0] === "wf-1", JSON.stringify(req?.body));
ok("the call is traced, so Dev mode can show it",
  flow.currentTrace().some((t) => t.label === "createFlowScene" && t.url === req.url),
  JSON.stringify(flow.currentTrace()));

ok("the sceneId comes back out", out.sceneId === "sc-1", JSON.stringify(out));
ok("…and the primaryMediaId with it", out.primaryMediaId === "media-1", JSON.stringify(out));
ok("…and the ids it was given ride along for the hops",
  out.projectId === "proj/1" && out.workflowId === "wf-1", JSON.stringify(out));

// proto-JSON answers in either casing depending on the field mask Flow applied.
replyWith = { result: { data: { scene_id: "sc-2", primary_media_id: "media-2" } } };
out = await callScene();
ok("a snake_case reply is read too", out.sceneId === "sc-2" && out.primaryMediaId === "media-2",
  JSON.stringify(out));
// deepFind matches keys only, so a positional array reaches it as nothing at all.
replyWith = ["sc-3", "media-3"];
out = await callScene();
ok("a bare positional reply is read too", out.sceneId === "sc-3" && out.primaryMediaId === "media-3",
  JSON.stringify(out));

// The failure that matters: Flow answers 200 and refuses in prose. "no sceneId" on
// its own throws the reason away and the operator sees nothing to act on.
replyWith = { raiMediaFilteredReasons: ["ถูกกรองด้วยนโยบายเนื้อหา"] };
let sceneErr = "";
try { await callScene(); } catch (err) { sceneErr = err.message; }
ok("a reply with no sceneId is an error, not a half-built scene", /sceneId/.test(sceneErr), sceneErr);
ok("…and it carries Flow's own reason", /ถูกกรองด้วยนโยบายเนื้อหา/.test(sceneErr), sceneErr);
ok("…and the raw reply, for the reasons the list does not cover",
  /raiMediaFilteredReasons/.test(sceneErr.split("response:")[1] || ""), sceneErr);
replyWith = { scene: { sceneId: "sc-1", primaryMediaId: "media-1" } };

// A missing workflowId has to be caught HERE — a request without one is a wasted
// round trip that comes back as a shape error naming no field.
for (const [label, extra] of [
  ["accessToken", { accessToken: "" }], ["projectId", { projectId: "" }], ["workflowId", { workflowId: "" }],
]) {
  let msg = "";
  try { await callScene(extra); } catch (err) { msg = err.message; }
  ok(`a missing ${label} is refused before anything is sent`,
    msg.includes(label) && sent.length === 0, `${msg} · sent=${sent.length}`);
}

// Every long-running Flow call in this app is cancellable; the scene call is short,
// but the signal still has to reach fetch or an abort mid-chain is not noticed.
const ac = new AbortController();
await callScene({ signal: ac.signal });
ok("the caller's signal reaches fetch", sent[0]?.opts?.signal === ac.signal);

// ── 12. the workflowId a Scene is keyed on has to survive the submit ───────
// A submitted clip has two ids: the media name (polled, downloaded, checkpointed)
// and the workflowId (the only thing createFlowScene accepts). The submit reply is
// the ONLY place the second one appears — the poll reply carries none — so a client
// that returns just the media name has destroyed it, and the extended chain then
// cannot start no matter what the runner does. That was the state of this file until
// submitR2VDetailed/startVideoFromImageDetailed; these read it back out.
//
// The shapes are the sibling project's, not invented here: its
// server/flow-client.mjs:371-372 reads workflows[0].workflowId → workflows[0].name →
// a deep workflowId, and its server/runner.mjs:958-981 puts the same submit result
// through pickFlowValue(result, ["workflowId", "workflow_id"]), which is where the
// snake_case spelling is handled there. Our runner has no such helper, so all four
// reads have to work here.
const submitBase = {
  accessToken: "TOKEN", projectId: "proj/1", recaptchaToken: "R",
  prompt: "ทดสอบ", aspect: "portrait", videoModel: "veo_test", seed: 12345,
};
const submitters = {
  submitR2VDetailed: (reply) => { replyWith = reply; sent.length = 0; return flow.submitR2VDetailed({ ...submitBase, referenceMediaIds: ["upload-1"] }); },
  startVideoFromImageDetailed: (reply) => { replyWith = reply; sent.length = 0; return flow.startVideoFromImageDetailed({ ...submitBase, startImageMediaId: "img-1" }); },
};

for (const [name, submit] of Object.entries(submitters)) {
  // a) the plain shape Flow answers with
  let r = await submit({ media: [{ name: "vid-1" }], workflows: [{ workflowId: "wf-camel" }] });
  ok(`${name} still returns the media name to poll`, r.mediaName === "vid-1", JSON.stringify(r));
  ok(`${name} returns the workflowId beside it`, r.workflowId === "wf-camel", JSON.stringify(r));
  ok(`${name} hands back the seed it used`, r.seed === 12345, JSON.stringify(r));

  // b) the workflow entry named rather than keyed — the reference's second read
  r = await submit({ media: [{ name: "vid-2" }], workflows: [{ name: "workflows/abc" }] });
  ok(`${name} falls back to the workflow's own name`, r.workflowId === "workflows/abc", JSON.stringify(r));
  ok(`…and does not confuse it with the media name`, r.mediaName === "vid-2", JSON.stringify(r));

  // c) proto-JSON in the other casing, nested — the spelling the reference's runner
  //    accepts. Dropping it loses the id on exactly the replies that carry it.
  r = await submit({ media: [{ name: "vid-3" }], result: { data: { workflow_id: "wf-snake" } } });
  ok(`${name} reads a snake_case workflow_id too`, r.workflowId === "wf-snake", JSON.stringify(r));

  // d) no workflow at all: NOT a failure — an ordinary (non-extended) clip never
  //    needs one, and throwing here would break every job that is not extended.
  //    But it must be reported as absent, never quietly filled in with the media
  //    name, which would send a media id to the scenes endpoint.
  r = await submit({ media: [{ name: "vid-4" }] });
  ok(`${name} survives a reply with no workflow at all`, r.mediaName === "vid-4", JSON.stringify(r));
  ok(`…and says so with an empty workflowId, not the media name`,
    r.workflowId === "", JSON.stringify(r));

  // e) still on the wire under its own trace label — Dev mode's log is built from it
  ok(`${name} is still traced`,
    flow.currentTrace().some((t) => t.label === name.replace("Detailed", "")),
    JSON.stringify(flow.currentTrace().map((t) => t.label)));

  // f) the short name is what the non-extended path assigns to `mediaName` and
  //    checkpoints. An object (or a String object) there reaches the checkpoint file
  //    as "[object Object]" and the clip that was paid for becomes unfindable.
  replyWith = { media: [{ name: "vid-5" }], workflows: [{ workflowId: "wf-camel" }] };
  const short = name === "submitR2VDetailed"
    ? await flow.submitR2V({ ...submitBase, referenceMediaIds: ["upload-1"] })
    : await flow.startVideoFromImage({ ...submitBase, startImageMediaId: "img-1" });
  ok(`${name.replace("Detailed", "")} still returns a primitive string`,
    typeof short === "string" && short === "vid-5", `${typeof short} ${JSON.stringify(short)}`);
}

// The handoff itself: the submit result is SPREAD into createFlowScene, so the two
// halves are proved to agree on the field name with no adapter in between. Rename
// either side and this throws instead of quietly sending workflowIds:[undefined].
const first = await submitters.submitR2VDetailed({ media: [{ name: "vid-1" }], workflows: [{ workflowId: "wf-first" }] });
replyWith = { scene: { sceneId: "sc-1", primaryMediaId: "media-1" } };
sent.length = 0;
const chainScene = await flow.createFlowScene({ accessToken: "TOKEN", projectId: "proj/1", ...first });
ok("the submit's own result feeds createFlowScene unmodified",
  sent[0]?.body?.workflowIds?.[0] === "wf-first", JSON.stringify(sent[0]?.body));
ok("…and the Scene comes back keyed on that same workflow",
  chainScene.sceneId === "sc-1" && chainScene.workflowId === "wf-first", JSON.stringify(chainScene));

// And the one that must NOT go out: a first clip whose reply carried no workflowId.
// Sending it anyway costs a round trip and returns a shape error naming no field.
const unkeyed = await submitters.startVideoFromImageDetailed({ media: [{ name: "vid-9" }] });
sent.length = 0;
let unkeyedErr = "";
try { await flow.createFlowScene({ accessToken: "TOKEN", projectId: "proj/1", ...unkeyed }); } catch (err) { unkeyedErr = err.message; }
ok("a first clip with no workflowId stops before the request",
  /workflowId/.test(unkeyedErr) && sent.length === 0, `${unkeyedErr} · sent=${sent.length}`);
ok("…and the operator is told in Thai which clip is missing it",
  /คลิปแรก/.test(unkeyedErr), unkeyedErr);

globalThis.fetch = realFetch;

// ── 13. the runner carries the id across, and makes the hop from the page ──
// This was a printed HANDOFF note while server/runner.mjs still threw the submit
// reply away and handed the Scene call a media id under the workflowId's name. The
// migration has landed, so it is assertions now: a half-done move is worse than
// none — the submits return the id and the Scene call still gets a media one, which
// fails at Flow with a shape error naming no field.
ok("the runner feeds the first clip's workflowId into the Scene call",
  /workflowId: sceneStates\[0\]\.workflowId/.test(runner));
ok("…and no longer passes a media id under that name",
  !/primaryMediaId: sceneStates\[0\]\.mediaName,/.test(runner),
  "primaryMediaId is what createFlowScene RETURNS; it has never been a parameter");
ok("…having taken it off the submit that returned it",
  /ext\.command\(ACTION\.FLOW_VIDEO_SUBMIT/.test(runner)
    && /workflowId = submitted\.workflowId/.test(runner),
  "the page RPC must return workflowId beside mediaName");
ok("…and neither short name is still called anywhere in the runner",
  !/flow\.submitR2V\(/.test(runner) && !/flow\.startVideoFromImage\(/.test(runner));
ok("…and keeps it on the scene state the chain reads",
  /state\.workflowId = /.test(runner));

// The two ids have to be picked up INSIDE the retried closure. withRoomAutoRecovery
// re-runs its attempt in a brand-new room; ids assigned outside it would be the dead
// room's, and the Scene would be keyed on a workflow that no longer exists there.
const submitClosure = (runner.match(/const videoUrl = await withRoomAutoRecovery\([\s\S]*?\n  \}, async \(\) => \{/) || [""])[0];
ok("the video submit closure is readable", submitClosure.length > 200, String(submitClosure.length));
ok("both ids are taken off the submit inside the retried closure",
  /mediaName = submitted\.mediaName;/.test(submitClosure) && /workflowId = submitted\.workflowId;/.test(submitClosure),
  "assigned outside, a room switch leaves the Scene keyed on the dead room's workflow");
ok("…and the whole object is never assigned to mediaName",
  !/mediaName = submitted;/.test(runner) && !/const mediaName = await withFlowErrorModel/.test(runner),
  "an object there reaches the checkpoint file as \"[object Object]\"");

// The extend submit itself. Node cannot make this call — it is `fZytfe` on
// flow.google.com — so the runner must go through the extension, with a captcha it
// minted through the SAME serialized queue every other submit uses.
ok("the extend hop goes through the extension, not the Node client",
  /ext\.command\(ACTION\.FLOW_EXTEND_SUBMIT,/.test(runner)
  && !/flow\.submitExtendedVideo\(/.test(runner),
  "flow.submitExtendedVideo no longer exists — calling it is a TypeError on hop 1");
const hopCall = (runner.match(/ext\.command\(ACTION\.FLOW_EXTEND_SUBMIT, \{[\s\S]*?\n(\s*)\}, [A-Z_]+, signal\)/) || [""])[0];
ok("the extend command is readable", hopCall.length > 100, hopCall.slice(0, 120));
for (const field of ["projectId", "sourceMediaId", "sceneId", "prompt", "captchaToken", "videoModel", "position", "aspect"]) {
  ok(`the hop payload carries ${field}`, new RegExp(`(^|[\\s{])${field}[,:]`, "m").test(hopCall), hopCall.slice(0, 200));
}
ok("the hop's captcha is the one withFlowErrorModel minted, not a raw mint of its own",
  /withFlowErrorModel\("VIDEO_GENERATION", \(captcha\) => ext\.command\(ACTION\.FLOW_EXTEND_SUBMIT,/.test(runner)
  && /captchaToken: captcha,/.test(hopCall),
  "a raw ext.command(FLOW_MINT_CAPTCHA) jumps the serialized queue and cannot be retried");
ok("…and the hop still gets the room-switch and error-model wrappers",
  /const submitted = await withRoomAutoRecovery\(session, label, signal, \(\) =>\s*\r?\n\s*withFlowErrorModel\("VIDEO_GENERATION"/.test(runner));
ok("the hop reads the object it gets back, not a bare string",
  /submitted\?\.mediaName \|\| submitted\?\.mediaId/.test(runner),
  "the extension answers { ok, mediaId, mediaName, projectId, workflowId, sceneId, model }");
ok("…and refuses to checkpoint an empty media id",
  /if \(!mediaName\) throw new Error\(/.test(runner));
ok("the hop gets a budget of its own, bigger than the room's",
  /const EXTEND_SUBMIT_TIMEOUT_MS = 120_000;/.test(runner)
  && /EXTEND_SUBMIT_TIMEOUT_MS, signal\)/.test(runner),
  "ensureFlowProjectTab may revive a tab AND navigate it before the RPC goes out");

// Scene 1 is generated, finished and BILLED before the Scene call is even made.
ok("the first scene is written to the store before the chain starts",
  /store\.updateJob\(job\.id, \{ scenes: sceneRows\(scenes\) \}\);[\s\S]{0,400}const hops = /.test(runner),
  "a failure at createFlowScene or hop 1 used to erase a scene that was already paid for");

console.log(`extended: ${pass} ตรวจผ่าน`);
for (const f of fails) console.log("  x " + f);
process.exit(fails.length ? 1 : 0);
