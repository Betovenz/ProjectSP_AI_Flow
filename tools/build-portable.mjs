// Build the portable GenClip Studio folder.
//
//   node tools/build-portable.mjs           build into dist/GenClipStudio
//   node tools/build-portable.mjs --verify  check an existing build, change nothing
//
// The output is a folder you can copy to a USB stick or another PC and run with
// no Node, no npm install and no Electron on the machine. Everything the app
// touches at runtime is inside it.
//
// The one rule this script exists to enforce is the one that is easy to get wrong
// by hand: the payload must be COMPLETE and it must be MINIMAL. So the file list
// is not typed out and hoped over — it is computed by walking the real import
// graph from electron/main.js, and then the result is checked from the other
// direction too: every .js/.mjs in the output must be a node in that graph, or
// the build fails. Add a module and it ships automatically. Delete one and the
// build tells you it is now dead weight.
//
// What deliberately does NOT ship: tools/ (build-time only), server/fake-extension.mjs
// (a test double), node_modules/ (the app has zero runtime dependencies), and
// Electron's default_app.asar (the placeholder window shown when no app is present).

import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { patchExeIcon } from "./patch-exe-icon.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const DIST = join(ROOT, "dist");
const OUT = join(DIST, "GenClipStudio");
const APP = join(OUT, "resources", "app");
const ELECTRON_DIST = join(ROOT, "node_modules", "electron", "dist");
const EXE_NAME = "GenClipStudio.exe";

// The app's own entry point, and the one file Electron is pointed at.
const ENTRY = join("electron", "main.js");

// Folders copied whole. These are data, not code — the import walk cannot see
// them, so they are listed, with a note on what breaks if one goes missing.
const ASSET_DIRS = [
  // The UI itself. Loaded over HTTP from the bridge, never imported.
  { from: "web", required: ["index.html", "app.js", "styles.css"] },
  // Window/taskbar icon, and the source the exe icon is patched from.
  { from: "assets", required: ["genclip.ico"] },
  // เสียงจากระบบ — the default music mode reads this folder. An empty one means
  // every merge silently renders without music.
  { from: "sound", required: ["README.md"], atLeast: 1, ext: [".mp3", ".wav", ".m4a"] },
];

// Copied alongside the exe rather than inside resources/app: the operator has to
// point chrome://extensions at these folders, so they must be somewhere findable.
// Two of them, because Chrome grants host permissions per extension — see the
// CHANNEL comment in shared/protocol.mjs.
const SIDECAR_DIRS = ["extension", "extension-tiktok"];

// Optional — large, fetched separately, and the app degrades with a clear message
// rather than crashing when it is absent.
const OPTIONAL_DIRS = [
  { from: join("lib", "ffmpeg"), to: join("lib", "ffmpeg"), note: "ffmpeg/ffprobe (npm run get-ffmpeg)" },
];

const CODE_EXT = new Set([".js", ".mjs", ".cjs"]);

// ── module graph ────────────────────────────────────────────────────────────
// Static `import ... from "x"` / `export ... from "x"`, plus the dynamic imports
// electron/main.js uses to reach the server (it cannot import them statically —
// they must not load until the host capabilities are registered).
// `[^;]*?` rather than `[\s\S]*?` on the clause between the keyword and `from`:
// an import statement never contains a semicolon before its `from`, and without
// that bound a stray `export const x = 1` happily scans forward to the `from` of
// a completely different statement pages later.
const STATIC_IMPORT = /(?:^|[\s;}])(?:import|export)\s+(?:[^;]*?\sfrom\s+)?["']([^"']+)["']/g;
const BARE_IMPORT = /(?:^|[\s;}=(,])import\s*\(\s*["']([^"']+)["']\s*\)/g;
// `mod("server", "bridge.mjs")` — main.js's pathToFileURL helper.
const MOD_HELPER = /\bmod\(\s*((?:["'][^"']+["']\s*,\s*)*["'][^"']+["'])\s*\)/g;

