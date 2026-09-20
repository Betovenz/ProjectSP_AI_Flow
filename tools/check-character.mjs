// The character sheet: one portrait generated BEFORE any scene, then referenced
// by every scene so the same person appears throughout the clip.
//
// The bug it fixes: `character` was only a line of TEXT in each scene's prompt
// ("สาวสวยยิ้มแย้ม"), so Flow invented a new face per scene and a 3-scene clip
// showed three different people. What makes it one person is a generated image
// pinned as a reference — not a stronger adjective.
//
// Four things have to hold together, and each was a way to get it wrong:
//   1. The portrait carries NO product and NO text. It is an identity reference,
//      and anything else in it leaks into every scene that references it.
//   2. The character reference goes FIRST in the list, because the scene prompt
//      says "the FIRST reference image is a character reference sheet".
//   3. Total references stay capped at 3 — the character takes a product slot
//      rather than adding a fourth Flow may refuse.
//   4. The scene prompt only claims a character reference when one exists. Saying
//      it otherwise tells the model a product photo is a face.
import { readFileSync } from "node:fs";

let pass = 0; const fails = [];
const ok = (n, c, x = "") => { if (c) { pass += 1; return; } fails.push(n); console.log("  FAIL " + n + (x ? ` — ${x}` : "")); };

const { buildCharacterPrompt, buildPrompt } = await import(new URL("../shared/prompt.mjs", import.meta.url));

// ── 1. the portrait builds for any pick, including no pick at all ──────────
// What decides whether it RUNS is characterMode, checked in section 5 — not
// whether a character was picked. "AI เลือกให้" + "ใช้ตัวละครตัวเดียวกัน" is a real
// combination: let the model choose the person, then hold it to that choice.
const generic = buildCharacterPrompt({ direction: {} });
ok("no character picked still produces a portrait prompt",
  typeof generic === "string" && generic.length > 100);
ok("…describing someone generic rather than naming a preset",
  /adult UGC presenter/.test(generic), generic.slice(0, 90));

const sheet = buildCharacterPrompt({ direction: { character: "young-woman" } });
ok("a picked character produces a prompt", typeof sheet === "string" && sheet.length > 100);
ok("it names the picked character in Thai", sheet.includes("สาวสวยยิ้มแย้ม"), sheet.slice(0, 80));
ok("a custom free-text character works too",
  (buildCharacterPrompt({ direction: { character: "custom:ชายไทยผมยาวมัดจุก" } }) || "").includes("ผมยาวมัดจุก"));

// ── 2. the portrait must be clean ──────────────────────────────────────────
ok("it forbids the product appearing in the sheet", /Do not show any product/i.test(sheet));
ok("it forbids text and watermarks", /advertising text/i.test(sheet) && /watermark/i.test(sheet));
ok("it asks for exactly one person", /Single person/i.test(sheet));
ok("it keeps the adult-only rule", sheet.includes("18 ปีขึ้นไป"));
// Matched on the INSTRUCTION, not the word: the sheet does say "headline", inside
// the line forbidding one. A bare /headline/ test failed on the very rule that
// makes the sheet correct.
ok("it does NOT carry the header-banner instructions the scene image uses",
  !/Header\/Banner/i.test(sheet) && !/Compose the header text/i.test(sheet));

// ── 3. AutomateTik keeps the character identity instruction in the runner ──
const scene = buildPrompt({
  product: { name: "ครีมกันแดด SPF50" }, direction: { character: "young-woman" },
  videoModel: "veo_3_1_i2v_lite",
}).imagePrompt;
ok("the image prompt keeps product fidelity", /PRODUCT FIDELITY/.test(scene));
ok("the base builder does not falsely claim a character reference",
  !/CHARACTER IDENTITY/.test(scene));
ok("No Text still builds a storyboard image prompt",
  /NO AD OVERLAY/.test(buildPrompt({
    product: {}, direction: { character: "young-woman" },
    videoModel: "veo_3_1_i2v_lite", textMode: "noText",
  }).imagePrompt));

