/**
 * Catch the one mistake that keeps taking the whole UI down.
 *
 * web/app.js gets edited by patch scripts that slice the file between anchors.
 * Get an anchor slightly wrong and a top-level declaration disappears while every
 * use of it stays behind. The file still parses and `node --check` still passes,
 * so nothing looks wrong until the browser reaches that line at RUNTIME — and
 * because the UI renders in one pass over the whole state, a single missing
 * `const` stops every page painting at once: no queue rows, an empty prompt
 * editor, nothing can be added anywhere, and the only clue is one line in a
 * console nobody has open.
 *
 * This compares the file's top-level declarations against a git revision and
 * reports any that vanished but are still referenced. No heuristics and no
 * guessing about scope — it answers exactly one question, which is the question
 * that has actually gone wrong four times.
 *
 *   node tools/check-ui.mjs          # against HEAD
 *   node tools/check-ui.mjs <ref>    # against any revision
 *
 * Run it BEFORE committing: once a broken file is committed it becomes the
 * baseline and the check has nothing left to compare against.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REF = process.argv[2] || "HEAD";
const FILES = ["web/app.js", "web/styles.css"];

/** Top-level `const`/`let`/`function`/`class` names — column 0 only, so nested ones are ignored. */
const declared = (src) =>
  new Set([...src.matchAll(/^(?:export\s+)?(?:async\s+)?(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm)]
    .map((m) => m[1]));

/** CSS class selectors, for the same slice-swallowed-it failure on the stylesheet. */
const classes = (src) =>
  new Set([...src.matchAll(/^\s*\.([a-z][\w-]*)[\s,{:.]/gim)].map((m) => m[1]));

let bad = 0;
for (const rel of FILES) {
  const cur = fs.readFileSync(join(ROOT, rel), "utf8");
  let old;
  try {
    old = execFileSync("git", ["show", `${REF}:${rel}`], { cwd: ROOT, maxBuffer: 1e8 }).toString();
  } catch {
    console.log(`${rel}: not in ${REF} — skipped`);
    continue;
  }

  const isCss = rel.endsWith(".css");
  const oldNames = isCss ? classes(old) : declared(old);
  const curNames = isCss ? classes(cur) : declared(cur);

  for (const name of oldNames) {
    if (curNames.has(name)) continue;
    // Gone. That is fine on its own — things get deleted on purpose. It is only a
    // bug if something still refers to it.
    const used = isCss
      ? new RegExp(`["'\\s]${name}["'\\s]`).test(cur)     // class="… name …"
      : new RegExp(`\\b${name}\\b`).test(cur);
    if (!used) continue;
    console.error(`${rel}: "${name}" was removed but is still referenced`);
    bad += 1;
  }
}

console.log(bad
  ? `\n${bad} dangling reference(s) vs ${REF} — the UI will throw at runtime`
  : `ui: nothing referenced was dropped since ${REF}`);
process.exit(bad ? 1 : 0);