function specifiersIn(source) {
  const out = [];
  for (const re of [STATIC_IMPORT, BARE_IMPORT]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(source))) out.push(m[1]);
  }
  MOD_HELPER.lastIndex = 0;
  let m;
  while ((m = MOD_HELPER.exec(source))) {
    out.push({ segments: m[1].split(",").map((s) => s.trim().slice(1, -1)) });
  }
  return out;
}

/**
 * Every project file reachable from `entry`, as paths relative to `root`.
 * node: builtins and anything outside the project are skipped — the first
 * because it ships with Electron, the second because there shouldn't be any and
 * the caller is told if there is.
 */
export function moduleGraph(root, entry) {
  const seen = new Set();
  const external = [];
  const missing = [];

  const visit = (relPath) => {
    if (seen.has(relPath)) return;
    seen.add(relPath);
    const abs = join(root, relPath);
    if (!existsSync(abs)) { missing.push(relPath); return; }
    const source = readFileSync(abs, "utf8");
    for (const spec of specifiersIn(source)) {
      let target;
      if (typeof spec === "object") {
        target = join(root, ...spec.segments);            // mod("server", "x.mjs")
      } else {
        if (spec.startsWith("node:") || spec.startsWith("http")) continue;
        // Provided by the Electron runtime itself, not by node_modules — it is
        // the one bare specifier a zero-dependency app is allowed to have.
        if (spec === "electron") continue;
        if (!spec.startsWith(".")) { external.push(spec); continue; }
        target = resolve(dirname(abs), spec);
      }
      const rel = relative(root, target);
      if (rel.startsWith("..")) { external.push(spec); continue; }
      if (!CODE_EXT.has(extname(rel))) continue;
      visit(rel);
    }
  };

  visit(entry);
  return { files: [...seen].sort(), external: [...new Set(external)], missing };
}

// ── helpers ─────────────────────────────────────────────────────────────────
function walkFiles(dir, base = dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) out.push(...walkFiles(abs, base));
    else out.push(relative(base, abs));
  }
  return out;
}

