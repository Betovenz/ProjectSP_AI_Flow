// The per-keyword cap on the ดึงคลิปรีวิว autosearch.
//
// It existed, I removed it — the comment I left behind said the filters were the
// place to say "fewer" — and the operator asked for it back. The setting
// (`settings.remix.maxPerKeyword`) had survived in data/genclip.json all along
// with nothing in the code reading it, which is how a silently dead field looks.
//
// What has to hold:
//   1. 0 means ไม่จำกัด, and 0 is the DEFAULT. A cap discards products that
//      already passed every filter, so it only runs when asked for.
//   2. The cap counts what gets QUEUED, not what got scanned — it applies after
//      the filters, not before.
//   3. When it bites, the log says so. "ผ่าน 40 · เข้าคิว 10" with no reason reads
//      exactly like the filters having cut 30.
//   4. It cannot be negative: slice(0, -3) drops the last three instead of
//      capping, which is the opposite of a cap.
import { readFileSync } from "node:fs";

let pass = 0; const fails = [];
const ok = (n, c, x = "") => { if (c) { pass += 1; return; } fails.push(n); console.log("  FAIL " + n + (x ? ` — ${x}` : "")); };

const src = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const auto = src("server/autosearch.mjs");
const store = src("server/store.mjs");
const app = src("web/app.js");
const html = src("web/index.html");

// ── 1. the default is "no cap" ─────────────────────────────────────────────
ok("the setting exists again", /maxPerKeyword/.test(store));
ok("and defaults to 0 = ไม่จำกัด", /maxPerKeyword: 0,/.test(store),
  "a non-zero default would silently throw away products on every existing install");
ok("the reader floors it at 0", /maxPerKeyword: Math\.max\(0, Number\(r\.maxPerKeyword\) \|\| 0\)/.test(auto),
  "slice(0, -3) drops the last three rather than capping");

// ── 2. it caps the QUEUE, after the filters ────────────────────────────────
const idxPass = auto.indexOf("row.passed = passing.length;");
const idxCap = auto.indexOf("const capped =");
const idxAdd = auto.indexOf("store.addClipJobs(");
ok("the cap is applied", idxCap > 0);
ok("…after the filters have run", idxPass > 0 && idxPass < idxCap, `${idxPass} vs ${idxCap}`);
ok("…and before anything is queued", idxCap < idxAdd, `${idxCap} vs ${idxAdd}`);
ok("what gets queued is the capped list, not the raw one",
  /store\.addClipJobs\(capped\.map/.test(auto),
  "queueing `passing` again would make the cap decorative");
ok("0 passes the full list straight through",
  /f\.maxPerKeyword > 0 \? passing\.slice\(0, f\.maxPerKeyword\) : passing/.test(auto));

// The slice itself, run for real — the one line where an off-by-one would hide.
const cap = (list, n) => (n > 0 ? list.slice(0, n) : list);
const ten = Array.from({ length: 10 }, (_, i) => i);
ok("a cap of 3 keeps 3", cap(ten, 3).length === 3);
ok("…the FIRST 3, in order", JSON.stringify(cap(ten, 3)) === "[0,1,2]");
ok("a cap of 0 keeps everything", cap(ten, 0).length === 10);
ok("a cap larger than the list keeps everything", cap(ten, 99).length === 10);

// ── 3. it says when it bit ─────────────────────────────────────────────────
ok("the row records how many were cut", /row\.cappedOut = passing\.length - capped\.length;/.test(auto));
ok("the keyword log line reports it", /เกินโควตาคำค้น ตัดออก \$\{row\.cappedOut\}/.test(auto));
ok("…and stays silent when nothing was cut", /row\.cappedOut \? ` · เกินโควตา/.test(auto),
  "a trailing '· ตัดออก 0' on every line is noise");

// ── 4. the operator can set it ─────────────────────────────────────────────
ok("the deck has the field", /id="fMaxPerKw"/.test(html));
// Anchored to the <small> that is actually on screen, not to the file. A bare
// /0 = ไม่จำกัด/ also matched the input's `title=` tooltip, so stripping the visible
// label still passed — the check proved nothing until it named the element.
ok("its VISIBLE label says what 0 means",
  /<small>[^<]*0 = ไม่จำกัด[^<]*<\/small><input type="number" id="fMaxPerKw"/.test(html),
  "a lone 0 in a number box reads as \"none\" as often as \"all\", and a tooltip is not the label");
ok("the box cannot go below 0", /id="fMaxPerKw"[^>]*min="0"/.test(html));
ok("it is wired to the setting", /\["fMaxPerKw", "maxPerKeyword", "num"\]/.test(app));
ok("the change handler clamps it to a whole number ≥ 0",
  /key === "maxPerKeyword"\) n = Math\.max\(0, Math\.floor\(n\)\)/.test(app));
ok("the keyword hint tells the truth once a cap is set",
  /เข้าคิวคำละไม่เกิน \$\{Number\(cfg\.maxPerKeyword\)\}/.test(app),
  "the line said \"เข้าคิวทุกตัวที่ผ่านเงื่อนไข\" unconditionally, which a cap makes false");

// Saved condition sets go through CLIP_FIELDS, so being in that table is what
// makes the cap part of a preset rather than a stray global.
ok("saving a ชุดเงื่อนไข carries the cap", /for \(const \[, key\] of CLIP_FIELDS\) config\[key\] = cfg\[key\];/.test(app));

console.log(`clipcap: ${pass} ตรวจผ่าน`);
for (const f of fails) console.log("  x " + f);
process.exit(fails.length ? 1 : 0);
