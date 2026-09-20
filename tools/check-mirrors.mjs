// Files that exist in more than one place on purpose, and must stay identical.
//
//   node tools/check-mirrors.mjs        fail on drift
//   node tools/check-mirrors.mjs --fix  copy the canonical file over the others
//
// A Chrome extension cannot import from outside its own root, and GenClip has two
// roots. So the TikTok logic is written once and copied — and a copy that drifts
// does not announce itself: the two extensions simply start behaving differently
// in one Chrome profile and the same command gives different answers depending on
// which one happened to be installed.

import { copyFileSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// [canonical, ...copies]
const MIRRORS = [
  ["extension-tiktok/src/lib/tiktok-core.js", "extension/src/lib/tiktok-core.js"],
  ["extension-tiktok/src/content/tiktok.js", "extension/src/content/tiktok.js"],
  ["extension-tiktok/src/content/tiktok-dom.js", "extension/src/content/tiktok-dom.js"],
];

const fix = process.argv.includes("--fix");
const problems = [];

for (const [canonical, ...copies] of MIRRORS) {
  const want = readFileSync(join(ROOT, canonical));
  for (const copy of copies) {
    const path = join(ROOT, copy);
    let got;
    try { got = readFileSync(path); } catch { got = null; }
    if (got && got.equals(want)) continue;
    if (fix) {
      copyFileSync(join(ROOT, canonical), path);
      console.log(`  synced ${copy}`);
    } else {
      problems.push(`${copy} ต่างจาก ${canonical}` + (got ? "" : " (ไม่มีไฟล์)"));
    }
  }
}

if (problems.length) {
  console.error(`\n  [x] ไฟล์ที่ต้องเหมือนกันไม่ตรงกัน ${problems.length} ไฟล์:`);
  for (const p of problems) console.error(`      - ${p}`);
  console.error(`\n      แก้ด้วย: node tools/check-mirrors.mjs --fix\n`);
  process.exit(1);
}

console.log(`mirrors: ${MIRRORS.reduce((n, m) => n + m.length - 1, 0)} ไฟล์ตรงกับต้นฉบับ`);