function bytes(n) {
  if (n > 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (n > 1024 * 1024) return `${Math.round(n / 1024 / 1024)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

function dirBytes(dir) {
  return walkFiles(dir).reduce((sum, f) => sum + statSync(join(dir, f)).size, 0);
}

const problems = [];
const fail = (msg) => problems.push(msg);

// ── build ───────────────────────────────────────────────────────────────────
function build() {
  if (!existsSync(ELECTRON_DIST)) {
    console.error(`\n  [x] ไม่พบ Electron ที่ ${relative(ROOT, ELECTRON_DIST)}\n`
      + "      รัน `npm install` ก่อนแล้วค่อย build ใหม่\n");
    process.exit(1);
  }

  const graph = moduleGraph(ROOT, ENTRY);
  if (graph.missing.length) {
    console.error(`\n  [x] import ชี้ไปยังไฟล์ที่ไม่มีอยู่จริง:\n      ${graph.missing.join("\n      ")}\n`);
    process.exit(1);
  }
  if (graph.external.length) {
    // Zero runtime dependencies is a property worth defending: the moment one
    // appears, "copy the folder and run it" stops being true.
    console.error(`\n  [x] มี import จากนอกโปรเจกต์ (portable build ไม่มี node_modules):\n`
      + `      ${graph.external.join("\n      ")}\n`);
    process.exit(1);
  }

  console.log(`\n  GenClip Studio — portable build`);
  console.log(`  โมดูลที่ต้องใช้จริง ${graph.files.length} ไฟล์ (คำนวณจาก ${ENTRY})\n`);

  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });

  // 1. Electron runtime.
  cpSync(ELECTRON_DIST, OUT, { recursive: true });
  renameSync(join(OUT, "electron.exe"), join(OUT, EXE_NAME));
  // The placeholder app Electron shows when resources/app is absent. We always
  // ship resources/app, so this is 1 MB that can never run.
  rmSync(join(OUT, "resources", "default_app.asar"), { force: true });
  console.log(`  [1] electron ${readFileSync(join(ELECTRON_DIST, "version"), "utf8").trim()} -> ${EXE_NAME}`);

  // 2. The app's own modules, exactly the ones in the graph.
  for (const rel of graph.files) {
    mkdirSync(join(APP, dirname(rel)), { recursive: true });
    cpSync(join(ROOT, rel), join(APP, rel));
  }
  console.log(`  [2] โมดูล ${graph.files.length} ไฟล์`);

  // 3. package.json, rewritten. Electron reads `main` and `name` from it; the
  //    scripts and devDependencies are build-machine concerns that would only
  //    mislead anyone reading the shipped copy.
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  writeFileSync(join(APP, "package.json"), `${JSON.stringify({
    name: pkg.name,
    productName: "GenClip Studio",
    version: pkg.version,
    private: true,
    description: pkg.description,
    type: pkg.type,
    main: pkg.main,
  }, null, 2)}\n`, "utf8");

  // 4. Assets.
  for (const { from } of ASSET_DIRS) cpSync(join(ROOT, from), join(APP, from), { recursive: true });
  console.log(`  [3] assets: ${ASSET_DIRS.map((a) => a.from).join(", ")}`);

  // 5. data/ — the store writes here on first run. Ship the folder, never the
  //    developer's own genclip.json: it carries API keys, product history and
  //    queue state that belong to this machine and nobody else's.
  mkdirSync(join(APP, "data"), { recursive: true });
  writeFileSync(join(APP, "data", ".gitkeep"), "", "utf8");

  // 6. ffmpeg, if it has been fetched.
  for (const { from, to, note } of OPTIONAL_DIRS) {
    if (existsSync(join(ROOT, from))) {
      cpSync(join(ROOT, from), join(APP, to), { recursive: true });
      console.log(`  [4] ${from} (${bytes(dirBytes(join(ROOT, from)))})`);
    } else {
      console.log(`  [4] ข้าม ${from} — ไม่มีในเครื่อง (${note})`);
    }
  }

  // 7. The extension, next to the exe.
  for (const dir of SIDECAR_DIRS) cpSync(join(ROOT, dir), join(OUT, dir), { recursive: true });
  console.log(`  [5] ${SIDECAR_DIRS.map((d) => `${d}/`).join(" + ")} (โหลดผ่าน chrome://extensions ทั้งคู่)`);

  // 8. The exe icon.
  try {
    const res = patchExeIcon(join(OUT, EXE_NAME), join(ROOT, "assets"));
    console.log(`  [6] ไอคอน exe: ${res.replaced.join("/")} px`);
  } catch (err) {
    // A stock icon is a cosmetic loss; a failed build over it would be worse.
    console.warn(`  [6] ใส่ไอคอนให้ exe ไม่สำเร็จ: ${err.message} (โปรแกรมยังใช้ได้ปกติ)`);
  }

  writeFileSync(join(OUT, "READ-ME-FIRST.txt"), README, "utf8");
  return graph;
}

// ── verify ──────────────────────────────────────────────────────────────────
function verify(graph) {
  console.log(`\n  ตรวจสอบ`);

  if (!existsSync(join(OUT, EXE_NAME))) fail(`ไม่มี ${EXE_NAME}`);

  // Nothing missing: every graph module present in the output.
  for (const rel of graph.files) {
    if (!existsSync(join(APP, rel))) fail(`ขาดโมดูล: ${rel}`);
  }

  // Nothing extra: every code file in resources/app must be a graph node. This
  // is the half that catches a stale copy left behind by an earlier build, or a
  // module that stopped being imported but kept shipping.
  const wanted = new Set(graph.files);
  for (const rel of walkFiles(APP)) {
    if (!CODE_EXT.has(extname(rel))) continue;
    if (rel.split(sep)[0] === "web") continue;              // browser-side, served over HTTP
    if (!wanted.has(rel)) fail(`ไฟล์เกิน (ไม่มีอะไร import): resources/app/${rel}`);
  }

  // Assets present and non-empty.
  for (const { from, required = [], atLeast = 0, ext = [] } of ASSET_DIRS) {
    for (const name of required) {
      if (!existsSync(join(APP, from, name))) fail(`ขาด ${from}/${name}`);
    }
    if (atLeast) {
      const n = walkFiles(join(APP, from)).filter((f) => ext.includes(extname(f).toLowerCase())).length;
      if (n < atLeast) fail(`${from}/ มีไฟล์ ${ext.join("/")} ${n} ไฟล์ (ต้องมีอย่างน้อย ${atLeast})`);
    }
  }

  // Each extension: manifest plus every file it names. A missing content script
  // is invisible until Shopee (or TikTok) silently stops answering.
  for (const dir of SIDECAR_DIRS) {
    const manifestPath = join(OUT, dir, "manifest.json");
    if (!existsSync(manifestPath)) { fail(`ขาด ${dir}/manifest.json`); continue; }
    const mf = JSON.parse(readFileSync(manifestPath, "utf8"));
    const refs = new Set();
    const collect = (node) => {
      if (typeof node === "string") {
        if (/\.(js|css|html|png)$/.test(node) && !node.includes("*")) refs.add(node);
      } else if (Array.isArray(node)) node.forEach(collect);
      else if (node && typeof node === "object") Object.values(node).forEach(collect);
    };
    collect(mf);
    for (const ref of refs) {
      if (!existsSync(join(OUT, dir, ref))) fail(`${dir}/manifest.json อ้างถึง ${ref} แต่ไม่มีไฟล์`);
    }
    // An extension's own modules import each other; the manifest only lists the
    // roots, so walk from each one.
    for (const ref of [...refs].filter((r) => r.endsWith(".js"))) {
      const g = moduleGraph(join(OUT, dir), ref);
      for (const m of g.missing) fail(`${dir}: ${ref} import ไฟล์ที่ไม่มี — ${m}`);
    }
  }

  // All THREE protocol files must agree. An extension cannot import from outside
  // its own root and there are two roots, so the same constants are written down
  // three times. Drift here has no error message anywhere: the extension scans one
  // port range, the bridge binds another, and nothing ever connects.
  const shared = readFileSync(join(APP, "shared", "protocol.mjs"), "utf8");
  const mirrors = [
    ["extension", readFileSync(join(OUT, "extension", "src", "lib", "protocol.js"), "utf8")],
    ["extension-tiktok", readFileSync(join(OUT, "extension-tiktok", "src", "lib", "protocol.js"), "utf8")],
  ];
  for (const key of ["DEFAULT_PORT", "PORT_SCAN_SPAN", "SERVICE", "PROTOCOL_VERSION"]) {
    const re = new RegExp(`export const ${key} = ([^;]+);`);
    const want = shared.match(re)?.[1]?.trim();
    for (const [name, src] of mirrors) {
      const got = src.match(re)?.[1]?.trim();
      if (want !== got) fail(`${key} ไม่ตรงกัน: shared=${want} ${name}=${got}`);
    }
  }

  // The TikTok actions the extension answers must be the ones the bridge sends.
  // Same class of silent failure, one level up: a renamed action just makes every
  // command come back "unknown action" with the UI showing a working connection.
  const tkActions = (src) => [...src.matchAll(/TIKTOK_\w+:\s*"(tiktok\.[\w.]+)"/g)].map((m) => m[1]).sort();
  const wantActions = tkActions(shared);
  const gotActions = tkActions(mirrors[1][1]);
  for (const a of wantActions) {
    if (!gotActions.includes(a)) fail(`extension-tiktok ไม่รู้จัก action "${a}" ที่ bridge ส่งได้`);
  }

  // Nothing private rode along.
  if (existsSync(join(APP, "data", "genclip.json"))) fail("data/genclip.json ของเครื่องนี้ติดไปด้วย (มี API key)");

  if (problems.length) {
    console.log(`\n  [x] ไม่ผ่าน ${problems.length} ข้อ:`);
    for (const p of problems) console.log(`      - ${p}`);
    console.log("");
    process.exit(1);
  }

  const total = dirBytes(OUT);
  console.log(`      โมดูลครบ ${graph.files.length}/${graph.files.length} · ไม่มีไฟล์เกิน · extension ครบ · พอร์ตตรงกัน`);
  console.log(`\n  [OK] เสร็จแล้ว: ${relative(ROOT, OUT)}  (${bytes(total)})`);
  console.log(`       ดับเบิลคลิก ${EXE_NAME} เพื่อเปิดโปรแกรม\n`);
}

const README = `GenClip Studio — portable
=========================

วิธีใช้
-------
1. ดับเบิลคลิก ${EXE_NAME}
   (ไม่ต้องติดตั้ง Node.js ไม่ต้องติดตั้งอะไรเพิ่ม)

2. ติดตั้ง Extension ลง Chrome — จำเป็น ไม่มีอันนี้จะดึงข้อมูล Shopee ไม่ได้เลย
   - เปิด chrome://extensions
   - เปิดสวิตช์ "โหมดนักพัฒนาซอฟต์แวร์" (Developer mode) มุมขวาบน
   - กด "โหลดส่วนขยายที่แตกไฟล์แล้ว" (Load unpacked)
   - เลือกโฟลเดอร์ extension ที่อยู่ข้าง ๆ ไฟล์นี้
   - Chrome จะเปิดแท็บ Shopee กับ Shopee Affiliate ให้เอง ปล่อยไว้อย่างนั้น

2b. ถ้าจะใช้หน้า TikTok ให้ Load unpacked อีกครั้ง เลือกโฟลเดอร์ extension-tiktok
   ต้องเป็น 2 ตัวแยกกัน เพราะ Chrome ให้สิทธิ์เข้าเว็บต่อ extension ไม่ใช่ต่อฟีเจอร์
   (ถ้าไม่ใช้ TikTok ไม่ต้องลงตัวนี้)

3. ล็อกอิน Shopee และ Shopee Affiliate ในแท็บที่เปิดขึ้นมา

เก็บไฟล์ไว้ที่ไหน
-----------------
- ตั้งค่า / คิวงาน / API key : resources\\app\\data\\genclip.json (ในโฟลเดอร์นี้)
- วิดีโอที่สร้างเสร็จ        : Documents\\GenClip Studio\\Generated Media
- เพลงประกอบของระบบ         : resources\\app\\sound (เพิ่ม .mp3 เองได้)

ย้ายเครื่อง: ก๊อปโฟลเดอร์นี้ทั้งโฟลเดอร์ไปได้เลย ตั้งค่าและคิวงานติดไปด้วย

พอร์ต
-----
โปรแกรมใช้พอร์ต 24342 ถ้าไม่ว่างจะไล่หาขึ้นไปจนถึง 24362 เอง
Extension ก็ไล่หาในช่วงเดียวกันและตรวจว่าเป็น GenClip จริงก่อนต่อ
จึงไม่ชนกับโปรแกรมอื่นที่ใช้พอร์ตใกล้เคียงกัน
ถ้าเต็มทั้ง 21 พอร์ต โปรแกรมจะบอกวิธีแก้ตอนเปิด

เปิดได้ทีละหน้าต่างเดียว กดเปิดซ้ำจะเด้งหน้าต่างเดิมขึ้นมาแทน
`;

// ── main ────────────────────────────────────────────────────────────────────
// Guarded so moduleGraph() can be imported by a test without building anything.
const isEntry = process.argv[1]?.endsWith("build-portable.mjs");
const verifyOnly = process.argv.includes("--verify");
if (!isEntry) {
  // imported as a library — do nothing
} else if (verifyOnly) {
  if (!existsSync(APP)) {
    console.error(`\n  [x] ยังไม่มี build ที่ ${relative(ROOT, OUT)} — รัน build-portable.bat ก่อน\n`);
    process.exit(1);
  }
  verify(moduleGraph(ROOT, ENTRY));
} else {
  verify(build());
}