// ── 4. reference ORDER and CAP, read off the runner itself ─────────────────
// A source read rather than a live call: sceneReferenceMediaIds is module-private
// and the surrounding function is a Flow round-trip. The two properties that
// matter are visible here and are exactly the two that were easy to get wrong.
const runner = readFileSync(new URL("../server/runner.mjs", import.meta.url), "utf8");
ok("a real character sheet adds the identity instruction",
  /if \(session\.characterMediaId\) \{[\s\S]*?state\.prompts\.imagePrompt \+=/.test(runner));
const fn = runner.match(/function sceneReferenceMediaIds\(session\) \{([\s\S]*?)\n\}/);
ok("the runner has a single place that builds the scene reference list", Boolean(fn));
if (fn) {
  const body = fn[1];
  ok("the character goes FIRST", /\[session\.characterMediaId,\s*\.\.\.product\]/.test(body), body.trim());
  ok("the list is capped at 3", /\.slice\(0,\s*3\)/.test(body), body.trim());
  ok("no character → the product photos are passed through untouched",
    /if \(!session\.characterMediaId\) return product;/.test(body), body.trim());
}

// ── 5. phase 0 runs before phase 1, and survives a room switch ─────────────
const phase0 = runner.indexOf("await runCharacterImage(");
const phase1 = runner.indexOf("await runSceneImage(");
const phase2 = runner.indexOf("await runSceneVideo(");
ok("the character phase is called", phase0 > 0);
ok("it runs BEFORE any scene image", phase0 < phase1, `${phase0} vs ${phase1}`);
ok("scene images still run before any scene video (the two-phase order is intact)",
  phase1 < phase2, `${phase1} vs ${phase2}`);

// A room switch invalidates every media id uploaded into the old room. The start
// frame already had to be re-uploaded for exactly this reason; the character sheet
// is another upload and needs the same treatment.
const sceneImageFn = runner.match(/async function runSceneImage\(([\s\S]*?)\n\/\*\*/);
ok("the scene-image recovery re-uploads the character sheet into the new room",
  Boolean(sceneImageFn) && /session\.characterMediaId = await flow\.uploadReferenceImage/.test(sceneImageFn[1]));
ok("the reference list is read inside the retried call, not captured before it",
  /referenceMediaIds: sceneReferenceMediaIds\(session\)/.test(runner),
  "a list built outside the closure keeps pointing at the dead room's uploads");
ok("the portrait itself is generated with NO references",
  /referenceMediaIds: \[\], signal,/.test(runner), "the product must not appear in the sheet");
ok("the sheet is saved to disk beside the scenes",
  /\$\{orderNumber\}-character\.jpg/.test(runner));
ok("a job that no longer wants a character clears the old portrait",
  /store\.updateJob\(job\.id, \{ characterImageUrl: "" \}\)/.test(runner));

// ── 5b. the MODE is what gates the phase ───────────────────────────────────
// The trigger moved: it used to be "a character was picked", which meant every
// existing preset that had ever set one silently gained an extra image call. The
// operator asked for an explicit switch instead. It first defaulted to "random";
// the operator later made "same" the starting point for every new preset.
const catalog = readFileSync(new URL("../shared/catalog.mjs", import.meta.url), "utf8");
const catalogMod = await import(new URL("../shared/catalog.mjs", import.meta.url));
ok("the two modes exist", /CHARACTER_MODES/.test(catalog) && /id: "random"/.test(catalog) && /id: "same"/.test(catalog));
ok("a shared character is the default",
  /export const DEFAULT_CHARACTER_MODE = "same";/.test(catalog));
ok("one function decides what a stored value means, and an explicit \"random\" stays \"random\"",
  /export function characterMode\(value\) \{\s*return value === "same" \|\| value === "random" \? value : DEFAULT_CHARACTER_MODE;/.test(catalog)
  && catalogMod.characterMode("random") === "random" && catalogMod.characterMode("same") === "same"
  && catalogMod.characterMode("") === "same");

ok("the runner gates phase 0 on the mode, not on the character pick",
  /characterMode\(job\.characterMode\) === "same"/.test(runner), "the pick alone must not trigger it");
ok("…and the same-person reference can also run in noText mode",
  /const wanted = characterMode\(job\.characterMode\) === "same";/.test(runner));

const store = readFileSync(new URL("../server/store.mjs", import.meta.url), "utf8");
ok("a new preset takes the catalog default", /characterMode: DEFAULT_CHARACTER_MODE,/.test(store));

const bridge = readFileSync(new URL("../server/bridge.mjs", import.meta.url), "utf8");
ok("the job copies the mode at submit time, so editing the preset later cannot change it",
  /characterMode: characterMode\(preset\.characterMode\),/.test(bridge));
ok("the UI is told what the options are", /characterModes: CHARACTER_MODES,/.test(bridge));

// ── 6. the queue says which step it is on ──────────────────────────────────
const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
ok("the queue has a label for the character step", app.includes("สร้างตัวละคร"));
ok("…and does not tack a scene number onto it",
  /step === "สร้างตัวละคร" \? step :/.test(app));
ok("the label follows the MODE, not the character pick",
  /job\.characterMode === "same"/.test(app),
  "a random-mode job with a character picked would otherwise claim a step it never runs");
ok("the editor offers the switch", app.includes("หน้าตัวละคร") && app.includes("charmode-pick"));
ok("the switch writes the preset field", /draft\.characterMode = charMode\.value === "same"/.test(app));

console.log(`character: ${pass} ตรวจผ่าน`);
for (const f of fails) console.log("  x " + f);
process.exit(fails.length ? 1 : 0);
